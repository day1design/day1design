// 관리자 「콘텐츠 배포현황」 저장·조회 창구 (2026-12-04)
//
// 수집은 데이원 맥1(~/day1-content-status/collect.mjs, 매일 12:30)이 한다. 맥1이 화면에 그릴 데이터 전체를
// JSON 한 덩어리로 만들어 보내면 워커는 비공개 R2(CRM_CACHE) 한 파일로 덮어쓰기만 한다.
// 관리자 화면은 그 파일 하나만 받는다. D1 집계와 외부 API 호출이 없고, 같은 날 다시 열면 ETag 로 304 만 오간다
// (사용자 2026-12-04 「하루 1회 업데이트 그외엔 저장된 캐시로 보게」).
//
//   POST /api/content-status/ingest   헤더 x-content-status-secret = CONTENT_STATUS_INGEST_SECRET
//     { status:"ok", v:1, date, generatedAt, items[], problems[] } → latest.json 교체 + daily/<date>.json 사본
//                                                                     problems 가 있으면 인프라봇에 한 번 알린다
//     { status:"error", phase, message }                            → 인프라봇 알림만(저장본은 그대로 둔다)
//   POST /api/content-status/cover?name=<16자리 hex>-(t|l).jpg      같은 시크릿, image/jpeg, 1.5MB 이하
//     → 공개 R2(IMAGES) content-status/covers/<name>. 이름이 내용 해시라 같은 이름은 같은 그림이다(덮어써도 무해).
//       <img> 태그는 인증을 못 하므로 표지만 공개 버킷에 둔다. 화면 데이터(JSON)는 공개 버킷에 두지 않는다.
//   GET  /api/content-status           관리자 인증 → latest.json (ETag, Cache-Control: private, no-cache)
//
// 매시간 cron 의 checkContentStatusStale: KST 14시 회차에서만, 저장본이 30시간보다 오래됐으면 알린다(하루 최대 1회).
import { timingSafeEqual, verifyAdmin } from "../lib/auth.js";
import { json, jsonError } from "../lib/response.js";
import { notifyInfra } from "../lib/telegram.js";

export const LATEST_KEY = "content-status/latest.json";
const DAILY_PREFIX = "content-status/daily/";
const COVER_PREFIX = "content-status/covers/";
const MAX_BODY_CHARS = 1_000_000;
const MAX_ITEMS = 400;
const MAX_COVER_BYTES = 1_500_000;
const MAX_PROBLEMS = 20;
export const STALE_HOURS = 30;
const STALE_CHECK_KST_HOUR = 14;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COVER_NAME_RE = /^[a-f0-9]{16}-[tl]\.jpg$/;
const TAG = "[day1design/content-status]";

const text = (v, max = 200) =>
  String(v ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, max);

function checkSecret(request, env) {
  if (!env.CONTENT_STATUS_INGEST_SECRET)
    return jsonError(500, "Server misconfigured");
  const provided = request.headers.get("x-content-status-secret") || "";
  if (!timingSafeEqual(provided, env.CONTENT_STATUS_INGEST_SECRET))
    return jsonError(403, "Forbidden");
  return null;
}

// 형식만 본다. 화면은 모든 글자를 이스케이프하고 링크는 허용한 주소만 연다(content-status.js 의 safeUrl).
export function validatePayload(body) {
  if (body?.v !== 1) return { error: "v 는 1 이어야 합니다" };
  if (!DATE_RE.test(String(body.date || "")))
    return { error: "date 형식 오류" };
  if (!Number.isFinite(Date.parse(String(body.generatedAt || ""))))
    return { error: "generatedAt 형식 오류" };
  if (!Array.isArray(body.items)) return { error: "items 배열이 필요합니다" };
  if (body.items.length > MAX_ITEMS) return { error: "items 가 너무 많습니다" };
  const problems = Array.isArray(body.problems)
    ? body.problems.slice(0, MAX_PROBLEMS).map((p) => text(p, 160))
    : [];
  return { date: body.date, generatedAt: String(body.generatedAt), problems };
}

