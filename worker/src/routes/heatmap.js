import { json, jsonOk, jsonError } from "../lib/response.js";
import { verifyAdmin } from "../lib/auth.js";
import {
  clientIP,
  validateContentType,
  escapeHtml,
  safeInflowApp,
} from "../lib/security.js";
import { generateId } from "../lib/d1.js";
import { notifyInfra } from "../lib/telegram.js";
import { edgeCacheGet, edgeCachePut } from "../lib/edge-cache.js";
import {
  buildAnalyticsRollupStatements,
  kstKeysFromIso,
  kstRangeToUtc,
} from "../lib/analytics-rollups.js";
import { viralUtmFromReferrer } from "../lib/viral-sources.js";

// 히트맵은 빈도가 높아 일반 폼 rate-limit(10/h)보다 관대
const HEATMAP_RATE_LIMIT_PER_HOUR = 1000;
const MAX_EVENTS_PER_REQUEST = 50;
// 한 세션이 하루(KST)에 남길 수 있는 기록 수. 넘은 세션의 기록은 저장도 집계도 하지 않는다.
// 집계는 요청마다 그 세션의 하루치를 다시 읽으므로, 상한이 없으면 읽는 양이 기록 수의
// 제곱으로 는다. 2026-12-01 자동 클릭 세션 하나(10,619건)가 하루 2,170만 행을 읽게 했다.
// 9~11월 정상 세션의 하루 최대는 1,249건이었다.
const SESSION_DAY_EVENT_CAP = 2000;
const MAX_D1_BOUND_PARAMETERS = 100;
const HEATMAP_INSERT_COLUMN_COUNT = 25;
const HEATMAP_POINT_COLUMN_COUNT = 12;
const SOURCE_TENANT_ID = "day1design";
// 히트맵 화면이 고르는 기간(어제까지 N일). "1" 은 어제 하루다.
const HEATMAP_RANGES = new Set(["1", "7", "30", "all"]);
const HEATMAP_EVENTS_LIMIT = 5000;
// 페이지 목록에 보여 줄 페이지 수 상한. Page 는 방문자가 보낸 주소라 종류가 무한히 늘 수 있다.
const PAGES_LIST_LIMIT = 200;

function buildHeatmapInsertStatements(env, rows) {
  const chunkSize = Math.floor(
    MAX_D1_BOUND_PARAMETERS / HEATMAP_INSERT_COLUMN_COUNT,
  );
  const statements = [];
  for (let index = 0; index < rows.length; index += chunkSize) {
    const chunk = rows.slice(index, index + chunkSize);
    const values = chunk
      .map(() => `(${Array.from({ length: HEATMAP_INSERT_COLUMN_COUNT }, () => "?").join(",")})`)
      .join(", ");
    statements.push(
      env.DB.prepare(
        `INSERT INTO HeatmapEvents
          (id, CrmTenantId, Page, EventType, Device, XPct, YPct, ScrollDepthPct,
           PageW, PageH, ViewportW, ViewportH,
           SessionId, IP, Country, Region, City,
           Referrer, RefPath, UtmSource, UtmMedium, UtmCampaign, CreatedAt, IsBot,
           InflowApp)
         VALUES ${values}`,
      ).bind(...chunk.flat()),
    );
  }
  return statements;
}

// 클릭·스크롤 좌표는 HeatmapPoints(기본 키 = 페이지·기기·종류·시각, 색인 없음)에 넣는다. 1건 1행 쓰기다.
// 예전에는 색인 9개짜리 HeatmapEvents 와 복사본 AnalyticsEvents 에 함께 들어가 1건이 14행 쓰기였다.
function buildHeatmapPointStatements(env, rows) {
  const chunkSize = Math.floor(
    MAX_D1_BOUND_PARAMETERS / HEATMAP_POINT_COLUMN_COUNT,
  );
  const statements = [];
  for (let index = 0; index < rows.length; index += chunkSize) {
    const chunk = rows.slice(index, index + chunkSize);
    const values = chunk
      .map(() => `(${Array.from({ length: HEATMAP_POINT_COLUMN_COUNT }, () => "?").join(",")})`)
      .join(", ");
    statements.push(
      env.DB.prepare(
        `INSERT INTO HeatmapPoints
          (Page, Device, EventType, CreatedAt, Id, IsBot, XPct, YPct, ScrollDepthPct,
           PageW, PageH, SessionId)
         VALUES ${values}`,
      ).bind(...chunk.flat()),
    );
  }
  return statements;
}

