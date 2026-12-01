// 마케팅 효율 브리프 — 아이맥 봇이 한 번에 읽어 가는 읽기 전용 창구.
//
// 어드민 화면은 사람이 여러 카드를 눈으로 훑어 판단한다. 봇은 그걸 못 하므로
// 광고비·유입·접수를 한 응답에 모아 준다. 호출이 한 번이면 분석기 두 대에
// 같은 원본을 넣을 수 있고, 두 분석이 서로 다른 시점 데이터를 보고 엇갈리는 일이 없다.
//
// 어드민 인증(쿠키) 대신 시크릿 헤더만 받는다 — 서버-서버 호출이라 Origin 이 없다.
// 읽기 전용이고 쓰기 경로가 없으므로 이 창구로는 데이터를 바꿀 수 없다.
//
// 행은 자르지 않는다. 상위 몇 개만 넘기면 잘린 캠페인은 분석 대상에서 사라지고,
// 남은 것으로 내린 결론이 전체인 것처럼 보고된다. 자르는 순간 해석이 일반화된다.
// 전체를 넘겨도 70KB 안쪽이라 프롬프트에 충분히 들어간다. 덜어내는 것은 썸네일 URL 처럼
// 판단에 쓰이지 않는 긴 문자열뿐이다.

import { jsonOk, jsonError } from "../lib/response.js";
import { timingSafeEqual } from "../lib/auth.js";
import { briefOverview } from "./meta-ads.js";
import { briefSummary, briefFunnel } from "./analytics.js";
import { BUDGET_BANDS, budgetBandIndex, estimateBudget } from "../lib/estimate-budget.js";
import { buildNaverBrief } from "./naver-ads.js";

const MAX_DAYS = 180;
// 금액별 집계에 읽는 접수 행 상한. 7일이면 수십 건이고, 180일을 불러도 이 안에 든다.
// 넘으면 truncated 로 알린다(잘린 채 전체인 것처럼 보고하지 않게).
const BUDGET_ROW_LIMIT = 2000;
// '1억원 이상' 구간의 시작 번호. 구간이 바뀌어도 금액 경계(1억)로 찾는다.
const HIGH_BUDGET_BAND = budgetBandIndex(10000);

// KST 기준 날짜 문자열. 광고계정도 서울 시간대라 여기서 기준을 맞춰야
// "어제까지"가 어드민 화면과 같은 날을 가리킨다.
function kstDate(offsetDays = 0) {
  const now = new Date(Date.now() + 9 * 3600000 - offsetDays * 86400000);
  return now.toISOString().slice(0, 10);
}

function isDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
}

function shiftDate(ymd, deltaDays) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

// 기간 해석 — days 하나로는 "이번 달"이나 "지난달"을 말할 수 없다.
//
// 사람은 "이번 주", "지난달"처럼 달력 단위로 묻는데 days=N 은 오늘에서 거꾸로 센 구간이라
// 그 요청을 담지 못한다. 그래서 하위 라우트가 이미 쓰고 있는 range 키를 그대로 받는다.
//
// 종료일은 기본이 어제다. 오늘은 광고 집계가 미완성이라 함께 넣으면 지출과 접수가
// 같은 날을 두고 다른 진행률로 잡혀 비교가 왜곡된다. today 만 예외로 오늘을 본다.
function resolveRange(url) {
  const key = String(url.searchParams.get("range") || "").trim();
  const yesterday = kstDate(1);
  const today = kstDate(0);

  const byDays = (n) => {
    const days = Math.min(Math.max(Math.round(n) || 30, 1), MAX_DAYS);
    return {
      key: days === 7 || days === 30 ? String(days) : "custom",
      startDate: kstDate(days),
      endDate: yesterday,
      days,
    };
  };

  if (key === "today") {
    return { key: "today", startDate: today, endDate: today, days: 1 };
  }

  if (key === "cur-month") {
    const start = `${today.slice(0, 7)}-01`;
    // 매월 1일에는 이번 달에 끝난 날이 없다. 그때는 어제(지난달 말일)까지 보여 준다
    const startDate = start > yesterday ? yesterday : start;
    return {
      key: "custom",
      startDate,
      endDate: yesterday,
      days: null,
      label: "cur-month",
    };
  }

  if (key === "prev-month") {
    const firstOfThis = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
    const endDate = shiftDate(firstOfThis.toISOString().slice(0, 10), -1);
    const startDate = `${endDate.slice(0, 7)}-01`;
    return {
      key: "custom",
      startDate,
      endDate,
      days: null,
      label: "prev-month",
    };
  }

  if (key === "custom") {
    const s = url.searchParams.get("start");
    const e = url.searchParams.get("end");
    if (isDate(s) && isDate(e) && s <= e) {
      return {
        key: "custom",
        startDate: s,
        endDate: e,
        days: null,
        label: "custom",
      };
    }
    return byDays(30);
  }

  if (key === "7" || key === "30") return byDays(Number(key));

  return byDays(Number(url.searchParams.get("days") || 30));
}

