// Meta Ads — D1 영속화 + cron 백필
//
// 핵심 원칙:
// - 어드민 페이지 = D1 read-only (Meta API 직접 호출 X)
// - Meta API 호출은 cron 또는 명시적 backfill 만
// - 같은 날짜·엔티티는 UPSERT (UNIQUE INDEX 기반 REPLACE)
// - rate limit 도달 시 텔레그램 + MetaSyncLog 기록 후 종료
//
// 광고계정 timezone = Asia/Seoul, 데이터는 광고계정 timezone 기준 일자
// 따라서 별도 timezone 변환 불필요 (Meta가 date_start 기준으로 보냄)

import { jsonOk, jsonError } from "../lib/response.js";
import { verifyAdmin, timingSafeEqual } from "../lib/auth.js";
import { notifyTelegram } from "../lib/telegram.js";
import { generateId, d1Create, d1Update } from "../lib/d1.js";
import { edgeCacheGet, edgeCachePut } from "../lib/edge-cache.js";

const META_API_VERSION = "v18.0";
// Graph 호출 하나가 걸려도 cron 이 끝없이 기다리지 않게 한다. 기간 인사이트는 수 초가 걸리므로 넉넉히 둔다
const META_FETCH_TIMEOUT_MS = 30000;
function metaFetch(url) {
  return fetch(url, { signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS) });
}
const CAMPAIGN_FIELDS = "campaign_id,campaign_name";
const AD_FIELDS = "ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name";
const INSIGHT_METRICS = [
  "impressions",
  "clicks",
  "spend",
  "ctr",
  "cpc",
  "reach",
  "frequency",
  "actions",
  "inline_link_clicks",
  "unique_clicks",
  "unique_inline_link_clicks",
  "cost_per_inline_link_click",
  "video_p25_watched_actions",
  "video_p50_watched_actions",
  "video_p75_watched_actions",
  "video_p100_watched_actions",
  "video_avg_time_watched_actions",
  "video_thruplay_watched_actions",
  // 후킹 성능은 이 둘로 본다. 노출 대비 2초를 넘긴 비율이 첫 화면이 붙잡았는지를 말한다
  "video_play_actions",
  "video_continuous_2_sec_watched_actions",
].join(",");
const CAMPAIGN_META_FIELDS =
  "id,name,status,objective,daily_budget,lifetime_budget";
const AD_META_FIELDS =
  "id,name,status,effective_status,campaign{id,name,status,effective_status},adset{id,name,status,effective_status},creative{id,thumbnail_url,object_type,video_id,image_url,asset_feed_spec{bodies,titles,call_to_action_types,link_urls},object_story_spec{link_data{message,name,link,call_to_action},video_data{message,title,call_to_action}}}";
const AD_META_FIELDS_FALLBACK =
  "id,name,status,effective_status,campaign{id,name,status,effective_status},adset{id,name,status,effective_status},creative{id,thumbnail_url,object_type,video_id,image_url}";

// ─── 어드민 라우터 ────────────────────────────────────────
export async function handleMetaAds(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/meta-ads/, "") || "/";

  // internal secret 으로 verifyAdmin 우회 (수동 백필·cron self-fetch 프리워밍용)
  // 허용 경로: POST /backfill(기존) + GET /overview(cron 프리워밍 refresh=1).
  // overview 는 read-only 이고 secret 은 서버 내부에만 존재 → 노출 위험 없음.
  const internalSecret = request.headers.get("x-internal-secret") || "";
  const internalSecretOk =
    !!env.META_INTERNAL_SECRET &&
    timingSafeEqual(internalSecret, env.META_INTERNAL_SECRET);
  const isBackfillRoute =
    (path === "/backfill" || path === "/backfill-lead-weekly") &&
    request.method === "POST";
  const isOverviewGet = path === "/overview" && request.method === "GET";
  const internalOk = internalSecretOk && (isBackfillRoute || isOverviewGet);

  if (!internalOk && !(await verifyAdmin(request, env))) {
    return jsonError(401, "Unauthorized");
  }

  // GET /api/meta-ads/overview?days=30 — 12개 분리 호출을 1회로 통합(서버측 병합)
  // + 30분 엣지 캐시. Meta 데이터는 하루 1회 cron 동기화라 캐시 안전.
  // 어드민 로드 시 12 round-trip(이중 홉 Vercel→Worker) → 1 round-trip 으로 단축.
  if (path === "/overview" && request.method === "GET") {
    return getOverview(request, env, ctx);
  }

  // GET /api/meta-ads/summary?days=30 — D1 read-only
  if (path === "/summary" && request.method === "GET") {
    return getSummary(request, env);
  }

  // GET /api/meta-ads/campaigns?days=30 — 캠페인별 집계
  if (path === "/campaigns" && request.method === "GET") {
    return listCampaigns(request, env);
  }

  // GET /api/meta-ads/daily?days=30 — 일별 추이
  if (path === "/daily" && request.method === "GET") {
    return listDaily(request, env);
  }

  // GET /api/meta-ads/sync-log — 최근 동기화 이력
  if (path === "/sync-log" && request.method === "GET") {
    return listSyncLog(env);
  }

  // GET /api/meta-ads/ads?range=30&sort=spend&order=top — 광고별 효율
  if (path === "/ads" && request.method === "GET") {
    return listAds(request, env);
  }

  // GET /api/meta-ads/breakdown?range=30&dim=platform — 분해 통계
  if (path === "/breakdown" && request.method === "GET") {
    return listBreakdown(request, env);
  }

  // GET /api/meta-ads/thumbs?ids=a,b,c — 크리에이티브 썸네일의 R2 공개 URL
  // D1 의 fbcdn URL 은 서명 URL(oe, 발급 ~7일)이라 며칠이면 전부 깨진다.
  // R2 로 한 번 복사해 고정하고, 어드민은 R2 공개 URL 을 <img src> 로 쓴다.
  //
  // 왜 이미지 프록시가 아니라 URL 목록인가: <img> 는 Authorization 헤더를 못 보내고
  // 어드민 인증은 localStorage 토큰 경로에 의존한다. 인증이 필요한 URL 을 src 로
  // 쓰면 이미지 요청만 401 로 떨어져 아무것도 안 보인다. 그래서 인증이 되는
  // fetch 로 URL 만 받아오고 이미지는 공개 버킷에서 읽는다.
  if (path === "/thumbs" && request.method === "GET") {
    return getAdThumbUrls(request, env);
  }

  // GET /api/meta-ads/video-curves?range=7&ids=a,b — 영상 광고의 초 단위 시청 유지 곡선.
  // 화면의 기간·광고만 insights 한 번으로 받고 캐시에 둔다(D1 에 쌓지 않는다)
  if (path === "/video-curves" && request.method === "GET") {
    return getVideoCurves(request, env);
  }

  // GET /api/meta-ads/dow?range=30 — 요일별 집계
  if (path === "/dow" && request.method === "GET") {
    return listDow(request, env);
  }

  // GET /api/meta-ads/hour-heatmap?range=30 — 요일×시간대 히트맵
  if (path === "/hour-heatmap" && request.method === "GET") {
    return listHourHeatmap(request, env);
  }

  // GET /api/meta-ads/efficiency?range=30 — 효율 변화 추이 (CPM·CPC·CPL)
  if (path === "/efficiency" && request.method === "GET") {
    return getEfficiency(request, env);
  }

  // POST /api/meta-ads/backfill — 초기 백필 (2026-02-02 ~ 어제)
  if (path === "/backfill" && request.method === "POST") {
    return runBackfill(request, env, ctx);
  }

  if (path === "/backfill-lead-weekly" && request.method === "POST") {
    return runLeadWeeklyBackfill(env, ctx);
  }

  return jsonError(404, "Not Found");
}

// ─── Cron sync: 직전 3일 보정 + 오늘 KPI 잠정값 ──
// Meta 광고는 며칠 뒤에 전환이 소급 추가될 수 있어서 매일 3일치 UPSERT.
// 같은 (Date, Level, EntityId) 는 덮어쓰기라 row 수 안 늘어남, 수치만 보정.
// API 호출은 time_range 한 번에 처리라 비용 동일.
export async function runScheduledSync(env, ctx) {
  const end = kstToday();
  const start = kstDaysAgo(3);
  return syncRange(env, ctx, start, end, "cron");
}

// 동일 request 를 쿼리파라미터만 바꿔 복제 (breakdown dim 별 핸들러 재사용용)
function withQuery(request, extra) {
  const u = new URL(request.url);
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, String(v));
  return new Request(u.toString(), request);
}

// ─── 통합 개요 (12개 분리 호출 → 1회) + SWR 엣지 캐시 ──────
// 기존 핸들러 로직을 그대로 재사용(쿼리 중복/회귀 위험 0)하고 서버측에서 한 번에
// 병합. 각 하위 응답을 키별로 담아 프론트가 기존 필드(.campaigns/.rows/.cells/.logs)
// 를 그대로 쓰도록 형태 보존.
//
// SWR(stale-while-revalidate): 캐시가 논리적으로 만료(30분)됐어도 물리 보관(24h)된
// 옛 응답이 있으면 즉시 반환하고 재계산은 ctx.waitUntil 로 백그라운드 이연.
// → range=all(73KB) 콜드 첫 로드(~1초+, 완전콜드+부하 시 수초)를 사용자 체감에서 제거.
// cron sync 직후 prewarmOverviewCache 로 refresh=1 self-fetch → 완전 콜드도 없앰.
const OVERVIEW_FRESH_MS = 30 * 60 * 1000; // 이 안이면 즉시반환, 넘으면 stale+백그라운드갱신
const OVERVIEW_CACHE_TTL_S = 24 * 60 * 60; // 물리 보관 24h (stale 서빙 위해 길게)

// 캐시 키에 마지막 동기화 완료 시각을 넣는다. D1 은 하루 한 번(04:00 KST) 갱신되는데, 그 전에
// 계산해 둔 응답(예: 그날 새벽분만 담긴 「오늘」)이 24시간 보관되면서 다음 날 「어제」 요청에
// 그대로 나갔다(2026-11-21 아침 보고가 11/20 지출을 $250.63 대신 $17.2 로 보냄).
// 동기화가 끝나면 키가 바뀌므로 이전 계산은 쓰이지 않는다.
// v4: 광고 행에 링크 주소(linkUrl)를 더했다. 그 전에 계산한 응답에는 없으므로 다시 계산한다.
function overviewCacheKey(range, sort, order, syncTag = "") {
  return `https://meta-overview.internal/v4/${encodeURIComponent(syncTag || "nosync")}/${encodeURIComponent(range.startDate)}/${encodeURIComponent(range.endDate)}/${encodeURIComponent(sort)}/${encodeURIComponent(order)}`;
}
export async function lastSuccessfulSyncTag(env) {
  try {
    const row = await env.DB.prepare(
      `SELECT CompletedAt FROM MetaSyncLog
       WHERE Status = 'success'
       ORDER BY CompletedAt DESC LIMIT 1`,
    ).first();
    return row?.CompletedAt || "";
  } catch {
    return "";
  }
}
function overviewJsonResponse(body) {
  return new Response(body, {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
async function putOverviewCache(cache, cacheKey, body) {
  try {
    await cache.put(
      cacheKey,
      new Response(body, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": `max-age=${OVERVIEW_CACHE_TTL_S}`,
        },
      }),
    );
  } catch {}
}

async function getOverview(request, env, ctx) {
  const url = new URL(request.url);
  const range = resolveRangeFromQuery(url);
  const sort = url.searchParams.get("sort") || "spend";
  const order = url.searchParams.get("order") || "top";
  // refresh=1 (cron prewarm) → 캐시 무시하고 동기 재계산+저장. 캐시 키엔 미반영.
  const forceRefresh = url.searchParams.get("refresh") === "1";
  const cache = caches.default;
  const cacheKey = overviewCacheKey(
    range,
    sort,
    order,
    await lastSuccessfulSyncTag(env),
  );

  if (forceRefresh) {
    try {
      const body = await computeOverview(request, env, range);
      await putOverviewCache(cache, cacheKey, body);
      return overviewJsonResponse(body);
    } catch (e) {
      return jsonError(
        500,
        "overview failed: " + (e.message || "").slice(0, 100),
      );
    }
  }

  // SWR — 캐시에 뭐라도 있으면 신선도 판정
  let staleBody = null;
  try {
    const hit = await cache.match(cacheKey);
    if (hit) {
      staleBody = await hit.text();
      let cachedAt = 0;
      try {
        cachedAt = Date.parse(JSON.parse(staleBody)?.cachedAt || "") || 0;
      } catch {}
      const isFresh = cachedAt && Date.now() - cachedAt < OVERVIEW_FRESH_MS;
      if (isFresh) return overviewJsonResponse(staleBody);
      // stale → 옛값 즉시 반환 + 백그라운드 갱신
      if (ctx?.waitUntil) {
        ctx.waitUntil(
          computeOverview(request, env, range)
            .then((body) => putOverviewCache(cache, cacheKey, body))
            .catch(() => {}),
        );
        return overviewJsonResponse(staleBody);
      }
      // ctx 없으면 아래 동기 경로로 진행
    }
  } catch {}

  // 완전 콜드 (또는 ctx 없는 stale) → 동기 계산
  try {
    const body = await computeOverview(request, env, range);
    await putOverviewCache(cache, cacheKey, body);
    return overviewJsonResponse(body);
  } catch (e) {
    if (staleBody) return overviewJsonResponse(staleBody); // 갱신 실패 시 옛값 폴백
    return jsonError(
      500,
      "overview failed: " + (e.message || "").slice(0, 100),
    );
  }
}

// 12개 하위 핸들러를 서버측 Promise.all 1회 병합 → JSON 문자열 반환.
// sort/order/limit 등은 request.url 에 이미 반영되어 하위 핸들러가 그대로 읽음.
async function computeOverview(request, env, range) {
  const j = (resp) => resp.json();
  const [
    summary,
    campaigns,
    ads,
    efficiency,
    platform,
    position,
    device,
    ageGender,
    region,
    dow,
    hourHeatmap,
    syncLog,
    leadCpmWeekly,
  ] = await Promise.all([
    getSummary(request, env).then(j),
    listCampaigns(request, env).then(j),
    listAds(request, env).then(j),
    getEfficiency(request, env).then(j),
    listBreakdown(withQuery(request, { dim: "platform" }), env).then(j),
    listBreakdown(withQuery(request, { dim: "position" }), env).then(j),
    listBreakdown(withQuery(request, { dim: "device" }), env).then(j),
    listBreakdown(
      withQuery(request, { dim: "age_gender", limit: "30" }),
      env,
    ).then(j),
    listBreakdown(withQuery(request, { dim: "region" }), env).then(j),
    listDow(request, env).then(j),
    listHourHeatmap(request, env).then(j),
    listSyncLog(env).then(j),
    getLeadCpmWeekly(env).catch(() => null),
  ]);

  return JSON.stringify({
    ok: true,
    range,
    summary,
    campaigns,
    ads,
    efficiency,
    breakdown: { platform, position, device, age_gender: ageGender, region },
    dow,
    hourHeatmap,
    syncLog,
    leadCpmWeekly,
    cachedAt: new Date().toISOString(),
  });
}

// ─── cron sync 직후 캐시 프리워밍 (완전 콜드 제거) ──────────
// 주요 필터의 overview 를 self-fetch(refresh=1) 로 미리 채운다. self-fetch 라
// 각 요청이 독립 subrequest 예산을 가져(콜드 계산은 하위 invocation에서 소비),
// cron invocation 은 fetch 개수(≈6)만 소비 → Free plan subrequest 한도(50) 안전.
export async function prewarmOverviewCache(env) {
  if (!env.META_INTERNAL_SECRET) return { ok: false, reason: "no secret" };
  const ranges = ["all", "30", "today", "cur-month", "7", "prev-month"];
  const origin = "https://admin.day1design.co.kr";
  let done = 0;
  for (const rg of ranges) {
    const u = `${origin}/api/meta-ads/overview?range=${rg}&sort=spend&order=top&limit=20&refresh=1`;
    try {
      const r = await fetch(u, {
        headers: { "x-internal-secret": env.META_INTERNAL_SECRET },
        signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS),
      });
      if (r.ok) done++;
    } catch {}
  }
  return { ok: true, prewarmed: done, total: ranges.length };
}