// 히트맵 화면은 어제(KST)까지의 기록만 보여 준다(2026-12-02 사용자 지시 "당일데이터 제외하고 전일까지
// 취합된 캐시구조로"). 하루 동안 답이 바뀌지 않으므로 그날 처음 한 번만 D1 에서 계산하고, 자정(KST)까지
// 엣지 캐시에 둔다. 좌표 응답은 브라우저도 자정까지 다시 묻지 않는다.
function heatmapDayWindow(range, now = new Date()) {
  const { dayKey: today } = kstKeysFromIso(now.toISOString());
  const { startUtc: toUtc } = kstRangeToUtc(today, today);
  const toMs = Date.parse(toUtc);
  const days = range === "all" ? 0 : Number(range);
  return {
    today,
    asOf: kstKeysFromIso(new Date(toMs - 1).toISOString()).dayKey,
    fromUtc: days ? new Date(toMs - days * 86400000).toISOString() : "",
    toUtc,
    secondsLeft: Math.max(
      60,
      Math.floor((toMs + 86400000 - now.getTime()) / 1000),
    ),
  };
}

// 옛 표(HeatmapEvents)의 클릭·스크롤은 HeatmapPoints 가 생기기 전 기록뿐이다. 이 페이지·기기·종류의 첫 좌표가
// 새 표에 들어간 시각(기본 키 첫 행, 1행 읽기)보다 조회 기간이 늦게 시작하면 옛 표에는 그 기간 기록이 없으므로
// 읽지 않는다. 옛 표는 (Page, Device, EventType) 색인뿐이라 기간과 무관하게 그 페이지의 전 기간 기록을 훑는다
// (2026-12-02 배포 직후 운영 실측: 1회 2.6만~2.8만 행).
async function needsOldHeatmapRows(env, fromUtc, page, device, type) {
  if (!fromUtc || !page || !device) return true;
  const row = await env.DB.prepare(
    `SELECT MIN(CreatedAt) AS first FROM HeatmapPoints
      WHERE Page = ? AND Device = ? AND EventType = ?`,
  )
    .bind(page, device, type)
    .first();
  return !row?.first || fromUtc < row.first;
}

// 예전 화면(from·to 시각을 보냄)이 남아 있어도 받는다. 가장 가까운 기간으로 맞춘다.
function heatmapRangeParam(url) {
  const range = url.searchParams.get("range") || "";
  if (HEATMAP_RANGES.has(range)) return range;
  const from = Date.parse(url.searchParams.get("from") || "");
  if (!Number.isFinite(from)) return "all";
  const to = Date.parse(url.searchParams.get("to") || "") || Date.now();
  const days = (to - from) / 86400000;
  if (days <= 1.5) return "1";
  if (days <= 10) return "7";
  if (days <= 45) return "30";
  return "all";
}

// 별도 캐시 네임스페이스 (폼 rate-limit과 격리)
async function heatmapRateLimit(ip, limit = HEATMAP_RATE_LIMIT_PER_HOUR) {
  const cache = caches.default;
  const key = `https://rate-limit.heatmap.internal/${ip}`;
  const cached = await cache.match(key);
  let count = 0;
  if (cached) count = parseInt((await cached.text()) || "0", 10) || 0;
  count++;
  if (count > limit) return { allowed: false, count };
  await cache.put(
    key,
    new Response(String(count), {
      headers: { "cache-control": "max-age=3600" },
    }),
  );
  return { allowed: true, count };
}

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return null;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

function clampInt(n, max = 100000) {
  const v = Math.floor(Number(n) || 0);
  if (v < 0) return 0;
  if (v > max) return max;
  return v;
}

// 단축 URL → 본래 페이지로 정규화 (vercel.json rewrites 동일).
// 사용자가 본 페이지 기준으로 통합 집계.
const PAGE_ALIAS = {
  "/HOUSE": "/pages/portfolio",
  "/OFFICE": "/pages/portfolio",
  "/PORTFOLIO": "/pages/portfolio",
  "/COMMUNITY": "/pages/community",
  "/Residential": "/pages/community",
  "/Commercial": "/pages/community",
  "/ESTIMATES": "/pages/estimates",
  "/ABOUT": "/pages/about",
  "/56": "/pages/project-flow",
  "/57": "/pages/about",
};