async function allResults(db, statements) {
  if (typeof db.batch === "function") return db.batch(statements);
  return Promise.all(statements.map((statement) => statement.all()));
}

async function readJson(res) {
  if (!res) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

// 접수는 브리프의 결론 지표다. 광고비만으로는 효율을 말할 수 없고,
// 이 숫자가 있어야 리드 단가가 나온다.
async function collectLeads(env, period) {
  // SubmittedAt 은 UTC ISO 이고 구간은 KST 날짜다. 경계를 그대로 비교하면 하루가
  // 9시간씩 밀려 "이번 주"에 지난주 새벽 접수가 섞인다. 여기서 KST 경계를 UTC 로 옮긴다.
  const since = new Date(`${period.startDate}T00:00:00+09:00`).toISOString();
  const until = new Date(
    `${shiftDate(period.endDate, 1)}T00:00:00+09:00`,
  ).toISOString();

  const out = {
    since,
    until,
    startDate: period.startDate,
    endDate: period.endDate,
    total: 0,
    bySource: [],
    byStatus: [],
    daily: [],
    byCampaign: [],
    byBudget: null,
    error: "",
  };

  try {
    // runaway-ok: 아래 GROUP BY 4개는 출처·상태·일자·캠페인 수만큼만 행이 나오는 집계이고,
    // 기간은 resolveRange 가 MAX_DAYS(180일)로 자른다. 행을 읽는 금액별 조회만 LIMIT 를 둔다
    // 여섯 조회를 D1 batch 한 번으로 보낸다(subrequest 1회). batch 가 없는 실행 환경은 하나씩 부른다
    const [totalResult, bySource, byStatus, daily, byCampaign, budgetRows] = await allResults(
      env.DB,
      [
        env.DB.prepare(
          `SELECT COUNT(*) AS n FROM Estimates
          WHERE SubmittedAt >= ? AND SubmittedAt < ?`,
        )
          .bind(since, until),
        env.DB.prepare(
          `SELECT COALESCE(NULLIF(Source, ''), '미상') AS source, COUNT(*) AS n
           FROM Estimates
          WHERE SubmittedAt >= ? AND SubmittedAt < ?
          GROUP BY source
          ORDER BY n DESC`,
        )
          .bind(since, until),
        env.DB.prepare(
          `SELECT COALESCE(NULLIF(Status, ''), '미상') AS status, COUNT(*) AS n
           FROM Estimates
          WHERE SubmittedAt >= ? AND SubmittedAt < ?
          GROUP BY status
          ORDER BY n DESC`,
        )
          .bind(since, until),
        // 일자는 KST 로 끊는다. UTC 로 자르면 09시 이전 접수가 전날로 잡혀
        // 광고 일자별 지표와 하루씩 어긋난다.
        // Meta 입력양식 리드는 SubmittedAt 이 '2026-10-29T10:12:33+0000'(Meta created_time)
        // 형식이라 SQLite datetime() 이 NULL 을 낸다. 그대로 두면 그 리드가 일자별에서 통째로
        // 빠진다(2026-11-04 실측: 7일 30건 중 22건 day=null). 두 형식 모두 UTC 이므로 앞 19자만 읽는다.
        env.DB.prepare(
          `SELECT substr(datetime(substr(SubmittedAt, 1, 19), '+9 hours'), 1, 10) AS day, COUNT(*) AS n
           FROM Estimates
          WHERE SubmittedAt >= ? AND SubmittedAt < ?
          GROUP BY day
          ORDER BY day ASC`,
        )
          .bind(since, until),
        // 캠페인별 접수. Estimates.Campaign 에 광고 캠페인명이 그대로 들어와 있어
        // 광고비와 이름으로 붙일 수 있다. 이걸 안 주면 "어느 캠페인이 돈값을 하는가"를
        // 아무도 말할 수 없고, 보고는 총계만 읊는 평면적인 글이 된다
        env.DB.prepare(
          `SELECT COALESCE(NULLIF(Campaign, ''), '(캠페인 없음)') AS campaign,
                COALESCE(NULLIF(Platform, ''), '(미상)') AS platform,
                COUNT(*) AS n
           FROM Estimates
          WHERE SubmittedAt >= ? AND SubmittedAt < ?
          GROUP BY campaign, platform
          ORDER BY n DESC`,
        )
          .bind(since, until),
        // 접수 금액별. 예산 문구는 Detail 안에 있어 SQL 로 못 나눈다 → 행을 읽어
        // 관리자 KPI 와 같은 규칙(estimate-budget.js)으로 나눈다
        env.DB.prepare(
          `SELECT Source, Status, Detail, EstimateAmount, SpaceSize
           FROM Estimates
          WHERE SubmittedAt >= ? AND SubmittedAt < ?
          LIMIT ?`,
        )
          .bind(since, until, BUDGET_ROW_LIMIT + 1),
      ],
    );

    out.total = Number(totalResult?.results?.[0]?.n) || 0;
    out.bySource = bySource?.results || [];
    out.byStatus = byStatus?.results || [];
    out.daily = daily?.results || [];
    out.byCampaign = byCampaign?.results || [];
    out.byBudget = summarizeBudgets(budgetRows?.results || []);
  } catch (e) {
    // 한 조각이 막혀도 브리프 전체를 죽이지 않는다. 대신 무엇이 빠졌는지 남긴다
    out.error = String(e?.message || "").slice(0, 120);
  }

  return out;
}

// 접수 금액별 건수. 구간은 관리자 KPI 와 같은 BUDGET_BANDS, 고객카드에 직원이 넣은
// 금액(EstimateAmount)이 있으면 그 값이 먼저다. meta 는 Source='meta'(입력양식·랜딩)인 접수 수.
// 작성 중(이탈 팝업에서 이름·연락처만 남긴 건)은 금액 문항을 거치지 않아 '미기재'로 센다.
export function summarizeBudgets(rows = []) {
  const truncated = rows.length > BUDGET_ROW_LIMIT;
  const list = truncated ? rows.slice(0, BUDGET_ROW_LIMIT) : rows;
  // high: 1억원 이상 구간. 보고서가 구간 키를 외우지 않고 이 값으로 강조한다.
  const bands = BUDGET_BANDS.map((b, i) => ({ key: b.key, label: b.label, n: 0, meta: 0, high: i >= HIGH_BUDGET_BAND }));
  const missing = { key: "none", label: "미기재·분류 불가", n: 0, meta: 0 };
  let high = 0;
  for (const row of list) {
    const isMeta = String(row?.Source || "").toLowerCase() === "meta";
    const { band } = estimateBudget(row);
    const slot = band >= 0 ? bands[band] : missing;
    slot.n += 1;
    if (isMeta) slot.meta += 1;
    if (band >= HIGH_BUDGET_BAND) high += 1; // 1억~1억5천, 1억5천~2억, 2억 이상
  }
  const total = list.length;
  const classified = total - missing.n;
  return {
    total,
    truncated,
    bands: [...bands, missing],
    highBudget: { label: "1억원 이상", n: high, shareOfClassified: classified > 0 ? Number((high / classified).toFixed(3)) : null },
  };
}

// overview 의 각 조각은 하위 핸들러의 Response 를 그대로 담은 것이라 {ok, range, <본체>}
// 로 한 겹 싸여 있다. 그 껍질을 안 벗기면 summary.spend 가 undefined 가 되어
// 광고비 0원짜리 브리프가 나간다(실제로 그렇게 나갔다).
function unwrap(node, key) {
  if (!node) return null;
  if (Array.isArray(node)) return node;
  if (key && node[key] !== undefined) return node[key];
  if (Array.isArray(node.rows)) return node.rows;
  if (Array.isArray(node.results)) return node.results;
  return node;
}

// 분석에 쓸 수 없는 열만 덜어낸다. 행은 자르지 않는다.
//
// 예전에는 캠페인·광고를 지출 상위 10개로 잘라서 넘겼다. 그러면 잘린 캠페인은 분석
// 대상에서 아예 사라지고, 남은 것만으로 내린 결론이 전체인 것처럼 보고된다. 즉 자르는
// 순간 해석이 일반화된다. 전체를 넘겨도 69KB 라 프롬프트에 충분히 들어간다.
//
// 대신 썸네일 URL 처럼 판단에 쓰이지 않으면서 긴 문자열은 덜어낸다.
const HEAVY_FIELDS = ["ThumbnailUrl", "thumbnailUrl", "thumbUrl", "imageUrl"];
function stripHeavy(rows) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((r) => {
    if (!r || typeof r !== "object") return r;
    const out = {};
    for (const [k, v] of Object.entries(r)) {
      if (HEAVY_FIELDS.includes(k)) continue;
      out[k] = v;
    }
    return out;
  });
}