// ─── 사용자 응답 (D1 read-only) ───────────────────────────
async function getSummary(request, env) {
  const url = new URL(request.url);
  const range = resolveRangeFromQuery(url);
  const { startDate, endDate } = range;

  try {
    // account 레벨 일별 합계 (영상 메트릭 포함)
    const totals = await env.DB.prepare(
      `SELECT
         COALESCE(SUM(Impressions), 0) AS Impressions,
         COALESCE(SUM(Clicks), 0) AS Clicks,
         COALESCE(SUM(LinkClicks), 0) AS LinkClicks,
         COALESCE(SUM(Spend), 0) AS Spend,
         COALESCE(SUM(Reach), 0) AS Reach,
         COALESCE(SUM(Leads), 0) AS Leads,
         COALESCE(SUM(VideoP25Watched), 0) AS VideoP25,
         COALESCE(SUM(VideoP50Watched), 0) AS VideoP50,
         COALESCE(SUM(VideoP75Watched), 0) AS VideoP75,
         COALESCE(SUM(VideoP100Watched), 0) AS VideoP100,
         COALESCE(SUM(ThruPlay), 0) AS ThruPlay,
         COALESCE(AVG(NULLIF(VideoAvgWatchSec, 0)), 0) AS AvgWatchSec,
         COUNT(DISTINCT Date) AS Days
       FROM MetaAdsDaily
       WHERE Level = 'account' AND Date BETWEEN ? AND ?`,
    )
      .bind(startDate, endDate)
      .first();

    // 마지막 동기화 시각
    const lastSync = await env.DB.prepare(
      `SELECT CompletedAt FROM MetaSyncLog
       WHERE Status = 'success'
       ORDER BY CompletedAt DESC LIMIT 1`,
    ).first();

    const imps = Number(totals?.Impressions || 0);
    const clicks = Number(totals?.Clicks || 0);
    const spend = Number(totals?.Spend || 0);
    return jsonOk({
      range,
      summary: {
        impressions: imps,
        clicks,
        linkClicks: Number(totals?.LinkClicks || 0),
        spend,
        reach: Number(totals?.Reach || 0),
        leads: Number(totals?.Leads || 0),
        ctr: imps > 0 ? clicks / imps : 0,
        cpc: clicks > 0 ? spend / clicks : 0,
        cpl: Number(totals?.Leads || 0) > 0 ? spend / Number(totals.Leads) : 0,
        videoP25: Number(totals?.VideoP25 || 0),
        videoP50: Number(totals?.VideoP50 || 0),
        videoP75: Number(totals?.VideoP75 || 0),
        videoP100: Number(totals?.VideoP100 || 0),
        thruPlay: Number(totals?.ThruPlay || 0),
        avgWatchSec: Number(totals?.AvgWatchSec || 0),
      },
      lastSyncedAt: lastSync?.CompletedAt || "",
    });
  } catch (e) {
    return jsonError(500, "summary failed: " + (e.message || "").slice(0, 100));
  }
}

async function listCampaigns(request, env) {
  const url = new URL(request.url);
  const range = resolveRangeFromQuery(url);
  const { startDate, endDate } = range;

  try {
    const res = await env.DB.prepare(
      `SELECT
         EntityId,
         MAX(EntityName) AS EntityName,
         MAX(Status) AS Status,
         MAX(Objective) AS Objective,
         SUM(Impressions) AS Impressions,
         SUM(Clicks) AS Clicks,
         SUM(LinkClicks) AS LinkClicks,
         SUM(Spend) AS Spend,
         SUM(Reach) AS Reach,
         SUM(Leads) AS Leads,
         COUNT(*) AS DayCount
       FROM MetaAdsDaily
       WHERE Level = 'campaign' AND Date BETWEEN ? AND ?
       GROUP BY EntityId
       ORDER BY Spend DESC
       LIMIT 500`,
    )
      .bind(startDate, endDate)
      .all();
    const campaigns = (res.results || []).map((r) => {
      const imps = Number(r.Impressions || 0);
      const clicks = Number(r.Clicks || 0);
      const spend = Number(r.Spend || 0);
      const leads = Number(r.Leads || 0);
      return {
        id: r.EntityId,
        name: r.EntityName || "",
        status: r.Status || "",
        objective: r.Objective || "",
        impressions: imps,
        clicks,
        linkClicks: Number(r.LinkClicks || 0),
        spend,
        reach: Number(r.Reach || 0),
        leads,
        ctr: imps > 0 ? clicks / imps : 0,
        cpc: clicks > 0 ? spend / clicks : 0,
        cpl: leads > 0 ? spend / leads : 0,
      };
    });
    return jsonOk({ range, campaigns });
  } catch (e) {
    return jsonError(
      500,
      "campaigns failed: " + (e.message || "").slice(0, 100),
    );
  }
}

async function listDaily(request, env) {
  const url = new URL(request.url);
  const range = resolveRangeFromQuery(url);
  const { startDate, endDate } = range;

  try {
    const res = await env.DB.prepare(
      `SELECT
         Date,
         SUM(Impressions) AS Impressions,
         SUM(Clicks) AS Clicks,
         SUM(Spend) AS Spend,
         SUM(Leads) AS Leads
       FROM MetaAdsDaily
       WHERE Level = 'account' AND Date BETWEEN ? AND ?
       GROUP BY Date
       ORDER BY Date ASC
       LIMIT 1000`,
    )
      .bind(startDate, endDate)
      .all();
    return jsonOk({
      range,
      rows: (res.results || []).map((r) => ({
        date: r.Date,
        impressions: Number(r.Impressions || 0),
        clicks: Number(r.Clicks || 0),
        spend: Number(r.Spend || 0),
        leads: Number(r.Leads || 0),
      })),
    });
  } catch (e) {
    return jsonError(500, "daily failed: " + (e.message || "").slice(0, 100));
  }
}

async function listSyncLog(env) {
  try {
    const res = await env.DB.prepare(
      `SELECT SyncType, Status, DateRangeStart, DateRangeEnd,
              ApiCallsUsed, RecordsUpdated, ErrorCode, ErrorMessage,
              StartedAt, CompletedAt
       FROM MetaSyncLog
       ORDER BY CreatedAt DESC LIMIT 30`,
    ).all();
    return jsonOk({ logs: res.results || [] });
  } catch (e) {
    return jsonError(500, "sync log failed");
  }
}

// ─── 광고별 효율 (Ad Level) ────────────────────────────
// 영상 유지 곡선을 비율까지 계산해 돌려준다.
//
// 원수치만 주면 화면과 분석기가 각자 나눗셈을 해서 서로 다른 값을 말한다.
// 재생 대비 25% 도달률이 후킹 성능을 가장 잘 드러낸다 — 첫 구간을 못 넘기면
// 그 뒤 지표는 볼 필요가 없다.
function buildVideoBlock(r, impressions) {
  const plays = Number(r.VideoPlays || 0);
  const p25 = Number(r.VideoP25 || 0);
  const p50 = Number(r.VideoP50 || 0);
  const p75 = Number(r.VideoP75 || 0);
  const p100 = Number(r.VideoP100 || 0);
  if (!plays && !p25 && !Number(r.ThruPlay || 0)) return null;
  const rate = (a, b) => (b > 0 ? Number((a / b).toFixed(4)) : null);
  // 길이를 알면 "25% 지점"을 초로 말할 수 있다. 길이가 다른 소재를 같은 칸에 놓고
  // 비교하는 것을 막아 주고, 평균 시청초가 영상의 어디까지인지도 드러난다
  const lengthSec = Number(r.VideoLengthSec || 0);
  const avgWatchSec = Number(Number(r.VideoAvgWatchSec || 0).toFixed(2));
  const atSec = (ratio) =>
    lengthSec > 0 ? Number((lengthSec * ratio).toFixed(1)) : null;

  return {
    plays,
    twoSecViews: Number(r.Video2SecViews || 0),
    p25,
    p50,
    p75,
    p100,
    thruPlay: Number(r.ThruPlay || 0),
    avgWatchSec,
    lengthSec: lengthSec > 0 ? Number(lengthSec.toFixed(1)) : null,
    p25Sec: atSec(0.25),
    p50Sec: atSec(0.5),
    p75Sec: atSec(0.75),
    // 평균 시청이 영상의 몇 %까지인지. 길이가 없으면 초만으로는 판단할 수 없다
    avgWatchRatio:
      lengthSec > 0 ? Number((avgWatchSec / lengthSec).toFixed(4)) : null,
    playRate: rate(plays, impressions),
    p25OfPlays: rate(p25, plays),
    p50OfPlays: rate(p50, plays),
    p75OfPlays: rate(p75, plays),
    completionRate: rate(p100, plays),
  };
}