export function safePage(s) {
  // 쿼리스트링·해시 제거, 끝 슬래시 정리, .html 확장자 제거 (cleanUrls 통일)
  const raw = String(s || "");
  let noQuery = raw.split("?")[0].split("#")[0];
  if (!noQuery.startsWith("/")) return "";
  // 끝 슬래시 정리 (단 루트 '/'는 유지)
  if (noQuery.length > 1) noQuery = noQuery.replace(/\/+$/, "");
  // .html 제거 (cleanUrls와 일치)
  if (noQuery.endsWith(".html")) noQuery = noQuery.slice(0, -5);
  // 단축 URL → 본래 페이지 정규화 (이중 안전망 — tracker가 못 잡은 경우 대비)
  if (PAGE_ALIAS[noQuery]) noQuery = PAGE_ALIAS[noQuery];
  return noQuery.slice(0, 200) || "/";
}

export function safeStr(s, max = 100) {
  return String(s || "").slice(0, max);
}

export function safeDevice(s) {
  return s === "mobile" ? "mobile" : s === "pc" ? "pc" : "";
}

// 꼬리표 뒷부분(path + query). 클라이언트가 이미 잘라 보내지만 서버에서도 방어적으로
// 상한을 건다. 호스트는 Referrer 컬럼에 그대로 두고 이 값만 RefPath 로 분리 저장한다
// — 기존 유입통계/봇필터가 "Referrer = 호스트" 전제라 한 컬럼에 합치면 회귀한다.
export function safeReferrerPath(s) {
  const raw = String(s || "").trim();
  if (!raw || raw[0] !== "/") return "";
  return raw.replace(/[\r\n\t]+/g, "").slice(0, 200);
}

export function safeReferrerHost(s) {
  const raw = String(s || "").trim();
  if (!raw) return "";
  try {
    return new URL(raw).hostname.slice(0, 100);
  } catch {
    // 이미 호스트만 들어온 경우 도메인 형식만 허용
    if (/^[a-z0-9.-]+$/i.test(raw)) return raw.slice(0, 100);
    return "";
  }
}

// ─── 봇 트래픽 판별 (유입통계 오염 차단) ─────────────────────────
// 사용자 정책: 정상 검색 유입·일반(식별가능) 봇은 살리고, 그 패턴에서
//   벗어난 "위장 봇"만 차단. 비파괴 태깅(IsBot=1) → 집계에서만 제외.
// 신호 ① UA 가 봇/헤드리스/HTTP클라이언트 시그니처거나 비어있음
//      ② 검색엔진 referrer 를 달고 들어왔는데 국가가 KR 이 아님
//         (국내 전용 사업 특성상 해외發 "검색 유입"은 위조 봇으로 간주)
const BOT_UA_RE =
  /bot|crawl|spider|slurp|headless|phantom|puppeteer|playwright|python|curl|wget|axios|node-fetch|go-http|java\/|okhttp|scrapy|httpclient|libwww|lighthouse|semrush|ahrefs|mj12|petalbot|dataprovider/i;
const SEARCH_REF_RE =
  /(^|\.)(google|naver|bing|daum|yahoo|yandex|baidu|duckduckgo)\./i;

export function isBotUserAgent(userAgent) {
  const ua = String(userAgent || "").trim();
  if (!ua) return true; // UA 비어있음 = 봇
  return BOT_UA_RE.test(ua);
}

export function isSpoofedSearch(referrerHost, country) {
  const c = String(country || "").toUpperCase();
  if (!c || c === "KR") return false; // 국가 미상/국내는 정상 취급
  return SEARCH_REF_RE.test(String(referrerHost || ""));
}

// 봇 급증 알림 — 1건마다가 아니라 시간당(엣지별) 임계치 초과 시 1회만.
// Cache API 는 콜로별이라 분산공격 시 콜로당 1회 알림될 수 있음(과알림보다 안전).
const BOT_BURST_ALERT_THRESHOLD = 50;

