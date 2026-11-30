// 관리자 「네이버 광고」 화면 요약 (2026-11-30)
//
//   GET /api/naver-ads/summary?from=YYYY-MM-DD&to=YYYY-MM-DD   (KST 날짜, 관리자 인증)
//     기본값: 어제까지 최근 7일. 기간은 최대 400일.
//
// 검색광고(NaverSaDaily, worker cron 수집)와 GFA(NaverGfaDaily, 데이원 맥1 수집)를 날짜별로 합치고,
// GFA 링크(utm_source naver-gfa)로 들어온 방문·신청서 진행·접수를 홈페이지 자체 측정에서 센다.
// 쿼리 12개를 D1 batch 한 번으로 보내고(subrequest 1회), 결과 JSON 은 기간별로 10분 캐시한다.
import { verifyAdmin } from "../lib/auth.js";
import { edgeCacheGet, edgeCachePut } from "../lib/edge-cache.js";
import { kstRangeToUtc } from "../lib/analytics-rollups.js";
import { json, jsonError } from "../lib/response.js";

const DAY_MS = 86400000;
const KST_MS = 9 * 3600000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_RANGE_DAYS = 400;
export const DEFAULT_DAYS = 7;
export const CACHE_TTL_SECONDS = 600;
const CACHE_VERSION = "v1";
const TENANT = "day1design";
const GFA_UTM_SOURCE = "naver-gfa"; // 소재 링크의 utm_source (AnalyticsPageViews 원문)
const GFA_SOURCE = "naver_gfa"; // 정규화된 출처 키 (pixel_events.source · Estimates.Source/FirstSource)

