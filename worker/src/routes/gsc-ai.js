// 구글 서치콘솔 생성형 AI 보고서(AI 개요·AI 모드) 수신과 관리자 요약.
//
// 서치콘솔 API 는 AI 노출·클릭을 주지 않는다(2026-12-04 공식 discovery 확인). 그래서 데이원
// 맥미니1 수집기가 서치콘솔 화면 표를 읽어 POST /api/gsc-ai/ingest 로 보내고, 워커는 같은 요청
// 안에서 같은 기간의 구글 웹검색 전체를 서치콘솔 API 로 받아 AI 비중의 분모로 저장한다.
// 관리자 화면은 GET /api/analytics/gsc-ai 로 기간 요약을 읽는다.
//
// 저장은 전부 기본키 기준 교체라 수집기가 같은 기간을 다시 보내도 행이 늘지 않는다.
// 행마다 D1 을 따로 부르면 Free 플랜 subrequest 50 한도에 걸리므로 batch 로 묶는다.

import { jsonError, jsonOk } from "../lib/response.js";
import { timingSafeEqual, verifyAdmin } from "../lib/auth.js";
import { clientIP, escapeHtml, validateContentType } from "../lib/security.js";
import { notifyInfra } from "../lib/telegram.js";
import { googleAccessToken, gscRefreshToken, hasOauth } from "./analytics.js";

const INGEST_PATH = "/api/gsc-ai/ingest";
const MAX_BODY_BYTES = 1_000_000;
const MAX_KEY_LENGTH = 500;
const MAX_REASON_LENGTH = 200;
const MAX_WEB_KEY_LENGTH = 2000;
const LIMITS = { days: 500, pages: 1000, countries: 300, devices: 20 };
const KINDS = new Set(["rolling", "monthly"]);
const AI_DIMS = ["page", "country", "device"];
const BATCH_SIZE = 100;
const DEFAULT_SITE_URL = "https://day1design.co.kr/";
const GSC_FETCH_TIMEOUT_MS = 10000;
const DEFAULT_SUMMARY_DAYS = 30;
const MAX_SUMMARY_DAYS = 500;
const SUMMARY_CACHE_TTL_SECONDS = 86400;
const SNAPSHOT_ROW_LIMIT = 3000;
const COMMUNITY_TITLE_CHUNK = 90;
const KST_OFFSET_MS = 9 * 3600000;

// 구글 밖 AI 답변 서비스. 자체측정 Referrer·UtmSource 와 접수 첫 유입에서 찾는다
const EXTERNAL_AI = [
  { key: "chatgpt", patterns: ["chatgpt", "openai"] },
  { key: "perplexity", patterns: ["perplexity"] },
  { key: "gemini", patterns: ["gemini"] },
  { key: "copilot", patterns: ["copilot"] },
  { key: "claude", patterns: ["claude.ai"] },
];

// 커뮤니티 글이 아닌 고정 화면 이름. 와이어프레임(261204)의 표기와 같다
const STATIC_PAGE_TITLES = {
  "/": "홈",
  "/pages/about": "회사소개",
  "/pages/estimates": "견적문의",
  "/pages/community": "커뮤니티 목록",
  "/pages/project-flow": "진행절차",
  "/pages/portfolio": "포트폴리오",
};

// ── 공통 도우미 ─────────────────────────────────────────────

function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function shiftDate(ymd, deltaDays) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function diffDays(fromYmd, toYmd) {
  return Math.round(
    (Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) /
      86400000,
  );
}

function kstDateOf(ms) {
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeCode(error) {
  return String(error?.message || "unknown")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 80);
}

function ctr(clicks, impressions) {
  return impressions > 0 ? Number((clicks / impressions).toFixed(4)) : 0;
}

async function runBatches(env, statements) {
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    await env.DB.batch(statements.slice(i, i + BATCH_SIZE));
  }
}

function waitOrRun(ctx, promise) {
  const guarded = Promise.resolve(promise).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(guarded);
  else return guarded;
}

// ── 수신 ────────────────────────────────────────────────────