async function maybeAlertBotBurst(env, delta, sample) {
  try {
    const cache = caches.default;
    const hourKey = new Date().toISOString().slice(0, 13); // UTC YYYY-MM-DDThh
    const countKey = `https://bot-burst.heatmap.internal/count/${hourKey}`;
    const alertKey = `https://bot-burst.heatmap.internal/alert/${hourKey}`;

    const cached = await cache.match(countKey);
    let count = cached ? parseInt(await cached.text(), 10) || 0 : 0;
    count += delta;
    await cache.put(
      countKey,
      new Response(String(count), {
        headers: { "cache-control": "max-age=3600" },
      }),
    );
    if (count < BOT_BURST_ALERT_THRESHOLD) return;
    if (await cache.match(alertKey)) return; // 이 시간대 이미 알림함
    await cache.put(
      alertKey,
      new Response("1", { headers: { "cache-control": "max-age=3600" } }),
    );

    const s = sample || {};
    const msg =
      `[day1design/heatmap] 🤖 봇 유입 급증 감지·차단\n` +
      `위장 검색/비정상 봇 트래픽을 집계에서 자동 제외 중입니다.\n\n` +
      `• 시각(UTC): ${escapeHtml(new Date().toISOString())}\n` +
      `• 누적 봇 이벤트(이 엣지/시간): ${count}건 (임계 ${BOT_BURST_ALERT_THRESHOLD})\n` +
      `• 표본 IP: ${escapeHtml(s.ip || "-")} (${escapeHtml(s.country || "-")})\n` +
      `• 표본 유입: ${escapeHtml(s.referrer || "-")} → ${escapeHtml(s.page || "-")}\n\n` +
      `유입통계는 IsBot=0 만 집계하므로 실제 수치 영향 없음.\n` +
      `관리자 › 유입통계에서 정상 수치 확인 가능합니다.`;
    await notifyInfra(env, msg);
  } catch (_) {}
}

// 오늘 기록이 상한에 닿은 세션. 세션-일 집계 행을 기본 키로 한 줄씩만 읽는다.
// 조회가 실패하면 막지 않는다(통계 기록이 방문을 막으면 안 된다).
async function sessionsOverDailyCap(env, events, nowIso) {
  const ids = Array.from(
    new Set(events.filter((e) => !e.isBot && e.sessionId).map((e) => e.sessionId)),
  );
  if (!ids.length) return new Set();
  try {
    const { dayKey } = kstKeysFromIso(nowIso);
    const res = await env.DB.prepare(
      `SELECT SessionId FROM AnalyticsSessionDays
        WHERE DayKey = ? AND SessionId IN (${ids.map(() => "?").join(",")})
          AND EventCount >= ?`,
    )
      .bind(dayKey, ...ids, SESSION_DAY_EVENT_CAP)
      .all();
    return new Set((res?.results || []).map((r) => r.SessionId));
  } catch {
    return new Set();
  }
}

async function persistAnalyticsRollups(env, events) {
  try {
    const statements = buildAnalyticsRollupStatements(env, events);
    if (statements.length > 0) await env.DB.batch(statements);
  } catch (error) {
    try {
      const code = escapeHtml(
        String(error?.message || error || "unknown"),
      ).slice(0, 240);
      await notifyInfra(
        env,
        `<b>Analytics rollup write failed</b>\n• Code: ${code}\n• Raw heatmap events remain stored; run the rollup repair script.`,
      );
    } catch {}
  }
}

export async function handleHeatmap(request, env, ctx, services) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/heatmap/, "") || "/";

  if (path === "/track") {
    if (request.method !== "POST") return jsonError(405, "Method Not Allowed");
    return trackEvents(request, env, ctx);
  }
  if (path === "/events") {
    if (request.method !== "GET") return jsonError(405, "Method Not Allowed");
    if (!(await verifyAdmin(request, env)))
      return jsonError(401, "Unauthorized");
    return listEvents(request, env, ctx);
  }
  if (path === "/pages") {
    if (request.method !== "GET") return jsonError(405, "Method Not Allowed");
    if (!(await verifyAdmin(request, env)))
      return jsonError(401, "Unauthorized");
    return listPages(request, env, ctx);
  }
  if (path === "/screenshots") {
    if (!(await verifyAdmin(request, env)))
      return jsonError(401, "Unauthorized");
    if (request.method === "POST") return upsertScreenshot(request, env);
    if (request.method === "GET") return listScreenshots(request, env);
    return jsonError(405, "Method Not Allowed");
  }

  return jsonError(404, "Not Found");
}