function condenseAds(overview) {
  if (!overview || overview.ok === false) {
    return { available: false, reason: "광고 데이터를 읽지 못했습니다" };
  }
  const b = overview.breakdown || {};
  return {
    available: true,
    range: overview.range || null,
    summary: unwrap(overview.summary, "summary"),
    lastSyncedAt: overview.summary?.lastSyncedAt || "",
    campaigns: unwrap(overview.campaigns, "campaigns"),
    ads: stripHeavy(unwrap(overview.ads, "ads")),
    efficiency: overview.efficiency || null,
    // 일자별 지표. 이게 없으면 "언제부터 꺾였나"를 아무도 말할 수 없다
    daily: overview.efficiency?.daily || [],
    breakdown: {
      platform: unwrap(b.platform),
      position: unwrap(b.position),
      device: unwrap(b.device),
      ageGender: unwrap(b.age_gender),
      region: unwrap(b.region),
    },
    dow: unwrap(overview.dow, "rows"),
    // 168칸(요일 x 시간)이라 커 보이지만, 언제 사람이 반응하는지는 여기서만 나온다
    hourHeatmap: unwrap(overview.hourHeatmap, "cells"),
    syncedAt: overview.cachedAt || "",
  };
}

function condenseTraffic(summary) {
  if (!summary || summary.ok === false) {
    return { available: false, reason: "유입 데이터를 읽지 못했습니다" };
  }
  return {
    available: true,
    summary: summary.summary || null,
    // 유입 출처도 자르지 않는다. 꼬리에 있는 소수 경로가 접수로는 앞설 수 있다
    sources: Array.isArray(summary.sources) ? summary.sources : [],
    trend: Array.isArray(summary.trend) ? summary.trend : [],
    freshness: summary.freshness || null,
  };
}

