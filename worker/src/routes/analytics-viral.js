// 관리자 「유입·통계 → 바이럴 유입」 카드 (2026-12-04 사용자 지시: "바이럴유입으로 해서 신규블로그 신규인스타
// 신규클립 이 세곳의 유기록도 개별기록 및 저장출력 하게").
//
//   GET /api/analytics/viral?period=1|7|30|all
//     채널별 방문자·페이지뷰·접수·전환율 + 최근 30일 일별 방문자. 어제(KST)까지 집계라 하루 동안 답이 같다 —
//     그날 처음 한 번 D1 에서 계산하고 KST 자정까지 엣지 캐시, 브라우저도 자정까지 다시 묻지 않는다.
//   GET /api/analytics/viral/visits?period=&ch=all|blog|insta|clip&cursor=&limit=30
//     한 방문이 한 줄인 기록(최신순, 키셋 페이지). export=1 이면 CSV 저장용으로 최대 EXPORT_LIMIT 건.
//
// 바이럴 진입은 AnalyticsPageViews.UtmSource 에 남는다(링크의 utm_source, 신규 블로그 글 안 링크는 집계 때 채움 —
// viral-sources.js). 진입 행은 부분 색인 idx_analytics_pageviews_viral(0108) 하나로만 찾는다.
import { json, jsonError } from "../lib/response.js";
import { edgeCacheGet, edgeCachePut } from "../lib/edge-cache.js";
import { kstKeysFromIso } from "../lib/analytics-rollups.js";
import { VIRAL_CARD_CHANNELS, VIRAL_SINCE_DAY } from "../lib/viral-sources.js";

const VIRAL_CACHE_VERSION = "v2";
export const VIRAL_PERIODS = new Set(["1", "7", "30", "all"]);
// 부분 색인의 WHERE 와 글자까지 같아야 SQLite 가 그 색인을 쓴다(migrations/0108_viral_pageviews_index.sql).
export const VIRAL_UTM_SQL =
  "UtmSource IN ('viral-blog', 'viral-insta', 'viral-clip')";
const DAILY_DAYS = 30;
const ENTRY_ROW_CAP = 20000;
const PAIR_CHUNK = 45; // (DayKey, SessionId) 한 쌍 = 바인딩 2개, D1 상한 100
const ID_CHUNK = 90;
const BATCH_SIZE = 100;
const PAGE_LIMIT = 30;
const PAGE_LIMIT_MAX = 100;
export const EXPORT_LIMIT = 500;
const VISIT_GAP_MS = 30 * 60 * 1000;
// 한 방문의 페이지는 진입 30분 앞 ~ 6시간 뒤만 본다(30분 공백이 나오면 그 앞에서 끊는다).
const VISIT_LOOKAHEAD_MS = 6 * 60 * 60 * 1000;
const VISIT_ROW_CAP = 200;
const DAY_MS = 86400000;

const BY_UTM = new Map(VIRAL_CARD_CHANNELS.map((c) => [c.utm, c]));
const BY_CH = new Map(VIRAL_CARD_CHANNELS.map((c) => [c.ch, c]));
const VIRAL_KEYS = VIRAL_CARD_CHANNELS.map((c) => c.key);

function dayKeyAt(ms) {
  return kstKeysFromIso(new Date(ms).toISOString()).dayKey;
}

// 기간 → 시각 구간. 요약은 어제까지(당일 제외), 방문 기록은 지금까지 보여 준다. 「어제」는 둘 다 어제 하루다.
export function viralWindow(period, now = new Date()) {
  const today = dayKeyAt(now.getTime());
  const todayStartMs = Date.parse(`${today}T00:00:00+09:00`);
  const days = period === "all" ? 0 : Number(period);
  let fromDay = days ? dayKeyAt(todayStartMs - days * DAY_MS) : VIRAL_SINCE_DAY;
  if (fromDay < VIRAL_SINCE_DAY) fromDay = VIRAL_SINCE_DAY;
  const fromMs = Date.parse(`${fromDay}T00:00:00+09:00`);
  let dailyFromDay = dayKeyAt(todayStartMs - DAILY_DAYS * DAY_MS);
  return {
    today,
    statsFrom: fromDay,
    statsTo: dayKeyAt(todayStartMs - 1),
    statsFromUtc: new Date(fromMs).toISOString(),
    statsToUtc: new Date(todayStartMs).toISOString(),
    visitsToUtc:
      period === "1"
        ? new Date(todayStartMs).toISOString()
        : new Date(now.getTime() + 60000).toISOString(),
    dailyFrom: dailyFromDay,
    dailyFromUtc: new Date(todayStartMs - DAILY_DAYS * DAY_MS).toISOString(),
    secondsLeft: Math.max(
      60,
      Math.floor((todayStartMs + DAY_MS - now.getTime()) / 1000),
    ),
  };
}