async function trackEvents(request, env, ctx) {
  if (!validateContentType(request)) {
    return jsonError(415, "Unsupported Media Type");
  }
  const ip = clientIP(request);
  const rl = await heatmapRateLimit(ip);
  if (!rl.allowed) return jsonError(429, "Too Many Requests");

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Invalid JSON");
  }
  const events = Array.isArray(body?.events) ? body.events : null;
  if (!events || events.length === 0) return jsonError(400, "events required");
  if (events.length > MAX_EVENTS_PER_REQUEST) {
    return jsonError(400, `Too many events (max ${MAX_EVENTS_PER_REQUEST})`);
  }

  const cf = request.cf || {};
  const country = safeStr(cf.country, 4);
  const region = safeStr(cf.region, 80);
  const city = safeStr(cf.city, 80);
  const nowIso = new Date().toISOString();
  const uaBot = isBotUserAgent(request.headers.get("user-agent"));

  // 저장할 기록. table 이 "events" 면 HeatmapEvents, "points" 면 HeatmapPoints 에 넣는다.
  const items = [];
  let botCount = 0;
  let botSample = null;

  for (const e of events) {
    const type = e?.type;
    if (type !== "click" && type !== "scroll" && type !== "page_view") continue;
    const page = safePage(e.page);
    if (!page) continue;
    const device = safeDevice(e.device);
    if (!device) continue;

    const xPct = type === "click" ? clamp01(e.x_pct) : null;
    const yPct = type === "click" ? clamp01(e.y_pct) : null;
    const sdPct = type === "scroll" ? clamp01(e.scroll_depth_pct) : null;

    // 클릭은 좌표 필수
    if (type === "click" && (xPct === null || yPct === null)) continue;
    if (type === "scroll" && sdPct === null) continue;
    // page_view는 좌표/스크롤 불필요 (방문 자체만 기록)

    const id = generateId();
    const refHost = safeReferrerHost(e.referrer);
    const refPath = refHost ? safeReferrerPath(e.referrer_path) : "";
    const sessionId = safeStr(e.session_id, 64);
    const utmSource = safeStr(e?.utm?.source, 100);
    const utmMedium = safeStr(e?.utm?.medium, 100);
    const utmCampaign = safeStr(e?.utm?.campaign, 100);
    // 신규 블로그 글 안 링크는 UTM 없이 들어온다. 원본(HeatmapEvents)은 그대로 두고 집계 행에만 viral-blog 를 채워
    // 유입 집계와 「바이럴 유입」 카드가 신규 블로그로 센다(viral-sources.js).
    const viralUtm = utmSource ? "" : viralUtmFromReferrer(refHost, refPath);
    const inflowApp = safeInflowApp(e.inflow_app);
    const evIsBot = uaBot || isSpoofedSearch(refHost, country) ? 1 : 0;
    if (evIsBot) {
      botCount++;
      if (!botSample) {
        botSample = { ip, country, referrer: refHost, page };
      }
    }
    const pageW = clampInt(e.page_w, 30000);
    const pageH = clampInt(e.page_h, 100000);
    // 클릭·스크롤은 관리자 히트맵 그림만 읽으므로 HeatmapPoints 에 둔다. page_view 는 견적 출처·
    // 고객 방문 이력·유입 분석이 읽으므로 HeatmapEvents 에 그대로 둔다(봇 page_view 는 IsBot=1 로 남긴다).
    const isPoint = type !== "page_view";
    // 봇의 클릭·스크롤은 저장하지 않는다. 히트맵 그림·페이지 목록 모두 IsBot = 0 만 읽어서
    // 쓰기 비용만 들었다(2026-12-02 진단). 봇 급증 알림은 위 botCount 로 그대로 센다.
    if (isPoint && evIsBot) continue;
    items.push({
      table: isPoint ? "points" : "events",
      row: isPoint
        ? [page, device, type, nowIso, id, evIsBot, xPct, yPct, sdPct, pageW, pageH, sessionId]
        : [
            id,
            SOURCE_TENANT_ID,
            page,
            type,
            device,
            xPct,
            yPct,
            sdPct,
            pageW,
            pageH,
            clampInt(e.viewport_w, 30000),
            clampInt(e.viewport_h, 30000),
            sessionId,
            ip,
            country,
            region,
            city,
            refHost,
            refPath,
            utmSource,
            utmMedium,
            utmCampaign,
            nowIso,
            evIsBot,
            inflowApp,
          ],
      event: {
        id,
        type,
        page,
        device,
        sessionId,
        country,
        region,
        city,
        referrer: refHost,
        utmSource: utmSource || viralUtm,
        utmMedium: viralUtm ? "referral" : utmMedium,
        utmCampaign,
        createdAt: nowIso,
        isBot: evIsBot === 1,
      },
    });
  }

  if (items.length === 0) return jsonOk({ accepted: 0 });

  let kept = items;
  const overCap = await sessionsOverDailyCap(
    env,
    items.map((item) => item.event),
    nowIso,
  );
  if (overCap.size) {
    kept = items.filter(
      (item) => item.event.isBot || !overCap.has(item.event.sessionId),
    );
    if (kept.length === 0) return jsonOk({ accepted: 0, capped: true });
  }

  const rowsOf = (table) =>
    kept.filter((item) => item.table === table).map((item) => item.row);
  try {
    await env.DB.batch([
      ...buildHeatmapInsertStatements(env, rowsOf("events")),
      ...buildHeatmapPointStatements(env, rowsOf("points")),
    ]);
  } catch (err) {
    // 내부 오류 문구(SQL·표 이름)는 응답에 싣지 않고 로그에만 남긴다
    console.error("[heatmap/track] DB error:", err?.message || err);
    return jsonError(500, "DB error");
  }

  const rollupWrite = persistAnalyticsRollups(
    env,
    kept.map((item) => item.event),
  );
  if (ctx?.waitUntil) ctx.waitUntil(rollupWrite);
  else await rollupWrite;

  // 봇 급증 시 관리자 텔레그램 알림 (조용한 감지 금지 — 시간당 임계치 throttle)
  if (botCount > 0 && ctx?.waitUntil) {
    ctx.waitUntil(maybeAlertBotBurst(env, botCount, botSample));
  }

  return jsonOk({ accepted: kept.length });
}