// 지출과 접수를 한 줄로 묶는다. 두 숫자를 따로 주면 분석기마다 다르게 계산해
// 같은 기간을 두고 리드 단가가 엇갈린다.
function deriveEfficiency(ads, leads) {
  const spend = Number(ads?.summary?.spend) || 0;
  const total = Number(leads?.total) || 0;
  const clicks = Number(ads?.summary?.clicks) || 0;
  return {
    spend,
    leads: total,
    costPerLead: total > 0 ? Math.round(spend / total) : null,
    clickToLeadRate:
      clicks > 0 ? Number(((total / clicks) * 100).toFixed(2)) : null,
    note:
      "costPerLead 는 전체 접수 기준이라 Meta 외 유입도 분모에 들어간다. " +
      "광고만의 단가는 leads.bySource 에서 Meta 계열만 골라 다시 계산해야 한다.",
  };
}


// ── 실행 이력 영속화 ────────────────────────────────────
//
// 큰 것은 R2, 색인은 D1. 접수 안전망이 쓰는 방식과 같다.
// 스냅샷(그때 본 원본)과 보고(그때 낸 답)를 원문으로 남겨야 나중에 "무슨 근거로
// 그렇게 말했나" 를 되짚을 수 있다. 광고 데이터는 계속 갱신되므로 같은 기간을 다시
// 조회해도 그때 본 값이 아니다.