function periodParam(url) {
  const p = url.searchParams.get("period") || "30";
  return VIRAL_PERIODS.has(p) ? p : "";
}

// ── 요약 ────────────────────────────────────────────────────────────
export async function getViralSummary(request, env, ctx, now = new Date()) {
  const url = new URL(request.url);
  const period = periodParam(url);
  if (!period) return jsonError(400, "invalid_period");
  const win = viralWindow(period, now);
  const headers = { "cache-control": `private, max-age=${win.secondsLeft}` };
  const cacheNs = `analytics-viral:${VIRAL_CACHE_VERSION}:${period}:${win.today}`;
  const cached = await edgeCacheGet(cacheNs);
  if (cached) return json({ ok: true, ...cached, cache: "edge" }, { headers });

  const body = await computeViralSummary(env, period, win);
  await edgeCachePut(cacheNs, body, win.secondsLeft, ctx);
  return json({ ok: true, ...body }, { headers });
}

export async function computeViralSummary(env, period, win) {
  // 요약 기간과 일별 30일 중 더 이른 쪽부터 어제까지의 진입 행을 한 번만 읽는다.
  const fromUtc =
    win.statsFromUtc < win.dailyFromUtc ? win.statsFromUtc : win.dailyFromUtc;
  const entryRows = await env.DB.prepare(
    `SELECT DayKey, SessionId, UtmSource
       FROM AnalyticsPageViews
      WHERE ${VIRAL_UTM_SQL}
        AND CreatedAt >= ? AND CreatedAt < ?
      LIMIT ${ENTRY_ROW_CAP}`,
  )
    .bind(fromUtc, win.statsToUtc)
    .all();
  const rows = entryRows?.results || [];

  const stat = new Map(
    VIRAL_CARD_CHANNELS.map((c) => [
      c.utm,
      { sessions: new Set(), pairs: new Set(), daily: new Map() },
    ]),
  );
  const pairs = new Map(); // "day\0sid" → {day, sid}
  for (const r of rows) {
    const s = stat.get(r.UtmSource);
    if (!s || !r.SessionId) continue;
    const pairKey = `${r.DayKey}\u0000${r.SessionId}`;
    if (r.DayKey >= win.dailyFrom) {
      const set = s.daily.get(r.DayKey) || new Set();
      set.add(r.SessionId);
      s.daily.set(r.DayKey, set);
    }
    if (r.DayKey < win.statsFrom) continue;
    s.sessions.add(r.SessionId);
    s.pairs.add(pairKey);
    pairs.set(pairKey, { day: r.DayKey, sid: r.SessionId });
  }

  // 페이지뷰 = 바이럴로 들어온 날 그 방문자가 본 페이지 수(세션-일 집계, 기본 키로 한 쌍씩 찾는다).
  const pageviewsByPair = await sessionDayPageviews(env, [...pairs.values()]);

  const leadRows = await env.DB.prepare(
    `SELECT Source, FirstSource
       FROM Estimates
      WHERE SubmittedAt >= ? AND SubmittedAt < ?
        AND Status <> '오류'
        AND (Source IN (${VIRAL_KEYS.map(() => "?").join(", ")})
             OR FirstSource IN (${VIRAL_KEYS.map(() => "?").join(", ")}))
      LIMIT 5000`,
  )
    .bind(win.statsFromUtc, win.statsToUtc, ...VIRAL_KEYS, ...VIRAL_KEYS)
    .all();
  const leads = new Map(VIRAL_KEYS.map((k) => [k, 0]));
  for (const r of leadRows?.results || []) {
    for (const key of new Set([r.Source, r.FirstSource])) {
      if (leads.has(key)) leads.set(key, leads.get(key) + 1);
    }
  }

  const dailyDays = [];
  for (let d = win.dailyFrom; d <= win.statsTo;) {
    dailyDays.push(d);
    d = dayKeyAt(Date.parse(`${d}T00:00:00+09:00`) + DAY_MS);
  }

  // 링크 클릭 = 단축 주소(/r/…)를 거쳐 간 횟수(2026-12-04 사용자 지시: 단축 주소 클릭도 집계).
  // 페이지가 열리기 전에 나간 클릭도 들어가서 방문자보다 클 수 있다. 채널은 단축 주소의 utm_source 로 가른다.
  const clickRows = await env.DB.prepare(
    `SELECT s.UtmSource AS UtmSource, SUM(d.Clicks) AS Clicks
       FROM MarketingSlugDaily d
       JOIN MarketingSlugs s ON s.Slug = d.Slug
      WHERE d.Date >= ? AND d.Date <= ?
        AND s.UtmSource IN (${VIRAL_CARD_CHANNELS.map(() => "?").join(", ")})
      GROUP BY s.UtmSource
      LIMIT 20`,
  )
    .bind(win.statsFrom, win.statsTo, ...VIRAL_CARD_CHANNELS.map((c) => c.utm))
    .all();
  const clicks = new Map(
    (clickRows?.results || []).map((r) => [r.UtmSource, Number(r.Clicks) || 0]),
  );

  const channels = VIRAL_CARD_CHANNELS.map((c) => {
    const s = stat.get(c.utm);
    const visitors = s.sessions.size;
    let pageviews = 0;
    for (const p of s.pairs) pageviews += pageviewsByPair.get(p) || 0;
    const leadCount = leads.get(c.key) || 0;
    return {
      ch: c.ch,
      key: c.key,
      name: c.name,
      link: c.link,
      clicks: clicks.get(c.utm) || 0,
      visitors,
      pageviews,
      leads: leadCount,
      conversionRate: visitors ? leadCount / visitors : 0,
      daily: dailyDays.map((d) => s.daily.get(d)?.size || 0),
    };
  });

  return {
    period,
    from: win.statsFrom,
    to: win.statsTo,
    dailyFrom: win.dailyFrom,
    dailyDays,
    truncated: rows.length >= ENTRY_ROW_CAP,
    generatedAt: new Date().toISOString(),
    channels,
  };
}