export async function handleGscAiIngest(request, env, ctx) {
  const path = new URL(request.url).pathname.replace(/\/+$/, "");
  if (path !== INGEST_PATH) return jsonError(404, "Not Found");
  if (request.method !== "POST") return jsonError(405, "Method Not Allowed");

  // 시크릿이 없으면 열어 두지 않고 막는다. 조건부 인증은 사고의 지름길이다
  if (!env.GSC_AI_INGEST_SECRET) return jsonError(500, "Not configured");
  const given = request.headers.get("x-gsc-ai-secret") || "";
  if (!timingSafeEqual(given, String(env.GSC_AI_INGEST_SECRET))) {
    return jsonError(401, "Unauthorized");
  }
  if (!validateContentType(request)) {
    return jsonError(415, "Unsupported Media Type");
  }
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) {
    return jsonError(413, "Payload Too Large");
  }

  const receivedAt = new Date().toISOString();
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return jsonError(413, "Payload Too Large");

  // 여기부터는 시크릿을 통과한 수집기의 요청이다. 형식 오류도 기록해 두면
  // 관리자 패널의 수집 상태에 그대로 드러나 원인을 찾기 쉽다
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    await writeLog(env, {
      receivedAt,
      status: "failed",
      reason: "invalid_json",
    });
    return jsonError(400, "Invalid JSON");
  }

  const parsed = parseIngest(body);
  if (!parsed.ok) {
    await writeLog(env, {
      receivedAt,
      status: "failed",
      reason: `invalid_payload:${parsed.field}`,
    });
    return jsonError(400, "Invalid payload");
  }
  const input = parsed.value;

  if (input.status === "failed") {
    return recordCollectorFailure(env, ctx, input, receivedAt);
  }

  const aiRows =
    input.days.length +
    input.pages.length +
    input.countries.length +
    input.devices.length;

  try {
    await runBatches(env, buildAiStatements(env, input, receivedAt));
  } catch (e) {
    await writeLog(env, {
      ...input,
      receivedAt,
      status: "failed",
      reason: `d1_failed:${safeCode(e)}`,
    });
    await waitOrRun(
      ctx,
      notifyInfra(
        env,
        `<b>[day1design/gsc-ai]</b> 🔴 서치콘솔 AI 수치 저장 실패\n` +
          `IP: ${escapeHtml(clientIP(request))}\n` +
          `오류: ${escapeHtml(String(e?.message || "unknown").slice(0, 200))}\n` +
          `시각: ${receivedAt}`,
      ),
    );
    return jsonError(500, "Save failed");
  }

  // 구글 웹검색 전체는 AI 비중의 분모다. 실패해도 AI 수치는 이미 저장됐으므로
  // 성공으로 두고 이유만 기록한다(다음 날 수집 때 다시 받는다)
  let webReason = "";
  try {
    const web = await collectWebSearch(env, input);
    if (web.status === "ok") {
      await runBatches(env, buildWebStatements(env, input, web, receivedAt));
    } else {
      webReason = `web_${web.status}`;
    }
  } catch (e) {
    webReason = `web_failed:${safeCode(e)}`;
  }

  await writeLog(env, {
    ...input,
    receivedAt,
    status: "ok",
    reason: webReason,
    rows: aiRows,
  });
  return jsonOk({ rows: aiRows });
}

async function recordCollectorFailure(env, ctx, input, receivedAt) {
  const logged = await writeLog(env, {
    ...input,
    receivedAt,
    status: "failed",
  });
  const period =
    input.periodStart && input.periodEnd
      ? `${input.periodStart} ~ ${input.periodEnd}`
      : "-";
  await waitOrRun(
    ctx,
    notifyInfra(
      env,
      `<b>[day1design/gsc-ai]</b> ⚠️ 서치콘솔 AI 수집 실패\n` +
        `이유: ${escapeHtml(input.reason)}\n` +
        `종류: ${input.kind || "-"} · 기간: ${period}\n` +
        `수집 시각: ${input.collectedAt || "-"}\n` +
        `수신 시각: ${receivedAt}` +
        (logged ? "" : "\n수신 기록 저장도 실패했습니다"),
    ),
  );
  if (!logged) return jsonError(500, "Save failed");
  return jsonOk({ rows: 0 });
}