export async function handleContentStatusIngest(request, env) {
  if (request.method !== "POST") return jsonError(405, "Method Not Allowed");
  const denied = checkSecret(request, env);
  if (denied) return denied;
  if (
    !(request.headers.get("content-type") || "").includes("application/json")
  ) {
    return jsonError(415, "Invalid Content-Type");
  }
  if (!env.CRM_CACHE) return jsonError(503, "storage unavailable");
  const raw = await request.text();
  if (raw.length > MAX_BODY_CHARS) return jsonError(413, "Payload too large");
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return jsonError(400, "Invalid JSON");
  }

  if (body?.status === "error") {
    const phase = text(body.phase, 40) || "unknown";
    const message = text(body.message, 300);
    await notifyInfra(
      env,
      `${TAG} 데이원 맥1 콘텐츠 배포현황 수집 실패 (${phase})\n${message.slice(0, 200)}\n화면에는 마지막 저장본이 그대로 보입니다.`,
    );
    return json({ ok: true, recorded: "error" });
  }
  if (body?.status !== "ok")
    return jsonError(400, "status 는 ok 또는 error 입니다");

  const v = validatePayload(body);
  if (v.error) return jsonError(400, v.error);
  const options = {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    customMetadata: { date: v.date, generatedAt: v.generatedAt },
  };
  await env.CRM_CACHE.put(LATEST_KEY, raw, options);
  await env.CRM_CACHE.put(`${DAILY_PREFIX}${v.date}.json`, raw, options);
  if (v.problems.length) {
    await notifyInfra(
      env,
      `${TAG} ${v.date} 수집 일부 실패 (${v.problems.length}건)\n${v.problems.slice(0, 5).join("\n").slice(0, 600)}\n실패한 칸은 전날 값을 유지합니다.`,
    );
  }
  return json({
    ok: true,
    date: v.date,
    items: body.items.length,
    problems: v.problems.length,
  });
}

export async function handleContentStatusCover(request, env) {
  if (request.method !== "POST") return jsonError(405, "Method Not Allowed");
  const denied = checkSecret(request, env);
  if (denied) return denied;
  const name = new URL(request.url).searchParams.get("name") || "";
  if (!COVER_NAME_RE.test(name)) return jsonError(400, "name 형식 오류");
  if (
    (request.headers.get("content-type") || "").split(";")[0].trim() !==
    "image/jpeg"
  ) {
    return jsonError(415, "image/jpeg 만 받습니다");
  }
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_COVER_BYTES) return jsonError(413, "Payload too large");
  const bytes = await request.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > MAX_COVER_BYTES)
    return jsonError(413, "Payload too large");
  const head = new Uint8Array(bytes, 0, 3);
  if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff)
    return jsonError(415, "JPEG 가 아닙니다");
  await env.IMAGES.put(`${COVER_PREFIX}${name}`, bytes, {
    httpMetadata: {
      contentType: "image/jpeg",
      cacheControl: "public, max-age=31536000, immutable",
    },
  });
  return json({ ok: true, name });
}

export async function handleContentStatusGet(request, env) {
  if (request.method !== "GET") return jsonError(405, "Method Not Allowed");
  if (!(await verifyAdmin(request, env))) return jsonError(401, "Unauthorized");
  if (!env.CRM_CACHE) return jsonError(503, "storage unavailable");
  const inm = (request.headers.get("if-none-match") || "")
    .replace(/^W\//, "")
    .replace(/"/g, "")
    .trim();
  const obj = await env.CRM_CACHE.get(
    LATEST_KEY,
    inm ? { onlyIf: { etagDoesNotMatch: inm } } : undefined,
  );
  if (!obj) return jsonError(404, "아직 수집된 데이터가 없습니다");
  const headers = {
    etag: obj.httpEtag,
    "cache-control": "private, no-cache",
  };
  // onlyIf 조건에 걸리면 본문 없는 객체가 온다 = 브라우저 사본이 최신이다.
  if (!("body" in obj) || !obj.body)
    return new Response(null, { status: 304, headers });
  return new Response(obj.body, {
    status: 200,
    headers: { ...headers, "content-type": "application/json; charset=utf-8" },
  });
}

// 매시간 cron. KST 14시 회차에서만 본다(12:30 수집이 늦어도 끝났을 시각, 하루 한 번만 알리게 된다).
export async function checkContentStatusStale(env, now = Date.now()) {
  const kstHour = new Date(now + 9 * 3600e3).getUTCHours();
  if (kstHour !== STALE_CHECK_KST_HOUR) return { skipped: "hour" };
  if (!env.CRM_CACHE) return { skipped: "storage" };
  const head = await env.CRM_CACHE.head(LATEST_KEY);
  if (!head) return { skipped: "never" }; // 수집기 설치 전에는 알리지 않는다
  const at =
    Date.parse(head.customMetadata?.generatedAt || "") ||
    head.uploaded?.getTime?.() ||
    0;
  const hours = (now - at) / 3600e3;
  if (hours < STALE_HOURS) return { ok: true, hours };
  await notifyInfra(
    env,
    `${TAG} 콘텐츠 배포현황이 ${Math.floor(hours)}시간째 갱신되지 않았습니다\n데이원 맥1 kr.day1design.mac1.content-status 작업과 로그(~/Library/Logs/day1-content-status/)를 확인해 주세요.`,
  );
  return { alerted: true, hours };
}