async function listAds(request, env) {
  const url = new URL(request.url);
  const range = resolveRangeFromQuery(url);
  const sortField = (url.searchParams.get("sort") || "spend").toLowerCase();
  const order = (url.searchParams.get("order") || "top").toLowerCase();
  const limit = Math.max(
    1,
    Math.min(200, parseInt(url.searchParams.get("limit") || "20", 10) || 20),
  );
  // 페이지네이션. 광고가 늘어도 한 번에 다 긁지 않도록 offset 을 받는다
  const offset = Math.min(
    10000,
    Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0),
  );
  const sortMap = {
    spend: "Spend",
    cpl: "CPL",
    ctr: "Ctr",
    impressions: "Impressions",
    leads: "Leads",
  };
  const sortCol = sortMap[sortField] || "Spend";
  const direction = order === "bottom" ? "ASC" : "DESC";

  try {
    const res = await env.DB.prepare(
      `SELECT
         AdId,
         MAX(AdName) AS AdName,
         MAX(AdsetId) AS AdsetId,
         MAX(AdsetName) AS AdsetName,
         MAX(CampaignId) AS CampaignId,
         MAX(CampaignName) AS CampaignName,
         MAX(CreativeId) AS CreativeId,
         MAX(CreativeType) AS CreativeType,
         MAX(a.VideoId) AS VideoId,
         MAX(v.LengthSec) AS VideoLengthSec,
         MAX(ThumbnailUrl) AS ThumbnailUrl,
         MAX(CreativeLinkUrl) AS CreativeLinkUrl,
         MAX(Status) AS Status,
         SUM(Impressions) AS Impressions,
         SUM(Clicks) AS Clicks,
         SUM(LinkClicks) AS LinkClicks,
         SUM(Spend) AS Spend,
         SUM(Reach) AS Reach,
         SUM(Leads) AS Leads,
         SUM(ThruPlay) AS ThruPlay,
         SUM(VideoPlays) AS VideoPlays,
         SUM(Video2SecViews) AS Video2SecViews,
         SUM(VideoP25Watched) AS VideoP25,
         SUM(VideoP50Watched) AS VideoP50,
         SUM(VideoP75Watched) AS VideoP75,
         SUM(VideoP100Watched) AS VideoP100,
         -- 평균 시청초는 단순 평균이 아니라 재생 수로 가중해야 한다.
         -- 재생 10회짜리 날과 1000회짜리 날을 같은 무게로 더하면 값이 왜곡된다
         CASE WHEN SUM(VideoPlays) > 0
              THEN SUM(VideoAvgWatchSec * VideoPlays) / SUM(VideoPlays)
              ELSE 0 END AS VideoAvgWatchSec,
         CASE WHEN SUM(Impressions) > 0
              THEN CAST(SUM(Clicks) AS REAL) / SUM(Impressions) * 100
              ELSE 0 END AS Ctr,
         CASE WHEN SUM(LinkClicks) > 0
              THEN SUM(Spend) / SUM(LinkClicks)
              ELSE 0 END AS Cpc,
         CASE WHEN SUM(Leads) > 0
              THEN SUM(Spend) / SUM(Leads)
              ELSE 0 END AS CPL
       FROM MetaAdsAd a
       LEFT JOIN MetaVideos v ON v.VideoId = a.VideoId
       WHERE Date BETWEEN ? AND ?
       GROUP BY AdId
       HAVING Impressions > 0
       ORDER BY ${sortCol} ${direction}
       LIMIT ? OFFSET ?`,
    )
      .bind(range.startDate, range.endDate, limit, offset)
      .all();

    // 총 개수를 함께 준다. 이게 없으면 호출한 쪽이 마지막 페이지인지 알 수 없다
    const countRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT AdId FROM MetaAdsAd
          WHERE Date BETWEEN ? AND ?
          GROUP BY AdId
         HAVING SUM(Impressions) > 0
       )`,
    )
      .bind(range.startDate, range.endDate)
      .first();

    const ads = (res.results || []).map((r) => {
      const imps = Number(r.Impressions || 0);
      const clicks = Number(r.Clicks || 0);
      const spend = Number(r.Spend || 0);
      const leads = Number(r.Leads || 0);
      return {
        adId: String(r.AdId || ""),
        adName: String(r.AdName || ""),
        adsetId: String(r.AdsetId || ""),
        adsetName: String(r.AdsetName || ""),
        campaignId: String(r.CampaignId || ""),
        campaignName: String(r.CampaignName || ""),
        creativeId: String(r.CreativeId || ""),
        creativeType: String(r.CreativeType || ""),
        videoId: String(r.VideoId || ""),
        thumbnailUrl: String(r.ThumbnailUrl || ""),
        // 광고가 보내는 주소(예: /lp/all). 유입통계의 랜딩 이름으로 그 랜딩 광고를 찾을 때 쓴다
        linkUrl: String(r.CreativeLinkUrl || ""),
        status: String(r.Status || ""),
        impressions: imps,
        clicks,
        linkClicks: Number(r.LinkClicks || 0),
        spend,
        reach: Number(r.Reach || 0),
        leads,
        thruPlay: Number(r.ThruPlay || 0),
        ctr: imps > 0 ? clicks / imps : 0,
        cpc: clicks > 0 ? spend / clicks : 0,
        cpl: leads > 0 ? spend / leads : 0,
        // 영상 유지 곡선. 어디서 사람이 떠나는지는 이 값들로만 보인다.
        // 비율까지 여기서 내주면 화면과 분석기가 같은 기준으로 읽는다
        video: buildVideoBlock(r, imps),
      };
    });
    return jsonOk({
      range,
      ads,
      page: {
        limit,
        offset,
        total: Number(countRow?.n || 0),
        hasMore: offset + ads.length < Number(countRow?.n || 0),
      },
    });
  } catch (e) {
    return jsonError(500, "ads failed: " + (e.message || "").slice(0, 100));
  }
}

// ─── breakdown (5종) 통계 ──────────────────────────────
async function listBreakdown(request, env) {
  const url = new URL(request.url);
  const range = resolveRangeFromQuery(url);
  const dim = String(url.searchParams.get("dim") || "platform");
  const limit = Math.max(
    1,
    Math.min(50, parseInt(url.searchParams.get("limit") || "20", 10) || 20),
  );
  try {
    const res = await env.DB.prepare(
      `SELECT
         DimensionValue,
         MAX(DimensionSub) AS DimensionSub,
         SUM(Impressions) AS Impressions,
         SUM(Clicks) AS Clicks,
         SUM(LinkClicks) AS LinkClicks,
         SUM(Spend) AS Spend,
         SUM(Reach) AS Reach,
         SUM(Leads) AS Leads
       FROM MetaAdsBreakdown
       WHERE Date BETWEEN ? AND ? AND Dimension = ?
       GROUP BY DimensionValue
       ORDER BY Spend DESC
       LIMIT ?`,
    )
      .bind(range.startDate, range.endDate, dim, limit)
      .all();
    const rows = (res.results || []).map((r) => {
      const imps = Number(r.Impressions || 0);
      const clicks = Number(r.Clicks || 0);
      const spend = Number(r.Spend || 0);
      const leads = Number(r.Leads || 0);
      return {
        value: String(r.DimensionValue || ""),
        sub: String(r.DimensionSub || ""),
        impressions: imps,
        clicks,
        linkClicks: Number(r.LinkClicks || 0),
        spend,
        reach: Number(r.Reach || 0),
        leads,
        ctr: imps > 0 ? clicks / imps : 0,
        cpc: clicks > 0 ? spend / clicks : 0,
        cpl: leads > 0 ? spend / leads : 0,
      };
    });
    return jsonOk({ range, dimension: dim, rows });
  } catch (e) {
    return jsonError(
      500,
      "breakdown failed: " + (e.message || "").slice(0, 100),
    );
  }
}

// ─── 요일별 집계 (account 일별 → strftime 요일 추출) ───
async function listDow(request, env) {
  const url = new URL(request.url);
  const range = resolveRangeFromQuery(url);
  try {
    const res = await env.DB.prepare(
      `SELECT
         strftime('%w', Date) AS Dow,
         SUM(Impressions) AS Impressions,
         SUM(Clicks) AS Clicks,
         SUM(Spend) AS Spend,
         SUM(Leads) AS Leads,
         COUNT(*) AS Days
       FROM MetaAdsDaily
       WHERE Level = 'account' AND Date BETWEEN ? AND ?
       GROUP BY Dow
       ORDER BY Dow
       LIMIT 7`,
    )
      .bind(range.startDate, range.endDate)
      .all();
    const rows = (res.results || []).map((r) => {
      const imps = Number(r.Impressions || 0);
      const clicks = Number(r.Clicks || 0);
      const spend = Number(r.Spend || 0);
      const leads = Number(r.Leads || 0);
      return {
        dow: Number(r.Dow), // 0=일, 1=월, ...
        impressions: imps,
        clicks,
        spend,
        leads,
        days: Number(r.Days || 0),
        ctr: imps > 0 ? clicks / imps : 0,
        cpc: clicks > 0 ? spend / clicks : 0,
        cpl: leads > 0 ? spend / leads : 0,
      };
    });
    return jsonOk({ range, rows });
  } catch (e) {
    return jsonError(500, "dow failed: " + (e.message || "").slice(0, 100));
  }
}

// ─── 시간대 × 요일 히트맵 (hour breakdown × date의 요일) ───
async function listHourHeatmap(request, env) {
  const url = new URL(request.url);
  const range = resolveRangeFromQuery(url);
  try {
    const res = await env.DB.prepare(
      `SELECT
         strftime('%w', Date) AS Dow,
         DimensionValue AS Hour,
         SUM(Impressions) AS Impressions,
         SUM(Clicks) AS Clicks,
         SUM(Spend) AS Spend,
         SUM(Leads) AS Leads
       FROM MetaAdsBreakdown
       WHERE Dimension = 'hour' AND Date BETWEEN ? AND ?
       GROUP BY Dow, Hour
       ORDER BY Dow, Hour
       LIMIT 200`,
    )
      .bind(range.startDate, range.endDate)
      .all();
    const cells = (res.results || []).map((r) => ({
      dow: Number(r.Dow),
      hour: Number(r.Hour),
      impressions: Number(r.Impressions || 0),
      clicks: Number(r.Clicks || 0),
      spend: Number(r.Spend || 0),
      leads: Number(r.Leads || 0),
    }));
    return jsonOk({ range, cells });
  } catch (e) {
    return jsonError(
      500,
      "hour heatmap failed: " + (e.message || "").slice(0, 100),
    );
  }
}

// ─── 효율 변화 추이 (CPM/CPC/CPL + 전기 대비) ───────────
async function getEfficiency(request, env) {
  const url = new URL(request.url);
  const range = resolveRangeFromQuery(url);
  const { startDate, endDate } = range;

  // 이전 동일 기간 (전기) 계산
  const days = daysBetween(startDate, endDate);
  const prevEnd = addDays(startDate, -1);
  const prevStart = addDays(prevEnd, -(days - 1));

  try {
    const curr = await aggregateLeadCampaigns(env, startDate, endDate);
    const prev = await aggregateLeadCampaigns(env, prevStart, prevEnd);

    // 일별 시계열 (CPM/CPC/CPL) — 잠재고객 캠페인(랜딩·양식)만. 트래픽 캠페인의 싼 노출이
    // 섞이면 입찰 단가가 그대로여도 CPM 이 크게 오른 것처럼 보인다(2026-11-17 실측).
    const seriesRes = await env.DB.prepare(
      `SELECT
         Date,
         SUM(Impressions) AS Impressions,
         SUM(Clicks) AS Clicks,
         SUM(LinkClicks) AS LinkClicks,
         SUM(Spend) AS Spend,
         SUM(Leads) AS Leads
       FROM MetaAdsDaily
       WHERE Level = 'campaign' AND Date BETWEEN ? AND ?
         AND Objective IN (${LEAD_OBJECTIVES.map(() => "?").join(", ")})
       GROUP BY Date
       ORDER BY Date ASC
       LIMIT 800`,
    )
      .bind(startDate, endDate, ...LEAD_OBJECTIVES)
      .all();
    const daily = (seriesRes.results || []).map((r) => {
      const imps = Number(r.Impressions || 0);
      const clicks = Number(r.Clicks || 0);
      const linkClicks = Number(r.LinkClicks || 0);
      const spend = Number(r.Spend || 0);
      const leads = Number(r.Leads || 0);
      return {
        date: r.Date,
        cpm: imps > 0 ? (spend / imps) * 1000 : 0,
        cpc: linkClicks > 0 ? spend / linkClicks : 0,
        cpl: leads > 0 ? spend / leads : 0,
        impressions: imps,
        clicks,
        spend,
        leads,
      };
    });

    return jsonOk({
      range,
      previous: { startDate: prevStart, endDate: prevEnd },
      current: curr,
      prevTotals: prev,
      daily,
    });
  } catch (e) {
    return jsonError(
      500,
      "efficiency failed: " + (e.message || "").slice(0, 100),
    );
  }
}

// ─── 잠재고객 캠페인 주별 노출 단가 (트래픽 제외 · 최근 13주) ──
// 같은 예산으로 사는 노출이 줄었는지(입찰 단가 변화)를 본다. 기간 필터와 무관하게
// 어제까지 13주(월~일)를 돌려준다. 접수·리드는 CPL 로 따로 보므로 넣지 않는다.
const LEAD_OBJECTIVES = ["OUTCOME_LEADS", "LEAD_GENERATION"];
export async function getLeadCpmWeekly(env, weeks = 13, end = kstYesterday()) {
  const weekday = (new Date(end + "T00:00:00Z").getUTCDay() + 6) % 7; // 월=0
  const start = addDays(end, -weekday - 7 * (weeks - 1));
  const { results = [] } = await env.DB.prepare(
    `SELECT Date, SUM(Spend) AS Spend, SUM(Impressions) AS Impressions
       FROM MetaAdsDaily
      WHERE Level = 'campaign' AND Date BETWEEN ? AND ?
        AND Objective IN (${LEAD_OBJECTIVES.map(() => "?").join(", ")})
      GROUP BY Date
      ORDER BY Date
      LIMIT 100`,
  )
    .bind(start, end, ...LEAD_OBJECTIVES)
    .all();
  const rows = Array.from({ length: weeks }, (_, i) => {
    const ws = addDays(start, 7 * i);
    const we = addDays(ws, 6);
    return {
      start: ws,
      end: we < end ? we : end,
      days: Math.min(7, daysBetween(ws, end)),
      spend: 0,
      impressions: 0,
      placements: [],
      reach: null,
    };
  });
  const weekAt = (date) => {
    const w = rows[Math.floor((daysBetween(start, date) - 1) / 7)];
    return w && w.start === date ? w : null;
  };
  for (const r of results) {
    const w = rows[Math.floor((daysBetween(start, r.Date) - 1) / 7)];
    if (!w) continue;
    w.spend += Number(r.Spend || 0);
    w.impressions += Number(r.Impressions || 0);
  }
  // 동기화가 주 단위(월요일 날짜)로 저장한 게재 위치·도달. 도달은 하루 값을 더할 수 없다.
  // 주 시작일로 자리를 찾으므로 정렬하지 않는다(13주 × 위치 약 15곳 ≈ 200행 < LIMIT).
  const [pos, reach] = await Promise.all([
    env.DB.prepare(
      `SELECT Date, DimensionSub AS Platform, DimensionValue AS Position, Spend, Impressions
         FROM MetaAdsBreakdown
        WHERE Date BETWEEN ? AND ? AND Dimension = 'lead_position_week'
        LIMIT 600`,
    )
      .bind(start, end)
      .all(),
    env.DB.prepare(
      `SELECT Date, Spend, Impressions, Reach
         FROM MetaAdsBreakdown
        WHERE Date BETWEEN ? AND ? AND Dimension = 'lead_week' AND DimensionValue = 'all'
        LIMIT 30`,
    )
      .bind(start, end)
      .all(),
  ]);
  for (const r of pos.results || []) {
    const w = weekAt(r.Date);
    if (!w) continue;
    w.placements.push({
      key: `${r.Platform}/${r.Position}`,
      spend: Number(r.Spend || 0),
      impressions: Number(r.Impressions || 0),
    });
  }
  for (const r of reach.results || []) {
    const w = weekAt(r.Date);
    const people = Number(r.Reach || 0);
    if (!w || people <= 0) continue;
    w.reach = {
      people,
      frequency: Number(r.Impressions || 0) / people,
      costPer1000: (Number(r.Spend || 0) / people) * 1000,
    };
  }
  return {
    start,
    end,
    weeks: rows.map((w) => ({
      ...w,
      partial: w.days < 7,
      cpm: w.impressions > 0 ? (w.spend / w.impressions) * 1000 : 0,
      impPer100: w.spend > 0 ? (w.impressions / w.spend) * 100 : 0,
    })),
  };
}

// 잠재고객 캠페인만 주 단위(월~일)로 받는다: 도달·빈도(②)와 게재 위치별 CPM(①).
// 계정 전체 위치 분해에는 트래픽 캠페인이 섞여 입찰 단가 판독이 흐려진다. Meta 호출 2건.
const LEAD_FILTER = [
  { field: "campaign.objective", operator: "IN", value: LEAD_OBJECTIVES },
];
function mondayOf(ymd) {
  const weekday = (new Date(ymd + "T00:00:00Z").getUTCDay() + 6) % 7;
  return addDays(ymd, -weekday);
}
export async function fetchLeadWeekly(token, accountId, startDate, endDate) {
  const since = mondayOf(startDate);
  const opts = { timeIncrement: 7, filtering: LEAD_FILTER };
  const weeks = await fetchBreakdown(token, accountId, since, endDate, "", opts);
  const positions = await fetchBreakdown(
    token,
    accountId,
    since,
    endDate,
    "publisher_platform,platform_position",
    opts,
  );
  return { weeks, positions };
}
export function buildLeadWeeklyStmts(env, { weeks = [], positions = [] }, fetchedAt) {
  const stmts = [];
  for (const row of weeks) {
    if (!row.date_start) continue;
    stmts.push(
      buildBreakdownStmt(env, {
        Date: row.date_start,
        Dimension: "lead_week",
        DimensionValue: "all",
        DimensionSub: "",
        ...mapInsight(row),
        VideoPlays: null,
        FetchedAt: fetchedAt,
      }),
    );
  }
  for (const row of positions) {
    if (!row.date_start || !row.platform_position) continue;
    stmts.push(
      buildBreakdownStmt(env, {
        Date: row.date_start,
        Dimension: "lead_position_week",
        DimensionValue: row.platform_position,
        DimensionSub: row.publisher_platform || "",
        ...mapInsight(row),
        VideoPlays: null,
        FetchedAt: fetchedAt,
      }),
    );
  }
  return stmts;
}

// 지난 13주의 주별 도달·게재 위치만 다시 받는다(Meta 호출 2건, 다른 지표는 건드리지 않는다).
async function runLeadWeeklyBackfill(env, ctx, weeks = 13) {
  const token = String(env.META_AD_ACCESS_TOKEN || "").trim();
  const accountId = String(env.META_AD_ACCOUNT_ID || "").trim();
  if (!token || !accountId) return jsonError(500, "META_AD_* env not configured");
  const end = kstYesterday();
  const start = addDays(mondayOf(end), -7 * (weeks - 1));
  try {
    const data = await fetchLeadWeekly(token, accountId, start, end);
    const stmts = buildLeadWeeklyStmts(env, data, new Date().toISOString());
    await runBatch(env, stmts, "day1design");
    ctx?.waitUntil(prewarmOverviewCache(env).catch(() => null));
    return jsonOk({
      status: "success",
      range: { start, end },
      weeks: data.weeks.length,
      positions: data.positions.length,
      recordsUpdated: stmts.length,
    });
  } catch (e) {
    return jsonError(
      500,
      "lead weekly backfill failed: " + String(e?.message || "").slice(0, 160),
    );
  }
}

// 효율 카드 합계 — 잠재고객 캠페인만(트래픽 캠페인 제외). 리드도 캠페인별 값을 더한다.
async function aggregateLeadCampaigns(env, startDate, endDate) {
  const row = await env.DB.prepare(
    `SELECT
       SUM(Impressions) AS Impressions,
       SUM(Clicks) AS Clicks,
       SUM(LinkClicks) AS LinkClicks,
       SUM(Spend) AS Spend,
       SUM(Leads) AS Leads
     FROM MetaAdsDaily
     WHERE Level = 'campaign' AND Date BETWEEN ? AND ?
       AND Objective IN (${LEAD_OBJECTIVES.map(() => "?").join(", ")})`,
  )
    .bind(startDate, endDate, ...LEAD_OBJECTIVES)
    .first();
  const imps = Number(row?.Impressions || 0);
  const clicks = Number(row?.Clicks || 0);
  const linkClicks = Number(row?.LinkClicks || 0);
  const spend = Number(row?.Spend || 0);
  const leads = Number(row?.Leads || 0);
  return {
    impressions: imps,
    clicks,
    linkClicks,
    spend,
    leads,
    cpm: imps > 0 ? (spend / imps) * 1000 : 0,
    cpc: linkClicks > 0 ? spend / linkClicks : 0,
    cpl: leads > 0 ? spend / leads : 0,
    ctr: imps > 0 ? clicks / imps : 0,
  };
}

function daysBetween(a, b) {
  const da = new Date(a + "T00:00:00Z").getTime();
  const db = new Date(b + "T00:00:00Z").getTime();
  return Math.max(1, Math.round((db - da) / 86400000) + 1);
}
function addDays(ymd, n) {
  const d = new Date(ymd + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// 리드 이중 계상 교정 백필 — 한 번만 돈다.
//
// 2026-09-03 이전에 저장된 리드는 두 action_type 을 더한 값이라 실측 2.02 배로
// 부풀어 있다. MetaAdsDaily 는 ActionsJson 원문이 있어 되돌릴 수 있지만
// MetaAdsAd·MetaAdsBreakdown 은 원문이 없어 Meta 에서 다시 받아야 한다.
// 화면 버튼은 사람이 눌러야 하므로, 아직 안 돌았으면 cron 이 대신 한 번 돌린다.
//
// 멱등성은 MetaSyncLog 가 맡는다 — 성공 기록이 있으면 건너뛰고, 실패했으면
// 다음 cron 이 다시 시도한다.
const LEAD_RECOUNT_SYNC_TYPE = "lead-recount";
const BACKFILL_CHUNK_TYPE = "backfill-chunk";
const BACKFILL_START_DATE = "2026-02-02";
const BACKFILL_CHUNK_DAYS = 31;

// 백필 기간을 한 달씩 잘라 목록으로 만든다. 전 기간을 한 번에 요청하면 페이지가
// 수십 장이 되어 subrequest 한도에 부딪히고, 한 번 실패하면 통째로 날아간다.
function buildBackfillChunks(startDate, endDate) {
  const chunks = [];
  const end = new Date(`${endDate}T00:00:00Z`);
  let cursor = new Date(`${startDate}T00:00:00Z`);
  while (cursor <= end && chunks.length < 60) {
    const chunkEnd = new Date(cursor);
    chunkEnd.setUTCDate(chunkEnd.getUTCDate() + BACKFILL_CHUNK_DAYS - 1);
    chunks.push({
      start: cursor.toISOString().slice(0, 10),
      end: (chunkEnd > end ? end : chunkEnd).toISOString().slice(0, 10),
    });
    cursor = new Date(chunkEnd);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return chunks;
}

// 아직 안 받은 구간을 한 번에 하나씩 받는다. 남은 구간은 다음 호출이 이어받으므로
// cron 이 매시 돌면서 스스로 끝까지 채운다.
// 마지막 구간은 어제까지 이어지며 날마다 늘어나므로, 끝 구간은 완료로 못박지 않고
// 늘 다시 받는다(같은 키는 덮어쓰기라 행이 늘지 않는다).
// D1 무료 플랜은 하루 읽기 행 수에 한도가 있다. 백필은 UPSERT 마다 인덱스를
// 읽어 한도를 크게 먹는데, 한도에 걸린 뒤에도 cron 이 매시 재시도하면 접수·조회에
// 쓸 몫까지 태운다. 같은 UTC 날짜 안에는 다시 시도하지 않고, 자정이 지나면 스스로
// 재개한다.
function isD1QuotaError(message) {
  return /daily row read limit|exceeded .*(limit|quota)/i.test(
    String(message || ""),
  );
}

export async function runBackfillChunk(env, ctx, { force = false } = {}) {
  if (!env?.DB) return { skipped: "no_db" };
  // force 는 플랜을 올려 한도가 풀린 직후처럼, 같은 날인데도 다시 돌려야 할 때 쓴다.
  const lastFail = force
    ? null
    : await env.DB.prepare(
        `SELECT ErrorMessage, CreatedAt FROM MetaSyncLog
      WHERE SyncType = ? AND Status <> 'success'
      ORDER BY CreatedAt DESC LIMIT 1`,
      )
        .bind(BACKFILL_CHUNK_TYPE)
        .first();
  if (
    lastFail &&
    isD1QuotaError(lastFail.ErrorMessage) &&
    String(lastFail.CreatedAt).slice(0, 10) ===
      new Date().toISOString().slice(0, 10)
  ) {
    return { skipped: "d1_quota", retryAfter: "다음 UTC 자정" };
  }
  const endDate = kstYesterday();
  const chunks = buildBackfillChunks(BACKFILL_START_DATE, endDate);
  const doneRows = await env.DB.prepare(
    `SELECT DISTINCT DateRangeStart FROM MetaSyncLog
      WHERE SyncType = ? AND Status = 'success'
      LIMIT 200`,
  )
    .bind(BACKFILL_CHUNK_TYPE)
    .all();
  const done = new Set((doneRows.results || []).map((r) => r.DateRangeStart));
  const pending = chunks.filter((c) => !done.has(c.start));
  if (!pending.length) {
    return { skipped: "all_done", chunks: chunks.length };
  }
  const chunk = pending[0];
  const res = await syncRange(
    env,
    ctx,
    chunk.start,
    chunk.end,
    BACKFILL_CHUNK_TYPE,
  );
  const ok = res.status === 200;
  if (ok) {
    try {
      await prewarmOverviewCache(env);
    } catch {}
  }
  return {
    ran: true,
    ok,
    chunk,
    remaining: pending.length - (ok ? 1 : 0),
    total: chunks.length,
  };
}

// 한 번 실행에 몇 구간까지 이어서 받을지. 구간 하나가 Meta API 를 대략 10~20회
// 부르므로 세 구간이면 50 안쪽이다(Cloudflare subrequest 한도). 이 값을 올리면
// 백필은 빨라지지만 한도에 부딪힐 위험이 커진다.
const BACKFILL_CHUNKS_PER_RUN = 3;
export async function runBackfillChunks(
  env,
  ctx,
  limit = BACKFILL_CHUNKS_PER_RUN,
) {
  const processed = [];
  let last = null;
  for (let i = 0; i < limit; i++) {
    last = await runBackfillChunk(env, ctx);
    if (!last?.ran) break;
    processed.push(last.chunk);
    if (!last.ok) break; // 실패하면 멈춘다 — 다음 cron 이 같은 구간부터 다시 잡는다
    if (last.remaining === 0) break;
  }
  return {
    ran: processed.length > 0,
    processed,
    remaining: last?.remaining ?? 0,
    total: last?.total ?? 0,
    ok: last?.ok !== false,
  };
}

export async function runLeadRecountBackfill(env, ctx) {
  if (!env?.DB) return { skipped: "no_db" };
  const done = await env.DB.prepare(
    `SELECT 1 FROM MetaSyncLog
      WHERE SyncType = ? AND Status = 'success' LIMIT 1`,
  )
    .bind(LEAD_RECOUNT_SYNC_TYPE)
    .first();
  if (done) return { skipped: "already_done" };

  const res = await syncRange(
    env,
    ctx,
    "2026-02-02",
    kstYesterday(),
    LEAD_RECOUNT_SYNC_TYPE,
  );
  if (res.status === 200) {
    try {
      await prewarmOverviewCache(env);
    } catch {}
  }
  return { ran: true, ok: res.status === 200 };
}

// ─── 백필 / Cron sync 공통 ───────────────────────────────
async function runBackfill(request, env, ctx) {
  let body = {};
  try {
    body = await request.json();
  } catch {}
  // 기간을 안 주면 한 구간씩 이어받는다 — 전 기간을 한 번에 요청하면 페이지가
  // 수십 장이 되어 subrequest 한도에 걸리고, 실패하면 통째로 날아간다.
  if (!body.startDate && !body.endDate) {
    // force=true 는 한도 가드를 건너뛴다 — 플랜을 올려 한도가 풀린 직후에 쓴다.
    const r = await runBackfillChunk(env, ctx, { force: body.force === true });
    return jsonOk({
      status: r.ok === false ? "failed" : "success",
      mode: "chunk",
      ...r,
    });
  }
  const startDate = String(body.startDate || BACKFILL_START_DATE);
  const endDate = String(body.endDate || kstYesterday());
  const res = await syncRange(env, ctx, startDate, endDate, "backfill");
  // 개요는 30분 엣지 캐시를 탄다. 다시 받아 놓고 캐시를 그대로 두면 화면이
  // 옛 수치를 계속 보여줘서 "눌러도 안 바뀐다"가 된다. cron 과 같은 방식으로
  // 캐시를 새 값으로 덮는다(백그라운드라 응답은 기다리지 않는다).
  if (res.status === 200) {
    ctx?.waitUntil(prewarmOverviewCache(env).catch(() => null));
  }
  return res;
}

async function syncRange(env, ctx, startDate, endDate, syncType) {
  const startedAt = new Date().toISOString();
  const log = {
    SyncType: syncType,
    Status: "running",
    DateRangeStart: startDate,
    DateRangeEnd: endDate,
    ApiCallsUsed: 0,
    RecordsUpdated: 0,
    ErrorCode: "",
    ErrorMessage: "",
    StartedAt: startedAt,
    CompletedAt: "",
    CreatedAt: startedAt,
  };

  let leaseOwner = "";
  try {
    const token = String(env.META_AD_ACCESS_TOKEN || "").trim();
    const accountId = String(env.META_AD_ACCOUNT_ID || "").trim();
    if (!token || !accountId) throw new Error("META_AD_* env not configured");
    const lease = await acquireMediaSyncLease(env);
    if (!lease.acquired) return jsonOk({ status: "busy", syncType, changed: false });
    leaseOwner = lease.owner;

    // 1) account 레벨 일별 인사이트
    const accountRows = await fetchInsights(
      token,
      accountId,
      startDate,
      endDate,
      "account",
    );
    log.ApiCallsUsed++;

    // 2) campaign 레벨 일별 인사이트
    const campaignRows = await fetchInsights(
      token,
      accountId,
      startDate,
      endDate,
      "campaign",
    );
    log.ApiCallsUsed++;

    // 3) campaign 메타 (status·objective) — 1회 호출, 전부 가져옴
    const campaignMeta = await fetchCampaignMeta(token, accountId);
    log.ApiCallsUsed++;

    // 4) ad 레벨 인사이트
    const adRows = await fetchInsights(
      token,
      accountId,
      startDate,
      endDate,
      "ad",
    );
    log.ApiCallsUsed++;

    // 5) ad 메타 (status, creative thumbnail)
    const adMeta = await fetchAdMeta(token, accountId, log);
    await saveMetaCreativeCatalog(env, adMeta, kstToday());
    const media = createMediaCounters();
    await mirrorFetchedCreativeThumbs(env, adRows, adMeta, log, media).catch(() => 0);

    // 6-10) breakdown 5종 + 시간대 (각 1회)
    const brkPlatform = await fetchBreakdown(
      token,
      accountId,
      startDate,
      endDate,
      "publisher_platform",
    );
    log.ApiCallsUsed++;
    const brkPosition = await fetchBreakdown(
      token,
      accountId,
      startDate,
      endDate,
      "publisher_platform,platform_position",
    );
    log.ApiCallsUsed++;
    const brkDevice = await fetchBreakdown(
      token,
      accountId,
      startDate,
      endDate,
      "impression_device",
    );
    log.ApiCallsUsed++;
    const brkAgeGender = await fetchBreakdown(
      token,
      accountId,
      startDate,
      endDate,
      "age,gender",
    );
    log.ApiCallsUsed++;
    const brkRegion = await fetchBreakdown(
      token,
      accountId,
      startDate,
      endDate,
      "region",
    );
    log.ApiCallsUsed++;
    const brkHour = await fetchBreakdown(
      token,
      accountId,
      startDate,
      endDate,
      "hourly_stats_aggregated_by_advertiser_time_zone",
    );
    log.ApiCallsUsed++;

    // 11-12) 잠재고객 캠페인 주별 도달·게재 위치 — 실패해도 나머지 지표는 저장하고 이력에 남긴다
    let leadWeekly = { weeks: [], positions: [] };
    let leadWeeklyStatus = "ok";
    try {
      leadWeekly = await fetchLeadWeekly(token, accountId, startDate, endDate);
    } catch (e) {
      leadWeeklyStatus = "failed: " + String(e?.message || "unknown").slice(0, 120);
    }
    log.ApiCallsUsed += 2;

    // UPSERT — D1 batch로 묶어 subrequest 절약 (수백 statement → 몇 subrequest)
    const fetchedAt = new Date().toISOString();
    const stmts = [];
    const platformVideo = reconcileVideoBreakdown(accountRows, brkPlatform, "platform");
    const ageGenderVideo = reconcileVideoBreakdown(accountRows, brkAgeGender, "age_gender");
    const videoReconciliation = { platform: platformVideo.evidence, age_gender: ageGenderVideo.evidence };
    log.ErrorMessage = JSON.stringify(
      leadWeeklyStatus === "ok"
        ? { videoReconciliation }
        : { leadWeekly: leadWeeklyStatus, videoReconciliation },
    ).slice(0, 400);

    for (const row of completeAccountInsightDays(accountRows, startDate, endDate)) {
      stmts.push(
        buildDailyStmt(env, {
          Date: row.date_start,
          Level: "account",
          EntityId: `act_${accountId}`,
          EntityName: "day1design_marketing",
          Status: "",
          Objective: "",
          ...mapInsight(row),
          FetchedAt: fetchedAt,
        }),
      );
    }

    for (const row of campaignRows) {
      const meta = campaignMeta[row.campaign_id] || {};
      stmts.push(
        buildDailyStmt(env, {
          Date: row.date_start,
          Level: "campaign",
          EntityId: String(row.campaign_id || ""),
          EntityName: String(row.campaign_name || meta.name || ""),
          Status: String(meta.effective_status || meta.status || ""),
          Objective: String(meta.objective || ""),
          ...mapInsight(row),
          FetchedAt: fetchedAt,
        }),
      );
    }

    for (const row of adRows) {
      const meta = adMeta[row.ad_id] || {};
      const creative = meta.creative || {};
      const copy = normalizeCreativeCopy(creative);
      stmts.push(
        buildAdStmt(env, {
          Date: row.date_start,
          AdId: String(row.ad_id || ""),
          AdName: String(row.ad_name || meta.name || ""),
          AdsetId: String(row.adset_id || meta.adset?.id || ""),
          AdsetName: String(row.adset_name || meta.adset?.name || ""),
          CampaignId: String(row.campaign_id || meta.campaign?.id || ""),
          CampaignName: String(row.campaign_name || meta.campaign?.name || ""),
          CreativeId: String(creative.id || ""),
          CreativeType: String(creative.object_type || ""),
          VideoId: String(creative.video_id || ""),
          ThumbnailUrl: String(
            creative.thumbnail_url || creative.image_url || "",
          ),
          CreativeTitle: copy.title,
          CreativeBody: copy.body,
          CreativeCallToAction: copy.callToAction,
          CreativeLinkUrl: copy.linkUrl,
          CreativeVariants: copy.variants.length ? JSON.stringify(copy.variants) : "",
          Status: String(meta.effective_status || meta.status || ""),
          ...mapInsight(row),
          FetchedAt: fetchedAt,
        }),
      );
    }

    const breakdowns = [
      ["platform", brkPlatform, (r) => [r.publisher_platform || "", ""]],
      [
        "position",
        brkPosition,
        (r) => [r.platform_position || "", r.publisher_platform || ""],
      ],
      ["device", brkDevice, (r) => [r.impression_device || "", ""]],
      [
        "age_gender",
        brkAgeGender,
        (r) => [`${r.age || ""}_${r.gender || ""}`, ""],
      ],
      ["region", brkRegion, (r) => [r.region || "", ""]],
      [
        "hour",
        brkHour,
        (r) => [
          String(
            r.hourly_stats_aggregated_by_advertiser_time_zone || "",
          ).replace(/:.*$/, ""),
          "",
        ],
      ],
    ];

    stmts.push(...buildLeadWeeklyStmts(env, leadWeekly, fetchedAt));

    const snapshots = [];
    for (const [dim, rows, keyFn] of breakdowns) {
      if (dim === "platform") {
        snapshots.push(...platformVideo.snapshots);
        continue;
      }
      if (dim === "age_gender") {
        snapshots.push(...ageGenderVideo.snapshots);
        continue;
      }
      for (const row of rows) {
        const [val, sub] = keyFn(row);
        if (!val) continue;
        stmts.push(
          buildBreakdownStmt(env, {
            Date: row.date_start,
            Dimension: dim,
            DimensionValue: val,
            DimensionSub: sub,
            ...mapInsight(row),
            VideoPlays: nullableVideoPlays(row),
            FetchedAt: fetchedAt,
          }),
        );
      }
    }

    await writeBreakdownSnapshots(env, snapshots, fetchedAt);
    await runBatch(env, stmts, "day1design");
    const updated = stmts.length + snapshots.reduce((total, snapshot) => total + snapshot.rows.length, 0);

    // 영상 길이는 지표와 함께 오지 않는다. 광고 메타의 video_id 로 따로 받아 둔다
    try {
      const videoIds = Object.values(adMeta || {})
        .map((m) => m?.creative?.video_id)
        .filter(Boolean);
      await fillVideoLengths(env, token, videoIds, log, media);
    } catch (e) {
      // 길이를 못 채워도 나머지 지표는 이미 저장됐다. 다음 동기화가 다시 시도한다
      console.error("[day1design/meta-ads] video length fill", e?.message);
    }

    const cleanup = await cleanupInactiveMediaAssets(env, adMeta, { leaseOwner });

    log.Status = "success";
    log.RecordsUpdated = updated;
    log.CompletedAt = new Date().toISOString();
    await writeLog(env, log);
    await releaseMediaSyncLease(env, leaseOwner);
    return jsonOk({
      status: "success",
      syncType,
      range: { startDate, endDate },
      apiCalls: log.ApiCallsUsed,
      recordsUpdated: updated,
      videoReconciliation,
      leadWeekly: leadWeeklyStatus,
      media,
      cleanup,
    });
  } catch (e) {
    const msg = String(e.message || "unknown").slice(0, 400);
    log.Status = isRateLimit(e) ? "rate_limited" : "failed";
    log.ErrorCode = isRateLimit(e) ? "rate_limit" : "api_error";
    log.ErrorMessage = msg;
    log.CompletedAt = new Date().toISOString();
    await writeLog(env, log);
    await releaseMediaSyncLease(env, leaseOwner);

    // rate limit / sync 실패 → 별도 텔레그램 채널로 알림
    // (env.META_RATE_TELEGRAM_BOT_TOKEN + META_RATE_TELEGRAM_CHAT_ID)
    const text = `[day1design/meta-ads] ${log.Status} (${syncType})\n${startDate} ~ ${endDate}\nAPI 호출: ${log.ApiCallsUsed}\n${msg}`;
    ctx?.waitUntil(
      notifyTelegram(env, text, {
        botToken: env.META_RATE_TELEGRAM_BOT_TOKEN,
        chatId: env.META_RATE_TELEGRAM_CHAT_ID,
      }),
    );
    return jsonError(500, msg, { code: log.ErrorCode });
  }
}

// ─── Meta API 호출 ────────────────────────────────────────
// Only called after the complete Insights request succeeds; omitted dates then mean no delivery.
export function completeAccountInsightDays(rows, startDate, endDate) {
  const start = Date.parse(startDate + "T00:00:00Z");
  const end = Date.parse(endDate + "T00:00:00Z");
  const count = (end - start) / 86400000 + 1;
  if (!Number.isSafeInteger(count) || count < 1 || count > 732 || !Array.isArray(rows)) throw new Error("Invalid account insight range");
  const byDay = new Map(rows.map(row => [row.date_start, row]));
  return Array.from({length:count}, (_, index) => {
    const day = new Date(start + index * 86400000).toISOString().slice(0,10);
    return byDay.get(day) || {date_start:day,date_stop:day,impressions:"0",clicks:"0",spend:"0",inline_link_clicks:"0",actions:[]};
  });
}

export async function fetchInsights(token, accountId, startDate, endDate, level) {
  let levelFields = "";
  if (level === "campaign") levelFields = "," + CAMPAIGN_FIELDS;
  else if (level === "ad") levelFields = "," + AD_FIELDS;
  const params = new URLSearchParams({
    fields: INSIGHT_METRICS + levelFields,
    level,
    time_range: JSON.stringify({ since: startDate, until: endDate }),
    time_increment: "1",
    limit: "500",
    access_token: token,
  });
  // 페이지네이션 — limit=500 은 한 페이지 크기일 뿐이라 그냥 두면 첫 500 행에서
  // 잘린다. ad 레벨은 (일수 × 광고 수) 라 한 달만 넘어도 500 을 우습게 넘는다.
  // fetchBreakdown 은 진작 페이지를 따라가고 있었는데 이쪽만 빠져 있었다.
  let url = `https://graph.facebook.com/${META_API_VERSION}/act_${accountId}/insights?${params}`;
  const all = [];
  const MAX_PAGES = 12; // subrequest 한도 보호. 기간은 청크로 잘라 들어온다
  for (let page = 0; page < MAX_PAGES && url; page++) {
    const res = await metaFetch(url);
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(
        `Meta API ${res.status}: ${data?.error?.message || "unknown"}`,
      );
      err.metaError = data?.error;
      throw err;
    }
    if (!Array.isArray(data?.data)) {
      const err = new Error("Meta insights response missing data");
      err.code = "meta_insights_invalid_response";
      throw err;
    }
    all.push(...data.data);
    const next = String(data?.paging?.next || "");
    if (!next) return all;
    if (page === MAX_PAGES - 1) {
      const err = new Error("Meta insights page cap reached");
      err.code = "meta_insights_pagination_cap";
      throw err;
    }
    url = next;
  }
  const err = new Error("Meta insights pagination incomplete");
  err.code = "meta_insights_pagination_cap";
  throw err;
}