async function writeLog(env, entry) {
  try {
    await env.DB.prepare(
      `INSERT INTO GscAiIngestLog
         (ReceivedAt, CollectedAt, Kind, PeriodStart, PeriodEnd, Status, Reason, Rows)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        entry.receivedAt || "",
        entry.collectedAt || "",
        entry.kind || "",
        entry.periodStart || "",
        entry.periodEnd || "",
        entry.status,
        String(entry.reason || "").slice(0, MAX_REASON_LENGTH),
        Number(entry.rows || 0),
      )
      .run();
    return true;
  } catch {
    return false;
  }
}

function bad(field) {
  return { ok: false, field };
}

function cleanReason(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, MAX_REASON_LENGTH);
}

function parseCollectedAt(value) {
  if (typeof value !== "string" || value.length > 40) return "";
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value)) return "";
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

function parseRows(value, name, limit, keyField) {
  if (value === undefined || value === null) return { ok: true, rows: [] };
  if (!Array.isArray(value) || value.length > limit) return bad(name);
  const rows = [];
  for (let i = 0; i < value.length; i += 1) {
    const row = value[i];
    if (!isPlainObject(row)) return bad(`${name}[${i}]`);
    const key =
      keyField === "date"
        ? row.date
        : typeof row.key === "string"
          ? row.key.trim()
          : "";
    if (
      keyField === "date" ? !isDate(key) : !key || key.length > MAX_KEY_LENGTH
    ) {
      return bad(`${name}[${i}].${keyField}`);
    }
    if (!isCount(row.clicks) || !isCount(row.impressions)) {
      return bad(`${name}[${i}].counts`);
    }
    rows.push({ key, clicks: row.clicks, impressions: row.impressions });
  }
  return { ok: true, rows };
}

export function parseIngest(body) {
  if (!isPlainObject(body)) return bad("body");
  const { status, kind } = body;
  if (status !== "ok" && status !== "failed") return bad("status");

  const out = {
    status,
    kind: "",
    collectedAt: "",
    periodStart: "",
    periodEnd: "",
    reason: "",
    days: [],
    pages: [],
    countries: [],
    devices: [],
  };

  // 실패 보고는 화면을 읽지 못한 상태라 이유만 있으면 된다. 나머지는 형식이 맞을 때만 남긴다
  if (status === "failed") {
    out.reason = cleanReason(body.reason) || "unknown";
    if (KINDS.has(kind)) out.kind = kind;
    out.collectedAt = parseCollectedAt(body.collectedAt);
    if (isDate(body.periodStart)) out.periodStart = body.periodStart;
    if (isDate(body.periodEnd)) out.periodEnd = body.periodEnd;
    return { ok: true, value: out };
  }

  if (!KINDS.has(kind)) return bad("kind");
  out.kind = kind;
  out.collectedAt = parseCollectedAt(body.collectedAt);
  if (!out.collectedAt) return bad("collectedAt");
  if (!isDate(body.periodStart)) return bad("periodStart");
  if (!isDate(body.periodEnd)) return bad("periodEnd");
  if (body.periodStart > body.periodEnd) return bad("period");
  out.periodStart = body.periodStart;
  out.periodEnd = body.periodEnd;

  // 수집기는 실패 때 totals 를 null 로 보낸다. 값이 있을 때만 형식을 본다
  if (body.totals !== undefined && body.totals !== null) {
    const t = body.totals;
    if (!isPlainObject(t) || !isCount(t.clicks) || !isCount(t.impressions)) {
      return bad("totals");
    }
  }

  const days = parseRows(body.days, "days", LIMITS.days, "date");
  if (!days.ok) return days;
  const pages = parseRows(body.pages, "pages", LIMITS.pages, "key");
  if (!pages.ok) return pages;
  const countries = parseRows(
    body.countries,
    "countries",
    LIMITS.countries,
    "key",
  );
  if (!countries.ok) return countries;
  const devices = parseRows(body.devices, "devices", LIMITS.devices, "key");
  if (!devices.ok) return devices;

  // 표가 전부 비어 있는 ok 는 받지 않는다. rolling 교체가 기존 표를 빈 값으로 지워 버린다
  if (
    !days.rows.length &&
    !pages.rows.length &&
    !countries.rows.length &&
    !devices.rows.length
  ) {
    return bad("empty");
  }

  out.days = days.rows;
  out.pages = pages.rows;
  out.countries = countries.rows;
  out.devices = devices.rows;
  return { ok: true, value: out };
}

// 값이 바뀐 날만 쓴다. 수집기는 매일 최근 3개월을 통째로 다시 보낸다
const DAILY_UPSERT_SQL = `INSERT INTO GscDaily (Day, Surface, Clicks, Impressions, UpdatedAt)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(Day, Surface) DO UPDATE SET
    Clicks = excluded.Clicks,
    Impressions = excluded.Impressions,
    UpdatedAt = excluded.UpdatedAt
  WHERE GscDaily.Clicks IS NOT excluded.Clicks
     OR GscDaily.Impressions IS NOT excluded.Impressions`;

const BREAKDOWN_INSERT_SQL = `INSERT INTO GscAiBreakdown
    (Kind, PeriodStart, PeriodEnd, Dim, KeyName, Clicks, Impressions, UpdatedAt)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(Kind, PeriodStart, Dim, KeyName) DO UPDATE SET
    PeriodEnd = excluded.PeriodEnd,
    Clicks = excluded.Clicks,
    Impressions = excluded.Impressions,
    UpdatedAt = excluded.UpdatedAt`;

// rolling 은 최근 3개월 스냅샷 하나만 둔다(기간이 매일 하루씩 밀리므로 지우고 다시 넣는다).
// monthly 는 같은 달만 교체하고 다른 달은 계속 쌓는다
function deleteSnapshotStatement(env, input, dims) {
  const placeholders = dims.map(() => "?").join(", ");
  if (input.kind === "rolling") {
    return env.DB.prepare(
      `DELETE FROM GscAiBreakdown WHERE Kind = 'rolling' AND Dim IN (${placeholders})`,
    ).bind(...dims);
  }
  return env.DB.prepare(
    `DELETE FROM GscAiBreakdown WHERE Kind = 'monthly' AND PeriodStart = ? AND Dim IN (${placeholders})`,
  ).bind(input.periodStart, ...dims);
}

function breakdownStatement(env, input, dim, row, now) {
  return env.DB.prepare(BREAKDOWN_INSERT_SQL).bind(
    input.kind,
    input.periodStart,
    input.periodEnd,
    dim,
    row.key,
    row.clicks,
    row.impressions,
    now,
  );
}

export function buildAiStatements(env, input, now) {
  const statements = input.days.map((row) =>
    env.DB.prepare(DAILY_UPSERT_SQL).bind(
      row.key,
      "ai",
      row.clicks,
      row.impressions,
      now,
    ),
  );
  statements.push(deleteSnapshotStatement(env, input, AI_DIMS));
  for (const row of input.pages) {
    statements.push(breakdownStatement(env, input, "page", row, now));
  }
  for (const row of input.countries) {
    statements.push(breakdownStatement(env, input, "country", row, now));
  }
  for (const row of input.devices) {
    statements.push(breakdownStatement(env, input, "device", row, now));
  }
  return statements;
}

function buildWebStatements(env, input, web, now) {
  const statements = web.daily.map((row) =>
    env.DB.prepare(DAILY_UPSERT_SQL).bind(
      row.key,
      "web",
      row.clicks,
      row.impressions,
      now,
    ),
  );
  statements.push(deleteSnapshotStatement(env, input, ["web_page"]));
  for (const row of web.pages) {
    statements.push(breakdownStatement(env, input, "web_page", row, now));
  }
  return statements;
}

async function queryGsc(token, siteUrl, body) {
  const res = await fetch(
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GSC_FETCH_TIMEOUT_MS),
    },
  );
  if (!res.ok) throw new Error(`gsc_query_${res.status}`);
  const data = await res.json();
  return Array.isArray(data?.rows) ? data.rows : [];
}

function gscRow(row) {
  return {
    key: String(row?.keys?.[0] || ""),
    clicks: Math.max(0, Math.round(Number(row?.clicks) || 0)),
    impressions: Math.max(0, Math.round(Number(row?.impressions) || 0)),
  };
}

// 같은 기간의 구글 웹검색 전체를 일별·페이지별로 받는다. 외부 호출은 토큰 1 + 조회 2 로 끝난다
async function collectWebSearch(env, input) {
  const refreshToken = gscRefreshToken(env);
  if (!hasOauth(env, refreshToken)) {
    return { status: "not_configured", daily: [], pages: [] };
  }
  const siteUrl = String(env.GSC_SITE_URL || DEFAULT_SITE_URL).trim();
  const token = await googleAccessToken(env, refreshToken);
  const base = {
    startDate: input.periodStart,
    endDate: input.periodEnd,
    type: "web",
    dataState: "all",
  };
  const [dailyRows, pageRows] = await Promise.all([
    queryGsc(token, siteUrl, { ...base, dimensions: ["date"], rowLimit: 1000 }),
    queryGsc(token, siteUrl, { ...base, dimensions: ["page"], rowLimit: 1000 }),
  ]);
  return {
    status: "ok",
    daily: dailyRows.map(gscRow).filter((row) => isDate(row.key)),
    pages: pageRows
      .map(gscRow)
      .filter((row) => row.key && row.key.length <= MAX_WEB_KEY_LENGTH),
  };
}

// ── 요약 ────────────────────────────────────────────────────

export async function handleGscAiSummary(request, env, ctx) {
  if (request.method !== "GET") return jsonError(405, "Method Not Allowed");
  if (!(await verifyAdmin(request, env))) return jsonError(401, "Unauthorized");

  const meta = await env.DB.prepare(
    `SELECT
       (SELECT MAX(Day) FROM GscDaily WHERE Surface = 'ai') AS LastDataDate,
       (SELECT MAX(Id) FROM GscAiIngestLog) AS Version`,
  ).first();
  const lastDataDate = meta?.LastDataDate || null;
  const version = Number(meta?.Version || 0);

  const today = kstDateOf(Date.now());
  const range = resolveSummaryRange(new URL(request.url), lastDataDate, today);
  if (!range) return jsonError(400, "Invalid range");

  // 수치는 수집기가 하루 한 번 보낼 때만 바뀐다. 마지막 수신 번호를 버전으로 넣어
  // 다음 수신 전까지 같은 기간은 다시 계산하지 않는다. 날짜를 넣는 이유는 staleDays 때문이다
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(
    `https://gsc-ai-summary.internal/v1?v=${version}&today=${today}&start=${range.start}&end=${range.end}`,
  );
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return summaryResponse(await hit.text());
    } catch {}
  }

  const data = await computeSummary(env, range, lastDataDate, today);
  const text = JSON.stringify(data);
  if (cache) {
    await waitOrRun(
      ctx,
      cache.put(
        cacheKey,
        new Response(text, {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": `max-age=${SUMMARY_CACHE_TTL_SECONDS}`,
          },
        }),
      ),
    );
  }
  return summaryResponse(text);
}