// 관리자 히트맵(admin/heatmap.js)은 EventType·XPct·YPct·ScrollDepthPct·PageW·PageH 만 그린다.
// 예전에는 17개 항목을 보내 PC·모바일 두 요청이 1.4MB였다.
const HEATMAP_EVENT_COLUMNS = "EventType, XPct, YPct, ScrollDepthPct, PageW, PageH";

async function listEvents(request, env, ctx) {
  const url = new URL(request.url);
  const page = safePage(url.searchParams.get("page") || "");
  const device = safeDevice(url.searchParams.get("device") || "");
  const eventType = url.searchParams.get("type") || "";
  const wantClicks = eventType !== "scroll";
  const wantScrolls = eventType !== "click";
  const limit = Math.min(
    Math.max(parseInt(url.searchParams.get("limit") || "", 10) || HEATMAP_EVENTS_LIMIT, 1),
    HEATMAP_EVENTS_LIMIT,
  );
  // 페이지·기기를 빼면 기간 안의 좌표 전체를 훑는다. 관리자 화면은 늘 둘 다 보낸다.
  if (!page || !device) return jsonError(400, "page and device required");
  const range = heatmapRangeParam(url);
  const win = heatmapDayWindow(range);
  const headers = { "cache-control": `private, max-age=${win.secondsLeft}` };
  const kinds = `${wantClicks ? "c" : ""}${wantScrolls ? "s" : ""}`;
  const cacheNs = `heatmap:events:v1:${win.today}:${page}:${device}:${kinds}:${range}:${limit}`;
  const cached = await edgeCacheGet(cacheNs);
  if (cached) return json(cached, { headers });

  const where = ["IsBot = 0", "CreatedAt >= ?", "CreatedAt < ?"];
  const args = [win.fromUtc, win.toUtc];
  if (page) {
    where.push("Page = ?");
    args.push(page);
  }
  if (device) {
    where.push("Device = ?");
    args.push(device);
  }

  const events = [];
  if (wantClicks) {
    // 새 표(HeatmapPoints)를 먼저 최신순으로 읽고, 모자랄 때만 옛 표(HeatmapEvents)에서 남은 수만큼 읽는다.
    // 새 표의 기록은 모두 옛 표의 기록보다 나중이라 이어 붙여도 최신순이 유지된다.
    const clickWhere = [...where, "EventType = 'click'"].join(" AND ");
    const fresh = await env.DB.prepare(
      `SELECT ${HEATMAP_EVENT_COLUMNS} FROM HeatmapPoints
        WHERE ${clickWhere} ORDER BY CreatedAt DESC LIMIT ?`,
    )
      .bind(...args, limit)
      .all();
    events.push(...(fresh.results || []));
    if (
      events.length < limit &&
      (await needsOldHeatmapRows(env, win.fromUtc, page, device, "click"))
    ) {
      const older = await env.DB.prepare(
        `SELECT ${HEATMAP_EVENT_COLUMNS} FROM HeatmapEvents
          WHERE ${clickWhere} ORDER BY CreatedAt DESC LIMIT ?`,
      )
        .bind(...args, limit - events.length)
        .all();
      events.push(...(older.results || []));
    }
  }

  if (wantScrolls) {
    // 스크롤 막대는 방문자(세션)마다 가장 깊이 내려간 값 1건으로 센다(2026-12-02 사용자 승인). 예전에는
    // 5% 더 내려갈 때마다 1건씩 세어, 끝까지 읽은 방문자도 얕은 구간에 여러 번 들어갔다.
    // 세션이 없는 옛 기록은 1건을 방문자 1명으로 센다. 두 표 모두 최근 세션 limit 개까지만 읽는다.
    const scrollWhere = [...where, "EventType = 'scroll'"].join(" AND ");
    const bySession = new Map();
    const merge = (rows) => {
      for (const row of rows || []) {
        const prev = bySession.get(row.k);
        if (!prev) bySession.set(row.k, row);
        else {
          if (row.d > prev.d) prev.d = row.d;
          if (row.t > prev.t) prev.t = row.t;
        }
      }
    };
    const tables = [["HeatmapPoints", "'p:' || Id"]];
    if (await needsOldHeatmapRows(env, win.fromUtc, page, device, "scroll")) {
      tables.push(["HeatmapEvents", "'r:' || rowid"]);
    }
    for (const [table, rowKey] of tables) {
      const res = await env.DB.prepare(
        `SELECT CASE WHEN SessionId = '' THEN ${rowKey} ELSE SessionId END AS k,
                MAX(ScrollDepthPct) AS d, MAX(CreatedAt) AS t
           FROM ${table}
          WHERE ${scrollWhere}
          GROUP BY k
          ORDER BY t DESC
          LIMIT ?`,
      )
        .bind(...args, limit)
        .all();
      merge(res.results);
    }
    const sessions = Array.from(bySession.values())
      .sort((a, b) => (a.t < b.t ? 1 : a.t > b.t ? -1 : 0))
      .slice(0, limit);
    for (const session of sessions) {
      events.push({
        EventType: "scroll",
        XPct: null,
        YPct: null,
        ScrollDepthPct: session.d,
        PageW: null,
        PageH: null,
      });
    }
  }

  const payload = { ok: true, range, asOf: win.asOf, events };
  await edgeCachePut(cacheNs, payload, win.secondsLeft, ctx);
  return json(payload, { headers });
}