function runId() {
  return (
    Date.now().toString(36) +
    Math.random().toString(36).slice(2, 8)
  );
}

function r2Prefix(at) {
  const y = at.getUTCFullYear();
  const m = String(at.getUTCMonth() + 1).padStart(2, "0");
  const d = String(at.getUTCDate()).padStart(2, "0");
  return `briefs/${y}/${m}/${d}`;
}

async function saveRun(request, env, ctx) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "invalid json");
  }

  const at = new Date();
  const id = runId();
  const ts = at.toISOString().replace(/[:.]/g, "-");
  const prefix = r2Prefix(at);
  const snapshotKey = `${prefix}/${ts}-${id}.json`;
  const reportKey = body.report ? `${prefix}/${ts}-${id}-report.md` : "";
  const imageKey = body.imageKey && body.imageBase64
    ? String(body.imageKey).slice(0, 240)
    : "";
  const artifactBucket = body.reportKind === "daily" ? env.CRM_CACHE : env.IMAGES;
  if (!artifactBucket) return jsonError(503, "report storage unavailable");
  if (imageKey && !/^briefs\/[A-Za-z0-9/_-]+\.png$/.test(imageKey)) {
    return jsonError(400, "invalid image key");
  }

  // R2 쓰기가 늦어도 응답을 붙잡지 않는다. 이력이 늦게 쌓이는 것보다
  // 분석이 늦게 끝나는 쪽이 사람에게 더 나쁘다
  const writes = [];
  if (body.snapshot) {
    writes.push(
      artifactBucket.put(snapshotKey, JSON.stringify(body.snapshot), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      }),
    );
  }
  if (body.report) {
    writes.push(
      artifactBucket.put(reportKey, String(body.report), {
        httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      }),
    );
  }
  if (imageKey) {
    const encoded = String(body.imageBase64);
    if (encoded.length > 7 * 1024 * 1024) return jsonError(413, "image too large");
    let imageBytes;
    try {
      const raw = atob(encoded);
      if (raw.length > 5 * 1024 * 1024) return jsonError(413, "image too large");
      imageBytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
    } catch {
      return jsonError(400, "invalid image data");
    }
    writes.push(
      artifactBucket.put(imageKey, imageBytes, {
        httpMetadata: { contentType: String(body.imageContentType || "image/png") },
      }),
    );
  }
  const task = Promise.all(writes).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(task);
  else await task;

  const now = at.toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO BriefRuns
        (id, RequestedAt, Question, PeriodLabel, ReportKind, StartDate, EndDate,
         Spend, Leads, MetaLeads, MetaCostPerLead, HookRateAvg, Bottleneck,
         Verdict, SnapshotKey, ReportKey, ImageKey, DurationSec, Stages, Status, CreatedAt)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
      .bind(
        id,
        now,
        String(body.question || "").slice(0, 500),
        String(body.periodLabel || "").slice(0, 80),
        String(body.reportKind || "").slice(0, 30),
        String(body.startDate || ""),
        String(body.endDate || ""),
        Number(body.spend) || 0,
        Number(body.leads) || 0,
        Number(body.metaLeads) || 0,
        Number(body.metaCostPerLead) || 0,
        Number(body.hookRateAvg) || 0,
        String(body.bottleneck || "").slice(0, 200),
        String(body.verdict || "").slice(0, 500),
        body.snapshot ? snapshotKey : "",
        reportKey,
        imageKey,
        Number(body.durationSec) || 0,
        String(body.stages || "").slice(0, 120),
        String(body.status || "success").slice(0, 20),
        now,
      )
      .run();
  } catch (e) {
    return jsonError(500, "run save failed");
  }

  return jsonOk({ ok: true, id, snapshotKey, reportKey, imageKey, reportKind: String(body.reportKind || "") });
}