function summaryResponse(text) {
  return new Response(text, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

// start·end 를 주면 그 기간, 아니면 days=N(기본 30)을 마지막 집계일부터 거꾸로 센다.
// 끝은 마지막 집계일을 넘기지 않는다. 서치콘솔은 2~3일 늦게 집계하므로 오늘까지 세면
// 빈 날이 섞여 직전 기간 비교가 틀어진다
export function resolveSummaryRange(url, lastDataDate, today) {
  const start = url.searchParams.get("start");
  const end = url.searchParams.get("end");
  if (start !== null || end !== null) {
    if (!isDate(start) || !isDate(end) || start > end) return null;
    return {
      start,
      end: lastDataDate && end > lastDataDate ? lastDataDate : end,
    };
  }
  let days = DEFAULT_SUMMARY_DAYS;
  const rawDays = url.searchParams.get("days");
  if (rawDays !== null) {
    const n = Number(rawDays);
    if (!Number.isInteger(n) || n < 1) return null;
    days = Math.min(n, MAX_SUMMARY_DAYS);
  }
  const anchor = lastDataDate || shiftDate(today, -1);
  return { start: shiftDate(anchor, -(days - 1)), end: anchor };
}

function aiLikeClause(column) {
  return EXTERNAL_AI.flatMap((s) => s.patterns)
    .map((p) => `${column} LIKE '%${p}%'`)
    .join(" OR ");
}

function sourceCase(source) {
  const cond = source.patterns.map((p) => `Src LIKE '%${p}%'`).join(" OR ");
  return `COUNT(DISTINCT CASE WHEN ${cond} THEN SessionId END) AS ${source.key}`;
}

async function computeSummary(env, range, lastDataDate, today) {
  const { start, end } = range;
  const length = start <= end ? diffDays(start, end) + 1 : 0;
  const prevEnd = shiftDate(start, -1);
  const prevStart = shiftDate(prevEnd, -(length - 1));

  // runaway-ok: 아래 두 합계는 기간 조건 + 주·구분 GROUP BY 라 결과가 주 수 × 2 행을 넘지 않는다
  const [weeklyRes, prevRes, latestRes, lastOkRes, snapshotRes] =
    await env.DB.batch([
      env.DB.prepare(
        `SELECT CAST((julianday(Day) - julianday(?)) / 7 AS INTEGER) AS W,
                Surface, SUM(Clicks) AS Clicks, SUM(Impressions) AS Impressions
           FROM GscDaily
          WHERE Day BETWEEN ? AND ?
          GROUP BY W, Surface`,
      ).bind(start, start, end),
      env.DB.prepare(
        `SELECT Surface, SUM(Clicks) AS Clicks, SUM(Impressions) AS Impressions
           FROM GscDaily
          WHERE Day BETWEEN ? AND ?
          GROUP BY Surface`,
      ).bind(prevStart, prevEnd),
      env.DB.prepare(
        `SELECT ReceivedAt, CollectedAt, Status, Reason
           FROM GscAiIngestLog ORDER BY Id DESC LIMIT 1`,
      ),
      env.DB.prepare(
        `SELECT ReceivedAt, CollectedAt
           FROM GscAiIngestLog WHERE Status = 'ok' ORDER BY Id DESC LIMIT 1`,
      ),
      env.DB.prepare(
        `SELECT PeriodStart, PeriodEnd, Dim, KeyName, Clicks, Impressions
           FROM GscAiBreakdown WHERE Kind = 'rolling'
          LIMIT ${SNAPSHOT_ROW_LIMIT}`,
      ),
    ]);

  const weeksCount = length > 0 ? Math.floor((length - 1) / 7) + 1 : 0;
  const weekly = Array.from({ length: weeksCount }, (_, w) => ({
    weekStart: shiftDate(start, w * 7),
    aiClicks: 0,
    aiImpressions: 0,
    webClicks: 0,
    webImpressions: 0,
  }));
  for (const row of weeklyRes?.results || []) {
    const week = weekly[Number(row.W)];
    if (!week) continue;
    if (row.Surface === "ai") {
      week.aiClicks += Number(row.Clicks || 0);
      week.aiImpressions += Number(row.Impressions || 0);
    } else if (row.Surface === "web") {
      week.webClicks += Number(row.Clicks || 0);
      week.webImpressions += Number(row.Impressions || 0);
    }
  }
  const sum = (field) => weekly.reduce((acc, w) => acc + w[field], 0);
  const aiClicks = sum("aiClicks");
  const aiImpressions = sum("aiImpressions");
  const webClicks = sum("webClicks");
  const webImpressions = sum("webImpressions");

  const prev = {
    ai: { clicks: 0, impressions: 0 },
    web: { clicks: 0, impressions: 0 },
    range: { start: prevStart, end: prevEnd },
  };
  for (const row of prevRes?.results || []) {
    const bucket =
      row.Surface === "ai" ? prev.ai : row.Surface === "web" ? prev.web : null;
    if (!bucket) continue;
    bucket.clicks = Number(row.Clicks || 0);
    bucket.impressions = Number(row.Impressions || 0);
  }

  const latest = latestRes?.results?.[0] || null;
  const lastOk = lastOkRes?.results?.[0] || null;
  const lastCollectedAt = lastOk
    ? lastOk.CollectedAt || lastOk.ReceivedAt || null
    : null;
  const lastCollectedMs = lastCollectedAt ? Date.parse(lastCollectedAt) : NaN;
  const collector = {
    lastCollectedAt,
    lastStatus: latest?.Status || null,
    reason: latest?.Status === "failed" ? latest.Reason || "" : "",
    staleDays: Number.isFinite(lastCollectedMs)
      ? Math.max(0, diffDays(kstDateOf(lastCollectedMs), today))
      : null,
  };

  const breakdown = await buildBreakdown(env, snapshotRes?.results || []);
  const external = await collectExternal(env, range);

  return {
    ok: true,
    range: { start, end },
    lastDataDate,
    collector,
    ai: {
      clicks: aiClicks,
      impressions: aiImpressions,
      ctr: ctr(aiClicks, aiImpressions),
    },
    web: {
      clicks: webClicks,
      impressions: webImpressions,
      ctr: ctr(webClicks, webImpressions),
    },
    prev,
    weekly,
    breakdown,
    external,
  };
}

// 같은 글의 주소 변형을 하나로 모은다. origin 을 떼고(www 유무 무시), cleanUrls 형식으로
// 맞추고(.html·끝 슬래시 제거), 커뮤니티 글은 idx 하나만 남긴다(?bmode=view&idx=N → ?idx=N)
export function canonicalPagePath(key) {
  let url;
  try {
    url = new URL(String(key), "https://day1design.co.kr");
  } catch {
    return { path: String(key), idx: "" };
  }
  let pathname = url.pathname
    .replace(/\/index(?:\.html)?$/, "/")
    .replace(/\.html$/, "");
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, "") || "/";
  if (pathname === "/pages/community-detail") {
    const idx = url.searchParams.get("idx") || "";
    if (/^\d{1,20}$/.test(idx)) {
      return { path: `/pages/community-detail?idx=${idx}`, idx };
    }
  }
  return { path: pathname + url.search, idx: "" };
}

function mergeByPath(rows) {
  const map = new Map();
  for (const row of rows) {
    const { path, idx } = canonicalPagePath(row.KeyName);
    const item = map.get(path) || { path, idx, clicks: 0, impressions: 0 };
    item.clicks += Number(row.Clicks || 0);
    item.impressions += Number(row.Impressions || 0);
    map.set(path, item);
  }
  return map;
}

function sortedKeyRows(rows) {
  return rows
    .map((row) => ({
      key: row.KeyName,
      clicks: Number(row.Clicks || 0),
      impressions: Number(row.Impressions || 0),
    }))
    .sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks);
}