// 페이지 목록은 전 기간 합계라 계산할 때마다 원본 표를 처음부터 끝까지 읽는다(2026-12-02 운영 295,129행).
// 어제까지의 합계를 그날 처음 한 번만 계산해 자정(KST)까지 엣지 캐시에 둔다. 캡처(HeatmapScreenshots)는
// 관리자가 바로 바꾸므로 매번 읽고, 그래서 이 응답은 브라우저 캐시를 쓰지 않는다.
// 클릭·스크롤 수는 두 표(옛 HeatmapEvents·새 HeatmapPoints)를 더한다. 방문 세션 수는 page_view 가 있는
// HeatmapEvents 에서만 센다.
// 페이지 목록은 어제(KST)까지의 전 기간 합계라 하루에 한 번만 계산하면 된다. 엣지 캐시는 지역(콜로)마다
// 따로라서, 관리자가 다른 지역에서 열면 그날 또 HeatmapEvents·HeatmapPoints 전체를 훑었다(2026-12-02 진단).
// 계산 결과를 비공개 R2(CRM_CACHE) 한 파일에 그날 날짜와 함께 두고, 어느 지역이든 그날은 그 파일을 읽는다.
// 같은 isolate 에 동시에 들어온 요청은 계산을 한 번만 한다.
const HEATMAP_PAGES_R2_KEY = "admin-cache/heatmap-pages.json";
const buildingPages = new Map();

