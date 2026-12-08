import { jsonOk, jsonError } from "../lib/response.js";
import { verifyAdmin } from "../lib/auth.js";
import { randomId } from "../lib/r2.js";
import { createServices } from "../lib/services.js";
import { clientIP, rateLimit, validateContentType } from "../lib/security.js";
import { kstRangeToUtc } from "../lib/analytics-rollups.js";
import { edgeCacheGet, edgeCachePut } from "../lib/edge-cache.js";
import { persistCrmGa4Snapshot } from "../lib/crm-traffic-summary.js";
import { getViralSummary, getViralVisits } from "./analytics-viral.js";
import { getFunnelMap } from "./analytics-funnel.js";

const SOURCE = "google";
const SELF_SOURCE = "self";

async function persistCrmGa4Binding(env, range, payload) {
  if (!env?.DB || !env.GA4_PROPERTY_ID || !payload?.summary) return null;
  try {
    return await persistCrmGa4Snapshot(env.DB, {
      tenantId: "day1design",
      propertyId: env.GA4_PROPERTY_ID,
      startDate: range.startDate,
      endDate: range.endDate,
      summary: payload.summary,
    });
  } catch {
    return null;
  }
}
// v10: 신규 클립(utm_source viral-clip)을 viral_clip 으로 센다.
// v9: 바이럴 Facebook 페이지(utm_source viral-page)를 facebook 에서 떼어 viral_page 로 센다.
// v8: 네이버 GFA 광고(utm_source naver-gfa)를 naver 에서 떼어 naver_gfa 로 센다.
// v7 — 바이럴 채널 3종(viral_blog·viral_insta·viral_threads)을 따로 센다.
// v4 — 채널 분류를 다시 짜면서(한글 슬러그·Meta 게재면 코드·AI 검색·커뮤니티·
// 채용) 옛 분류가 담긴 캐시를 버린다. v3 은 유입 출처를 방문자 단위 first-touch
// 로 옮기며 페이지뷰 기준 채널 비중과 중복 계상된 방문자를 버린 버전이다.
const SELF_CACHE_VERSION = "v10";
const SNAPSHOT_TTL_MS = 6 * 60 * 60 * 1000;
// 구글 API(GA4/GSC/OAuth) 동기 대기 상한. 초과 시 AbortSignal 로 즉시 실패 →
// getSummary 가 stale 스냅샷으로 폴백. (옛: 타임아웃 없어 구글 지연 시 최대 30초 행 → 500)
const EXTERNAL_FETCH_TIMEOUT_MS = 4500;
const DEFAULT_SITE_URL = "https://day1design.co.kr/";
const VISIT_TRACK_RATE_LIMIT_PER_HOUR = 240;
const VISITOR_LOCATION_LIMIT = 5;
const VISITOR_DETAIL_MONTH_LIMIT = 36;
const VISITOR_DETAIL_DAY_LIMIT = 370;
const VISITOR_DETAIL_EVENT_LIMIT = 80;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
export const SOURCE_CHANNELS = {
  instagram_ad: "[AD]IG",
  instagram_official: "IG오피셜",
  instagram_mkt: "IG마케팅",
  viral_blog: "바이럴 블로그",
  viral_insta: "바이럴 인스타",
  viral_threads: "바이럴 스레드",
  viral_page: "바이럴 페이지",
  viral_clip: "바이럴 클립",
  instagram: "IG",
  facebook_ad: "[AD]FB",
  facebook: "FB",
  threads: "Threads",
  meta_ad: "[AD]Meta",
  meta: "Meta",
  google: "Google",
  naver: "Naver",
  naver_gfa: "네이버 GFA",
  youtube: "YouTube",
  kakao: "Kakao",
  ai: "AI 검색",
  search: "검색(기타)",
  community: "커뮤니티",
  recruit: "채용사이트",
  social: "Social",
  internal: "내부·테스트",
  referral: "외부유입",
  direct: "Direct",
  other: "Other",
};
// 정확히 일치할 때만 잡는 utm_source → 채널 키. estimates.js 의 EXACT_UTM_SOURCES 와 같은 표다.
// viral-*: 바이럴 채널(2026-11-21 사용자 지시, 매거진 랜딩 /lp/mag)
// naver-gfa: 네이버 성과형 디스플레이 광고(2026-11-26, /lp/all)
const EXACT_TRAFFIC_SOURCES = new Map([
  ["viral-blog", "viral_blog"],
  ["viral-insta", "viral_insta"],
  ["viral-thread", "viral_threads"],
  ["viral-page", "viral_page"],
  ["viral-clip", "viral_clip"],
  ["naver-gfa", "naver_gfa"],
]);

export async function handleAnalytics(
  request,
  env,
  ctx,
  services = createServices(env),
) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/analytics/, "") || "/";

  if (path === "/visit") {
    if (request.method !== "POST") return jsonError(405, "Method Not Allowed");
    return trackVisitor(request, env, ctx, services);
  }

  if (path === "/visitor-locations" && request.method === "GET") {
    if (!(await verifyAdmin(request, env))) {
      return jsonError(401, "Unauthorized");
    }
    return getVisitorLocations(request, env);
  }

  if (path === "/visitor-locations/detail" && request.method === "GET") {
    if (!(await verifyAdmin(request, env))) {
      return jsonError(401, "Unauthorized");
    }
    return getVisitorLocationDetail(request, env);
  }

  if (path === "/summary" && request.method === "GET") {
    if (!(await verifyAdmin(request, env))) {
      return jsonError(401, "Unauthorized");
    }
    return getSummary(request, env, services, ctx);
  }

  if (
    path === "/target" &&
    (request.method === "GET" || request.method === "PUT")
  ) {
    if (!(await verifyAdmin(request, env))) {
      return jsonError(401, "Unauthorized");
    }
    return handleTarget(request, services);
  }

  // 유입 퍼널 메뉴: 광고·채널별 노출 → 홈페이지 도착 → 접수 (analytics-funnel.js)
  if (path === "/funnel-map" && request.method === "GET") {
    if (!(await verifyAdmin(request, env))) {
      return jsonError(401, "Unauthorized");
    }
    return getFunnelMap(request, env, ctx);
  }

  if (path === "/funnel" && request.method === "GET") {
    if (!(await verifyAdmin(request, env))) {
      return jsonError(401, "Unauthorized");
    }
    return getFunnel(request, env);
  }

  if (path === "/search-keywords" && request.method === "GET") {
    if (!(await verifyAdmin(request, env))) {
      return jsonError(401, "Unauthorized");
    }
    return getSearchKeywords(request, env);
  }

  // 바이럴 유입 카드(신규 블로그·인스타·클립) — analytics-viral.js
  if (path === "/viral" && request.method === "GET") {
    if (!(await verifyAdmin(request, env))) {
      return jsonError(401, "Unauthorized");
    }
    return getViralSummary(request, env, ctx);
  }

  if (path === "/viral/visits" && request.method === "GET") {
    if (!(await verifyAdmin(request, env))) {
      return jsonError(401, "Unauthorized");
    }
    return getViralVisits(request, env);
  }

  return jsonError(404, "Not Found");
}

// 검색 유입 검색어 집계 — RefPath(꼬리표 뒷부분)의 query 파라미터에서 추출.
// RefPath 는 2026-08-11 부터 쌓이고, 검색엔진이 검색어를 실어 보내지 않으면
// 결과가 0건일 수 있다(그 경우 어드민은 카드 자체를 숨긴다).
const SEARCH_QUERY_KEYS = ["query", "q", "search_query", "keyword", "wd"];

function parseSearchKeyword(refPath) {
  const raw = String(refPath || "");
  const qs = raw.indexOf("?");
  if (qs < 0) return "";
  let params;
  try {
    params = new URLSearchParams(raw.slice(qs + 1));
  } catch {
    return "";
  }
  for (const key of SEARCH_QUERY_KEYS) {
    const value = (params.get(key) || "").trim();
    // 검색어에 개행/과도한 길이가 섞이면 표에서 레이아웃이 깨진다
    if (value) return value.replace(/[\r\n\t]+/g, " ").slice(0, 80);
  }
  return "";
}

function keywordEngine(host) {
  const h = String(host || "").toLowerCase();
  if (h.includes("naver")) return "naver";
  if (h.includes("google")) return "google";
  if (h.includes("daum") || h.includes("kakao")) return "daum";
  if (h.includes("bing")) return "bing";
  return "other";
}

async function getSearchKeywords(request, env) {
  const url = new URL(request.url);
  const days = Math.min(
    Math.max(parseInt(url.searchParams.get("days") || "30", 10) || 30, 1),
    365,
  );
  // 30일만 읽어도 히트맵 원장 4.5만 행을 훑는다(2026-11-30 실측). 같은 기간은 10분 동안 다시 세지 않는다
  const keywordCacheKey = `analytics-search-keywords:v1:${days}`;
  const cachedKeywords = await edgeCacheGet(keywordCacheKey);
  if (cachedKeywords) return jsonOk(cachedKeywords);
  const since = new Date(Date.now() - days * 86400000).toISOString();

  // 방문(검색어별 유입 수) — 봇 제외
  const visitRows = await env.DB.prepare(
    `SELECT Referrer, RefPath, COUNT(*) AS n
       FROM HeatmapEvents
      WHERE EventType = 'page_view'
        AND IsBot = 0
        AND RefPath LIKE '%?%'
        AND CreatedAt >= ?
      GROUP BY Referrer, RefPath
      ORDER BY n DESC
      LIMIT 2000`,
  )
    .bind(since)
    .all()
    .catch(() => ({ results: [] }));

  // 문의(검색어별 접수 수) — 첫 진입 기준
  const leadRows = await env.DB.prepare(
    `SELECT FirstReferrer, FirstRefPath, COUNT(*) AS n
       FROM Estimates
      WHERE FirstRefPath LIKE '%?%'
        AND SubmittedAt >= ?
      GROUP BY FirstReferrer, FirstRefPath
      ORDER BY n DESC
      LIMIT 2000`,
  )
    .bind(since)
    .all()
    .catch(() => ({ results: [] }));

  const map = new Map();
  const add = (host, refPath, count, field) => {
    const keyword = parseSearchKeyword(refPath);
    if (!keyword) return;
    const engine = keywordEngine(host);
    const mapKey = `${engine} ${keyword}`;
    const entry = map.get(mapKey) || { keyword, engine, visits: 0, leads: 0 };
    entry[field] += Number(count) || 0;
    map.set(mapKey, entry);
  };
  for (const row of visitRows?.results || []) {
    add(row.Referrer, row.RefPath, row.n, "visits");
  }
  for (const row of leadRows?.results || []) {
    add(row.FirstReferrer, row.FirstRefPath, row.n, "leads");
  }

  const keywords = [...map.values()]
    .sort((a, b) => b.visits - a.visits || b.leads - a.leads)
    .slice(0, 50);

  const body = {
    days,
    since,
    // 어드민은 total 이 0 이면 카드를 그리지 않는다 (빈 표 방지)
    total: keywords.length,
    keywords,
  };
  await edgeCachePut(keywordCacheKey, body, 600);
  return jsonOk(body);
}

