// 구글 서치콘솔 생성형 AI 보고서(AI 개요·AI 모드) 수신과 관리자 요약.
//
// 서치콘솔 API 는 AI 노출·클릭을 주지 않는다(2026-12-04 공식 discovery 확인). 그래서 데이원
// 맥미니1 수집기가 서치콘솔 화면 표를 날짜별로 읽어 보낸다. 수집기는 먼저 GET /api/gsc-ai/state
// 로 마지막 저장일(lastDay)을 받고, 그 뒤 날짜와 서치콘솔이 나중에 고치는 최근 며칠(revisitDays)만
// POST /api/gsc-ai/ingest 에 kind "daily" 로 보낸다. 워커는 같은 요청 안에서 받은 날짜 범위의
// 구글 웹검색 전체를 서치콘솔 API 로 받아 AI 비중의 분모로 저장한다.
// 관리자 화면은 GET /api/analytics/gsc-ai 로 선택 기간의 합계를 읽는다.
//
// 쓰기는 값이 바뀐 행만 한다. 같은 요청을 다시 보내면 수신 기록 1행 말고는 아무것도 쓰지 않는다.
// 날짜·표마다 행을 JSON 하나로 묶어 json_each 로 넣으므로 D1 호출 수가 행 수에 비례해 늘지 않고,
// 그 문장들도 batch 로 묶어 Free 플랜 subrequest 50 한도 안에서 끝난다.

import { jsonError, jsonOk } from "../lib/response.js";
import { timingSafeEqual, verifyAdmin } from "../lib/auth.js";
import { clientIP, escapeHtml, validateContentType } from "../lib/security.js";
import { notifyInfra } from "../lib/telegram.js";
import { googleAccessToken, gscRefreshToken, hasOauth } from "./analytics.js";

const INGEST_PATH = "/api/gsc-ai/ingest";
const STATE_PATH = "/api/gsc-ai/state";
const KIND = "daily";
// 서치콘솔은 최근 2~3일 값을 나중에 고친다. 수집기는 lastDay 앞 7일부터 다시 보낸다(넉넉히 덮음)
const REVISIT_DAYS = 7; // 서치콘솔이 나중에 고치는 최근 값을 넉넉히 덮는다(사용자 지시 2026-12-04 「안정적으로 7일이내로 하자」)
const MAX_BODY_BYTES = 2_000_000;
const MAX_KEY_LENGTH = 500;
const MAX_REASON_LENGTH = 200;
const MAX_WEB_KEY_LENGTH = 2000;
const LIMITS = { days: 100, rows: 1000 };
// 수신 필드 → 저장 Dim
const AI_TABLES = [
  ["pages", "page"],
  ["countries", "country"],
  ["devices", "device"],
];
const BATCH_SIZE = 100;
const DEFAULT_SITE_URL = "https://day1design.co.kr/";
const GSC_FETCH_TIMEOUT_MS = 10000;
const WEB_PAGE_ROW_LIMIT = 25000;
const DEFAULT_SUMMARY_DAYS = 30;
const MAX_SUMMARY_DAYS = 500;
const SUMMARY_CACHE_TTL_SECONDS = 86400;
// 요약 표 행 수 상한. web_page 는 AI 인용 페이지에 웹검색 노출을 붙이는 용도라 노출 순 상위만 읽는다
const BREAKDOWN_LIMITS = {
  page: 1000,
  country: 300,
  device: 20,
  web_page: 3000,
};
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

// batch 로 나눠 실행하고 실제로 바뀐 행 수를 더해 돌려준다
async function runBatches(env, statements) {
  let changed = 0;
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    const results = await env.DB.batch(statements.slice(i, i + BATCH_SIZE));
    for (const result of results || []) {
      changed += Number(result?.meta?.changes || 0);
    }
  }
  return changed;
}

function waitOrRun(ctx, promise) {
  const guarded = Promise.resolve(promise).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(guarded);
  else return guarded;
}

// ── 수집기 경로(/api/gsc-ai/*) ──────────────────────────────