async function sessionDayPageviews(env, pairList) {
  const out = new Map();
  if (!pairList.length) return out;
  const statements = [];
  for (let i = 0; i < pairList.length; i += PAIR_CHUNK) {
    const chunk = pairList.slice(i, i + PAIR_CHUNK);
    statements.push(
      env.DB.prepare(
        `SELECT DayKey, SessionId, Pageviews
           FROM AnalyticsSessionDays
          WHERE (DayKey, SessionId) IN (VALUES ${chunk.map(() => "(?, ?)").join(", ")})
          LIMIT ${PAIR_CHUNK}`,
      ).bind(...chunk.flatMap((p) => [p.day, p.sid])),
    );
  }
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    const results = await env.DB.batch(statements.slice(i, i + BATCH_SIZE));
    for (const res of results || []) {
      for (const r of res?.results || []) {
        out.set(`${r.DayKey}\u0000${r.SessionId}`, Number(r.Pageviews) || 0);
      }
    }
  }
  return out;
}

// ── 방문 기록 ────────────────────────────────────────────────────────
function parseCursor(value) {
  const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\|([A-Za-z0-9_-]{1,64})$/.exec(
    String(value || ""),
  );
  return m ? { at: m[1], id: m[2] } : null;
}

export async function getViralVisits(request, env) {
  const url = new URL(request.url);
  const period = periodParam(url);
  if (!period) return jsonError(400, "invalid_period");
  const chParam = url.searchParams.get("ch") || "all";
  if (chParam !== "all" && !BY_CH.has(chParam)) {
    return jsonError(400, "invalid_channel");
  }
  const rawCursor = url.searchParams.get("cursor") || "";
  const cursor = rawCursor ? parseCursor(rawCursor) : null;
  if (rawCursor && !cursor) return jsonError(400, "invalid_cursor");
  const exporting = url.searchParams.get("export") === "1";
  const max = exporting ? EXPORT_LIMIT : PAGE_LIMIT_MAX;
  const limit = Math.min(
    Math.max(
      parseInt(url.searchParams.get("limit") || "", 10) ||
        (exporting ? EXPORT_LIMIT : PAGE_LIMIT),
      1,
    ),
    max,
  );
  const win = viralWindow(period);
  const result = await listViralVisits(env, {
    win,
    ch: chParam,
    cursor,
    limit,
  });
  return json(
    { ok: true, period, ch: chParam, ...result },
    { headers: { "cache-control": "private, max-age=60" } },
  );
}