// 퍼널 이동경로 — 자체 트래커 SessionId 기반 3단계 흐름
//   1) 최초 진입 페이지 TOP 5
//   2) 같은 SessionId 의 2번째 page_view 페이지 TOP 5
//   3) 전환율 = 견적 접수 / 터치
async function getFunnel(request, env) {
  const range = resolveRange(new URL(request.url));
  const startDate = range.startDate;
  const endDate = range.endDate;
  // 퍼널은 기간 안 페이지뷰를 세션별로 두 번 정렬한다(전체 기간이면 한 번에 수십만 행을 읽는다).
  // 같은 기간은 자체 측정 요약과 같은 간격으로 다시 세지 않는다. 계산이 실패한 빈 결과는 캐시하지 않는다.
  const funnelCacheKey = `analytics-funnel:v1:${range.key}:${startDate}:${endDate}`;
  const cachedFunnel = await edgeCacheGet(funnelCacheKey);
  if (cachedFunnel) return jsonOk(cachedFunnel);

  const result = {
    range,
    firstPages: [],
    secondPages: [],
    touches: 0,
    submissions: 0,
    conversionRate: 0,
  };

  try {
    // 첫 페이지(rn=1)와 두 번째 페이지(rn=2)를 한 번의 정렬로 함께 센다. 예전에는 같은 기간의
    // 페이지뷰를 똑같이 정렬하는 쿼리를 두 번 보냈다. 세 조회를 D1 batch 한 번으로 보낸다.
    const { startUtc, endExclusiveUtc } = kstRangeToUtc(startDate, endDate);
    const [stagesRes, touchesRes, subsRes] = await env.DB.batch([
      env.DB.prepare(
        `WITH ordered AS (
           SELECT SessionId, Page,
                  ROW_NUMBER() OVER (
                    PARTITION BY SessionId
                    ORDER BY CreatedAt ASC, id ASC
                  ) AS rn
           FROM AnalyticsPageViews
           WHERE DayKey BETWEEN ? AND ?
         )
         SELECT rn, Page, Cnt FROM (
           SELECT rn, Page, COUNT(*) AS Cnt,
                  ROW_NUMBER() OVER (
                    PARTITION BY rn ORDER BY COUNT(*) DESC, Page DESC
                  ) AS k
           FROM ordered
           WHERE rn IN (1, 2)
           GROUP BY rn, Page
         )
         WHERE k <= 5
         ORDER BY rn, Cnt DESC, Page DESC
         LIMIT 10`,
      ).bind(startDate, endDate),
      env.DB.prepare(
        `SELECT COUNT(DISTINCT SessionId) AS Cnt
         FROM AnalyticsSessionDays
         WHERE DayKey BETWEEN ? AND ?
           AND Pageviews > 0`,
      ).bind(startDate, endDate),
      env.DB.prepare(
        `SELECT COUNT(*) AS Cnt FROM Estimates
         WHERE SubmittedAt >= ?
           AND SubmittedAt < ?`,
      ).bind(startUtc, endExclusiveUtc),
    ]);
    const topPages = (rank) => ({
      results: (stagesRes?.results || []).filter((r) => Number(r.rn) === rank),
    });
    const stage1 = topPages(1);
    const stage2 = topPages(2);
    const touchesRow = (touchesRes?.results || [])[0];
    const subsRow = (subsRes?.results || [])[0];

    const touches = Number(touchesRow?.Cnt || 0);
    const submissions = Number(subsRow?.Cnt || 0);
    const total1 = (stage1.results || []).reduce(
      (a, b) => a + Number(b.Cnt || 0),
      0,
    );
    const total2 = (stage2.results || []).reduce(
      (a, b) => a + Number(b.Cnt || 0),
      0,
    );

    result.firstPages = (stage1.results || []).map((r) => ({
      page: String(r.Page || "/"),
      count: Number(r.Cnt || 0),
      pct: total1 > 0 ? Number(r.Cnt || 0) / total1 : 0,
    }));
    result.secondPages = (stage2.results || []).map((r) => ({
      page: String(r.Page || "/"),
      count: Number(r.Cnt || 0),
      pct: total2 > 0 ? Number(r.Cnt || 0) / total2 : 0,
    }));
    result.touches = touches;
    result.submissions = submissions;
    result.conversionRate = touches > 0 ? submissions / touches : 0;
    await edgeCachePut(funnelCacheKey, result, selfStatsTtlSeconds(range));
  } catch (e) {
    // SQL 실패해도 빈 결과 반환 (404 아닌)
  }

  return jsonOk(result);
}

async function handleTarget(request, services) {
  if (!services.adminSettings) return jsonError(500, "Settings unavailable");
  if (request.method === "GET") {
    const url = new URL(request.url);
    const raw =
      url.searchParams.get("month") || new Date().toISOString().slice(0, 7);
    const monthKey = normalizeMonthKey(raw);
    if (!monthKey) return jsonError(400, "Invalid month");
    return jsonOk(await readTargetSetting(services, monthKey));
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Invalid JSON");
  }
  const monthKey = normalizeMonthKey(body?.monthKey || body?.month);
  if (!monthKey) return jsonError(400, "Invalid month");
  const manual = Boolean(body?.manual);
  const rawValue = Number(body?.value || 0);
  const value = Math.max(0, Math.min(100000, Math.round(rawValue)));
  const payload = {
    monthKey,
    manual,
    value,
    updatedAt: new Date().toISOString(),
  };
  const id = targetSettingId(monthKey);
  const fields = {
    Value: JSON.stringify(payload),
    UpdatedAt: payload.updatedAt,
  };
  try {
    await services.adminSettings.update(id, fields);
  } catch (e) {
    if (!e?.notFound) throw e;
    await services.adminSettings.create({ __id: id, ...fields });
  }
  return jsonOk(payload);
}

async function readTargetSetting(services, monthKey) {
  try {
    const record = await services.adminSettings.get(targetSettingId(monthKey));
    const value = JSON.parse(record.fields?.Value || "{}");
    return {
      monthKey,
      manual: Boolean(value.manual),
      value: Math.max(0, Math.round(Number(value.value || 0))),
      updatedAt: value.updatedAt || record.fields?.UpdatedAt || null,
    };
  } catch (e) {
    if (!e?.notFound) throw e;
    return { monthKey, manual: false, value: 0, updatedAt: null };
  }
}

function targetSettingId(monthKey) {
  return `analytics-target:${monthKey}`;
}

function normalizeMonthKey(value) {
  const raw = String(value || "").trim();
  return /^\d{4}-\d{2}$/.test(raw) ? raw : "";
}

async function trackVisitor(request, env, ctx, services) {
  if (!validateContentType(request, "application/json")) {
    return jsonError(415, "Unsupported Media Type");
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Invalid JSON");
  }

  const ip = primaryIp(clientIP(request));
  const limit = await visitorTrackLimit(ip);
  if (!limit.allowed) {
    return jsonOk({ tracked: false, limited: true });
  }

  try {
    const event = await buildVisitorEvent(request, env, body, ip);
    if (isSkippableVisitPath(event.path)) {
      return jsonOk({ tracked: false, skipped: true });
    }
    // 방문 한 건마다 R2 에 원본 JSON 을 따로 쓰던 것(archiveVisitorEvent)은 멈췄다. 같은 내용이
    // D1 VisitorIpEvents·VisitorLocationHourly 에 있고 R2 원본을 읽는 곳이 없다(2026-12-02 진단 P1).
    const stored = await writeVisitorD1(env, event);
    return jsonOk({ tracked: Boolean(stored) });
  } catch (e) {
    console.warn("[analytics/visit] tracking skipped:", e?.message || e);
    return jsonOk({ tracked: false });
  }
}

async function visitorTrackLimit(ip) {
  try {
    return await rateLimit(
      `analytics-visit:${ip || "unknown"}`,
      VISIT_TRACK_RATE_LIMIT_PER_HOUR,
    );
  } catch {
    return { allowed: true, count: 0 };
  }
}

async function buildVisitorEvent(request, env, body, ip) {
  const now = new Date();
  const { dayKey: eventDayKey, hourKey } = kstKeys(now);
  const cf = request.cf || {};
  const country = cleanGeo(cf.country || request.headers.get("cf-ipcountry"));
  const region = cleanGeo(cf.region || cf.regionCode);
  const city = cleanGeo(cf.city);
  const timezone = cleanGeo(cf.timezone) || "Asia/Seoul";
  const locationKey =
    [country, region, city]
      .map((value) => value.toLowerCase())
      .filter(Boolean)
      .join("|") || "unknown";
  const path = safeText(body?.path || "/", 240);
  // R2 원본을 더 이상 쓰지 않으므로 가리킬 키도 없다(칸은 옛 기록과의 호환으로 남긴다).
  const rawR2Key = "";
  const salt = env.IP_HASH_SALT || env.JWT_SECRET || "";

  return {
    id: `vst${Date.now().toString(36)}${randomId(10)}`,
    eventAt: now.toISOString(),
    dayKey: eventDayKey,
    hourKey,
    ipHash: await hashText(`${salt}:${ip}`),
    ipPrefix: maskIp(ip),
    country,
    region,
    city,
    timezone,
    latitude: cleanGeo(cf.latitude),
    longitude: cleanGeo(cf.longitude),
    locationKey,
    path,
    referrerHost: referrerHost(body?.referrer || ""),
    userAgentHash: await hashText(request.headers.get("user-agent") || ""),
    rawR2Key,
    createdAt: now.toISOString(),
  };
}