// GFA 소재별 링크 꼬리표(utm_content, 2026-11-30~). 방문은 pixel_events.adset, 접수는 Estimates.MetaAdset 에 남는다.
// 소재 이름 끝부분으로 꼬리표를 찾는다. 새 소재를 붙이면 여기에 한 줄 더한다(없으면 그 소재는 방문·접수 칸이 비어 보인다).
export const GFA_CREATIVE_CODES = [
  ["F1 2_스퀘어형", "f1-sq"],
  ["F1 1_피드형", "f1-wide"],
  ["F2 2_스퀘어형", "f2-sq"],
  ["F2 1_피드형", "f2-wide"],
  ["B1", "b1"],
];
export function creativeCode(name) {
  const n = String(name || "").trim();
  const hit = GFA_CREATIVE_CODES.find(
    ([suffix]) => n === suffix || n.endsWith(`_${suffix}`),
  );
  return hit ? hit[1] : "";
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const rowsOf = (r) => (Array.isArray(r?.results) ? r.results : []);

function shiftDate(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

function kstToday(now) {
  return new Date(now + KST_MS).toISOString().slice(0, 10);
}

function isValidDate(d) {
  if (!DATE_RE.test(d || "")) return false;
  const ms = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === d;
}

// from·to 를 검증하고 기본값을 채운다. 오류면 { error } 만 돌려준다.
export function resolveRange(searchParams, now = Date.now()) {
  const from = searchParams.get("from") || "";
  const to = searchParams.get("to") || "";
  if (!from && !to) {
    const end = shiftDate(kstToday(now), -1);
    return {
      from: shiftDate(end, -(DEFAULT_DAYS - 1)),
      to: end,
      days: DEFAULT_DAYS,
    };
  }
  if (!isValidDate(from) || !isValidDate(to))
    return { error: "날짜 형식이 올바르지 않습니다" };
  if (from > to) return { error: "시작일이 종료일보다 늦습니다" };
  const days = Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS)
    return { error: `기간은 최대 ${MAX_RANGE_DAYS}일까지 조회할 수 있습니다` };
  return { from, to, days };
}

// KST 날짜 범위 → UTC 시각 경계. 초 단위(19자)로 잘라 비교한다.
// SubmittedAt 은 '…Z' 와 '…+0000' 두 형식이 섞여 있어, 접미사 없이 비교해야 경계 초가 어긋나지 않는다.
export function utcBounds(from, to) {
  const { startUtc, endExclusiveUtc } = kstRangeToUtc(from, to);
  return { start: startUtc.slice(0, 19), end: endExclusiveUtc.slice(0, 19) };
}

// 모든 SELECT 는 인덱스를 타고 LIMIT 으로 묶는다 (EXPLAIN QUERY PLAN 은 테스트·보고서 참고).
export function summaryStatements(db, range, now = Date.now()) {
  const { from, to } = range;
  const { start, end } = utcBounds(from, to);
  const recentFrom = shiftDate(kstToday(now), -7);
  const sql = [
    // 0 GFA 날짜별 (idx_naver_gfa_daily_level_date)
    [
      `SELECT Date AS date, SUM(Impressions) AS impressions, SUM(Clicks) AS clicks,
              SUM(Cost) AS cost, SUM(Results) AS results
         FROM NaverGfaDaily
        WHERE Level = 'campaign' AND Date >= ? AND Date <= ?
        GROUP BY Date ORDER BY Date LIMIT ?`,
      [from, to, MAX_RANGE_DAYS + 1],
    ],
    // 1 검색광고 날짜별 (idx_naver_sa_daily_level_date)
    [
      `SELECT Date AS date, SUM(Impressions) AS impressions, SUM(Clicks) AS clicks,
              SUM(Cost) AS cost, SUM(Conversions) AS conversions
         FROM NaverSaDaily
        WHERE Level = 'campaign' AND Date >= ? AND Date <= ?
        GROUP BY Date ORDER BY Date LIMIT ?`,
      [from, to, MAX_RANGE_DAYS + 1],
    ],
    // 2 GFA 이름표 (PK Level, EntityId)
    [
      `SELECT Level AS level, EntityId AS id, CampaignId AS campaignId, AdSetId AS adSetId,
              Name AS name, Status AS status, DailyBudget AS dailyBudget, Detail AS detail
         FROM NaverGfaEntities
        WHERE Level IN ('campaign', 'adset', 'creative')
        LIMIT 1000`,
      [],
    ],
    // 3 GFA 광고그룹·소재별 기간 합계 (idx_naver_gfa_daily_level_date)
    [
      `SELECT Level AS level, EntityId AS id, SUM(Impressions) AS impressions,
              SUM(Clicks) AS clicks, SUM(Cost) AS cost, SUM(Results) AS results
         FROM NaverGfaDaily
        WHERE Level IN ('adset', 'creative') AND Date >= ? AND Date <= ?
        GROUP BY Level, EntityId LIMIT 1000`,
      [from, to],
    ],
    // 4 검색광고 캠페인별 기간 합계 (idx_naver_sa_daily_level_date). 평균 순위는 노출 가중
    [
      `SELECT EntityId AS id, SUM(Impressions) AS impressions, SUM(Clicks) AS clicks,
              SUM(Cost) AS cost, SUM(Conversions) AS conversions,
              SUM(AvgRank * Impressions) AS rankWeight
         FROM NaverSaDaily
        WHERE Level = 'campaign' AND Date >= ? AND Date <= ?
        GROUP BY EntityId LIMIT 500`,
      [from, to],
    ],
    // 5 검색광고 캠페인 이름표 (수십 행짜리 표라 Level 인덱스가 없다)
    [
      `SELECT EntityId AS id, Name AS name, Type AS type, Locked AS locked
         FROM NaverSaEntities WHERE Level = 'campaign' LIMIT 500`,
      [],
    ],
    // 6 GFA 링크 방문 세션 (covering idx_analytics_pageviews_day_source_session)
    [
      `SELECT COUNT(DISTINCT SessionId) AS n
         FROM AnalyticsPageViews
        WHERE DayKey >= ? AND DayKey <= ? AND UtmSource = ? AND SessionId <> ''`,
      [from, to, GFA_UTM_SOURCE],
    ],
    // 7 신청서 도달·작성 시작 세션 (idx_pixel_events_name)
    [
      `SELECT COUNT(DISTINCT CASE WHEN event_name = 'FormProgress' THEN session_id END) AS reached,
              COUNT(DISTINCT CASE WHEN event_name = 'FormStart' THEN session_id END) AS started
         FROM pixel_events
        WHERE event_name IN ('FormProgress', 'FormStart')
          AND created_at >= ? AND created_at < ?
          AND source = ? AND COALESCE(session_id, '') <> ''`,
      [start, end, GFA_SOURCE],
    ],
    // 8 접수 (마지막 유입 / 첫 유입). 작성중·오류 카드는 뺀다 (CrmTenantId, SubmittedAt 인덱스)
    [
      `SELECT COALESCE(SUM(CASE WHEN Source = ? THEN 1 ELSE 0 END), 0) AS leads,
              COALESCE(SUM(CASE WHEN FirstSource = ? THEN 1 ELSE 0 END), 0) AS firstTouch
         FROM Estimates
        WHERE CrmTenantId = ? AND SubmittedAt >= ? AND SubmittedAt < ?
          AND (Source = ? OR FirstSource = ?)
          AND Status NOT IN ('작성중', '오류')`,
      [GFA_SOURCE, GFA_SOURCE, TENANT, start, end, GFA_SOURCE, GFA_SOURCE],
    ],
    // 9 마지막 갱신 시각
    // runaway-ok: 스칼라 서브쿼리 3개(PK 1행·상태표 수 행·최근 7일 인덱스 범위의 MAX)라 결과는 항상 1행
    [
      `SELECT (SELECT Value FROM NaverGfaSyncState WHERE Key = 'lastSuccessAt') AS gfa,
              (SELECT MAX(UpdatedAt) FROM NaverSaSyncState) AS saState,
              (SELECT MAX(FetchedAt) FROM NaverSaDaily WHERE Level = 'campaign' AND Date >= ?) AS saFetched`,
      [recentFrom],
    ],
    // 10 소재 꼬리표별 방문 세션 (idx_pixel_events_name: 방문마다 남는 PageView 로 센다)
    [
      `SELECT lower(trim(adset)) AS code, COUNT(DISTINCT session_id) AS n
         FROM pixel_events
        WHERE event_name = 'PageView' AND created_at >= ? AND created_at < ?
          AND source = ? AND COALESCE(adset, '') <> '' AND COALESCE(session_id, '') <> ''
        GROUP BY lower(trim(adset)) LIMIT 100`,
      [start, end, GFA_SOURCE],
    ],
    // 11 소재 꼬리표별 접수 (마지막 유입 GFA, CrmTenantId·SubmittedAt 인덱스)
    [
      `SELECT lower(trim(MetaAdset)) AS code, COUNT(*) AS n
         FROM Estimates
        WHERE CrmTenantId = ? AND SubmittedAt >= ? AND SubmittedAt < ?
          AND Source = ? AND COALESCE(MetaAdset, '') <> ''
          AND Status NOT IN ('작성중', '오류')
        GROUP BY lower(trim(MetaAdset)) LIMIT 100`,
      [TENANT, start, end, GFA_SOURCE],
    ],
  ];
  return sql.map(([text, args]) => db.prepare(text).bind(...args));
}

function parseDetail(text) {
  try {
    const v = JSON.parse(text || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

const httpsOnly = (u) =>
  typeof u === "string" && u.startsWith("https://") ? u.slice(0, 600) : "";

export function shapeSummary(range, results, now = Date.now()) {
  const [
    gfaDaily,
    saDaily,
    gfaEntities,
    gfaAgg,
    saAgg,
    saEntities,
    visitsRows,
    formRows,
    leadRows,
    updatedRows,
    codeVisitRows = [],
    codeLeadRows = [],
  ] = results.map(rowsOf);

  const gfaByDate = new Map(gfaDaily.map((r) => [r.date, r]));
  const saByDate = new Map(saDaily.map((r) => [r.date, r]));
  const daily = [];
  const kpi = {
    sa: { cost: 0, impressions: 0, clicks: 0, conversions: 0 },
    gfa: { cost: 0, impressions: 0, clicks: 0, results: 0 },
  };
  for (let d = range.from; d <= range.to; d = shiftDate(d, 1)) {
    const g = gfaByDate.get(d) || {};
    const s = saByDate.get(d) || {};
    daily.push({
      date: d,
      saCost: num(s.cost),
      saClicks: num(s.clicks),
      gfaCost: num(g.cost),
      gfaClicks: num(g.clicks),
    });
    kpi.sa.cost += num(s.cost);
    kpi.sa.impressions += num(s.impressions);
    kpi.sa.clicks += num(s.clicks);
    kpi.sa.conversions += num(s.conversions);
    kpi.gfa.cost += num(g.cost);
    kpi.gfa.impressions += num(g.impressions);
    kpi.gfa.clicks += num(g.clicks);
    kpi.gfa.results += num(g.results);
  }

  // GFA 이름표 + 기간 합계
  const aggOf = new Map(gfaAgg.map((r) => [`${r.level}:${r.id}`, r]));
  const campaignName = new Map(
    gfaEntities
      .filter((e) => e.level === "campaign")
      .map((e) => [e.id, e.name]),
  );
  const stats = (r) => ({
    impressions: num(r?.impressions),
    clicks: num(r?.clicks),
    cost: num(r?.cost),
  });
  const visitsByCode = new Map(codeVisitRows.map((r) => [r.code, num(r.n)]));
  const leadsByCode = new Map(codeLeadRows.map((r) => [r.code, num(r.n)]));
  // 꼬리표가 없는 소재는 방문·접수를 나눌 수 없어 null 로 둔다(0 과 구분)
  const byCode = (code) => ({
    code,
    visits: code ? visitsByCode.get(code) || 0 : null,
    leads: code ? leadsByCode.get(code) || 0 : null,
  });
  const creatives = [];
  const seenCreative = new Set();
  for (const e of gfaEntities) {
    if (e.level !== "creative") continue;
    const detail = parseDetail(e.detail);
    seenCreative.add(e.id);
    creatives.push({
      id: e.id,
      name: e.name || e.id,
      campaignName: campaignName.get(e.campaignId) || "",
      status: e.status || "",
      thumb: httpsOnly(detail.thumb),
      type: String(detail.creativeType || ""),
      template: String(detail.template || ""),
      ...stats(aggOf.get(`creative:${e.id}`)),
      ...byCode(creativeCode(e.name)),
    });
  }
  for (const r of gfaAgg) {
    if (r.level !== "creative" || seenCreative.has(r.id)) continue;
    creatives.push({
      id: r.id,
      name: r.id,
      campaignName: "",
      status: "",
      thumb: "",
      type: "",
      template: "",
      ...stats(r),
      ...byCode(""),
    });
  }
  creatives.sort((a, b) => b.cost - a.cost || b.impressions - a.impressions);

  const gfaAdsets = gfaEntities
    .filter((e) => e.level === "adset")
    .map((e) => ({
      id: e.id,
      name: e.name || e.id,
      campaignName: campaignName.get(e.campaignId) || "",
      status: e.status || "",
      dailyBudget: num(e.dailyBudget),
      ...stats(aggOf.get(`adset:${e.id}`)),
    }))
    .sort((a, b) => b.cost - a.cost);

  // 검색광고 캠페인
  const saAggOf = new Map(saAgg.map((r) => [r.id, r]));
  const saCampaigns = [];
  const seenSa = new Set();
  const saRow = (id, ent, r) => {
    const impressions = num(r?.impressions);
    return {
      id,
      name: ent?.name || id,
      type: ent?.type || "",
      locked: num(ent?.locked) === 1,
      impressions,
      clicks: num(r?.clicks),
      cost: num(r?.cost),
      conversions: num(r?.conversions),
      avgRank:
        impressions > 0
          ? Math.round((num(r?.rankWeight) / impressions) * 10) / 10
          : null,
    };
  };
  for (const e of saEntities) {
    seenSa.add(e.id);
    saCampaigns.push(saRow(e.id, e, saAggOf.get(e.id)));
  }
  for (const r of saAgg)
    if (!seenSa.has(r.id)) saCampaigns.push(saRow(r.id, null, r));
  saCampaigns.sort(
    (a, b) =>
      b.cost - a.cost || b.clicks - a.clicks || b.impressions - a.impressions,
  );

  const updated = updatedRows[0] || {};
  const saLatest = [updated.saState, updated.saFetched]
    .filter(Boolean)
    .sort()
    .pop();

  return {
    ok: true,
    range: { from: range.from, to: range.to, days: daily.length },
    kpi,
    daily,
    funnel: {
      impressions: kpi.gfa.impressions,
      clicks: kpi.gfa.clicks,
      visits: num(visitsRows[0]?.n),
      formReached: num(formRows[0]?.reached),
      formStarted: num(formRows[0]?.started),
      leads: num(leadRows[0]?.leads),
      firstTouchLeads: num(leadRows[0]?.firstTouch),
    },
    creatives,
    gfaAdsets,
    saCampaigns,
    saZeroSpendCount: saCampaigns.filter((c) => c.cost === 0).length,
    lastUpdated: { gfa: updated.gfa || null, sa: saLatest || null },
    generatedAt: new Date(now).toISOString(),
  };
}

export async function buildSummary(env, range, now = Date.now()) {
  const results = await env.DB.batch(summaryStatements(env.DB, range, now));
  return shapeSummary(range, results, now);
}

export async function handleNaverAdsSummary(request, env, ctx) {
  if (request.method !== "GET") return jsonError(405, "Method Not Allowed");
  if (!(await verifyAdmin(request, env))) return jsonError(401, "Unauthorized");
  const range = resolveRange(new URL(request.url).searchParams);
  if (range.error) return jsonError(400, range.error);
  const ns = summaryCacheKey(range);
  const cached = await edgeCacheGet(ns);
  if (cached) return json(cached);
  const data = await buildSummary(env, range);
  await edgeCachePut(ns, data, CACHE_TTL_SECONDS, ctx);
  return json(data);
}

// ─── 아침 보고 3장 「Naver 광고」 블록 (2026-11-30) ─────────────────────
// 아이맥 마케팅효율봇이 GET /api/brief/marketing?range=custom&start=D&end=D&naver=1 로 받아 간다(brief.js 가 붙인다).
// yesterday·last7 은 위 shapeSummary 결과 그대로라 카드 숫자와 관리자 화면 숫자가 같다.
// 형식은 workers/imac-mkt-brief-bot/naver-card.mjs 머리말이 기준이다.
//   { version, date: D, yesterday: 요약(D~D), last7: 요약(D-6~D),
//     daily: [{date, gfaCost, saCost, gfaClicks, saClicks, impressions, clicks, visits, leads, firstTouchLeads}] ×7,
//     gfaCollectedFor: 마지막 GFA 수집이 덮은 마지막 날 | null }
export const NAVER_BRIEF_VERSION = 1;
const BRIEF_DAYS = 7;

// 관리자 요약과 같은 캐시 칸을 쓴다(같은 기간이면 서로의 계산을 재사용한다)
export const summaryCacheKey = (range) =>
  `naver-ads-summary:${CACHE_VERSION}:${range.from}:${range.to}`;

// GFA 수집 성공 때 남는 lastRange('YYYY-MM-DD~YYYY-MM-DD')의 끝 날짜. 형식이 틀리면 null
export function collectedFor(lastRange) {
  const m = /^\s*(\d{4}-\d{2}-\d{2})\s*~\s*(\d{4}-\d{2}-\d{2})\s*$/.exec(
    String(lastRange ?? ""),
  );
  return m && isValidDate(m[1]) && isValidDate(m[2]) && m[1] <= m[2]
    ? m[2]
    : null;
}

// 브리프 블록에만 필요한 조회(7일 구간). 모두 인덱스를 타고 LIMIT 으로 묶는다.
export function briefExtraStatements(db, range) {
  const { from, to } = range;
  const { start, end } = utcBounds(from, to);
  const sql = [
    // 2 GFA 링크 방문 세션, KST 날짜별 (covering idx_analytics_pageviews_day_source_session)
    [
      `SELECT DayKey AS day, COUNT(DISTINCT SessionId) AS n
         FROM AnalyticsPageViews
        WHERE DayKey >= ? AND DayKey <= ? AND UtmSource = ? AND SessionId <> ''
        GROUP BY DayKey ORDER BY DayKey LIMIT ?`,
      [from, to, GFA_UTM_SOURCE, BRIEF_DAYS + 1],
    ],
    // 3 접수, KST 날짜별 (마지막 유입 / 첫 유입). 요약 8 번과 같은 조건·인덱스.
    // SubmittedAt 은 '…Z' 와 '…+0000'(Meta created_time) 이 섞여 datetime() 이 뒤쪽을 못 읽는다. 둘 다 UTC 라 앞 19자만 읽는다
    [
      `SELECT substr(datetime(substr(SubmittedAt, 1, 19), '+9 hours'), 1, 10) AS day,
              COALESCE(SUM(CASE WHEN Source = ? THEN 1 ELSE 0 END), 0) AS leads,
              COALESCE(SUM(CASE WHEN FirstSource = ? THEN 1 ELSE 0 END), 0) AS firstTouch
         FROM Estimates
        WHERE CrmTenantId = ? AND SubmittedAt >= ? AND SubmittedAt < ?
          AND (Source = ? OR FirstSource = ?)
          AND Status NOT IN ('작성중', '오류')
        GROUP BY day ORDER BY day LIMIT ?`,
      [
        GFA_SOURCE,
        GFA_SOURCE,
        TENANT,
        start,
        end,
        GFA_SOURCE,
        GFA_SOURCE,
        BRIEF_DAYS + 1,
      ],
    ],
    // 4 마지막 GFA 수집 범위 (PK)
    [
      `SELECT Value AS value FROM NaverGfaSyncState WHERE Key = 'lastRange' LIMIT 1`,
      [],
    ],
  ];
  // 0·1 은 요약의 GFA·검색광고 날짜별 조회 그대로(요약은 날짜별 노출을 내려 주지 않는다)
  return [
    ...summaryStatements(db, range).slice(0, 2),
    ...sql.map(([text, args]) => db.prepare(text).bind(...args)),
  ];
}

// 캐시에 없는 요약과 블록 전용 조회를 D1 batch 한 번(subrequest 1회)으로 보낸다
export async function buildNaverBrief(
  env,
  date,
  { now = Date.now(), ctx } = {},
) {
  if (!isValidDate(date)) throw new Error("naver_brief_invalid_date");
  const ranges = {
    yesterday: { from: date, to: date, days: 1 },
    last7: {
      from: shiftDate(date, -(BRIEF_DAYS - 1)),
      to: date,
      days: BRIEF_DAYS,
    },
  };
  const summaries = {};
  const pending = [];
  const statements = [];
  for (const [key, range] of Object.entries(ranges)) {
    const hit = await edgeCacheGet(summaryCacheKey(range));
    if (hit?.daily) {
      summaries[key] = hit;
      continue;
    }
    const list = summaryStatements(env.DB, range, now);
    pending.push({ key, range, at: statements.length, n: list.length });
    statements.push(...list);
  }
  const extraAt = statements.length;
  statements.push(...briefExtraStatements(env.DB, ranges.last7));
  const results = await env.DB.batch(statements);
  for (const p of pending) {
    summaries[p.key] = shapeSummary(
      p.range,
      results.slice(p.at, p.at + p.n),
      now,
    );
    await edgeCachePut(
      summaryCacheKey(p.range),
      summaries[p.key],
      CACHE_TTL_SECONDS,
      ctx,
    );
  }

  const [gfaRows, saRows, visitRows, leadRows, stateRows] = results
    .slice(extraAt)
    .map(rowsOf);
  const impressionsOf = (rows) =>
    new Map(rows.map((r) => [r.date, num(r.impressions)]));
  const gfaImp = impressionsOf(gfaRows);
  const saImp = impressionsOf(saRows);
  const visits = new Map(visitRows.map((r) => [r.day, num(r.n)]));
  const leads = new Map(leadRows.map((r) => [r.day, r]));
  const daily = summaries.last7.daily.map((r) => ({
    date: r.date,
    gfaCost: num(r.gfaCost),
    saCost: num(r.saCost),
    gfaClicks: num(r.gfaClicks),
    saClicks: num(r.saClicks),
    impressions: (gfaImp.get(r.date) || 0) + (saImp.get(r.date) || 0),
    clicks: num(r.gfaClicks) + num(r.saClicks),
    visits: visits.get(r.date) || 0,
    leads: num(leads.get(r.date)?.leads),
    firstTouchLeads: num(leads.get(r.date)?.firstTouch),
  }));

  return {
    version: NAVER_BRIEF_VERSION,
    date,
    yesterday: summaries.yesterday,
    last7: summaries.last7,
    daily,
    gfaCollectedFor: collectedFor(stateRows[0]?.value),
  };
}