async function fetchCampaignMeta(token, accountId) {
  const params = new URLSearchParams({
    fields: CAMPAIGN_META_FIELDS,
    limit: "200",
    access_token: token,
  });
  const url = `https://graph.facebook.com/${META_API_VERSION}/act_${accountId}/campaigns?${params}`;
  const res = await metaFetch(url);
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(
      `Meta campaigns ${res.status}: ${data?.error?.message || "unknown"}`,
    );
    err.metaError = data?.error;
    throw err;
  }
  const map = {};
  for (const c of data.data || []) {
    map[c.id] = c;
  }
  return map;
}

// ─── 광고 썸네일 영구 보관 ───
// Meta 의 thumbnail_url 은 서명 URL 이다(oe=만료 타임스탬프, 발급 ~7일).
// 동기화 시점에 D1 에 박아두면 일주일 뒤 전부 깨진다 — 실제로 2026-03~07 행이
// 전부 만료 상태였다. 그래서 URL 을 저장하지 않고 이미지를 R2 에 복사해 고정한다.
// 크리에이티브는 32개뿐이라 미스는 크리에이티브당 최초 1회만 발생한다.
const THUMB_R2_PREFIX = "meta-ads/thumbs/";
const THUMB_MAX_BYTES = 3 * 1024 * 1024;
const THUMB_CACHE_CONTROL = "public, max-age=604800, immutable";