async function communityTitles(env, idxList) {
  const titles = new Map();
  if (!idxList.length) return titles;
  try {
    const statements = [];
    for (let i = 0; i < idxList.length; i += COMMUNITY_TITLE_CHUNK) {
      const chunk = idxList.slice(i, i + COMMUNITY_TITLE_CHUNK);
      // runaway-ok: IN 목록이 90개 이하라 결과도 90행 이하다(Idx 는 UNIQUE)
      statements.push(
        env.DB.prepare(
          `SELECT Idx, Title FROM Community WHERE Idx IN (${chunk.map(() => "?").join(", ")})`,
        ).bind(...chunk),
      );
    }
    const results = await env.DB.batch(statements);
    for (const res of results || []) {
      for (const row of res?.results || []) {
        titles.set(String(row.Idx), String(row.Title || ""));
      }
    }
  } catch {}
  return titles;
}

async function buildBreakdown(env, rows) {
  // rolling 스냅샷은 하나만 남지만, 교체 도중 끊긴 경우를 대비해 가장 최근 기간만 쓴다
  const aiRows = rows.filter((row) => AI_DIMS.includes(row.Dim));
  let periodStart = null;
  let periodEnd = null;
  for (const row of aiRows) {
    if (
      periodEnd === null ||
      row.PeriodEnd > periodEnd ||
      (row.PeriodEnd === periodEnd && row.PeriodStart > periodStart)
    ) {
      periodStart = row.PeriodStart;
      periodEnd = row.PeriodEnd;
    }
  }
  const current = aiRows.filter(
    (row) => row.PeriodStart === periodStart && row.PeriodEnd === periodEnd,
  );

  const aiPages = mergeByPath(current.filter((row) => row.Dim === "page"));
  // 웹검색 페이지 표는 수신 때마다 통째로 바뀌므로 기간이 하루 어긋나도 그대로 맞춘다
  const webPages = mergeByPath(rows.filter((row) => row.Dim === "web_page"));
  const titles = await communityTitles(
    env,
    [...aiPages.values()].map((page) => page.idx).filter(Boolean),
  );

  const pages = [...aiPages.values()]
    .map((page) => {
      const web = webPages.get(page.path);
      return {
        path: page.path,
        title: page.idx
          ? titles.get(page.idx) || ""
          : STATIC_PAGE_TITLES[page.path] || "",
        clicks: page.clicks,
        impressions: page.impressions,
        webClicks: web ? web.clicks : 0,
        webImpressions: web ? web.impressions : 0,
      };
    })
    .sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks);

  return {
    periodStart,
    periodEnd,
    pages,
    countries: sortedKeyRows(current.filter((row) => row.Dim === "country")),
    devices: sortedKeyRows(current.filter((row) => row.Dim === "device")),
  };
}