// 목록은 최신순 페이지네이션. 본문(R2)은 따로 받아 간다 — 목록에 원문을 실으면
// 한 번 부를 때마다 수백 KB가 오간다
async function listRuns(request, env) {
  const url = new URL(request.url);
  const limit = Math.min(
    100,
    Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10) || 20),
  );
  const offset = Math.min(
    10000,
    Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0),
  );

  try {
    const [rows, countRow] = await Promise.all([
      env.DB.prepare(
        `SELECT id, RequestedAt, Question, PeriodLabel, StartDate, EndDate,
                Spend, Leads, MetaLeads, MetaCostPerLead, HookRateAvg,
                Bottleneck, Verdict, SnapshotKey, ReportKey, ImageKey, ReportKind, DurationSec,
                Stages, Status
           FROM BriefRuns
          ORDER BY RequestedAt DESC
          LIMIT ? OFFSET ?`,
      )
        .bind(limit, offset)
        .all(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM BriefRuns`).first(),
    ]);
    const total = Number(countRow?.n || 0);
    const results = rows?.results || [];
    return jsonOk({
      ok: true,
      runs: results,
      page: {
        limit,
        offset,
        total,
        hasMore: offset + results.length < total,
      },
    });
  } catch (e) {
    return jsonError(500, "run list failed");
  }
}

// 저장해 둔 원문을 되돌려 준다. 스냅샷은 크므로 기본은 보고만 준다
async function readRun(request, env, id) {
  const url = new URL(request.url);
    const wantParam = url.searchParams.get("part");
    const want = wantParam === "snapshot" ? "snapshot" : wantParam === "image" ? "image" : "report";
  try {
    const row = await env.DB.prepare(
      `SELECT SnapshotKey, ReportKey, ImageKey, ReportKind FROM BriefRuns WHERE id = ?`,
    )
      .bind(id)
      .first();
    if (!row) return jsonError(404, "not found");
    const key = want === "snapshot" ? row.SnapshotKey : want === "image" ? row.ImageKey : row.ReportKey;
    if (!key) return jsonError(404, "no stored part");
    const artifactBucket = row.ReportKind === "daily" ? env.CRM_CACHE : env.IMAGES;
    if (!artifactBucket) return jsonError(503, "report storage unavailable");
    const obj = await artifactBucket.get(key);
    if (!obj) return jsonError(404, "object missing");
    return new Response(obj.body, {
      headers: {
        "content-type": want === "snapshot"
          ? "application/json; charset=utf-8"
          : want === "image" ? "image/png" : "text/markdown; charset=utf-8",
        "cache-control": "private, max-age=300",
      },
    });
  } catch (e) {
    return jsonError(500, "run read failed");
  }
}

export async function handleBrief(request, env, ctx, services) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/brief/, "") || "/";

  // 시크릿이 없으면 열어 두지 않고 막는다. 조건부 인증은 사고의 지름길이다
  if (!env.BRIEF_SECRET) {
    return jsonError(500, "brief not configured");
  }
  const given = request.headers.get("x-brief-secret") || "";
  if (!timingSafeEqual(given, env.BRIEF_SECRET)) {
    return jsonError(401, "Unauthorized");
  }

  if (path === "/runs" && request.method === "POST") {
    return saveRun(request, env, ctx);
  }
  if (path === "/runs" && request.method === "GET") {
    return listRuns(request, env);
  }
  if (path.startsWith("/runs/") && request.method === "GET") {
    return readRun(request, env, path.slice("/runs/".length));
  }

  if (path !== "/marketing" || request.method !== "GET") {
    return jsonError(404, "Not Found");
  }

  const period = resolveRange(url);
  const full = url.searchParams.get("full") === "1";
  // naver=1: 아이맥 아침 보고 3장(Naver 광고, 원화)용 블록을 붙인다. 기준일은 구간 끝날(어제).
  // 이 블록이 실패해도 브리프는 그대로 200 으로 나가고 naver 만 빠진다(봇은 두 장만 보낸다)
  const wantNaver = url.searchParams.get("naver") === "1";

  // 하위 두 라우트는 같은 range 규칙을 쓴다 — "today"·"7"·"30" 은 기본 구간이고 그 밖은
  // custom 이다. 7·30 을 그대로 넘기는 이유는 어드민이 쓰는 캐시 키와 겹쳐 응답이 즉시
  // 나오기 때문이다. 여기서 임의 문자열을 만들면(예: "30d") 양쪽 모두 조용히 기본값으로 돌아간다.
  const rangeQuery =
    period.key === "custom"
      ? `range=custom&start=${period.startDate}&end=${period.endDate}`
      : `range=${period.key}`;

  const origin = url.origin;
  const sub = (p) => new Request(`${origin}${p}`, { headers: request.headers });
  const adsReq = sub(`/api/meta-ads/overview?${rangeQuery}`);
  const trafficReq = sub(`/api/analytics/summary?${rangeQuery}`);
  const funnelReq = sub(`/api/analytics/funnel?${rangeQuery}`);

  const [adsRaw, trafficRaw, funnelRaw, leads, naver] = await Promise.all([
    briefOverview(adsReq, env, ctx)
      .then(readJson)
      .catch(() => null),
    briefSummary(trafficReq, env, services, ctx)
      .then(readJson)
      .catch(() => null),
    briefFunnel(funnelReq, env)
      .then(readJson)
      .catch(() => null),
    collectLeads(env, period),
    wantNaver
      ? buildNaverBrief(env, period.endDate, { ctx }).catch((e) => {
          console.error("[brief/naver]", String(e?.message || e).slice(0, 200));
          return null;
        })
      : null,
  ]);

  // 효율 계산은 언제나 껍질을 벗긴 쪽에서 한다. full=1 원본으로 계산하면
  // spend 를 못 찾아 광고비 0원으로 떨어진다
  const condensed = condenseAds(adsRaw);
  const ads = full ? { available: true, ...adsRaw } : condensed;
  const traffic = full
    ? { available: true, ...trafficRaw }
    : condenseTraffic(trafficRaw);

  return jsonOk({
    ok: true,
    generatedAt: new Date().toISOString(),
    range: {
      startDate: period.startDate,
      endDate: period.endDate,
      days: period.days,
      requested:
        url.searchParams.get("range") || url.searchParams.get("days") || "30",
    },
    efficiency: deriveEfficiency(condensed, leads),
    ads,
    traffic,
    funnel: funnelRaw || { available: false },
    leads,
    ...(naver ? { naver } : {}),
  });
}