export async function handleGscAiCollector(request, env, ctx) {
  const path = new URL(request.url).pathname.replace(/\/+$/, "");
  if (path === STATE_PATH) return handleState(request, env);
  if (path === INGEST_PATH) return handleIngest(request, env, ctx);
  return jsonError(404, "Not Found");
}

// 시크릿이 없으면 열어 두지 않고 막는다. 조건부 인증은 사고의 지름길이다
function denyCollector(request, env) {
  if (!env.GSC_AI_INGEST_SECRET) return jsonError(500, "Not configured");
  const given = request.headers.get("x-gsc-ai-secret") || "";
  if (!timingSafeEqual(given, String(env.GSC_AI_INGEST_SECRET))) {
    return jsonError(401, "Unauthorized");
  }
  return null;
}

// 마지막 저장일 = daily 수신이 AI 수치를 저장한 마지막 날. daily 는 받은 날을 모두 GscDaily 'ai' 에도
// 쓰므로 평소에는 그 MAX(Day) 와 같다. GscDaily 를 직접 보지 않는 이유는 0110 의 rolling 수신이 남긴
// 행에 날짜별 표가 없어서다. 그 행을 세면 수집기가 처음 몰아 받기를 나눠 보낼 때 첫 묶음 뒤
// lastDay 가 rolling 의 마지막 날로 건너뛰어 중간 날짜의 표가 비게 된다.
// daily 저장 기록이 없으면 null 이고, 수집기는 처음부터 다시 받는다.
// runaway-ok: MAX 라 결과는 1행이고 (Status, Id) 인덱스로 성공 기록만 읽는다(하루 1행)
const STATE_SQL = `SELECT MAX(PeriodEnd) AS LastDay
    FROM GscAiIngestLog
   WHERE Status = 'ok' AND Kind = 'daily' AND PeriodEnd <> ''`;

async function handleState(request, env) {
  if (request.method !== "GET") return jsonError(405, "Method Not Allowed");
  const denied = denyCollector(request, env);
  if (denied) return denied;
  const row = await env.DB.prepare(STATE_SQL).first();
  return jsonOk({ lastDay: row?.LastDay || null, revisitDays: REVISIT_DAYS });
}