export async function listViralVisits(env, { win, ch, cursor, limit }) {
  const binds = [];
  let where = `${VIRAL_UTM_SQL} AND CreatedAt >= ? AND CreatedAt < ?`;
  binds.push(win.statsFromUtc, win.visitsToUtc);
  if (ch !== "all") {
    where += " AND UtmSource = ?";
    binds.push(BY_CH.get(ch).utm);
  }
  if (cursor) {
    where += " AND (CreatedAt < ? OR (CreatedAt = ? AND id < ?))";
    binds.push(cursor.at, cursor.at, cursor.id);
  }
  // 하나 더 읽어 다음 쪽이 있는지 안다.
  const entryRes = await env.DB.prepare(
    `SELECT id, SessionId, CreatedAt, Page, Device, Region, City, Referrer, UtmSource, UtmCampaign
       FROM AnalyticsPageViews
      WHERE ${where}
      ORDER BY CreatedAt DESC, id DESC
      LIMIT ?`,
  )
    .bind(...binds, limit + 1)
    .all();
  const raw = entryRes?.results || [];
  const hasMore = raw.length > limit;
  const entries = raw.slice(0, limit).filter((r) => r.SessionId);
  const last = raw.slice(0, limit).at(-1);
  const nextCursor = hasMore && last ? `${last.CreatedAt}|${last.id}` : "";
  if (!entries.length) return { visits: [], nextCursor };

  // 진입마다 방문 구간의 페이지(앞 30분 ~ 뒤 6시간)를 세션 색인으로 읽고, 원본 기록에서 리퍼러 경로·유입 앱을,
  // 접수에서 그 방문 동안 낸 상담 신청을 함께 찾는다. 모두 batch 로 묶어 D1 왕복을 줄인다.
  const visitStmts = entries.map((e) => {
    const t = Date.parse(e.CreatedAt);
    return env.DB.prepare(
      `SELECT id, CreatedAt, Page, UtmSource
         FROM AnalyticsPageViews
        WHERE SessionId = ? AND CreatedAt >= ? AND CreatedAt < ?
        ORDER BY CreatedAt, id
        LIMIT ${VISIT_ROW_CAP}`,
    ).bind(
      e.SessionId,
      new Date(t - VISIT_GAP_MS).toISOString(),
      new Date(t + VISIT_LOOKAHEAD_MS).toISOString(),
    );
  });
  const ids = entries.map((e) => e.id);
  const detailStmts = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK);
    detailStmts.push(
      env.DB.prepare(
        `SELECT id, RefPath, InflowApp FROM HeatmapEvents
          WHERE id IN (${chunk.map(() => "?").join(", ")})
          LIMIT ${ID_CHUNK}`,
      ).bind(...chunk),
    );
  }
  const times = entries.map((e) => Date.parse(e.CreatedAt));
  const leadFrom = new Date(Math.min(...times)).toISOString();
  const leadTo = new Date(
    Math.max(...times) + VISIT_LOOKAHEAD_MS + VISIT_GAP_MS,
  ).toISOString();
  const sessions = [...new Set(entries.map((e) => e.SessionId))];
  const leadStmts = [];
  for (let i = 0; i < sessions.length; i += ID_CHUNK) {
    const chunk = sessions.slice(i, i + ID_CHUNK);
    leadStmts.push(
      env.DB.prepare(
        `SELECT id, Name, SessionId, SubmittedAt FROM Estimates
          WHERE SubmittedAt >= ? AND SubmittedAt < ?
            AND Status <> '오류'
            AND SessionId IN (${chunk.map(() => "?").join(", ")})
          LIMIT 500`,
      ).bind(leadFrom, leadTo, ...chunk),
    );
  }
  const all = [...visitStmts, ...detailStmts, ...leadStmts];
  const results = [];
  for (let i = 0; i < all.length; i += BATCH_SIZE) {
    results.push(...((await env.DB.batch(all.slice(i, i + BATCH_SIZE))) || []));
  }
  const visitRes = results.slice(0, visitStmts.length);
  const detail = new Map();
  for (const res of results.slice(
    visitStmts.length,
    visitStmts.length + detailStmts.length,
  )) {
    for (const r of res?.results || []) detail.set(r.id, r);
  }
  const leadsBySession = new Map();
  for (const res of results.slice(visitStmts.length + detailStmts.length)) {
    for (const r of res?.results || []) {
      const list = leadsBySession.get(r.SessionId) || [];
      list.push(r);
      leadsBySession.set(r.SessionId, list);
    }
  }

  const visits = [];
  entries.forEach((e, i) => {
    const span = visitSpan(visitRes[i]?.results || [], e);
    if (span.continuation) return; // 같은 방문 안에서 진입 주소를 다시 연 것(새로 고침 등)
    const startMs = Date.parse(e.CreatedAt);
    const endMs = span.endMs;
    const lead = (leadsBySession.get(e.SessionId) || []).find((l) => {
      const t = Date.parse(l.SubmittedAt);
      return t >= startMs - 60000 && t <= endMs + VISIT_GAP_MS;
    });
    const d = detail.get(e.id) || {};
    const c = BY_UTM.get(e.UtmSource);
    visits.push({
      id: e.id,
      at: e.CreatedAt,
      ch: c?.ch || "",
      channel: c?.name || e.UtmSource,
      referrer: e.Referrer || "",
      refPath: d.RefPath || "",
      campaign: e.UtmCampaign || "",
      firstPage: e.Page || "",
      pages: span.pages,
      device: e.Device || "",
      app: d.InflowApp || "",
      region: e.Region || "",
      city: e.City || "",
      lead: lead
        ? { id: lead.id, name: lead.Name || "", at: lead.SubmittedAt }
        : null,
    });
  });
  return { visits, nextCursor };
}