// 구글 밖 AI 답변(ChatGPT 등)에서 들어온 방문과 접수. 자체측정 기록이라 서치콘솔과 별개다
async function collectExternal(env, range) {
  const sessions = Object.fromEntries(EXTERNAL_AI.map((s) => [s.key, 0]));
  const external = { sessions, total: 0, leads: 0 };
  if (range.start > range.end) return external;

  const sinceUtc = new Date(`${range.start}T00:00:00+09:00`).toISOString();
  const untilUtc = new Date(
    `${shiftDate(range.end, 1)}T00:00:00+09:00`,
  ).toISOString();
  const leadSource =
    "lower(COALESCE(FirstReferrer, '') || ' ' || COALESCE(UtmSource, '') || ' ' || COALESCE(Source, ''))";

  try {
    const [sessionRes, leadRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT ${EXTERNAL_AI.map(sourceCase).join(",\n       ")},
                COUNT(DISTINCT SessionId) AS total
           FROM (
             SELECT SessionId,
                    lower(COALESCE(Referrer, '') || ' ' || COALESCE(UtmSource, '')) AS Src
               FROM AnalyticsSessionDays
              WHERE DayKey BETWEEN ? AND ?
                AND Pageviews > 0
           )
          WHERE ${aiLikeClause("Src")}`,
      ).bind(range.start, range.end),
      env.DB.prepare(
        `SELECT COUNT(*) AS leads
           FROM Estimates
          WHERE SubmittedAt >= ? AND SubmittedAt < ?
            AND COALESCE(Status, '') <> ?
            AND (${aiLikeClause(leadSource)})`,
      ).bind(sinceUtc, untilUtc, "오류"),
    ]);
    const row = sessionRes?.results?.[0] || {};
    for (const source of EXTERNAL_AI) {
      sessions[source.key] = Number(row[source.key] || 0);
    }
    external.total = Number(row.total || 0);
    external.leads = Number(leadRes?.results?.[0]?.leads || 0);
  } catch {}
  return external;
}