async function handleIngest(request, env, ctx) {
  if (request.method !== "POST") return jsonError(405, "Method Not Allowed");
  const denied = denyCollector(request, env);
  if (denied) return denied;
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

  const period = {
    periodStart: input.days[0]?.date || "",
    periodEnd: input.days.at(-1)?.date || "",
  };

  let aiChanged;
  try {
    aiChanged = await runBatches(
      env,
      buildAiStatements(env, input.days, receivedAt),
    );
  } catch (e) {
    await writeLog(env, {
      ...input,
      ...period,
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
  // 성공으로 두고 이유만 기록한다(같은 날짜는 다음 수집의 다시 받는 구간에 다시 들어온다)
  let webChanged = 0;
  let webReason = "";
  if (input.days.length) {
    try {
      const web = await collectWebSearch(
        env,
        period.periodStart,
        period.periodEnd,
      );
      if (web.status === "ok") {
        webChanged = await runBatches(
          env,
          buildWebStatements(env, web, receivedAt),
        );
        if (web.truncated) webReason = "web_page_truncated";
      } else {
        webReason = `web_${web.status}`;
      }
    } catch (e) {
      webReason = `web_failed:${safeCode(e)}`;
    }
  }

  // Rows = 이번 요청이 실제로 바꾼 행 수(AI + 웹검색). 같은 요청을 다시 보내면 0 이다
  const changed = aiChanged + webChanged;
  await writeLog(env, {
    ...input,
    ...period,
    receivedAt,
    status: "ok",
    reason: webReason,
    rows: changed,
  });
  return jsonOk({ days: input.days.length, changed });
}

async function recordCollectorFailure(env, ctx, input, receivedAt) {
  const logged = await writeLog(env, {
    ...input,
    receivedAt,
    status: "failed",
  });
  await waitOrRun(
    ctx,
    notifyInfra(
      env,
      `<b>[day1design/gsc-ai]</b> ⚠️ 서치콘솔 AI 수집 실패\n` +
        `이유: ${escapeHtml(input.reason)}\n` +
        `종류: ${input.kind || "-"}\n` +
        `수집 시각: ${input.collectedAt || "-"}\n` +
        `수신 시각: ${receivedAt}` +
        (logged ? "" : "\n수신 기록 저장도 실패했습니다"),
    ),
  );
  if (!logged) return jsonError(500, "Save failed");
  return jsonOk({ days: 0, changed: 0 });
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

// 표 하나를 [key, clicks, impressions] 배열로 바꾼다. 빈 배열은 그날 그 표에 행이 없다는 뜻이라
// 받되(노출 0인 날), 표 자체가 빠지면 저장된 행을 지울지 판단할 수 없으므로 받지 않는다.
// 같은 key 가 두 번 오면 재전송 때 두 값이 번갈아 써지므로 받지 않는다
function parseRows(value, name) {
  if (!Array.isArray(value) || value.length > LIMITS.rows) return bad(name);
  const rows = [];
  const keys = new Set();
  for (let i = 0; i < value.length; i += 1) {
    const row = value[i];
    if (!isPlainObject(row)) return bad(`${name}[${i}]`);
    const key = typeof row.key === "string" ? row.key.trim() : "";
    if (!key || key.length > MAX_KEY_LENGTH) return bad(`${name}[${i}].key`);
    if (keys.has(key)) return bad(`${name}[${i}].duplicate`);
    keys.add(key);
    if (!isCount(row.clicks) || !isCount(row.impressions)) {
      return bad(`${name}[${i}].counts`);
    }
    rows.push([key, row.clicks, row.impressions]);
  }
  return { ok: true, rows };
}

export function parseIngest(body) {
  if (!isPlainObject(body)) return bad("body");
  const { status } = body;
  if (status !== "ok" && status !== "failed") return bad("status");

  const out = {
    status,
    kind: "",
    collectedAt: parseCollectedAt(body.collectedAt),
    reason: "",
    days: [],
  };

  // 실패 보고는 화면을 읽지 못한 상태라 이유만 있으면 된다
  if (status === "failed") {
    out.reason = cleanReason(body.reason) || "unknown";
    if (body.kind === KIND) out.kind = KIND;
    return { ok: true, value: out };
  }

  if (body.kind !== KIND) return bad("kind");
  out.kind = KIND;
  if (!out.collectedAt) return bad("collectedAt");
  if (!Array.isArray(body.days) || body.days.length > LIMITS.days) {
    return bad("days");
  }

  const seen = new Set();
  for (let i = 0; i < body.days.length; i += 1) {
    const day = body.days[i];
    const at = `days[${i}]`;
    if (!isPlainObject(day) || !isDate(day.date)) return bad(`${at}.date`);
    if (seen.has(day.date)) return bad(`${at}.duplicate`);
    seen.add(day.date);
    if (!isCount(day.clicks) || !isCount(day.impressions)) {
      return bad(`${at}.counts`);
    }
    const parsedDay = {
      date: day.date,
      clicks: day.clicks,
      impressions: day.impressions,
    };
    for (const [field] of AI_TABLES) {
      const rows = parseRows(day[field], `${at}.${field}`);
      if (!rows.ok) return rows;
      parsedDay[field] = rows.rows;
    }
    out.days.push(parsedDay);
  }
  out.days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { ok: true, value: out };
}

// 일별 합계. 날짜 여러 개를 JSON 하나로 받아 값이 바뀐 날만 쓴다.
// INSERT ... SELECT 뒤의 ON CONFLICT 는 WHERE 가 있어야 조인 구문과 헷갈리지 않는다(SQLite 규칙)
const DAILY_UPSERT_SQL = `INSERT INTO GscDaily (Day, Surface, Clicks, Impressions, UpdatedAt)
  SELECT json_extract(value, '$[0]'), ?, json_extract(value, '$[1]'),
         json_extract(value, '$[2]'), ?
    FROM json_each(?) WHERE true
  ON CONFLICT(Day, Surface) DO UPDATE SET
    Clicks = excluded.Clicks,
    Impressions = excluded.Impressions,
    UpdatedAt = excluded.UpdatedAt
  WHERE GscDaily.Clicks IS NOT excluded.Clicks
     OR GscDaily.Impressions IS NOT excluded.Impressions`;

// 날짜 하나·표 하나의 행. 값이 바뀐 행만 쓴다
const DAY_ROWS_UPSERT_SQL = `INSERT INTO GscAiDayBreakdown
    (Day, Dim, KeyName, Clicks, Impressions, UpdatedAt)
  SELECT ?, ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'),
         json_extract(value, '$[2]'), ?
    FROM json_each(?) WHERE true
  ON CONFLICT(Day, Dim, KeyName) DO UPDATE SET
    Clicks = excluded.Clicks,
    Impressions = excluded.Impressions,
    UpdatedAt = excluded.UpdatedAt
  WHERE GscAiDayBreakdown.Clicks IS NOT excluded.Clicks
     OR GscAiDayBreakdown.Impressions IS NOT excluded.Impressions`;

// 이번에 오지 않은 key 는 그날 그 표에서 지운다. 지울 것이 없으면 0행이다
const DAY_ROWS_DELETE_SQL = `DELETE FROM GscAiDayBreakdown
  WHERE Day = ? AND Dim = ?
    AND KeyName NOT IN (SELECT value FROM json_each(?))`;

function dailyStatement(env, surface, rows, now) {
  return env.DB.prepare(DAILY_UPSERT_SQL).bind(
    surface,
    now,
    JSON.stringify(rows),
  );
}

function dayRowsStatements(env, day, dim, rows, now, { keepMissing } = {}) {
  const statements = [];
  if (!keepMissing) {
    statements.push(
      env.DB.prepare(DAY_ROWS_DELETE_SQL).bind(
        day,
        dim,
        JSON.stringify(rows.map((row) => row[0])),
      ),
    );
  }
  if (rows.length) {
    statements.push(
      env.DB.prepare(DAY_ROWS_UPSERT_SQL).bind(
        day,
        dim,
        now,
        JSON.stringify(rows),
      ),
    );
  }
  return statements;
}

export function buildAiStatements(env, days, now) {
  if (!days.length) return [];
  const statements = [
    dailyStatement(
      env,
      "ai",
      days.map((day) => [day.date, day.clicks, day.impressions]),
      now,
    ),
  ];
  for (const day of days) {
    for (const [field, dim] of AI_TABLES) {
      statements.push(
        ...dayRowsStatements(env, day.date, dim, day[field], now),
      );
    }
  }
  return statements;
}

function buildWebStatements(env, web, now) {
  if (!web.daily.length) return [];
  const statements = [dailyStatement(env, "web", web.daily, now)];
  for (const [date] of web.daily) {
    const rows = [...(web.pagesByDay.get(date)?.values() || [])];
    statements.push(
      ...dayRowsStatements(env, date, "web_page", rows, now, {
        keepMissing: web.truncated,
      }),
    );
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

function gscCounts(row) {
  return [
    Math.max(0, Math.round(Number(row?.clicks) || 0)),
    Math.max(0, Math.round(Number(row?.impressions) || 0)),
  ];
}

// 받은 날짜 범위의 구글 웹검색 전체를 일별·날짜×페이지별로 받는다.
// 외부 호출은 토큰 1 + 조회 2 로 끝난다. 날짜별 행 삭제는 서치콘솔이 그날 값을 준 날에만 하고,
// 페이지 조회가 행 상한에 닿아 잘렸을 수 있으면 지우지 않고 넣기만 한다
async function collectWebSearch(env, startDate, endDate) {
  const refreshToken = gscRefreshToken(env);
  if (!hasOauth(env, refreshToken)) return { status: "not_configured" };
  const siteUrl = String(env.GSC_SITE_URL || DEFAULT_SITE_URL).trim();
  const token = await googleAccessToken(env, refreshToken);
  const base = { startDate, endDate, type: "web", dataState: "all" };
  const [dailyRows, pageRows] = await Promise.all([
    queryGsc(token, siteUrl, { ...base, dimensions: ["date"], rowLimit: 1000 }),
    queryGsc(token, siteUrl, {
      ...base,
      dimensions: ["date", "page"],
      rowLimit: WEB_PAGE_ROW_LIMIT,
    }),
  ]);

  const daily = [];
  for (const row of dailyRows) {
    const date = row?.keys?.[0];
    if (isDate(date)) daily.push([date, ...gscCounts(row)]);
  }
  const dates = new Set(daily.map(([date]) => date));
  const pagesByDay = new Map();
  for (const row of pageRows) {
    const date = row?.keys?.[0];
    const key = String(row?.keys?.[1] || "");
    if (!dates.has(date) || !key || key.length > MAX_WEB_KEY_LENGTH) continue;
    if (!pagesByDay.has(date)) pagesByDay.set(date, new Map());
    pagesByDay.get(date).set(key, [key, ...gscCounts(row)]);
  }
  return {
    status: "ok",
    daily,
    pagesByDay,
    truncated: pageRows.length >= WEB_PAGE_ROW_LIMIT,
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
  // 다음 수신 전까지 같은 기간은 다시 계산하지 않는다. 날짜를 넣는 이유는 staleDays 때문이다.
  // v2 = 표를 선택 기간 합계로 바꾼 판(0111). 배포 직후 v1 의 3개월 표가 남지 않게 한다
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(
    `https://gsc-ai-summary.internal/v2?v=${version}&today=${today}&start=${range.start}&end=${range.end}`,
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

// 표 하나의 선택 기간 합계. (Dim, Day) 인덱스로 기간만 읽고 노출 순 상위만 돌려준다
const BREAKDOWN_SUM_SQL = `SELECT KeyName, SUM(Clicks) AS Clicks, SUM(Impressions) AS Impressions
    FROM GscAiDayBreakdown
   WHERE Dim = ? AND Day BETWEEN ? AND ?
   GROUP BY KeyName
   ORDER BY Impressions DESC, Clicks DESC
   LIMIT ?`;

async function computeSummary(env, range, lastDataDate, today) {
  const { start, end } = range;
  const length = start <= end ? diffDays(start, end) + 1 : 0;
  const prevEnd = shiftDate(start, -1);
  const prevStart = shiftDate(prevEnd, -(length - 1));
  const dims = Object.keys(BREAKDOWN_LIMITS);

  // runaway-ok: 아래 두 합계는 기간 조건 + 주·구분 GROUP BY 라 결과가 주 수 × 2 행을 넘지 않는다
  const [weeklyRes, prevRes, latestRes, lastOkRes, ...dimRes] =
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
      ...dims.map((dim) =>
        env.DB.prepare(BREAKDOWN_SUM_SQL).bind(
          dim,
          start,
          end,
          BREAKDOWN_LIMITS[dim],
        ),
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

  const rowsByDim = Object.fromEntries(
    dims.map((dim, i) => [dim, dimRes[i]?.results || []]),
  );
  const breakdown = await buildBreakdown(env, rowsByDim, range);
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

// 표는 모두 선택 기간의 날짜별 행을 합친 값이다. 기간 시작이 마지막 집계일보다 뒤라
// 기간이 비어 있으면 periodStart·periodEnd 를 null 로 둔다
async function buildBreakdown(env, rowsByDim, range) {
  const aiPages = mergeByPath(rowsByDim.page);
  const webPages = mergeByPath(rowsByDim.web_page);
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

  const hasPeriod = range.start <= range.end;
  return {
    periodStart: hasPeriod ? range.start : null,
    periodEnd: hasPeriod ? range.end : null,
    pages,
    countries: sortedKeyRows(rowsByDim.country),
    devices: sortedKeyRows(rowsByDim.device),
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