// 진입 행을 기준으로 방문 구간을 자른다. 진입 바로 앞 30분 안에 같은 바이럴 진입이 있으면 이어진 방문이다.
export function visitSpan(rows, entry) {
  const sorted = [...rows].sort((a, b) =>
    a.CreatedAt === b.CreatedAt
      ? String(a.id).localeCompare(String(b.id))
      : a.CreatedAt < b.CreatedAt
        ? -1
        : 1,
  );
  let idx = sorted.findIndex((r) => r.id === entry.id);
  const startMs = Date.parse(entry.CreatedAt);
  if (idx < 0) return { pages: 1, endMs: startMs, continuation: false };
  const prev = sorted[idx - 1];
  if (
    prev &&
    startMs - Date.parse(prev.CreatedAt) <= VISIT_GAP_MS &&
    prev.UtmSource === entry.UtmSource
  ) {
    return { pages: 0, endMs: startMs, continuation: true };
  }
  let pages = 1;
  let lastMs = startMs;
  for (let j = idx + 1; j < sorted.length; j += 1) {
    const t = Date.parse(sorted[j].CreatedAt);
    if (t - lastMs > VISIT_GAP_MS) break;
    pages += 1;
    lastMs = t;
  }
  return { pages, endMs: lastMs, continuation: false };
}