function imageContentType(value) {
  const ct = String(value || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  // 원본 헤더를 그대로 믿지 않는다 — 이미지 외 타입은 서빙하지 않는다
  return /^image\/(jpeg|png|webp|gif|avif)$/.test(ct) ? ct : "image/jpeg";
}

const THUMB_MAX_IDS = 40;
// 미스 1건당 외부요청 2회(Graph + 원본). CF Free subrequest 50 한도를 넘지 않도록 제한.
const THUMB_MAX_FETCH_PER_CALL = 15;
const THUMB_FETCH_TIMEOUT_MS = 5000;
// 받아오지 못한 크리에이티브(삭제된 소재 등)는 이 시간 동안 Graph 를 다시 부르지 않는다.
// 없으면 화면을 열 때마다 같은 실패를 최대 15건씩 되풀이한다. 캐시 한 건을 읽고, 바뀐 때만 한 번 쓴다.
const THUMB_MISS_CACHE = "meta-ads-thumb-miss:v1";
const THUMB_MISS_TTL_S = 3 * 60 * 60;
const THUMB_MISS_MAX = 200;

// 크리에이티브 1건을 R2 로 복사. 성공하면 true.
async function mirrorCreativeThumb(env, creativeId, key) {
  const token = String(env.META_AD_ACCESS_TOKEN || "").trim();
  if (!token) return false;
  let srcUrl = "";
  try {
    const params = new URLSearchParams({
      fields: "thumbnail_url,image_url",
      access_token: token,
    });
    const res = await fetch(
      `https://graph.facebook.com/${META_API_VERSION}/${creativeId}?${params}`,
      { signal: AbortSignal.timeout(THUMB_FETCH_TIMEOUT_MS) },
    );
    const data = await res.json();
    if (res.ok) srcUrl = String(data?.thumbnail_url || data?.image_url || "");
  } catch {}
  if (!/^https:\/\//.test(srcUrl)) return false;
  return copyImageToR2(env, srcUrl, key);
}

async function copyImageToR2(env, srcUrl, key) {
  try {
    const img = await fetch(srcUrl, { signal: AbortSignal.timeout(THUMB_FETCH_TIMEOUT_MS) });
    if (!img.ok) return false;
    const contentType = imageContentType(img.headers.get("content-type"));
    const buf = await img.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > THUMB_MAX_BYTES) return false;
    await env.IMAGES.put(key, buf, {
      httpMetadata: { contentType, cacheControl: THUMB_CACHE_CONTROL },
    });
    return true;
  } catch {
    return false;
  }
}

// 큰 미리보기(썸네일에 마우스를 올리거나 누르면 뜨는 이미지)는 표의 작은 썸네일과 따로 둔다.
// 작은 것은 Graph 기본값(64px)이라 크게 띄우면 뭉개진다. 상자 크기(thumbnail_width·height)를
// 주면 그 비율로 잘리므로, 영상은 영상의 대표 썸네일(원본 비율, 대부분 9:16)을 쓰고
// 이미지 소재는 원본 이미지를 쓴다. 둘 다 없을 때만 720px 정사각 썸네일을 쓴다.
// fbcdn 주소는 서명 URL 이라 저장하지 않고, 작은 썸네일처럼 R2 공개 버킷에 복사해 고정한다.
const THUMB_LG_R2_PREFIX = "meta-ads/thumbs-lg/";
const THUMB_LG_MISS_CACHE = "meta-ads-thumb-lg-miss:v1";
// 미스 1건당 외부 요청은 최대 4회(크리에이티브·영상 Graph 2회 + 이미지 2회). 6건이면 24회로
// CF Free subrequest 50 한도 안에 든다. 남은 것은 다음 화면 열기에서 채운다
const THUMB_LG_MAX_FETCH_PER_CALL = 6;
const THUMB_LG_MAX_IMAGE_TRIES = 2;
const THUMB_LG_BOX = "720";

async function graphGet(path, params) {
  const res = await fetch(
    `https://graph.facebook.com/${META_API_VERSION}/${path}?${new URLSearchParams(params)}`,
    { redirect: "manual", signal: AbortSignal.timeout(THUMB_FETCH_TIMEOUT_MS) },
  );
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

export async function largeThumbSources(token, creativeId) {
  const creative = await graphGet(creativeId, {
    fields: "video_id,image_url,thumbnail_url",
    thumbnail_width: THUMB_LG_BOX,
    thumbnail_height: THUMB_LG_BOX,
    access_token: token,
  });
  if (!creative) return [];
  const sources = [];
  const videoId = String(creative.video_id || "");
  if (/^\d{1,32}$/.test(videoId)) {
    const video = await graphGet(videoId, {
      fields: "thumbnails{uri,is_preferred}",
      access_token: token,
    }).catch(() => null);
    const list = Array.isArray(video?.thumbnails?.data) ? video.thumbnails.data : [];
    const preferred = list.find((t) => t?.is_preferred) || list[0];
    sources.push(trustedCreativeUrl(preferred?.uri));
  }
  sources.push(trustedCreativeUrl(creative.image_url), trustedCreativeUrl(creative.thumbnail_url));
  return [...new Set(sources.filter(Boolean).map(String))];
}

async function mirrorLargeCreativeThumb(env, creativeId, key) {
  const token = String(env.META_AD_ACCESS_TOKEN || "").trim();
  if (!token) return false;
  let sources = [];
  try {
    sources = await largeThumbSources(token, creativeId);
  } catch {
    return false;
  }
  for (const src of sources.slice(0, THUMB_LG_MAX_IMAGE_TRIES)) {
    if (await copyImageToR2(env, src, key)) return true;
  }
  return false;
}

const PRIVATE_THUMB_MAX_BYTES = 2 * 1024 * 1024;
const PRIVATE_THUMB_MAX_PER_RUN = 15;
const PRIVATE_THUMB_CACHE_CONTROL = "private, max-age=604800, immutable";
const PRIVATE_THUMB_PREVIEW_VERSION = "3";
const MEDIA_ASSET_TENANT = "day1design";
const MEDIA_ASSET_KIND_IMAGE = "image";
const MEDIA_ASSET_MAX_ROWS = 500;
const MEDIA_ASSET_CLEANUP_MAX = 30;
const VIDEO_PREVIEW_R2_PREFIX = "meta-ads/video-previews/";
const VIDEO_PREVIEW_VERSION = "2";
const VIDEO_PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;
const VIDEO_PREVIEW_MAX_PER_RUN = 15;

function createMediaCounters() {
  return {
    thumbnail: { attempted: 0, success: 0, reasonCounts: {} },
    video: { attempted: 0, success: 0, reasonCounts: {} },
  };
}

function mediaReason(stats, kind, reason) {
  if (!stats?.[kind]) return;
  stats[kind].reasonCounts[reason] = Number(stats[kind].reasonCounts[reason] || 0) + 1;
}

function trustedCreativeUrl(value) {
  try {
    const url = new URL(String(value || ""));
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (!(host === "fbcdn.net" || host.endsWith(".fbcdn.net") || host === "facebookcdn.net" || host.endsWith(".facebookcdn.net"))) return null;
    return url;
  } catch {
    return null;
  }
}

function imageMetadata(value) {
  const contentType = String(value || "").split(";", 1)[0].trim().toLowerCase();
  return /^image\/(jpeg|png|webp)$/.test(contentType) ? contentType : "";
}

function validPrivateThumb(head) {
  const size = Number(head?.size);
  return Number.isFinite(size) && size > 0 && size <= PRIVATE_THUMB_MAX_BYTES && !!imageMetadata(head?.httpMetadata?.contentType);
}

function isActiveMetaAd(ad) {
  const statuses = [ad, ad?.adset, ad?.campaign].map((item) =>
    String(item?.effective_status || item?.status || "").trim().toUpperCase(),
  );
  if (statuses.some((status) => !status)) return null;
  return statuses.every((status) => status === "ACTIVE");
}

function metaAdStatus(ad) {
  const statuses = [ad, ad?.adset, ad?.campaign].map((item) =>
    String(item?.effective_status || item?.status || "").trim().toUpperCase(),
  );
  if (statuses.some((status) => !status)) return "";
  return statuses.find((status) => status !== "ACTIVE") || statuses[0] || "";
}

function mediaAssetKey(kind, mediaId) {
  const id = String(mediaId || "");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  if (kind === MEDIA_ASSET_KIND_IMAGE) return `${THUMB_R2_PREFIX}${id}`;
  return null;
}

function mediaAssetReadyStmt(env, mediaId, updatedAt = new Date().toISOString()) {
  const r2Key = mediaAssetKey(MEDIA_ASSET_KIND_IMAGE, mediaId);
  if (!r2Key || !env?.DB?.prepare) return null;
  return env.DB.prepare(
    `INSERT INTO MetaAdsMediaAssets
       (CrmTenantId, Kind, MediaId, R2Key, State, UpdatedAt)
     VALUES (?, ?, ?, ?, 'ready', ?)
     ON CONFLICT(CrmTenantId, Kind, MediaId) DO UPDATE SET
       R2Key=excluded.R2Key, State='ready', UpdatedAt=excluded.UpdatedAt`,
  ).bind(MEDIA_ASSET_TENANT, MEDIA_ASSET_KIND_IMAGE, String(mediaId), r2Key, updatedAt);
}

async function registerReadyMediaAssets(env, mediaIds) {
  if (!env?.DB?.batch) return 0;
  const ids = [...new Set((mediaIds || []).map(String))];
  if (ids.length > MEDIA_ASSET_MAX_ROWS) return 0;
  const stmts = ids
    .map((id) => mediaAssetReadyStmt(env, id))
    .filter(Boolean);
  if (stmts.length) await runBatch(env, stmts);
  return stmts.length;
}

const MEDIA_SYNC_LEASE_TTL_MS = 15 * 60 * 1000;

async function acquireMediaSyncLease(env) {
  if (!env?.DB?.prepare) return { acquired: false, owner: "", reason: "db_unavailable" };
  const owner = generateId();
  const expiresAt = new Date(Date.now() + MEDIA_SYNC_LEASE_TTL_MS).toISOString();
  const result = await env.DB.prepare(
    `INSERT INTO MetaAdsMediaSyncLeases (CrmTenantId, OwnerId, ExpiresAt)
     VALUES (?, ?, ?)
     ON CONFLICT(CrmTenantId) DO UPDATE SET OwnerId=excluded.OwnerId, ExpiresAt=excluded.ExpiresAt
       WHERE MetaAdsMediaSyncLeases.ExpiresAt < ?`,
  ).bind(MEDIA_ASSET_TENANT, owner, expiresAt, new Date().toISOString()).run();
  return { acquired: Number(result?.meta?.changes || 0) > 0, owner };
}

async function releaseMediaSyncLease(env, owner) {
  if (!owner || !env?.DB?.prepare) return;
  await env.DB.prepare(
    `DELETE FROM MetaAdsMediaSyncLeases WHERE CrmTenantId=? AND OwnerId=?`,
  ).bind(MEDIA_ASSET_TENANT, owner).run().catch(() => null);
}

async function leaseIsHeld(env, owner) {
  if (!owner || !env?.DB?.prepare) return false;
  const row = await env.DB.prepare(
    `SELECT OwnerId, ExpiresAt FROM MetaAdsMediaSyncLeases WHERE CrmTenantId=?`,
  ).bind(MEDIA_ASSET_TENANT).first();
  return String(row?.OwnerId || "") === owner && Date.parse(String(row?.ExpiresAt || "")) > Date.now();
}

function knownImageAssetRow(row) {
  const mediaId = String(row?.MediaId || "");
  const key = mediaAssetKey(MEDIA_ASSET_KIND_IMAGE, mediaId);
  return key && String(row?.Kind || "") === MEDIA_ASSET_KIND_IMAGE && String(row?.R2Key || "") === key;
}

export async function cleanupInactiveMediaAssets(env, adMeta, options = {}) {
  if (!env?.DB?.prepare || !env?.CRM_CACHE?.delete) return { deleted: 0, complete: false, reason: "storage_unavailable" };
  if (!(await leaseIsHeld(env, String(options.leaseOwner || "")))) return { deleted: 0, complete: false, reason: "lease_required" };
  const activeIds = new Set();
  let unknownStatus = false;
  for (const ad of Object.values(adMeta || {})) {
    const active = isActiveMetaAd(ad);
    if (active === null) unknownStatus = true;
    if (active === true) {
      const id = String(ad?.creative?.id || "");
      if (id) activeIds.add(id);
    }
  }
  if (unknownStatus) return { deleted: 0, complete: false, reason: "status_unknown" };
  const limit = Number(options.limit || MEDIA_ASSET_CLEANUP_MAX);
  const rows = await env.DB.prepare(
    `SELECT CrmTenantId, Kind, MediaId, R2Key, State, UpdatedAt
       FROM MetaAdsMediaAssets
      WHERE CrmTenantId=? AND State='ready'
      ORDER BY UpdatedAt ASC, MediaId ASC
      LIMIT ?`,
  ).bind(MEDIA_ASSET_TENANT, MEDIA_ASSET_MAX_ROWS + 1).all();
  const inventory = rows?.results || [];
  if (inventory.length > MEDIA_ASSET_MAX_ROWS) return { deleted: 0, complete: false, reason: "inventory_cap" };
  const candidates = inventory.filter((row) => knownImageAssetRow(row) && !activeIds.has(String(row.MediaId))).slice(0, Math.max(0, Math.min(limit, MEDIA_ASSET_CLEANUP_MAX)));
  let deleted = 0;
  const removed = [];
  for (const row of candidates) {
    if (!(await leaseIsHeld(env, String(options.leaseOwner || "")))) return { deleted, complete: false, reason: "lease_lost" };
    const key = String(row.R2Key);
    try {
      await env.CRM_CACHE.delete(key);
      removed.push(String(row.MediaId));
      deleted++;
    } catch {}
  }
  if (removed.length) {
    const now = new Date().toISOString();
    const statements = removed.map((id) => env.DB.prepare(
      `UPDATE MetaAdsMediaAssets SET State='deleted', UpdatedAt=?
        WHERE CrmTenantId=? AND Kind=? AND MediaId=?`,
    ).bind(now, MEDIA_ASSET_TENANT, MEDIA_ASSET_KIND_IMAGE, id));
    await runBatch(env, statements);
  }
  return { deleted, complete: true, reason: "ok" };
}

async function boundedImageBody(response) {
  if (!response?.ok) return null;
  const contentType = imageMetadata(response.headers?.get("content-type"));
  const declared = Number(response.headers?.get("content-length"));
  if (!contentType || (Number.isFinite(declared) && declared > PRIVATE_THUMB_MAX_BYTES)) return null;
  if (!response.body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.byteLength > 0 && bytes.byteLength <= PRIVATE_THUMB_MAX_BYTES ? { bytes, contentType } : null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value?.byteLength || 0;
      if (!total || total > PRIVATE_THUMB_MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes.byteLength ? { bytes, contentType } : null;
}

async function mirrorFetchedCreativeThumb(env, creative, key, log, outcome) {
  if (!env?.CRM_CACHE) return false;
  const privateHead = await env.CRM_CACHE.head(key).catch(() => null);
  const cachedVersion = String(privateHead?.customMetadata?.previewVersion || "");
  if (privateHead && cachedVersion === PRIVATE_THUMB_PREVIEW_VERSION && validPrivateThumb(privateHead)) return true;

  let source = null;
  const token = String(env.META_AD_ACCESS_TOKEN || "").trim();
  const creativeId = String(creative?.id || "").trim();
  if (token && creativeId) {
    try {
      const params = new URLSearchParams({
        fields: "thumbnail_url,image_url",
        thumbnail_width: "2048",
        thumbnail_height: "2048",
        access_token: token,
      });
      if (log) log.ApiCallsUsed = Number(log.ApiCallsUsed || 0) + 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(
          `https://graph.facebook.com/${META_API_VERSION}/${creativeId}?${params}`,
          { method: "GET", redirect: "manual", signal: controller.signal },
        );
        if (res.redirected) {
          outcome.reason = "graph_redirect";
          return false;
        }
        const data = await res.json();
        if (res.ok) source = trustedCreativeUrl(data?.image_url) || trustedCreativeUrl(data?.thumbnail_url);
        else outcome.reason = `graph_http_${res.status}`;
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      outcome.reason = error?.name === "AbortError" ? "timeout" : "graph_failed";
    }
  }
  if (!source) {
    source = trustedCreativeUrl(creative?.image_url);
    if (!source && !token) source = trustedCreativeUrl(creative?.thumbnail_url);
  }
  if (!source) {
    outcome.reason ||= "no_source";
    return false;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(source, { method: "GET", redirect: "manual", signal: controller.signal });
    if (response.redirected) {
      outcome.reason = "image_redirect";
      return false;
    }
    if (!response.ok) {
      outcome.reason = `image_http_${response.status}`;
      return false;
    }
    const image = await boundedImageBody(response);
    if (!image) {
      outcome.reason = "image_invalid";
      return false;
    }
    await env.CRM_CACHE.put(key, image.bytes, {
      httpMetadata: {
        contentType: image.contentType,
        cacheControl: PRIVATE_THUMB_CACHE_CONTROL,
      },
      customMetadata: { previewVersion: PRIVATE_THUMB_PREVIEW_VERSION },
    });
    return true;
  } catch (error) {
    outcome.reason = error?.name === "AbortError" ? "timeout" : "r2_put_failed";
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function mirrorFetchedCreativeThumbs(env, adRows, adMeta, log, stats) {
  if (!env?.CRM_CACHE) {
    mediaReason(stats, "thumbnail", "cache_unavailable");
    return 0;
  }
  const creatives = new Map();
  const ads = Object.values(adMeta || {}).sort((a, b) => Number(isActiveMetaAd(b) === true) - Number(isActiveMetaAd(a) === true));
  for (const ad of ads) {
    if (isActiveMetaAd(ad) !== true) continue;
    const creative = ad?.creative;
    const id = String(creative?.id || "");
    if (id && !creatives.has(id)) creatives.set(id, creative);
  }
  let attempted = 0;
  let copied = 0;
  let checked = 0;
  const readyIds = [];
  for (const [id, creative] of creatives) {
    if (checked >= MEDIA_ASSET_MAX_ROWS) break;
    checked++;
    const key = `${THUMB_R2_PREFIX}${id}`;
    const head = await env.CRM_CACHE.head(key).catch(() => null);
    if (head && String(head?.customMetadata?.previewVersion || "") === PRIVATE_THUMB_PREVIEW_VERSION && validPrivateThumb(head)) {
      readyIds.push(id);
      continue;
    }
    if (attempted >= PRIVATE_THUMB_MAX_PER_RUN) break;
    attempted++;
    if (stats?.thumbnail) stats.thumbnail.attempted++;
    const outcome = { reason: "unknown" };
    if (await mirrorFetchedCreativeThumb(env, creative, key, log, outcome)) {
      copied++;
      readyIds.push(id);
      if (stats?.thumbnail) stats.thumbnail.success++;
    } else mediaReason(stats, "thumbnail", outcome.reason);
  }
  const readySet = new Set(readyIds);
  let legacyChecked = 0;
  for (const ad of Object.values(adMeta || {})) {
    if (legacyChecked >= 100 || readyIds.length >= MEDIA_ASSET_MAX_ROWS) break;
    const id = String(ad?.creative?.id || "");
    if (!id || readySet.has(id)) continue;
    legacyChecked++;
    const key = `${THUMB_R2_PREFIX}${id}`;
    const head = await env.CRM_CACHE.head(key).catch(() => null);
    if (head && validPrivateThumb(head)) {
      readyIds.push(id);
      readySet.add(id);
    }
  }
  await registerReadyMediaAssets(env, readyIds);
  return copied;
}

function decodeHtmlUrl(value) {
  return String(value || "")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .trim();
}

function validFacebookVideoEmbed(value) {
  try {
    const url = new URL(decodeHtmlUrl(value));
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash || !["facebook.com", "www.facebook.com"].includes(url.hostname.toLowerCase())) return null;
    if (!(url.pathname === "/plugins/video.php" || url.pathname === "/video/embed" || url.pathname.startsWith("/video/embed/"))) return null;
    for (const key of url.searchParams.keys()) {
      if (["access_token", "redirect", "redirect_uri", "next", "url", "target"].includes(key.toLowerCase())) return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function extractFacebookVideoEmbedUrl(embedHtml, permalinkUrl) {
  const html = String(embedHtml || "");
  const match = html.match(/<iframe\b[^>]*\bsrc\s*=\s*(["'])(.*?)\1/i);
  return validFacebookVideoEmbed(match?.[2]) || validFacebookVideoEmbed(permalinkUrl);
}

async function videoPreviewIsFresh(env, videoId) {
  if (!env?.CRM_CACHE) return true;
  const head = await env.CRM_CACHE.head(`${VIDEO_PREVIEW_R2_PREFIX}${videoId}.json`).catch(() => null);
  if (!head || String(head?.customMetadata?.previewVersion || "") !== VIDEO_PREVIEW_VERSION) return false;
  const updatedAt = Date.parse(String(head?.customMetadata?.updatedAt || ""));
  return Number.isFinite(updatedAt) && Date.now() - updatedAt < VIDEO_PREVIEW_TTL_MS;
}

export async function cacheFacebookVideoPreview(env, videoId, data, now, outcome) {
  if (!env?.CRM_CACHE) {
    if (outcome) outcome.reason = "cache_unavailable";
    return false;
  }
  const url = extractFacebookVideoEmbedUrl(data?.embed_html, data?.permalink_url);
  if (!url) {
    if (outcome) outcome.reason = "no_source";
    return false;
  }
  const body = JSON.stringify({ kind: "facebook_embed", url, updatedAt: now });
  if (new TextEncoder().encode(body).byteLength > 8192) {
    if (outcome) outcome.reason = "payload_too_large";
    return false;
  }
  try {
    await env.CRM_CACHE.put(`${VIDEO_PREVIEW_R2_PREFIX}${videoId}.json`, body, {
      httpMetadata: {
        contentType: "application/json",
        cacheControl: "private, max-age=86400",
      },
      customMetadata: { previewVersion: VIDEO_PREVIEW_VERSION, updatedAt: now },
    });
  } catch {
    if (outcome) outcome.reason = "r2_put_failed";
    return false;
  }
  return true;
}

async function getAdThumbUrls(request, env) {
  const base = String(env.R2_PUBLIC_BASE || "").replace(/\/$/, "");
  if (!env?.IMAGES || !base) return jsonError(500, "Server misconfigured");
  const params = new URL(request.url).searchParams;
  const large = params.get("size") === "lg";
  const prefix = large ? THUMB_LG_R2_PREFIX : THUMB_R2_PREFIX;
  const missCache = large ? THUMB_LG_MISS_CACHE : THUMB_MISS_CACHE;
  const maxFetch = large ? THUMB_LG_MAX_FETCH_PER_CALL : THUMB_MAX_FETCH_PER_CALL;
  const mirror = large ? mirrorLargeCreativeThumb : mirrorCreativeThumb;
  const raw = params.get("ids") || "";
  const ids = [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^[A-Za-z0-9_-]{1,64}$/.test(s)),
    ),
  ].slice(0, THUMB_MAX_IDS);

  const urls = {};
  // 한 번에 받는 수를 넘겨 이번에 받지 않은 것. 화면은 이것만 다음에 다시 묻고 나머지 null 은 기억해 둔다
  const pending = [];
  let fetched = 0;
  const now = Date.now();
  const misses = {};
  for (const [id, at] of Object.entries((await edgeCacheGet(missCache)) || {})) {
    if (now - Number(at) < THUMB_MISS_TTL_S * 1000) misses[id] = Number(at);
  }
  let missChanged = false;
  for (const id of ids) {
    const key = `${prefix}${id}`;
    let exists = false;
    try {
      exists = !!(await env.IMAGES.head(key));
    } catch {}
    if (exists) {
      urls[id] = `${base}/${key}`;
      if (misses[id]) {
        delete misses[id];
        missChanged = true;
      }
      continue;
    }
    // 최근에 실패한 것은 기다린다(폴백 아이콘 유지)
    if (misses[id]) {
      urls[id] = null;
      continue;
    }
    // 한 번에 다 받지 않는다 — 남은 건 다음 호출에서 채워진다
    if (fetched >= maxFetch) {
      urls[id] = null;
      pending.push(id);
      continue;
    }
    fetched += 1;
    const copied = await mirror(env, id, key);
    urls[id] = copied ? `${base}/${key}` : null;
    if (!copied) {
      misses[id] = now;
      missChanged = true;
    }
  }
  if (missChanged) {
    const kept = Object.entries(misses)
      .sort((a, b) => b[1] - a[1])
      .slice(0, THUMB_MISS_MAX);
    await edgeCachePut(missCache, Object.fromEntries(kept), THUMB_MISS_TTL_S);
  }
  return jsonOk({ urls, pending });
}

// ─── 영상 시청 유지 곡선 ─────────────────────────────
// video_play_curve_actions 는 재생한 사람 중 그 시점까지 보고 있던 비율(%) 22칸이다.
// Meta Insights 문서 기준: 0~14번은 0~14초, 15~17번은 15~20·20~25·25~30초 구간,
// 18~20번은 30~40·40~50·50~60초 구간, 21번은 60초 이상이다. 구간을 초로 바꾸는 일은 화면이 한다.
// D1 에 쌓지 않는다. 화면의 기간·광고만 insights 한 번(level=ad, ad.id 필터)으로 받고 캐시에 둔다.
const VIDEO_CURVE_MAX_IDS = 25;
const VIDEO_CURVE_POINTS = 22;
const VIDEO_CURVE_TIMEOUT_MS = 10000;
// 지표는 하루 한 번(04:00) 동기화되므로 지난 기간은 6시간, 오늘이 들어간 기간은 30분 동안 다시 묻지 않는다
const VIDEO_CURVE_TTL_S = 6 * 60 * 60;
const VIDEO_CURVE_TODAY_TTL_S = 30 * 60;
// 받아오지 못한 경우도 기억한다. 없으면 화면을 열 때마다 같은 실패를 되풀이한다
const VIDEO_CURVE_FAIL_TTL_S = 10 * 60;

export function parseVideoCurve(row) {
  const list = Array.isArray(row?.video_play_curve_actions) ? row.video_play_curve_actions : [];
  const action = list.find((a) => a?.action_type === "video_view") || list[0];
  const values = Array.isArray(action?.value) ? action.value.slice(0, VIDEO_CURVE_POINTS) : [];
  const curve = values.map((v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0))));
  return curve.length >= 2 && curve.slice(1).some((v) => v > 0) ? curve : null;
}

async function getVideoCurves(request, env) {
  const url = new URL(request.url);
  const range = resolveRangeFromQuery(url);
  const period = { startDate: range.startDate, endDate: range.endDate };
  const ids = [
    ...new Set(
      (url.searchParams.get("ids") || "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^\d{1,32}$/.test(s)),
    ),
  ]
    .sort()
    .slice(0, VIDEO_CURVE_MAX_IDS);
  if (!ids.length) return jsonOk({ range: period, curves: {} });

  const ns = `meta-video-curves:v1:${period.startDate}:${period.endDate}:${ids.join(",")}`;
  const cached = await edgeCacheGet(ns);
  if (cached) return jsonOk(cached);

  const token = String(env.META_AD_ACCESS_TOKEN || "").trim();
  const accountId = String(env.META_AD_ACCOUNT_ID || "").trim().replace(/^act_/, "");
  if (!token || !accountId) return jsonError(500, "Server misconfigured");

  let body;
  try {
    const params = new URLSearchParams({
      level: "ad",
      fields: "ad_id,video_play_curve_actions",
      time_range: JSON.stringify({ since: period.startDate, until: period.endDate }),
      filtering: JSON.stringify([{ field: "ad.id", operator: "IN", value: ids }]),
      // 광고 하나에 한 줄이라 상한(25)보다 크게 두면 다음 쪽을 부를 일이 없다
      limit: "50",
      access_token: token,
    });
    const res = await fetch(
      `https://graph.facebook.com/${META_API_VERSION}/act_${accountId}/insights?${params}`,
      { redirect: "manual", signal: AbortSignal.timeout(VIDEO_CURVE_TIMEOUT_MS) },
    );
    const data = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data?.data)) throw new Error(`graph_http_${res.status}`);
    const wanted = new Set(ids);
    const curves = {};
    for (const row of data.data) {
      const id = String(row?.ad_id || "");
      const curve = parseVideoCurve(row);
      if (wanted.has(id) && curve) curves[id] = curve;
    }
    body = { range: period, curves };
    await edgeCachePut(
      ns,
      body,
      period.endDate >= kstToday() ? VIDEO_CURVE_TODAY_TTL_S : VIDEO_CURVE_TTL_S,
    );
  } catch {
    body = { range: period, curves: {}, unavailable: true };
    await edgeCachePut(ns, body, VIDEO_CURVE_FAIL_TTL_S);
  }
  return jsonOk(body);
}

// 영상 길이를 채운다.
//
// p25/p50/p75 는 시간이 아니라 영상 길이 대비 비율이라, 길이가 없으면 "25% 지점"이
// 몇 초인지 말할 수 없다. 그러면 길이가 다른 소재를 같은 칸에 놓고 비교하게 된다.
//
// 길이는 광고가 아니라 영상에 붙는 속성이고 바뀌지 않는다. 그래서 한 번 조회한 영상은
// MetaVideos 에 남겨 두고 다시 묻지 않는다 — Graph 호출은 subrequest 한도를 먹는다.
async function fillVideoLengths(env, token, videoIds, log, stats) {
  const wanted = [...new Set((videoIds || []).filter(Boolean))];
  if (!wanted.length) return 0;

  const candidates = wanted.slice(0, 100);
  let known = new Set();
  try {
    const placeholders = candidates.map(() => "?").join(",");
    const rows = await env.DB.prepare(
      `SELECT VideoId FROM MetaVideos WHERE LengthSec > 0 AND VideoId IN (${placeholders})`,
    ).bind(...candidates).all();
    known = new Set((rows?.results || []).map((r) => String(r.VideoId)));
  } catch (_) {
    // 테이블이 아직 없으면 전부 새로 받는다
  }

  const missing = [];
  for (const id of candidates) {
    if (!known.has(String(id))) missing.push(String(id));
  }
  if (!missing.length) return 0;

  // 한 번에 너무 많이 부르면 subrequest 한도에 걸린다. 남은 것은 다음 동기화가 채운다
  const batch = missing.slice(0, VIDEO_PREVIEW_MAX_PER_RUN);
  const now = new Date().toISOString();
  const stmts = [];

  for (const id of batch) {
    try {
      const url =
        `https://graph.facebook.com/${META_API_VERSION}/${id}` +
        `?fields=length,title&access_token=${encodeURIComponent(token)}`;
      if (log) log.ApiCallsUsed = Number(log.ApiCallsUsed || 0) + 1;
      if (stats?.video) stats.video.attempted++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(url, { method: "GET", redirect: "manual", signal: controller.signal });
        const data = await res.json();
        if (res.redirected) {
          mediaReason(stats, "video", "graph_redirect");
          continue;
        }
        if (!res.ok) {
          mediaReason(stats, "video", `graph_http_${res.status}`);
          continue;
        }
        const len = Number(data?.length || 0);
        if (!len) {
          mediaReason(stats, "video", "length_missing");
          continue;
        }
        if (stats?.video) stats.video.success++;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO MetaVideos (VideoId, LengthSec, Title, FetchedAt, CreatedAt)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(VideoId) DO UPDATE SET
               LengthSec=excluded.LengthSec,
               Title=excluded.Title,
               FetchedAt=excluded.FetchedAt`,
          ).bind(String(id), len, String(data?.title || ""), now, now),
        );
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      mediaReason(stats, "video", error?.name === "AbortError" ? "timeout" : "graph_failed");
    }
  }

  if (stmts.length) await runBatch(env, stmts);
  return stmts.length;
}

const MAX_AD_META_PAGES = 5;
const MAX_AD_META_ROWS = 500;

export async function fetchAdMeta(token, accountId, log) {
  let requests = 0;
  async function fetchFields(fields) {
    const params = new URLSearchParams({ fields, limit: "100", access_token: token });
    let url = `https://graph.facebook.com/${META_API_VERSION}/act_${accountId}/ads?${params}`;
    const seen = new Set();
    const rows = [];
    for (let page = 0; page < MAX_AD_META_PAGES; page++) {
      if (seen.has(url)) {
        const err = new Error("Meta ads pagination cursor repeated");
        err.code = "meta_ads_pagination_cap";
        throw err;
      }
      seen.add(url);
      if (requests >= MAX_AD_META_PAGES) {
        const err = new Error("Meta ads pagination request cap reached");
        err.code = "meta_ads_pagination_cap";
        throw err;
      }
      requests++;
      if (log) log.ApiCallsUsed = Number(log.ApiCallsUsed || 0) + 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      let data;
      let res;
      try {
        res = await fetch(url, { method: "GET", redirect: "manual", signal: controller.signal });
        data = await res.json();
      } finally {
        clearTimeout(timer);
      }
      if (res.redirected) {
        const err = new Error("Meta ads redirect rejected");
        err.code = "meta_ads_redirect";
        throw err;
      }
      if (!res.ok) {
        const err = new Error(`Meta ads ${res.status}: ${data?.error?.message || "unknown"}`);
        err.metaError = data?.error;
        throw err;
      }
      if (!Array.isArray(data?.data)) {
        const err = new Error("Meta ads response missing data");
        err.code = "meta_ads_invalid_response";
        throw err;
      }
      rows.push(...(Array.isArray(data?.data) ? data.data : []));
      if (rows.length > MAX_AD_META_ROWS) {
        const err = new Error("Meta ads catalog row cap reached");
        err.code = "meta_ads_pagination_cap";
        throw err;
      }
      const next = String(data?.paging?.next || "");
      if (!next) return rows;
      if (!/^https:\/\/graph\.facebook\.com\//i.test(next)) {
        const err = new Error("Meta ads pagination URL rejected");
        err.code = "meta_ads_pagination_cap";
        throw err;
      }
      url = next;
    }
    const err = new Error("Meta ads pagination page cap reached");
    err.code = "meta_ads_pagination_cap";
    throw err;
  }
  let data;
  try {
    data = await fetchFields(AD_META_FIELDS);
  } catch (expandedError) {
    if (expandedError?.code === "meta_ads_pagination_cap") throw expandedError;
    data = await fetchFields(AD_META_FIELDS_FALLBACK).catch(() => { throw expandedError; });
  }
  const map = {};
  for (const a of data || []) {
    map[a.id] = a;
  }
  return map;
}

function buildMetaCreativeCatalogStmt(env, ad, snapshotDate) {
  const now = new Date().toISOString();
  const creative = ad?.creative || {};
  const adset = ad?.adset || {};
  const campaign = ad?.campaign || {};
  return env.DB.prepare(
    `INSERT INTO MetaAdsCreativeCatalog
       (CrmTenantId, SnapshotDate, AdId, AdName, AdsetId, AdsetName,
        CampaignId, CampaignName, CreativeId, CreativeType, VideoId, Status, UpdatedAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(CrmTenantId, SnapshotDate, AdId) DO UPDATE SET
       AdName=excluded.AdName, AdsetId=excluded.AdsetId, AdsetName=excluded.AdsetName,
       CampaignId=excluded.CampaignId, CampaignName=excluded.CampaignName,
       CreativeId=excluded.CreativeId, CreativeType=excluded.CreativeType,
       VideoId=excluded.VideoId, Status=excluded.Status, UpdatedAt=excluded.UpdatedAt`,
  ).bind(
    "day1design",
    snapshotDate,
    String(ad?.id || ""),
    String(ad?.name || ""),
    String(adset.id || ""),
    String(adset.name || ""),
    String(campaign.id || ""),
    String(campaign.name || ""),
    String(creative.id || ""),
    String(creative.object_type || ""),
    String(creative.video_id || ""),
    metaAdStatus(ad),
    now,
  );
}

export async function saveMetaCreativeCatalog(env, adMeta, snapshotDate) {
  const stmts = Object.values(adMeta || {})
    .filter((ad) => String(ad?.id || ""))
    .slice(0, MAX_AD_META_ROWS)
    .map((ad) => buildMetaCreativeCatalogStmt(env, ad, snapshotDate));
  if (stmts.length) await runBatch(env, stmts);
  return stmts.length;
}

function creativeAssetValue(value, key) {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return "";
  if (key === "linkUrl") return String(value.website_url || value.url || "").trim();
  return String(value.text || value.type || "").trim();
}

export function normalizeCreativeCopy(creative = {}) {
  const feed = creative?.asset_feed_spec && typeof creative.asset_feed_spec === "object"
    ? creative.asset_feed_spec
    : {};
  const fields = [
    ["titles", "title"],
    ["bodies", "body"],
    ["call_to_action_types", "callToAction"],
    ["link_urls", "linkUrl"],
  ];
  const variants = [];
  let feedCount = 0;
  for (const [source, target] of fields) {
    const values = Array.isArray(feed[source]) ? feed[source].slice(0, 8) : [];
    feedCount += values.length;
    values.forEach((value, index) => {
      const text = creativeAssetValue(value, target);
      if (!text || variants.length >= 32) return;
      variants.push({ type: "asset_feed_spec", provenance: `asset_feed_spec.${source}[${index}]`, [target]: text });
    });
  }
  const linkData = creative?.object_story_spec?.link_data || {};
  const videoData = creative?.object_story_spec?.video_data || {};
  const storyLink = String(linkData.link || linkData.call_to_action?.value?.link || videoData.call_to_action?.value?.link || "").trim();
  if (feedCount > 0) {
    // 문구는 여러 안(asset_feed_spec)이어도 도착 링크는 영상 버튼(video_data)에만 있는 광고가 있다. 유입 퍼널이 이 링크로 도착지를 가른다.
    return { title: "", body: "", callToAction: "", linkUrl: storyLink, variants };
  }
  return {
    title: String(linkData.name || videoData.title || "").trim(),
    body: String(linkData.message || videoData.message || "").trim(),
    callToAction: String(linkData.call_to_action?.type || videoData.call_to_action?.type || "").trim(),
    linkUrl: storyLink,
    variants: [],
  };
}

export async function fetchBreakdown(
  token,
  accountId,
  startDate,
  endDate,
  breakdowns,
  { timeIncrement = 1, filtering = null } = {},
) {
  // 페이지네이션 지원 — Meta API limit=500/페이지, paging.next로 추가 호출
  // 차원값이 많은 분해(age_gender / region / hour)는 일자 × 차원값 조합 수천 row 발생
  const params = new URLSearchParams({
    fields: "impressions,clicks,spend,ctr,cpc,reach,actions,inline_link_clicks,video_play_actions",
    breakdowns,
    time_range: JSON.stringify({ since: startDate, until: endDate }),
    time_increment: String(timeIncrement),
    limit: "500",
    access_token: token,
  });
  if (!breakdowns) params.delete("breakdowns");
  if (filtering) params.set("filtering", JSON.stringify(filtering));
  let url = `https://graph.facebook.com/${META_API_VERSION}/act_${accountId}/insights?${params}`;
  const all = [];
  const MAX_PAGES = 10; // 안전망 (subrequest 한도 보호)
  const seen = new Set();
  for (let i = 0; i < MAX_PAGES && url; i++) {
    if (seen.has(url)) {
      const err = new Error(`Meta breakdown(${breakdowns}) pagination cursor repeated`);
      err.code = "meta_breakdown_pagination_cap";
      throw err;
    }
    seen.add(url);
    const res = await metaFetch(url);
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(
        `Meta breakdown(${breakdowns}) ${res.status}: ${data?.error?.message || "unknown"}`,
      );
      err.metaError = data?.error;
      throw err;
    }
    if (!Array.isArray(data?.data)) {
      const err = new Error(`Meta breakdown(${breakdowns}) response missing data`);
      err.code = "meta_breakdown_invalid_response";
      throw err;
    }
    all.push(...data.data);
    const next = String(data?.paging?.next || "");
    if (!next) return all;
    if (!/^https:\/\/graph\.facebook\.com\//i.test(next)) {
      const err = new Error(`Meta breakdown(${breakdowns}) pagination URL rejected`);
      err.code = "meta_breakdown_pagination_cap";
      throw err;
    }
    if (i === MAX_PAGES - 1) {
      const err = new Error(`Meta breakdown(${breakdowns}) page cap reached`);
      err.code = "meta_breakdown_pagination_cap";
      throw err;
    }
    url = next;
  }
  const err = new Error(`Meta breakdown(${breakdowns}) incomplete`);
  err.code = "meta_breakdown_pagination_cap";
  throw err;
}

function isRateLimit(e) {
  const code = e?.metaError?.code;
  return code === 4 || code === 17 || code === 32 || code === 613;
}

// ─── insight row → D1 컬럼 매핑 ───────────────────────────
function firstActionValue(arr, types) {
  if (!Array.isArray(arr)) return 0;
  for (const a of arr) {
    if (types.includes(a.action_type)) return Number(a.value || 0);
  }
  return 0;
}

function nullableVideoPlays(row) {
  if (!Object.prototype.hasOwnProperty.call(row || {}, "video_play_actions")) return null;
  if (!Array.isArray(row.video_play_actions)) return null;
  const action = row.video_play_actions.find((item) => ["video_view", "video_play"].includes(item?.action_type));
  return action ? Number(action.value || 0) : null;
}

function explicitVideoPlay(row) {
  if (!Object.prototype.hasOwnProperty.call(row || {}, "video_play_actions")) return { kind: "missing" };
  if (!Array.isArray(row.video_play_actions)) return { kind: "invalid" };
  const actions = row.video_play_actions.filter((item) => ["video_view", "video_play"].includes(item?.action_type));
  if (actions.length === 0) return { kind: "missing" };
  if (actions.length !== 1) return { kind: "invalid" };
  const raw = actions[0]?.value;
  const value = typeof raw === "number" ? raw : String(raw ?? "").trim() === "" ? NaN : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) return { kind: "invalid" };
  return { kind: "explicit", value };
}

export function reconcileVideoBreakdown(accountRows, breakdownRows, dimension) {
  if (!["platform", "age_gender"].includes(dimension)) throw new Error("video_partition_dimension_invalid");
  const accounts = new Map();
  const dateOf = (row) => {
    const date = String(row?.date_start || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (row.date_stop && row.date_stop !== date)) throw new Error("video_partition_day_invalid");
    return date;
  };
  for (const row of accountRows || []) {
    const date = dateOf(row);
    if (accounts.has(date)) throw new Error("video_partition_duplicate_account");
    accounts.set(date, explicitVideoPlay(row));
  }
  const grouped = new Map();
  const keys = new Set();
  for (const row of breakdownRows || []) {
    const date = dateOf(row);
    const parts = dimension === "platform" ? [row.publisher_platform] : [row.age, row.gender];
    if (parts.some(value => typeof value !== "string" || !value.trim())) throw new Error("video_partition_group_invalid");
    const key = JSON.stringify([date, ...parts]);
    if (keys.has(key)) throw new Error("video_partition_duplicate_group");
    keys.add(key);
    if (explicitVideoPlay(row).kind === "invalid") throw new Error("video_partition_metric_invalid");
    const rows = grouped.get(date) || [];
    rows.push(row); grouped.set(date, rows);
  }
  const evidence = { dimension, completeDays: 0, publishedDays: 0, omittedUnobserved: 0, invalidDays: 0, partialDays: 0, reasons: [] };
  const snapshots = [];
  for (const [date, rows] of grouped) {
    const control = accounts.get(date);
    const observed = rows.map(explicitVideoPlay).filter(value => value.kind === "explicit");
    const sum = observed.reduce((total, value) => total + value.value, 0);
    if (!Number.isSafeInteger(sum)) throw new Error("video_partition_total_invalid");
    // Only these disjoint account/day breakdowns are reconciled, using the same
    // requested metric and default attribution scope in this completed fetch.
    // The source column preserves that omitted actions were not directly observed.
    const complete = control?.kind === "explicit" && observed.length > 0 && sum === control.value;
    const missing = rows.length - observed.length;
    evidence.omittedUnobserved += missing;
    if (complete) { evidence.completeDays++; evidence.publishedDays++; }
    else { evidence.partialDays++; evidence.reasons.push(`${date}:unreconciled_account_total`); }
    snapshots.push({ date, dimension, rows: rows.map(row => ({ ...row,
      __videoPlaysSource: explicitVideoPlay(row).kind === "explicit" ? "meta_action" : complete ? "account_total_reconciled" : null,
    })) });
  }
  return { snapshots, evidence };
}

function preferredActionValue(arr, types) {
  if (!Array.isArray(arr)) return 0;
  for (const type of types) {
    const action = arr.find((item) => item.action_type === type);
    if (action) return Number(action.value || 0) || 0;
  }
  return 0;
}
function sumActionValue(arr, types) {
  if (!Array.isArray(arr)) return 0;
  let s = 0;
  for (const a of arr)
    if (types.includes(a.action_type)) s += Number(a.value || 0);
  return s;
}

export function mapInsight(row) {
  const actions = Array.isArray(row.actions) ? row.actions : [];
  // "lead" 는 양식 리드(lead_grouped)와 랜딩 픽셀 리드(fb_pixel_lead)를 합친 Meta 리드 합계다.
  // 양식 리드 이름(offsite_complete_registration_add_meta_leads)을 먼저 집으면 랜딩 리드가 빠진다(2026-11-17 실측).
  const leads = preferredActionValue(actions, [
    "lead",
    "offsite_complete_registration_add_meta_leads",
  ]);
  return {
    Impressions: Number(row.impressions || 0),
    Clicks: Number(row.clicks || 0),
    LinkClicks: Number(row.inline_link_clicks || 0),
    Spend: Number(row.spend || 0),
    Ctr: Number(row.ctr || 0),
    Cpc: Number(row.cpc || 0),
    Reach: Number(row.reach || 0),
    Frequency: Number(row.frequency || 0),
    Leads: leads,
    ActionsJson: JSON.stringify(actions),
    VideoP25Watched: firstActionValue(row.video_p25_watched_actions, [
      "video_view",
    ]),
    VideoP50Watched: firstActionValue(row.video_p50_watched_actions, [
      "video_view",
    ]),
    VideoP75Watched: firstActionValue(row.video_p75_watched_actions, [
      "video_view",
    ]),
    VideoP100Watched: firstActionValue(row.video_p100_watched_actions, [
      "video_view",
    ]),
    VideoAvgWatchSec: firstActionValue(row.video_avg_time_watched_actions, [
      "video_view",
    ]),
    ThruPlay: firstActionValue(row.video_thruplay_watched_actions, [
      "video_view",
    ]),
    VideoPlays: firstActionValue(row.video_play_actions, ["video_view"]),
    Video2SecViews: firstActionValue(
      row.video_continuous_2_sec_watched_actions,
      ["video_view"],
    ),
    UniqueClicks: Number(row.unique_clicks || 0),
    UniqueLinkClicks: Number(row.unique_inline_link_clicks || 0),
    CostPerLinkClick: Number(row.cost_per_inline_link_click || 0),
  };
}

// ─── D1 UPSERT (UNIQUE INDEX 활용) ────────────────────────
// ON CONFLICT UPSERT statement 빌더 — D1 batch 친화적 (subrequest 절약)
// UNIQUE INDEX(idx_meta_ads_daily_dedupe / idx_meta_ads_ad_dedupe / idx_meta_breakdown_dedupe)
// 기반으로 동일 키 시 UPDATE, 신규 키 시 INSERT.

const DAILY_COLS = [
  "EntityName",
  "Status",
  "Objective",
  "Impressions",
  "Clicks",
  "LinkClicks",
  "Spend",
  "Ctr",
  "Cpc",
  "Reach",
  "Frequency",
  "Leads",
  "ActionsJson",
  "VideoP25Watched",
  "VideoP50Watched",
  "VideoP75Watched",
  "VideoP100Watched",
  "VideoAvgWatchSec",
  "ThruPlay",
  "VideoPlays",
  "Video2SecViews",
  "UniqueClicks",
  "UniqueLinkClicks",
  "CostPerLinkClick",
  "FetchedAt",
];
export function buildDailyStmt(env, fields) {
  const id = generateId();
  const now = new Date().toISOString();
  const setClause = DAILY_COLS.map((c) => `${c}=excluded.${c}`).join(", ");
  const placeholders = [
    "?",
    "?",
    "?",
    "?",
    "?",
    ...DAILY_COLS.map(() => "?"),
    "?",
  ].join(",");
  const sql = `INSERT INTO MetaAdsDaily
    (id, CrmTenantId, Date, Level, EntityId, ${DAILY_COLS.join(",")}, CreatedAt)
     VALUES (${placeholders})
     ON CONFLICT(Date, Level, EntityId) DO UPDATE SET
       CrmTenantId=COALESCE(NULLIF(MetaAdsDaily.CrmTenantId,''), excluded.CrmTenantId), ${setClause}
     WHERE MetaAdsDaily.CrmTenantId IS NULL OR MetaAdsDaily.CrmTenantId='' OR MetaAdsDaily.CrmTenantId=excluded.CrmTenantId`;
  const values = [id, "day1design", fields.Date, fields.Level, fields.EntityId];
  for (const c of DAILY_COLS)
    values.push(fields[c] ?? (typeof fields[c] === "number" ? 0 : ""));
  values.push(now);
  return env.DB.prepare(sql).bind(...values);
}

const AD_COLS = [
  "AdName",
  "AdsetId",
  "AdsetName",
  "CampaignId",
  "CampaignName",
  "CreativeId",
  "CreativeType",
  "VideoId",
  "ThumbnailUrl",
  "CreativeTitle",
  "CreativeBody",
  "CreativeCallToAction",
  "CreativeLinkUrl",
  "CreativeVariants",
  "Status",
  "Impressions",
  "Clicks",
  "LinkClicks",
  "Spend",
  "Ctr",
  "Cpc",
  "Reach",
  "Leads",
  "ThruPlay",
  "VideoAvgWatchSec",
  "VideoPlays",
  "Video2SecViews",
  "VideoP25Watched",
  "VideoP50Watched",
  "VideoP75Watched",
  "VideoP100Watched",
  "FetchedAt",
];
export function buildAdStmt(env, fields) {
  const id = generateId();
  const now = new Date().toISOString();
  const copyCols = new Set(["CreativeTitle", "CreativeBody", "CreativeCallToAction", "CreativeLinkUrl", "CreativeVariants"]);
  const setClause = AD_COLS.map((c) => copyCols.has(c)
    ? `${c}=CASE WHEN NULLIF(excluded.CreativeId,'') IS NOT NULL AND excluded.CreativeId<>MetaAdsAd.CreativeId THEN excluded.${c} ELSE COALESCE(NULLIF(excluded.${c},''),MetaAdsAd.${c}) END`
    : `${c}=excluded.${c}`).join(", ");
  const placeholders = ["?", "?", "?", "?", ...AD_COLS.map(() => "?"), "?"].join(
    ",",
  );
  const sql = `INSERT INTO MetaAdsAd
      (id, CrmTenantId, Date, AdId, ${AD_COLS.join(",")}, CreatedAt)
     VALUES (${placeholders})
     ON CONFLICT(Date, AdId) DO UPDATE SET
       CrmTenantId=COALESCE(NULLIF(MetaAdsAd.CrmTenantId,''), excluded.CrmTenantId), ${setClause}
     WHERE MetaAdsAd.CrmTenantId IS NULL OR MetaAdsAd.CrmTenantId='' OR MetaAdsAd.CrmTenantId=excluded.CrmTenantId`;
  const values = [id, "day1design", fields.Date, fields.AdId];
  for (const c of AD_COLS) values.push(fields[c] ?? "");
  values.push(now);
  return env.DB.prepare(sql).bind(...values);
}

const BRK_COLS = [
  "Impressions",
  "Clicks",
  "LinkClicks",
  "Spend",
  "Ctr",
  "Cpc",
  "Reach",
  "Leads",
  "VideoPlays",
  "VideoPlaysSource",
  "FetchedAt",
];
export function buildBreakdownStmt(env, fields) {
  const id = generateId();
  const now = new Date().toISOString();
  const setClause = BRK_COLS.map((c) => `${c}=excluded.${c}`).join(", ");
  const placeholders = [
    "?",
    "?",
    "?",
    "?",
    "?",
    "?",
    ...BRK_COLS.map(() => "?"),
    "?",
  ].join(",");
  const sql = `INSERT INTO MetaAdsBreakdown
      (id, CrmTenantId, Date, Dimension, DimensionValue, DimensionSub, ${BRK_COLS.join(",")}, CreatedAt)
     VALUES (${placeholders})
     ON CONFLICT(Date, Dimension, DimensionValue, DimensionSub) DO UPDATE SET
       CrmTenantId=COALESCE(NULLIF(MetaAdsBreakdown.CrmTenantId,''), excluded.CrmTenantId), ${setClause}
     WHERE MetaAdsBreakdown.CrmTenantId IS NULL OR MetaAdsBreakdown.CrmTenantId='' OR MetaAdsBreakdown.CrmTenantId=excluded.CrmTenantId`;
  const values = [
    id,
    "day1design",
    fields.Date,
    fields.Dimension,
    fields.DimensionValue,
    fields.DimensionSub || "",
  ];
  for (const c of BRK_COLS) values.push(fields[c] === undefined ? "" : fields[c]);
  values.push(now);
  return env.DB.prepare(sql).bind(...values);
}

export async function writeBreakdownSnapshots(env, snapshots, fetchedAt) {
  for (const snapshot of snapshots) {
    if (!["platform", "age_gender"].includes(snapshot?.dimension) || !Array.isArray(snapshot.rows) || snapshot.rows.length > 98) throw new Error("video_snapshot_batch_limit");
  }
  for (const snapshot of snapshots) {
    if (!snapshot?.date || !snapshot.dimension || !Array.isArray(snapshot.rows) || snapshot.rows.length === 0) continue;
    const statements = [env.DB.prepare(
      `DELETE FROM MetaAdsBreakdown WHERE CrmTenantId=? AND Date=? AND Dimension=?`,
    ).bind("day1design", snapshot.date, snapshot.dimension)];
    for (const row of snapshot.rows) {
      const [value, sub] = snapshot.dimension === "platform"
        ? [row.publisher_platform || "", ""]
        : [`${row.age || ""}_${row.gender || ""}`, ""];
      if (!value) continue;
      statements.push(buildBreakdownStmt(env, {
        Date: snapshot.date,
        Dimension: snapshot.dimension,
        DimensionValue: value,
        DimensionSub: sub,
        ...mapInsight(row),
        VideoPlays: explicitVideoPlay(row).kind === "explicit"
          ? explicitVideoPlay(row).value
          : row.__videoPlaysSource === "account_total_reconciled" ? 0 : null,
        VideoPlaysSource: row.__videoPlaysSource || null,
        FetchedAt: fetchedAt,
      }));
    }
    if (statements.length === 1) continue;
    statements.push(env.DB.prepare(
      `INSERT INTO CrmDataRevisions(tenant_id,version,updated_at) VALUES (?,1,?)
       ON CONFLICT(tenant_id) DO UPDATE SET version=CrmDataRevisions.version+1, updated_at=excluded.updated_at`,
    ).bind("day1design", new Date().toISOString()));
    await env.DB.batch(statements);
  }
}

// batch 분할 실행 — D1 batch는 statement 수 한도 있음 (안전하게 100개씩)
export async function runBatch(env, stmts, revisionTenantId = "") {
  const CHUNK = revisionTenantId ? 99 : 100;
  for (let i = 0; i < stmts.length; i += CHUNK) {
    const batch = stmts.slice(i, i + CHUNK);
    if (revisionTenantId) {
      batch.push(env.DB.prepare(
        `INSERT INTO CrmDataRevisions(tenant_id,version,updated_at) VALUES (?,1,?)
         ON CONFLICT(tenant_id) DO UPDATE SET version=CrmDataRevisions.version+1, updated_at=excluded.updated_at`,
      ).bind(revisionTenantId, new Date().toISOString()));
    }
    await env.DB.batch(batch);
  }
}

async function writeLog(env, fields) {
  try {
    const id = generateId();
    await env.DB.prepare(
      `INSERT INTO MetaSyncLog
         (id, SyncType, Status, DateRangeStart, DateRangeEnd,
          ApiCallsUsed, RecordsUpdated, ErrorCode, ErrorMessage,
          StartedAt, CompletedAt, CreatedAt)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
      .bind(
        id,
        fields.SyncType,
        fields.Status,
        fields.DateRangeStart,
        fields.DateRangeEnd,
        fields.ApiCallsUsed,
        fields.RecordsUpdated,
        fields.ErrorCode,
        fields.ErrorMessage,
        fields.StartedAt,
        fields.CompletedAt,
        fields.CreatedAt,
      )
      .run();
  } catch {}
}

// ─── 날짜 헬퍼 (Asia/Seoul KST 기준) ──────────────────────
function kstNow() {
  // UTC + 9h
  return new Date(Date.now() + 9 * 3600 * 1000);
}
function kstYesterday() {
  const d = kstNow();
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
function kstDaysAgo(n) {
  const d = kstNow();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}
function kstToday() {
  return kstNow().toISOString().slice(0, 10);
}
function rangeDays(days) {
  const end = kstYesterday(); // 오늘은 제외 (사용자 요구)
  const endDt = new Date(end + "T00:00:00Z");
  const startDt = new Date(endDt);
  startDt.setUTCDate(startDt.getUTCDate() - (days - 1));
  // 광고 시작일 2026-02-02 이전은 자동 클램프
  const minStart = "2026-02-02";
  const startStr = startDt.toISOString().slice(0, 10);
  return {
    startDate: startStr < minStart ? minStart : startStr,
    endDate: end,
  };
}

// 유입통계와 동일한 키: today / 7 / 30 / cur-month / prev-month / all / custom
// Meta 광고는 KST 기준 광고계정 timezone, 광고 시작일 2026-02-02 클램프
function resolveRangeFromQuery(url) {
  const key = String(url.searchParams.get("range") || "30");
  const minStart = "2026-02-02";
  const todayStr = kstToday();
  const yesterdayStr = kstYesterday();

  const clampStart = (s) => (s < minStart ? minStart : s);

  if (key === "today") {
    return { key, startDate: todayStr, endDate: todayStr };
  }
  if (key === "7" || key === "30") {
    return rangeDays(Number(key));
  }
  if (key === "cur-month") {
    const now = kstNow();
    const start = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
    return { key, startDate: clampStart(start), endDate: yesterdayStr };
  }
  if (key === "prev-month") {
    const now = kstNow();
    const prev = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1),
    );
    const start = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}-01`;
    const lastDay = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0),
    );
    const end = lastDay.toISOString().slice(0, 10);
    return { key, startDate: clampStart(start), endDate: end };
  }
  if (key === "all") {
    return { key, startDate: minStart, endDate: yesterdayStr };
  }
  if (key === "custom") {
    const qsStart = String(url.searchParams.get("start") || "").trim();
    const qsEnd = String(url.searchParams.get("end") || "").trim();
    const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);
    const startDate = validDate(qsStart) ? clampStart(qsStart) : minStart;
    const endDate = validDate(qsEnd) ? qsEnd : yesterdayStr;
    return { key, startDate, endDate };
  }
  // fallback: 30일
  return rangeDays(30);
}

// 마케팅 브리프 창구용. 어드민 인증은 brief.js 가 시크릿으로 대신한다
export { getOverview as briefOverview };