function primaryIp(value) {
  return String(value || "")
    .split(",")[0]
    .trim()
    .slice(0, 80);
}

function cleanGeo(value) {
  return safeText(value, 80);
}

function safeText(value, max = 120) {
  return String(value || "")
    .trim()
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, max);
}

function referrerHost(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    return safeText(new URL(raw).hostname, 120);
  } catch {
    return "";
  }
}

function isSkippableVisitPath(path) {
  const p = String(path || "").toLowerCase();
  return (
    p.startsWith("/admin") ||
    p.startsWith("/api") ||
    /\.(css|js|png|jpe?g|webp|gif|svg|ico|woff2?)$/.test(p)
  );
}

function kstKeys(date) {
  const shifted = new Date(date.getTime() + KST_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  const h = String(shifted.getUTCHours()).padStart(2, "0");
  const day = `${y}-${m}-${d}`;
  return { dayKey: day, hourKey: `${day}T${h}` };
}

async function hashText(value) {
  const input = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function maskIp(ip) {
  const text = primaryIp(ip);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) {
    const parts = text.split(".");
    return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }
  if (text.includes(":")) {
    const parts = text.split(":").filter(Boolean).slice(0, 4);
    return parts.length ? `${parts.join(":")}::/64` : "";
  }
  return "";
}

// 방문 한 건을 D1 batch 한 번(한 트랜잭션)으로 쓴다. 예전에는 확인 1회 + 쓰기 2~3회를 차례로 보내
// 왕복이 3~4번이었고, 같은 시각에 들어온 두 요청이 둘 다 "처음 본 IP"로 세는 틈도 있었다.
// 순서가 중요하다: 시간대별 합계가 먼저 "이 IP 를 이 시간에 처음 보는가"를 세고, 그다음에 표시를 남긴다.
async function writeVisitorD1(env, event) {
  if (!env.DB) return false;
  const db = env.DB;
  await db.batch([
    db
      .prepare(
        `INSERT INTO VisitorLocationHourly (
        HourKey, LocationKey, DayKey, Country, Region, City, Timezone,
        Visits, UniqueIps, UpdatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1,
        (SELECT CASE WHEN EXISTS (
           SELECT 1 FROM VisitorLocationIpHourly
            WHERE HourKey = ? AND LocationKey = ? AND IpHash = ?
         ) THEN 0 ELSE 1 END),
        ?)
      ON CONFLICT(HourKey, LocationKey) DO UPDATE SET
        Visits = Visits + 1,
        UniqueIps = UniqueIps + excluded.UniqueIps,
        UpdatedAt = excluded.UpdatedAt`,
      )
      .bind(
        event.hourKey,
        event.locationKey,
        event.dayKey,
        event.country,
        event.region,
        event.city,
        event.timezone,
        event.hourKey,
        event.locationKey,
        event.ipHash,
        event.createdAt,
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO VisitorLocationIpHourly
          (HourKey, LocationKey, IpHash, SeenAt)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(event.hourKey, event.locationKey, event.ipHash, event.createdAt),
    db.prepare(
    `INSERT INTO VisitorIpEvents (
        id, EventAt, DayKey, HourKey, IpHash, IpPrefix, Country, Region, City,
        Timezone, Latitude, Longitude, LocationKey, Path, ReferrerHost,
        UserAgentHash, RawR2Key, CreatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      event.id,
      event.eventAt,
      event.dayKey,
      event.hourKey,
      event.ipHash,
      event.ipPrefix,
      event.country,
      event.region,
      event.city,
      event.timezone,
      event.latitude,
      event.longitude,
      event.locationKey,
      event.path,
      event.referrerHost,
      event.userAgentHash,
      event.rawR2Key,
      event.createdAt,
    ),
  ]);
  return true;
}

async function getVisitorLocations(request, env) {
  const range = resolveRange(new URL(request.url));
  const storage = { d1: Boolean(env.DB), r2: Boolean(env.IMAGES) };
  if (!env.DB) {
    return jsonOk({ range, storage, configured: false, topLocations: [] });
  }

  try {
    const result = await env.DB.prepare(
      `SELECT
          LocationKey,
          MAX(Country) AS Country,
          MAX(Region) AS Region,
          MAX(City) AS City,
          MAX(Timezone) AS Timezone,
          SUM(Visits) AS Visits,
          SUM(UniqueIps) AS UniqueIps,
          MAX(UpdatedAt) AS LastSeenAt
        FROM VisitorLocationHourly
        WHERE DayKey >= ? AND DayKey <= ?
        GROUP BY LocationKey
        ORDER BY Visits DESC, UniqueIps DESC, LastSeenAt DESC
        LIMIT ?`,
    )
      .bind(range.startDate, range.endDate, VISITOR_LOCATION_LIMIT)
      .all();
    const rows = (result.results || []).slice(0, VISITOR_LOCATION_LIMIT);
    // 지역마다 가장 붐빈 시간을 따로 묻던 것(지역 수만큼 같은 기간을 다시 읽음)을 한 번에 묻는다
    const peaks = await visitorLocationPeaks(
      env,
      range,
      rows.map((row) => row.LocationKey),
    );
    const topLocations = rows.map((row) => {
        const peak = peaks.get(row.LocationKey) || { hour: "", label: "", visits: 0 };
        return {
          key: row.LocationKey,
          name: visitorLocationName(row),
          country: row.Country || "",
          region: row.Region || "",
          city: row.City || "",
          timezone: row.Timezone || "",
          visits: Number(row.Visits || 0),
          uniqueIps: Number(row.UniqueIps || 0),
          lastSeenAt: row.LastSeenAt || "",
          peakHour: peak.hour,
          peakHourLabel: peak.label,
          peakHourVisits: peak.visits,
        };
      });
    return jsonOk({ range, storage, configured: true, topLocations });
  } catch (e) {
    if (isMissingVisitorTable(e)) {
      return jsonOk({ range, storage, configured: false, topLocations: [] });
    }
    throw e;
  }
}

async function getVisitorLocationDetail(request, env) {
  const range = resolveRange(new URL(request.url));
  const storage = { d1: Boolean(env.DB), r2: Boolean(env.IMAGES) };
  const empty = {
    range,
    storage,
    configured: Boolean(env.DB),
    cumulative: {
      visits: 0,
      uniqueIps: 0,
      locations: 0,
      firstSeenAt: "",
      lastSeenAt: "",
    },
    topLocations: [],
    months: [],
    recentEvents: [],
    limits: {
      months: VISITOR_DETAIL_MONTH_LIMIT,
      days: VISITOR_DETAIL_DAY_LIMIT,
      events: VISITOR_DETAIL_EVENT_LIMIT,
    },
  };
  if (!env.DB) return jsonOk({ ...empty, configured: false });

  try {
    // 다섯 조회를 D1 batch 한 번(왕복 1회)으로 보낸다. 예전에는 차례로 다섯 번 왕복했다.
    const db = env.DB;
    const cumulativeStmt = db.prepare(
      `SELECT
          COUNT(*) AS Visits,
          COUNT(DISTINCT IpHash) AS UniqueIps,
          COUNT(DISTINCT LocationKey) AS Locations,
          MIN(EventAt) AS FirstSeenAt,
          MAX(EventAt) AS LastSeenAt
        FROM VisitorIpEvents
        WHERE DayKey >= ? AND DayKey <= ?`,
    )
      .bind(range.startDate, range.endDate);

    const topStmt = db.prepare(
      `SELECT
          LocationKey,
          MAX(Country) AS Country,
          MAX(Region) AS Region,
          MAX(City) AS City,
          MAX(Timezone) AS Timezone,
          COUNT(*) AS Visits,
          COUNT(DISTINCT IpHash) AS UniqueIps,
          MAX(EventAt) AS LastSeenAt
        FROM VisitorIpEvents
        WHERE DayKey >= ? AND DayKey <= ?
        GROUP BY LocationKey
        ORDER BY Visits DESC, UniqueIps DESC, LastSeenAt DESC
        LIMIT ?`,
    )
      .bind(range.startDate, range.endDate, VISITOR_LOCATION_LIMIT);

    const monthlyStmt = db.prepare(
      `SELECT
          substr(DayKey, 1, 7) AS MonthKey,
          COUNT(*) AS Visits,
          COUNT(DISTINCT IpHash) AS UniqueIps,
          COUNT(DISTINCT LocationKey) AS Locations
        FROM VisitorIpEvents
        WHERE DayKey >= ? AND DayKey <= ?
        GROUP BY substr(DayKey, 1, 7)
        ORDER BY MonthKey DESC
        LIMIT ?`,
    )
      .bind(range.startDate, range.endDate, VISITOR_DETAIL_MONTH_LIMIT);

    const dayStmt = db.prepare(
      `SELECT
          substr(DayKey, 1, 7) AS MonthKey,
          DayKey,
          COUNT(*) AS Visits,
          COUNT(DISTINCT IpHash) AS UniqueIps,
          COUNT(DISTINCT LocationKey) AS Locations
        FROM VisitorIpEvents
        WHERE DayKey >= ? AND DayKey <= ?
        GROUP BY DayKey
        ORDER BY DayKey DESC
        LIMIT ?`,
    )
      .bind(range.startDate, range.endDate, VISITOR_DETAIL_DAY_LIMIT);

    const recentStmt = db.prepare(
      `SELECT
          EventAt,
          DayKey,
          HourKey,
          IpPrefix,
          Country,
          Region,
          City,
          Timezone,
          LocationKey,
          Path,
          ReferrerHost
        FROM VisitorIpEvents
        WHERE DayKey >= ? AND DayKey <= ?
        ORDER BY EventAt DESC
        LIMIT ?`,
    )
      .bind(range.startDate, range.endDate, VISITOR_DETAIL_EVENT_LIMIT);

    const [cumulativeRes, top, monthly, dayRows, recent] = await db.batch([
      cumulativeStmt,
      topStmt,
      monthlyStmt,
      dayStmt,
      recentStmt,
    ]);
    const cumulative = (cumulativeRes?.results || [])[0] || null;

    return jsonOk({
      ...empty,
      configured: true,
      cumulative: {
        visits: Number(cumulative?.Visits || 0),
        uniqueIps: Number(cumulative?.UniqueIps || 0),
        locations: Number(cumulative?.Locations || 0),
        firstSeenAt: cumulative?.FirstSeenAt || "",
        lastSeenAt: cumulative?.LastSeenAt || "",
      },
      topLocations: (top.results || []).map((row) => ({
        key: row.LocationKey,
        name: visitorLocationName(row),
        country: row.Country || "",
        region: row.Region || "",
        city: row.City || "",
        timezone: row.Timezone || "",
        visits: Number(row.Visits || 0),
        uniqueIps: Number(row.UniqueIps || 0),
        lastSeenAt: row.LastSeenAt || "",
      })),
      months: groupVisitorDetailDays(
        dayRows.results || [],
        monthly.results || [],
      ),
      recentEvents: (recent.results || []).map((row) => ({
        eventAt: row.EventAt || "",
        dayKey: row.DayKey || "",
        hourKey: row.HourKey || "",
        ipPrefix: row.IpPrefix || "",
        location: visitorLocationName(row),
        country: row.Country || "",
        region: row.Region || "",
        city: row.City || "",
        timezone: row.Timezone || "",
        path: row.Path || "",
        referrerHost: row.ReferrerHost || "",
      })),
    });
  } catch (e) {
    if (isMissingVisitorTable(e)) {
      return jsonOk({ ...empty, configured: false });
    }
    throw e;
  }
}

function groupVisitorDetailDays(dayRows, monthRows = []) {
  const months = new Map();
  for (const row of monthRows) {
    const monthKey = row.MonthKey || "";
    if (!monthKey) continue;
    months.set(monthKey, {
      monthKey,
      visits: Number(row.Visits || 0),
      uniqueIps: Number(row.UniqueIps || 0),
      locations: Number(row.Locations || 0),
      days: [],
    });
  }
  for (const row of dayRows) {
    const monthKey = row.MonthKey || String(row.DayKey || "").slice(0, 7);
    if (!monthKey) continue;
    const month = months.get(monthKey) || {
      monthKey,
      visits: 0,
      uniqueIps: 0,
      locations: 0,
      days: [],
    };
    const day = {
      date: row.DayKey || "",
      visits: Number(row.Visits || 0),
      uniqueIps: Number(row.UniqueIps || 0),
      locations: Number(row.Locations || 0),
    };
    if (!monthRows.length) {
      month.visits += day.visits;
      month.uniqueIps += day.uniqueIps;
      month.locations = Math.max(month.locations, day.locations);
    }
    month.days.push(day);
    months.set(monthKey, month);
  }
  return Array.from(months.values());
}

// 상위 지역(최대 VISITOR_LOCATION_LIMIT 곳)의 시간대별 합계를 한 쿼리로 받아 지역마다 가장 많은 시간을 고른다.
// 같으면 이른 시간(예전 ORDER BY Visits DESC, Hour ASC 와 같다). 결과 행은 지역 수 × 최대 24 다.
async function visitorLocationPeaks(env, range, locationKeys) {
  const peaks = new Map();
  if (!locationKeys.length) return peaks;
  const result = await env.DB.prepare(
    `SELECT LocationKey, substr(HourKey, 12, 2) AS Hour, SUM(Visits) AS Visits
       FROM VisitorLocationHourly
       WHERE DayKey >= ? AND DayKey <= ?
         AND LocationKey IN (${locationKeys.map(() => "?").join(", ")})
       GROUP BY LocationKey, substr(HourKey, 12, 2)
       LIMIT ${locationKeys.length * 24}`,
  )
    .bind(range.startDate, range.endDate, ...locationKeys)
    .all();
  for (const row of result.results || []) {
    const hour = row.Hour || "";
    const visits = Number(row.Visits || 0);
    const best = peaks.get(row.LocationKey);
    if (!best || visits > best.visits || (visits === best.visits && hour < best.hour)) {
      peaks.set(row.LocationKey, {
        hour,
        label: hour ? `${Number(hour)}시` : "",
        visits,
      });
    }
  }
  return peaks;
}

function visitorLocationName(row) {
  const city = row.City || "";
  const region = row.Region || "";
  const country = row.Country || "";
  if (city && region && city !== region) return `${city} · ${region}`;
  return city || region || country || "위치 미확인";
}

function isMissingVisitorTable(error) {
  return /no such table|VisitorLocationHourly|VisitorIpEvents/i.test(
    String(error?.message || ""),
  );
}

async function getSummary(request, env, services, ctx) {
  const url = new URL(request.url);
  const range = resolveRange(url);
  const forceRefresh = url.searchParams.get("refresh") === "1";
  let latest = null;
  let snapshotReadError = "";
  try {
    latest = await latestSnapshot(services, range);
  } catch (error) {
    snapshotReadError = safeErrorCode(error);
  }
  const selfResult = await fetchSelfStats(env, services, range, ctx, {
    forceRefresh,
    mode: forceRefresh ? "manual" : "request",
  });
  const selfStats = selfResult.data;

  const mergeWithSelf = (base, extra = {}) => ({
    ...base,
    ok: true,
    summary: {
      ...(base.summary || {}),
      // visitors / pageviews / avgDuration / bounceRate 는 GA4 본연 값 그대로 —
      // 자체측정 터치와 의미가 달라 머지 금지. (옛 사고: GA4 lag 우회한다고
      // self.touches 를 visitors 로 덮어써서 두 메트릭이 한 값으로 합쳐졌던 것 분리.)
      // 자체측정 카드(touches / newVisitors / returningVisitors) 는 self 그대로.
      touches: selfStats.touches,
      newVisitors: selfStats.newVisitors,
      returningVisitors: selfStats.returningVisitors,
    },
    trend:
      selfStats.trend && selfStats.trend.length
        ? selfStats.trend
        : base.trend || [],
    sources:
      selfStats.sources && selfStats.sources.length
        ? selfStats.sources
        : reclassifySources(base.sources),
    self: selfStats,
    freshness: {
      ...(base.freshness || {}),
      snapshotRead: {
        state: snapshotReadError ? "error" : latest ? "ready" : "empty",
        createdAt: latest?.createdAt || "",
        errorCode: snapshotReadError,
      },
      self: {
        state: selfResult.state,
        createdAt: selfResult.createdAt || "",
        stale: Boolean(selfResult.stale),
        errorCode: selfResult.errorCode || "",
      },
    },
    ...extra,
  });

  if (!forceRefresh && latest && !isExpired(latest.createdAt)) {
    const cached = latest.payload || {};
    return jsonOk(
      mergeWithSelf(cached, { persisted: latest.persisted, cached: true }),
    );
  }

  // SWR(stale-while-revalidate): 캐시가 만료됐어도 옛 스냅샷이 있으면 즉시 반환하고
  // GA4/GSC 라이브 갱신(3~5초)은 백그라운드로 이연 — 방문자가 매 6시간마다 첫
  // 로드에서 3~5초 대기하던 체감 지연 제거. forceRefresh(?refresh=1)는 동기 갱신 유지.
  if (!forceRefresh && latest && ctx?.waitUntil) {
    ctx.waitUntil(
      (async () => {
        try {
          const fresh = await collectGoogleSummaryWithBackoff(env, range);
          if (fresh && googleSnapshotUsable(fresh)) {
            await persistSnapshot(services, range, fresh);
          }
        } catch {}
      })(),
    );
    return jsonOk(
      mergeWithSelf(latest.payload || {}, {
        persisted: latest.persisted,
        cached: true,
        stale: true,
        revalidating: true,
      }),
    );
  }

  // 수동 새로고침(?refresh=1)은 최근 실패와 상관없이 한 번 묻는다. 그 밖에는 10분 안의 실패를 되풀이하지 않는다.
  const fresh = (await collectGoogleSummaryWithBackoff(env, range, {
    force: forceRefresh,
  })) || {
    ok: false,
    summary: null,
    trend: [],
    sources: [],
    topPages: [],
    searchQueries: [],
    errors: [{ source: "ga4", code: "recent_failure_backoff" }],
  };
  if (!googleSnapshotUsable(fresh)) {
    if (latest) {
      const cached = latest.payload || {};
      return jsonOk(
        mergeWithSelf(cached, {
          persisted: latest.persisted,
          cached: true,
          stale: true,
          errors: fresh.errors,
        }),
      );
    }
    // GA4 fetch 실패 + 캐시 없음 — 자체 측정만으로 응답 (옛 동작은 fresh 그대로
    // 반환했지만 그러면 visitors/trend 전부 빈 값. 자체 측정으로 폴백)
    return jsonOk(mergeWithSelf(fresh, { cached: false }));
  }

  let persisted = null;
  await persistCrmGa4Binding(env, range, fresh);
  try {
    persisted = await persistSnapshot(services, range, fresh);
    if (persisted.archiveError) {
      fresh.errors.push({
        source: "snapshot_archive",
        code: persisted.archiveError,
      });
    }
  } catch (error) {
    fresh.errors.push({
      source: "snapshot",
      code: safeErrorCode(error),
    });
  }
  return jsonOk(mergeWithSelf(fresh, { persisted, cached: false }));
}

function emptySelfStats() {
  return {
    // 이 값이 SELF_CACHE_VERSION 과 다른 스냅샷은 읽지 않고 다시 계산한다.
    cacheVersion: SELF_CACHE_VERSION,
    touches: 0,
    pageviews: 0,
    newVisitors: 0,
    returningVisitors: 0,
    avgPageviewsPerSession: 0,
    avgDwellSec: 0,
    peakHour: null,
    devices: { pc: 0, mobile: 0 },
    topLocations: [],
    submissions: 0,
    conversionRate: 0,
    trend: [],
    sources: [],
  };
}

function selfStatsTtlSeconds(range) {
  if (range.key === "today") return 60;
  if (range.key === "7") return 300;
  if (range.key === "30") return 900;
  if (range.key === "all") return 21600;
  return 3600;
}

function selfSnapshotData(snapshot) {
  const payload = snapshot?.payload || {};
  const data = payload.self || payload.data || null;
  // 집계·분류 규칙이 바뀌면 옛 스냅샷은 버린다. Cache API 만 버전으로 갈라 두면
  // TTL(전체 기간은 6시간) 동안 D1 스냅샷이 옛 결과를 계속 서빙한다 — 채널 분류를
  // 고쳐 배포하고도 화면이 그대로였던 원인이다.
  if (!data || data.cacheVersion !== SELF_CACHE_VERSION) return null;
  return data;
}

async function cacheSelfStats(range, result) {
  const cache = caches.default;
  const key = `https://selfstats.internal/${SELF_CACHE_VERSION}/${encodeURIComponent(range.key)}/${encodeURIComponent(range.startDate)}/${encodeURIComponent(range.endDate)}`;
  const ttl = selfStatsTtlSeconds(range);
  try {
    await cache.put(
      key,
      new Response(JSON.stringify(result), {
        headers: {
          "content-type": "application/json",
          "cache-control": `max-age=${ttl}`,
        },
      }),
    );
  } catch {}
}

async function readCachedSelfStats(range) {
  const cache = caches.default;
  const key = `https://selfstats.internal/${SELF_CACHE_VERSION}/${encodeURIComponent(range.key)}/${encodeURIComponent(range.startDate)}/${encodeURIComponent(range.endDate)}`;
  try {
    const hit = await cache.match(key);
    return hit ? await hit.json() : null;
  } catch {}
  return null;
}

async function fetchSelfStats(
  env,
  services,
  range,
  ctx,
  { forceRefresh = false, mode = "request" } = {},
) {
  if (!forceRefresh) {
    const cached = await readCachedSelfStats(range);
    if (cached?.data) return cached;
  }

  let latest = null;
  try {
    latest = await latestSnapshot(services, range, SELF_SOURCE);
  } catch {}
  const latestData = selfSnapshotData(latest);
  const ttlMs = selfStatsTtlSeconds(range) * 1000;
  const latestAge = Date.now() - Date.parse(latest?.createdAt || "");

  if (
    !forceRefresh &&
    latestData &&
    Number.isFinite(latestAge) &&
    latestAge <= ttlMs
  ) {
    const result = {
      data: latestData,
      state: "snapshot",
      createdAt: latest.createdAt,
      stale: false,
      errorCode: "",
    };
    await cacheSelfStats(range, result);
    return result;
  }

  if (!forceRefresh && latestData && ctx?.waitUntil) {
    ctx.waitUntil(
      refreshSelfStats(env, services, range, "swr").catch(() => null),
    );
    const result = {
      data: latestData,
      state: "snapshot",
      createdAt: latest.createdAt,
      stale: true,
      errorCode: "",
    };
    await cacheSelfStats(range, result);
    return result;
  }

  try {
    return await refreshSelfStats(env, services, range, mode);
  } catch (error) {
    const fallback = {
      data: latestData || emptySelfStats(),
      state: latestData ? "snapshot" : "error",
      createdAt: latest?.createdAt || "",
      stale: Boolean(latestData),
      errorCode: safeErrorCode(error),
    };
    if (latestData) await cacheSelfStats(range, fallback);
    return fallback;
  }
}

async function refreshSelfStats(env, services, range, mode) {
  const startedAt = Date.now();
  try {
    const data = await computeSelfStats(env, range);
    const fetchedAt = new Date().toISOString();
    let persisted = null;
    let persistError = "";
    let persistState = "";
    try {
      persisted = await persistSnapshot(
        services,
        range,
        {
          ok: true,
          source: SELF_SOURCE,
          range,
          fetchedAt,
          self: data,
        },
        SELF_SOURCE,
      );
      if (persisted.archiveError) {
        persistError = persisted.archiveError;
        persistState = "fresh_archive_failed";
      }
    } catch (error) {
      persistError = safeErrorCode(error);
      persistState = "fresh_unpersisted";
    }
    await recordAnalyticsRefresh(env, {
      range,
      mode,
      source: SELF_SOURCE,
      state: persistState || "success",
      durationMs: Date.now() - startedAt,
      snapshotId: persisted?.id || "",
      errorCode: persistError,
    });
    const result = {
      data,
      state: persistState || "fresh",
      createdAt: fetchedAt,
      stale: false,
      errorCode: persistError,
    };
    await cacheSelfStats(range, result);
    return result;
  } catch (error) {
    await recordAnalyticsRefresh(env, {
      range,
      mode,
      source: SELF_SOURCE,
      state: "error",
      durationMs: Date.now() - startedAt,
      snapshotId: "",
      errorCode: safeErrorCode(error),
    });
    throw error;
  }
}

async function computeSelfStats(env, range) {
  const startDate = range.startDate;
  const endDate = range.endDate;
  const result = emptySelfStats();
  if (!env?.DB) throw new Error("analytics_db_unavailable");

  const summaryRow = await env.DB.prepare(
    `WITH active AS (
       SELECT SessionId, SUM(Pageviews) AS Pageviews
       FROM AnalyticsSessionDays
       WHERE DayKey BETWEEN ? AND ?
         AND Pageviews > 0
       GROUP BY SessionId
     )
     SELECT
       COUNT(*) AS Touches,
       COALESCE(SUM(active.Pageviews), 0) AS Pageviews,
       COALESCE(SUM(CASE WHEN sessions.ActiveDayCount > 1 THEN 1 ELSE 0 END), 0) AS ReturningVisitors
     FROM active
     JOIN AnalyticsSessions sessions USING (SessionId)`,
  )
    .bind(startDate, endDate)
    .first();
  result.touches = Number(summaryRow?.Touches || 0);
  result.pageviews = Number(summaryRow?.Pageviews || 0);
  result.returningVisitors = Number(summaryRow?.ReturningVisitors || 0);
  result.newVisitors = Math.max(0, result.touches - result.returningVisitors);
  result.avgPageviewsPerSession =
    result.touches > 0 ? result.pageviews / result.touches : 0;

  const dwellRow = await env.DB.prepare(
    `SELECT AVG(
       (julianday(LastSeenAt) - julianday(FirstSeenAt)) * 86400
     ) AS AvgDwell
     FROM AnalyticsSessionDays
     WHERE DayKey BETWEEN ? AND ?
       AND Pageviews > 0
       AND EventCount > 1`,
  )
    .bind(startDate, endDate)
    .first();
  result.avgDwellSec = Number(dwellRow?.AvgDwell || 0);

  const peakRow = await env.DB.prepare(
    `SELECT substr(HourKey, 12, 2) AS Hour, COUNT(*) AS Cnt
     FROM AnalyticsPageViews
     WHERE DayKey BETWEEN ? AND ?
     GROUP BY Hour
     ORDER BY Cnt DESC
     LIMIT 1`,
  )
    .bind(startDate, endDate)
    .first();
  if (peakRow?.Hour) result.peakHour = parseInt(peakRow.Hour, 10);

  // 디바이스·지역도 방문자 단위로 센다. 같은 방문자가 창 크기를 바꾸거나
  // 이동하면서 IP 가 달라지면 페이지뷰마다 값이 갈려 합계가 방문자 수를
  // 넘어섰다(실측 30일 지역 4,662 → 4,753). 세션 안에서는 값이 있는 가장 이른
  // 페이지뷰를 그 방문자의 대표값으로 삼는다.
  const deviceRows = await env.DB.prepare(
    `WITH ranked AS (
       SELECT
         Device,
         ROW_NUMBER() OVER (
           PARTITION BY SessionId
           ORDER BY CASE WHEN Device <> '' THEN 0 ELSE 1 END, CreatedAt, id
         ) AS rn
       FROM AnalyticsPageViews
       WHERE DayKey BETWEEN ? AND ?
     )
     SELECT Device, COUNT(*) AS Cnt
     FROM ranked
     WHERE rn = 1
     GROUP BY Device`,
  )
    .bind(startDate, endDate)
    .all();
  for (const row of deviceRows.results || []) {
    if (row.Device === "pc" || row.Device === "mobile") {
      result.devices[row.Device] = Number(row.Cnt || 0);
    }
  }

  const locationRows = await env.DB.prepare(
    `WITH ranked AS (
       SELECT
         COALESCE(NULLIF(City, ''), 'Unknown') AS City,
         COALESCE(NULLIF(Country, ''), '') AS Country,
         ROW_NUMBER() OVER (
           PARTITION BY SessionId
           ORDER BY CASE WHEN City <> '' THEN 0 ELSE 1 END, CreatedAt, id
         ) AS rn
       FROM AnalyticsPageViews
       WHERE DayKey BETWEEN ? AND ?
     )
     SELECT City, Country, COUNT(*) AS Cnt
     FROM ranked
     WHERE rn = 1
     GROUP BY City, Country
     ORDER BY Cnt DESC
     LIMIT 5`,
  )
    .bind(startDate, endDate)
    .all();
  result.topLocations = (locationRows.results || []).map((row) => ({
    city: String(row.City || "Unknown"),
    country: String(row.Country || ""),
    sessions: Number(row.Cnt || 0),
  }));

  const { startUtc, endExclusiveUtc } = kstRangeToUtc(startDate, endDate);
  const submissionRow = await env.DB.prepare(
    `SELECT COUNT(*) AS Cnt
     FROM Estimates
     WHERE SubmittedAt >= ?
       AND SubmittedAt < ?`,
  )
    .bind(startUtc, endExclusiveUtc)
    .first();
  result.submissions = Number(submissionRow?.Cnt || 0);
  result.conversionRate =
    result.touches > 0 ? result.submissions / result.touches : 0;

  // 유입 출처는 "방문자 1명 = 채널 1개" 로 귀속한다. 페이지뷰마다 집계하면
  // 같은 방문자가 내부 이동하는 사이에 출처를 잃어(tracker 는 자기 호스트
  // referrer 를 빈값으로 보내고 UTM 도 다음 페이지에서 사라진다) 광고 유입분이
  // '직접 유입' 으로 한 번 더 세어졌다. 실측(2026-08-04~09-03) 방문자 4,660 명이
  // 5,242 로 부풀었고, 채널 비중을 재던 Sessions 자리에는 세션 수가 아니라
  // 페이지뷰(7,035)가 들어가 있었다.
  // 세션 안에서는 출처가 담긴 가장 이른 페이지뷰를 대표값으로 삼는다(first-touch).
  const sourceRows = await env.DB.prepare(
    `WITH ranked AS (
       SELECT
         SessionId,
         COALESCE(NULLIF(UtmSource, ''), '(none)') AS src,
         COALESCE(NULLIF(UtmMedium, ''), '') AS med,
         COALESCE(NULLIF(Referrer, ''), '') AS ref,
         ROW_NUMBER() OVER (
           PARTITION BY SessionId
           ORDER BY
             CASE WHEN UtmSource <> '' OR Referrer <> '' THEN 0 ELSE 1 END,
             CreatedAt,
             id
         ) AS rn
       FROM AnalyticsPageViews
       WHERE DayKey BETWEEN ? AND ?
     ),
     session_pageviews AS (
       SELECT SessionId, COUNT(*) AS Pageviews
       FROM AnalyticsPageViews
       WHERE DayKey BETWEEN ? AND ?
       GROUP BY SessionId
     )
     SELECT
       ranked.src AS src,
       ranked.med AS med,
       ranked.ref AS ref,
       COUNT(*) AS Visitors,
       COALESCE(SUM(session_pageviews.Pageviews), 0) AS Pageviews
     FROM ranked
     LEFT JOIN session_pageviews
       ON session_pageviews.SessionId = ranked.SessionId
     WHERE ranked.rn = 1
     GROUP BY ranked.src, ranked.med, ranked.ref`,
  )
    .bind(startDate, endDate, startDate, endDate)
    .all();
  const sourceMetricRows = (sourceRows.results || []).map((row) => {
    const source = row.src === "(none)" && row.ref ? row.ref : row.src;
    return {
      dimensionValues: [
        { value: String(source || "") },
        { value: String(row.med || "") },
        { value: "" },
      ],
      // 자체 측정은 SessionId(30일 localStorage UUID) 하나가 곧 방문자 한 명이라
      // sessions 와 activeUsers 가 같은 값이다. 페이지뷰는 세 번째 지표로 따로 넘긴다.
      metricValues: [
        { value: String(row.Visitors || 0) },
        { value: String(row.Visitors || 0) },
        { value: String(row.Pageviews || 0) },
      ],
    };
  });
  result.sources = aggregateTrafficSources(sourceMetricRows);

  const trendRows = await env.DB.prepare(
    `SELECT
       DayKey AS d,
       COUNT(*) AS Visitors,
       SUM(Pageviews) AS Pageviews
     FROM AnalyticsSessionDays
     WHERE DayKey BETWEEN ? AND ?
       AND Pageviews > 0
     GROUP BY DayKey
     ORDER BY DayKey ASC`,
  )
    .bind(startDate, endDate)
    .all();
  result.trend = (trendRows.results || []).map((row) => ({
    date: String(row.d),
    visitors: Number(row.Visitors || 0),
    pageviews: Number(row.Pageviews || 0),
  }));

  return result;
}

// KST 자정 기준 "오늘" 을 구함 — Worker 는 UTC 환경이므로 new Date() 의
// getFullYear/Month/Date 가 UTC date 를 반환. KST(+9h) 로 보정해야 사용자
// 직관과 일치 (KST 자정~09시 트래픽이 어제로 묶이던 사고 차단).
function kstToday() {
  const now = new Date();
  const kstMs = now.getTime() + 9 * 60 * 60 * 1000;
  const kst = new Date(kstMs);
  const y = kst.getUTCFullYear();
  const m = kst.getUTCMonth();
  const d = kst.getUTCDate();
  // KST 자정 → 동일 시각의 Date 객체 반환 (이후 dayKey 가 같은 calendar date 반환)
  return new Date(Date.UTC(y, m, d));
}

export function resolveRange(url) {
  const key = url.searchParams.get("range") || "30";
  const today = kstToday();
  let start = new Date(today);
  let end = endOfDay(today);
  let rangeKey = key;

  if (key === "today") {
    // start = today, end = endOfDay(today) — 초기값 그대로
  } else if (key === "7" || key === "30") {
    const days = Number(key);
    start.setDate(start.getDate() - (days - 1));
  } else if (key === "cur-month") {
    start = new Date(today.getFullYear(), today.getMonth(), 1);
  } else if (key === "prev-month") {
    start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    end = endOfDay(new Date(today.getFullYear(), today.getMonth(), 0));
  } else if (key === "all") {
    start = new Date(2020, 0, 1);
  } else if (key === "custom") {
    const qsStart = parseDateParam(url.searchParams.get("start"));
    const qsEnd = parseDateParam(url.searchParams.get("end"));
    start = qsStart || today;
    end = endOfDay(qsEnd || today);
  } else {
    // 알 수 없는 키 → 30일 fallback
    rangeKey = "30";
    start.setDate(start.getDate() - 29);
  }

  return {
    key: rangeKey,
    startDate: dayKey(start),
    endDate: dayKey(end),
  };
}

function parseDateParam(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return null;
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(+date) ? null : startOfDay(date);
}

function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function endOfDay(date) {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
}

function dayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function isExpired(iso) {
  const t = Date.parse(iso || "");
  return !t || Date.now() - t > SNAPSHOT_TTL_MS;
}

async function latestSnapshot(services, range, source = SOURCE) {
  if (!services.analyticsSnapshots) return null;
  const result = await services.analyticsSnapshots.list({
    where: {
      RangeKey: range.key,
      StartDate: range.startDate,
      EndDate: range.endDate,
      Source: source,
    },
    sort: [{ field: "CreatedAt", direction: "desc" }],
    limit: 3,
  });
  // 예전 코드가 GA4 실패 회차도 저장했으므로, 최근 3개 중 GA4 값이 있는 것을 먼저 쓴다.
  const snapshots = (result.records || []).slice(0, 3).map(snapshotFromRecord);
  if (!snapshots.length) return null;
  return snapshots.find((s) => googleSnapshotUsable(s.payload)) || snapshots[0];
}

// GA4 가 실패한 회차는 서치콘솔이 성공해도(ok=true) 저장·사용하지 않는다. 2026-12-01
// GA4 타임아웃 회차가 저장돼 6시간 동안 대시보드 유입 요약이 「—」, 유입통계 견적페이지가
// 0뷰로 보였다. GA4 를 설정하지 않은 환경은 예전처럼 ok 만 본다.
function googleSnapshotUsable(payload) {
  if (!payload?.ok) return false;
  if (!payload.configured?.ga4) return true;
  return !(payload.errors || []).some((e) => e?.source === "ga4");
}

// GA4 가 실패한 회차는 저장하지 않으므로, 그대로 두면 실패가 이어지는 동안 관리자 화면을 열 때마다
// 구글을 다시 부른다(무제한 호출). 기간별로 실패를 10분 기억하고 그동안은 부르지 않는다(null).
const GOOGLE_FAIL_TTL_S = 10 * 60;
function googleFailKey(range) {
  return `analytics-google-fail:v1:${range.key}:${range.startDate}:${range.endDate}`;
}
async function collectGoogleSummaryWithBackoff(env, range, { force = false } = {}) {
  if (!force && (await edgeCacheGet(googleFailKey(range)))) return null;
  const fresh = await collectGoogleSummary(env, range);
  if (!googleSnapshotUsable(fresh)) {
    await edgeCachePut(googleFailKey(range), { at: Date.now() }, GOOGLE_FAIL_TTL_S);
  }
  return fresh;
}

function snapshotFromRecord(record) {
  let payload = {};
  try {
    payload = JSON.parse(record.fields.Payload || "{}");
  } catch {}
  return {
    payload,
    createdAt: record.fields.CreatedAt,
    persisted: {
      id: record.id,
      createdAt: record.fields.CreatedAt,
      rawR2Key: record.fields.RawR2Key || "",
    },
  };
}

export async function runScheduledAnalyticsSnapshot(env, ctx) {
  const services = createServices(env);
  const rangeKeys = ["today", "7", "30", "prev-month", "cur-month"];
  const fakeUrl = new URL("https://internal/api/analytics/summary");
  const errors = [];
  for (const key of rangeKeys) {
    try {
      fakeUrl.searchParams.set("range", key);
      fakeUrl.searchParams.set("refresh", "1");
      const range = resolveRange(fakeUrl);
      await fetchSelfStats(env, services, range, ctx, {
        forceRefresh: true,
        mode: "cron",
      });
      const startedAt = Date.now();
      const fresh = await collectGoogleSummary(env, range);
      if (googleSnapshotUsable(fresh)) {
        await persistCrmGa4Binding(env, range, fresh);
        let persisted = null;
        let persistError = "";
        try {
          persisted = await persistSnapshot(services, range, fresh);
        } catch (error) {
          persistError = safeErrorCode(error);
        }
        if (persisted?.archiveError) {
          persistError = persisted.archiveError;
        }
        await recordAnalyticsRefresh(env, {
          range,
          mode: "cron",
          source: SOURCE,
          state: persisted?.archiveError
            ? "fresh_archive_failed"
            : persistError
              ? "fresh_unpersisted"
              : "success",
          durationMs: Date.now() - startedAt,
          snapshotId: persisted?.id || "",
          errorCode: persistError,
        });
      } else {
        await recordAnalyticsRefresh(env, {
          range,
          mode: "cron",
          source: SOURCE,
          state: "error",
          durationMs: Date.now() - startedAt,
          snapshotId: "",
          errorCode: fresh.errors?.[0]?.code || "google_unavailable",
        });
      }
    } catch (e) {
      errors.push({ key, code: safeErrorCode(e) });
    }
  }
  return { ok: errors.length === 0, errors };
}

async function persistSnapshot(services, range, payload, source = SOURCE) {
  if (!services.analyticsSnapshots) {
    throw new Error("analytics_snapshot_store_unavailable");
  }
  const createdAt = new Date().toISOString();
  const rawR2Key = `analytics/snapshots/${source}/${range.endDate}/${range.key}-${Date.now()}-${randomId()}.json`;

  let storedKey = "";
  let archiveError = "";
  if (services.analyticsRaw) {
    try {
      storedKey = await services.analyticsRaw.putJson(rawR2Key, payload);
    } catch (error) {
      archiveError = safeErrorCode(error);
    }
  }

  const record = await services.analyticsSnapshots.create({
    RangeKey: range.key,
    StartDate: range.startDate,
    EndDate: range.endDate,
    Source: source,
    Payload: JSON.stringify(payload),
    RawR2Key: storedKey,
    CreatedAt: createdAt,
  });

  return {
    id: record.id,
    createdAt,
    rawR2Key: storedKey,
    archiveError,
  };
}

async function recordAnalyticsRefresh(
  env,
  { range, mode, source, state, durationMs, snapshotId, errorCode },
) {
  if (!env?.DB) return;
  try {
    await env.DB.prepare(
      `INSERT INTO AnalyticsRefreshLog (
         id, RangeKey, StartDate, EndDate, Mode, Source, State,
         DurationMs, SnapshotId, ErrorCode, CreatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        `anl${Date.now().toString(36)}${randomId(8)}`,
        range.key,
        range.startDate,
        range.endDate,
        mode,
        source,
        state,
        Math.max(0, Math.round(Number(durationMs) || 0)),
        snapshotId || "",
        errorCode || "",
        new Date().toISOString(),
      )
      .run();
  } catch {}
}

function hasOauth(env, refreshToken) {
  return Boolean(
    env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && refreshToken,
  );
}

function ga4RefreshToken(env) {
  return (
    env.GA4_REFRESH_TOKEN ||
    env.GOOGLE_ANALYTICS_REFRESH_TOKEN ||
    env.GOOGLE_REFRESH_TOKEN ||
    ""
  );
}

function gscRefreshToken(env) {
  return (
    env.GSC_REFRESH_TOKEN ||
    env.GOOGLE_WEBMASTERS_REFRESH_TOKEN ||
    env.GOOGLE_REFRESH_TOKEN ||
    ""
  );
}

async function googleAccessToken(env, refreshToken) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`oauth_refresh_${res.status}`);
  const body = await res.json();
  if (!body.access_token) throw new Error("oauth_no_access_token");
  return body.access_token;
}

async function collectGoogleSummary(env, range) {
  const propertyId = String(env.GA4_PROPERTY_ID || "").trim();
  const siteUrl = String(env.GSC_SITE_URL || DEFAULT_SITE_URL).trim();
  const errors = [];

  const payload = {
    ok: false,
    source: SOURCE,
    range,
    propertyId,
    siteUrl,
    fetchedAt: new Date().toISOString(),
    configured: {
      ga4: Boolean(propertyId && hasOauth(env, ga4RefreshToken(env))),
      gsc: Boolean(siteUrl && hasOauth(env, gscRefreshToken(env))),
    },
    summary: null,
    trend: [],
    sources: [],
    topPages: [],
    searchQueries: [],
    errors,
  };

  if (payload.configured.ga4) {
    try {
      Object.assign(
        payload,
        await collectGa4(env, propertyId, ga4RefreshToken(env), range),
      );
      payload.ok = true;
    } catch (e) {
      errors.push({ source: "ga4", code: safeErrorCode(e) });
    }
  }

  if (payload.configured.gsc) {
    try {
      payload.searchQueries = await collectSearchConsole(
        env,
        siteUrl,
        gscRefreshToken(env),
        range,
      );
      payload.ok = true;
    } catch (e) {
      errors.push({ source: "gsc", code: safeErrorCode(e) });
    }
  }

  if (!payload.configured.ga4) {
    errors.push({ source: "ga4", code: "not_configured" });
  }
  if (!payload.configured.gsc) {
    errors.push({ source: "gsc", code: "not_configured" });
  }

  try {
    const touchRow = await env.DB.prepare(
      `SELECT COUNT(DISTINCT SessionId) AS Touches
       FROM AnalyticsSessionDays
       WHERE DayKey BETWEEN ? AND ?
         AND Pageviews > 0`,
    )
      .bind(range.startDate, range.endDate)
      .first();
    const touches = Number(touchRow?.Touches || 0);
    payload.summary = { ...(payload.summary || {}), touches };
  } catch (e) {
    errors.push({ source: "d1_touches", code: safeErrorCode(e) });
  }

  return payload;
}

function safeErrorCode(error) {
  return String(error?.message || "unknown")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 80);
}

async function collectGa4(env, propertyId, refreshToken, range) {
  const token = await googleAccessToken(env, refreshToken);
  const base = {
    dateRanges: [{ startDate: range.startDate, endDate: range.endDate }],
  };
  const [totals, trend, pages, sources] = await Promise.all([
    runGa4Report(token, propertyId, {
      ...base,
      metrics: [
        { name: "activeUsers" },
        { name: "screenPageViews" },
        { name: "averageSessionDuration" },
        { name: "bounceRate" },
        { name: "sessions" },
      ],
    }),
    runGa4Report(token, propertyId, {
      ...base,
      dimensions: [{ name: "date" }],
      metrics: [{ name: "activeUsers" }, { name: "screenPageViews" }],
      orderBys: [{ dimension: { dimensionName: "date" } }],
      limit: "120",
    }),
    runGa4Report(token, propertyId, {
      ...base,
      dimensions: [{ name: "pagePath" }],
      metrics: [{ name: "screenPageViews" }, { name: "activeUsers" }],
      orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
      limit: "10",
    }),
    runGa4Report(token, propertyId, {
      ...base,
      dimensions: [
        { name: "sessionSource" },
        { name: "sessionMedium" },
        { name: "sessionDefaultChannelGroup" },
      ],
      metrics: [{ name: "sessions" }, { name: "activeUsers" }],
      orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
      limit: "50",
    }),
  ]);

  const totalMetrics = metricValues(totals.rows?.[0], [
    "activeUsers",
    "screenPageViews",
    "averageSessionDuration",
    "bounceRate",
    "sessions",
  ]);

  return {
    summary: {
      visitors: totalMetrics.activeUsers,
      pageviews: totalMetrics.screenPageViews,
      avgDurationSec: totalMetrics.averageSessionDuration,
      bounceRate: totalMetrics.bounceRate,
      sessions: totalMetrics.sessions,
    },
    trend: (trend.rows || []).map((row) => {
      const m = metricValues(row, ["activeUsers", "screenPageViews"]);
      return {
        date: formatGaDate(row.dimensionValues?.[0]?.value || ""),
        visitors: m.activeUsers,
        pageviews: m.screenPageViews,
      };
    }),
    topPages: (pages.rows || []).map((row) => {
      const m = metricValues(row, ["screenPageViews", "activeUsers"]);
      return {
        path: row.dimensionValues?.[0]?.value || "",
        views: m.screenPageViews,
        visitors: m.activeUsers,
      };
    }),
    sources: aggregateTrafficSources(sources.rows || []),
  };
}

// cached snapshot 의 sources (옛 분류) 를 raw 기반으로 재분류.
// snapshot 안 갈아엎고도 새 채널 정의를 응답에 즉시 반영.
function reclassifySources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return sources || [];
  const fakeRows = [];
  for (const src of sources) {
    const rawList = Array.isArray(src.rawSources) ? src.rawSources : [];
    if (rawList.length === 0) {
      // raw 없으면 옛 source 키를 dimension 으로 흉내 (보수적 폴백)
      fakeRows.push({
        dimensionValues: [
          { value: src.name || "" },
          { value: "" },
          { value: "" },
        ],
        metricValues: [
          { value: String(src.sessions || 0) },
          { value: String(src.visitors || 0) },
          { value: String(src.pageviews || 0) },
        ],
      });
      continue;
    }
    for (const r of rawList) {
      fakeRows.push({
        dimensionValues: [
          { value: r.source || "" },
          { value: r.medium || "" },
          { value: r.channelGroup || "" },
        ],
        metricValues: [
          { value: String(r.sessions || 0) },
          { value: String(r.visitors || 0) },
          { value: String(r.pageviews || 0) },
        ],
      });
    }
  }
  return aggregateTrafficSources(fakeRows);
}

function aggregateTrafficSources(rows) {
  const grouped = new Map();

  for (const row of rows) {
    const source = cleanDimension(row.dimensionValues?.[0]?.value);
    const medium = cleanDimension(row.dimensionValues?.[1]?.value);
    const channelGroup = cleanDimension(row.dimensionValues?.[2]?.value);
    // screenPageViews 는 자체 측정에서만 채운다(GA4 출처 리포트는 두 지표뿐이라 0).
    const m = metricValues(row, ["sessions", "activeUsers", "screenPageViews"]);
    const channel = classifyTrafficSource({ source, medium, channelGroup });
    const current = grouped.get(channel.key) || {
      key: channel.key,
      name: channel.name,
      sessions: 0,
      visitors: 0,
      pageviews: 0,
      rawSources: [],
    };

    current.sessions += m.sessions;
    current.visitors += m.activeUsers;
    current.pageviews += m.screenPageViews;
    current.rawSources.push({
      source,
      medium,
      channelGroup,
      sessions: m.sessions,
      visitors: m.activeUsers,
      pageviews: m.screenPageViews,
    });
    grouped.set(channel.key, current);
  }

  return Array.from(grouped.values())
    .map((item) => ({
      ...item,
      rawSources: item.rawSources
        .sort((a, b) => b.sessions - a.sessions)
        .slice(0, 5),
    }))
    .sort((a, b) => b.sessions - a.sessions);
}

function cleanDimension(value) {
  const text = String(value || "").trim();
  return text || "(not set)";
}

export function classifyTrafficSource({ source, medium, channelGroup }) {
  // 한글은 반드시 NFC 로 합쳐 놓고 본다.
  // 마케팅 슬러그를 만드는 marketing.js 의 deriveUtm 이 `normalize("NFKD")` 를
  // 걸어서 UtmSource 에는 자모가 분해된 값이 들어간다("메타" = U+BA54 U+D0C0 →
  // U+1106 U+1166 U+1110 U+1161). 조합형으로 쓴 정규식은 분해형 문자열에 절대
  // 안 걸리므로, 합치지 않으면 한글 슬러그가 전량 '기타' 로 떨어진다.
  const nfc = (v) =>
    String(v || "")
      .normalize("NFC")
      .toLowerCase();
  const src = nfc(source);
  const med = nfc(medium);
  const group = nfc(channelGroup);
  const haystack = `${src} ${med} ${group}`;

  // '(none)' 은 자체 집계가 "UTM 도 referrer 도 없다" 는 뜻으로 넣는 값이다
  // (computeSelfStats 는 referrer 가 있으면 그걸 source 로 올린다). 곧 직접
  // 유입인데, 이 목록에 없어서 '기타' 로 떨어지고 있었다.
  if (
    src === "(direct)" ||
    src === "direct" ||
    src === "(none)" ||
    src === "(not set)" ||
    !src ||
    (group === "direct" && (!src || src === "(not set)"))
  ) {
    return sourceChannel("direct");
  }
  // Meta 가족은 정확히 분리 — instagram / facebook / threads 별도 채널 +
  // 광고(paid)/자연 분기. UtmMedium='paid' (또는 channelGroup 에 paid 포함) 이면
  // *_ad 채널로 분류 → admin 에서 [AD]IG/[AD]FB 라벨로 진한 색 표시.
  const isPaid = med === "paid" || /paid/.test(group);

  // 개발·내부 흔적은 실제 유입이 아니므로 먼저 걷어낸다. 아래 도메인 분기에
  // 걸리면 외부 유입으로 섞여 지표를 부풀린다.
  if (
    src === "localhost" ||
    /(^|\.)localhost$/.test(src) ||
    /\.local$/.test(src) ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(src) ||
    /(railway\.app|vercel\.app|workers\.dev|ngrok)/.test(src)
  ) {
    return sourceChannel("internal");
  }

  // 바이럴 채널 링크(viral-blog·viral-insta·viral-thread)와 네이버 GFA 광고(naver-gfa)는
  // utm_source 를 정확히 이 값으로 싣는다. 인스타·스레드·네이버 안에서 눌러도 따로 세야 해서
  // 아래 instagram·threads·naver 분기보다 먼저 보고, 정확히 일치할 때만 잡는다.
  const exact = EXACT_TRAFFIC_SOURCES.get(src.trim());
  if (exact) return sourceChannel(exact);

  // 프로필(리틀리) 오가닉 링크는 계정별로 갈라 센다 — 어느 계정이 유입을
  // 만드는지 비교해야 해서다. 아래 통합 instagram 분기보다 먼저 본다.
  if (/instagram-official|인스타그램-?오피셜/.test(haystack)) {
    return sourceChannel("instagram_official");
  }
  if (/instagram-marketing|인스타그램-?마케팅/.test(haystack)) {
    return sourceChannel("instagram_mkt");
  }
  // Meta 광고는 게재면을 두 글자 코드로 심는다({{site_source_name}}):
  // ig=Instagram · fb=Facebook · an=Audience Network · th=Threads · msg=Messenger.
  // 코드가 짧아 정규식에 걸리지 않으므로 정확히 일치할 때만 본다.
  if (src === "an" || src === "msg") return sourceChannel("meta_ad");
  if (src === "th") return sourceChannel("threads");
  if (/\b(instagram|ig)\b|ig\.com|인스타/.test(haystack)) {
    return sourceChannel(isPaid ? "instagram_ad" : "instagram");
  }
  if (/\bthreads\b|스레드/.test(haystack)) return sourceChannel("threads");
  if (
    /\b(facebook|fb)\b|fb\.|fbclid|l\.facebook|lm\.facebook|m\.facebook|페이스북|페북/.test(
      haystack,
    )
  ) {
    return sourceChannel(isPaid ? "facebook_ad" : "facebook");
  }
  // 마케팅 슬러그는 UtmSource 에 한글 라벨을 그대로 심는다(marketing.js
  // deriveUtm). "메타-트래픽-캠페인" 이 영문 정규식에 안 걸려 전량 '기타' 로
  // 떨어져 있었다 — 2026-09-03 실측에서 기타 66.7% 중 94% 가 이 한 값이었다.
  // 슬러그를 타고 온 유입은 광고 집행분이므로 meta_ad 로 본다.
  if (/\bmeta\b|메타/.test(haystack)) {
    return sourceChannel(
      isPaid || med === "marketing-slug" ? "meta_ad" : "meta",
    );
  }
  // AI 답변 엔진은 검색과 성격이 달라 따로 센다. gemini 는 google 분기보다
  // 먼저 봐야 구글 검색으로 흡수되지 않는다.
  if (
    /(chatgpt|openai|claude\.ai|perplexity|copilot|gemini|deepseek|grok)/.test(
      haystack,
    )
  ) {
    return sourceChannel("ai");
  }
  if (/(youtube|youtu\.be|유튜브)/.test(haystack)) {
    return sourceChannel("youtube");
  }
  if (/(naver|navercorp|nclid|네이버)/.test(haystack)) {
    return sourceChannel("naver");
  }
  if (/(google|googleads|adwords|gclid|doubleclick|구글)/.test(haystack)) {
    return sourceChannel("google");
  }
  if (/(kakao|daum|tistory|카카오|카톡|다음)/.test(haystack)) {
    return sourceChannel("kakao");
  }
  // 검색엔진(네이버·구글·다음 외)
  if (/(bing|yahoo|duckduckgo|\bzum\b|nate|야후|줌)/.test(haystack)) {
    return sourceChannel("search");
  }
  // 커뮤니티·위키 — 오가닉 확산 경로라 광고·검색과 섞으면 판단이 흐려진다.
  if (
    /(dcinside|fmkorea|ruliweb|dogdrip|humoruniv|dmitory|mlbpark|clien|theqoo|instiz|bobaedream|ppomppu|namu\.wiki|inven|arca\.live|82cook|missycoupons)/.test(
      haystack,
    )
  ) {
    return sourceChannel("community");
  }
  // 채용 사이트 — 구직자 유입이라 고객 유입과 반드시 갈라 본다.
  if (
    /(saramin|jobkorea|wanted\.co\.kr|incruit|jobplanet|work24|albamon|wishket|rocketpunch)/.test(
      haystack,
    )
  ) {
    return sourceChannel("recruit");
  }
  if (
    // x.com 앞에 경계를 둔다 — 안 그러면 wix.com 이 트위터로 잡힌다.
    /(pinterest|twitter|(^|[^a-z0-9])x\.com|linkedin|tiktok|band\.us|틱톡)/.test(
      haystack,
    )
  ) {
    return sourceChannel("social");
  }
  if (group.includes("search")) return sourceChannel("search");
  if (group.includes("social")) return sourceChannel("social");
  // 여기까지 안 걸렸어도 도메인 형태면 외부 사이트에서 넘어온 것이다.
  // '기타' 는 도메인조차 아닌, 정말 정체를 모르는 값만 남긴다.
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(src)) {
    return sourceChannel("referral");
  }
  if (group.includes("referral")) return sourceChannel("referral");
  return sourceChannel("other");
}

function sourceChannel(key) {
  return { key, name: SOURCE_CHANNELS[key] || SOURCE_CHANNELS.other };
}

async function runGa4Report(accessToken, propertyId, body) {
  const res = await fetch(
    `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(propertyId)}:runReport`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
    },
  );
  if (!res.ok) throw new Error(`ga4_report_${res.status}`);
  return res.json();
}

function metricValues(row, names) {
  const values = {};
  names.forEach((name, index) => {
    values[name] = Number(row?.metricValues?.[index]?.value || 0);
  });
  return values;
}

function formatGaDate(value) {
  if (!/^\d{8}$/.test(value)) return value;
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

async function collectSearchConsole(env, siteUrl, refreshToken, range) {
  const token = await googleAccessToken(env, refreshToken);
  const res = await fetch(
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        startDate: range.startDate,
        endDate: range.endDate,
        dimensions: ["query"],
        rowLimit: 10,
      }),
      signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
    },
  );
  if (!res.ok) throw new Error(`gsc_query_${res.status}`);
  const body = await res.json();
  return (body.rows || []).map((row) => ({
    query: row.keys?.[0] || "",
    clicks: Number(row.clicks || 0),
    impressions: Number(row.impressions || 0),
    ctr: Number(row.ctr || 0),
    position: Number(row.position || 0),
  }));
}

// 마케팅 브리프 창구가 쓰는 통로 — 어드민 라우터를 우회하지 않고 계산 함수만 빌려 준다.
// 이름을 그대로 export 하지 않는 이유는, 이 두 함수가 브리프 전용이라는 사실을
// 호출부에서 읽히게 하기 위해서다. 인증은 brief.js 가 시크릿으로 따로 한다.
export { getSummary as briefSummary, getFunnel as briefFunnel };
export { googleAccessToken, gscRefreshToken, hasOauth };