async function loadHeatmapPages(env, win) {
  const bucket = env.CRM_CACHE;
  if (bucket) {
    try {
      const object = await bucket.get(HEATMAP_PAGES_R2_KEY);
      if (object) {
        if (object.customMetadata?.day === win.today) {
          const rows = await object.json();
          if (Array.isArray(rows)) return rows;
        } else await object.body?.cancel?.();
      }
    } catch {
      /* R2 를 못 읽으면 D1 로 계산한다 */
    }
  }
  if (!buildingPages.has(win.today)) {
    const task = (async () => {
      const sql = `
        SELECT
          Page,
          SUM(PcEvents) AS PcEvents,
          SUM(MobileEvents) AS MobileEvents,
          SUM(Clicks) AS Clicks,
          SUM(Scrolls) AS Scrolls,
          SUM(PageViews) AS PageViews,
          SUM(UniqueSessions) AS UniqueSessions,
          MAX(LastEventAt) AS LastEventAt
        FROM (
          SELECT
            Page,
            SUM(CASE WHEN Device='pc' THEN 1 ELSE 0 END) AS PcEvents,
            SUM(CASE WHEN Device='mobile' THEN 1 ELSE 0 END) AS MobileEvents,
            SUM(CASE WHEN EventType='click' THEN 1 ELSE 0 END) AS Clicks,
            SUM(CASE WHEN EventType='scroll' THEN 1 ELSE 0 END) AS Scrolls,
            SUM(CASE WHEN EventType='page_view' THEN 1 ELSE 0 END) AS PageViews,
            COUNT(DISTINCT SessionId) AS UniqueSessions,
            MAX(CreatedAt) AS LastEventAt
          FROM HeatmapEvents
          WHERE IsBot = 0 AND CreatedAt < ?
          GROUP BY Page
          UNION ALL
          SELECT
            Page,
            SUM(CASE WHEN Device='pc' THEN 1 ELSE 0 END),
            SUM(CASE WHEN Device='mobile' THEN 1 ELSE 0 END),
            SUM(CASE WHEN EventType='click' THEN 1 ELSE 0 END),
            SUM(CASE WHEN EventType='scroll' THEN 1 ELSE 0 END),
            0,
            0,
            MAX(CreatedAt)
          FROM HeatmapPoints
          WHERE IsBot = 0 AND CreatedAt < ?
          GROUP BY Page
        )
        GROUP BY Page
        ORDER BY Clicks DESC, Scrolls DESC
        LIMIT ?
      `;
      const eventsRes = await env.DB.prepare(sql)
        .bind(win.toUtc, win.toUtc, PAGES_LIST_LIMIT)
        .all();
      const rows = eventsRes.results || [];
      if (bucket) {
        await bucket
          .put(HEATMAP_PAGES_R2_KEY, JSON.stringify(rows), {
            httpMetadata: { contentType: "application/json" },
            customMetadata: { day: win.today },
          })
          .catch(() => null);
      }
      return rows;
    })().finally(() => buildingPages.delete(win.today));
    buildingPages.set(win.today, task);
  }
  return buildingPages.get(win.today);
}

async function listPages(request, env, ctx) {
  const win = heatmapDayWindow("all");
  const cacheNs = `heatmap:pages:v2:${win.today}`;
  let pages = await edgeCacheGet(cacheNs);
  if (!Array.isArray(pages)) {
    pages = await loadHeatmapPages(env, win);
    await edgeCachePut(cacheNs, pages, win.secondsLeft, ctx);
  }
  const shotsRes = await env.DB.prepare(
    `SELECT Page, Device, Url, PageW, PageH, CapturedAt FROM HeatmapScreenshots`,
  ).all();
  return jsonOk({
    pages,
    screenshots: shotsRes.results || [],
  });
}

async function listScreenshots(request, env) {
  const res = await env.DB.prepare(
    `SELECT Page, Device, Url, PageW, PageH, CapturedAt FROM HeatmapScreenshots ORDER BY Page, Device`,
  ).all();
  return jsonOk({ screenshots: res.results || [] });
}

async function upsertScreenshot(request, env) {
  if (!validateContentType(request))
    return jsonError(415, "Unsupported Media Type");
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Invalid JSON");
  }
  const page = safePage(body?.page);
  const device = safeDevice(body?.device);
  if (!page || !device) return jsonError(400, "page/device required");
  const url = safeStr(body?.url, 500);
  if (!url) return jsonError(400, "url required");
  const pageW = clampInt(body?.page_w, 30000);
  const pageH = clampInt(body?.page_h, 100000);
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO HeatmapScreenshots (Page, Device, Url, PageW, PageH, CapturedAt)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(Page, Device) DO UPDATE SET
       Url=excluded.Url, PageW=excluded.PageW, PageH=excluded.PageH, CapturedAt=excluded.CapturedAt`,
  )
    .bind(page, device, url, pageW, pageH, now)
    .run();

  return jsonOk({ ok: true });
}
