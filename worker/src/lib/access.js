import { getAllowedOrigins, matchOrigin } from "./cors.js";
import { jsonError } from "./response.js";

function listEnv(env, key) {
  return String(env?.[key] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function hostnameOf(origin) {
  try {
    return new URL(origin).hostname;
  } catch {
    return "";
  }
}

function isLocalOrigin(origin) {
  const host = hostnameOf(origin);
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function isAdminOrigin(origin, env) {
  if (!origin) return false;
  if (isLocalOrigin(origin)) return true;
  const configured = listEnv(env, "ADMIN_ORIGINS");
  if (configured.includes(origin)) return true;
  const host = hostnameOf(origin);
  return host === "admin.day1design.co.kr";
}

function isMainOrigin(origin, env) {
  if (!origin) return false;
  if (isLocalOrigin(origin)) return true;
  const configured = listEnv(env, "MAIN_ORIGINS");
  if (configured.includes(origin)) return true;
  if (configured.length) return false;
  return !isAdminOrigin(origin, env);
}

function effectiveMethod(request, opts = {}) {
  return String(
    opts.method ||
      request.headers.get("access-control-request-method") ||
      request.method ||
      "GET",
  ).toUpperCase();
}

export function classifyAccess(request, opts = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = effectiveMethod(request, opts);

  // Native clients have no browser Origin; the mobile handler verifies its own session.
  if (path === "/api/mobile" || path.startsWith("/api/mobile/")) {
    return { role: "integration", method, path };
  }

  // 서버-서버(아이맥 폴러) 경로는 Origin 이 없다. 시크릿 헤더로만 검증하므로
  // origin 가드에서 걸리면 안 된다. meta-lead 하위 경로를 새로 추가할 때 여기에
  // 같이 등록하지 않으면 핸들러에 닿기도 전에 403 origin_required 로 막힌다.
  if (path === "/api/meta-lead" || path.startsWith("/api/meta-lead/")) {
    return { role: "integration", method, path };
  }
  // 마케팅 브리프도 같은 이유로 Origin 이 없다(아이맥 봇). 읽기 전용이며
  // 시크릿 헤더 검증은 brief.js 가 한다
  if (path === "/api/brief" || path.startsWith("/api/brief/")) {
    return { role: "integration", method, path };
  }
  // 서치콘솔 AI 수집기(데이원 맥미니1)도 서버 간 호출이라 Origin 이 없다.
  // 시크릿 헤더(X-Gsc-Ai-Secret) 검증은 gsc-ai.js 가 한다
  if (path === "/api/gsc-ai" || path.startsWith("/api/gsc-ai/")) {
    return { role: "integration", method, path };
  }
  // 데이원 맥1 GFA 수집기도 서버-서버라 Origin 이 없다. 시크릿 헤더 검증은 naver-gfa.js 가 한다
  // 데이원 맥1 콘텐츠 배포현황 수집기도 같다. 시크릿 헤더 검증은 content-status.js 가 한다
  if (path === "/api/content-status/ingest" || path === "/api/content-status/cover") {
    return { role: "integration", method, path };
  }
  if (path === "/api/naver-gfa/ingest") {
    return { role: "integration", method, path };
  }
  if (path === "/" || path === "/api") return { role: "main", method, path };
  if (path.startsWith("/api/auth") || path.startsWith("/api/upload")) {
    return { role: "admin", method, path };
  }
  if (path === "/api/analytics/visit") {
    return { role: method === "POST" ? "main" : "unknown", method, path };
  }
  if (["/api/meeting-settings", "/api/admin/dashboard", "/api/admin/kpi", "/api/admin/kpi/batches"].includes(path)) {
    return { role: "admin", method, path };
  }

  if (path.startsWith("/api/analytics")) {
    return { role: "admin", method, path };
  }

  if (path === "/api/heatmap/track") {
    return { role: method === "POST" ? "main" : "unknown", method, path };
  }
  if (path.startsWith("/api/heatmap")) {
    return { role: "admin", method, path };
  }

  // 이탈 방지 팝업 — 성과 기록은 홈페이지에서, 집계 조회는 어드민에서만.
  if (path === "/api/exit-guard/track") {
    return { role: method === "POST" ? "main" : "unknown", method, path };
  }
  if (path.startsWith("/api/exit-guard")) {
    return { role: "admin", method, path };
  }

  if (path === "/api/estimates" && method === "POST") {
    return { role: "main", method, path };
  }
  if (path.startsWith("/api/estimates")) {
    return { role: "admin", method, path };
  }

  if (path === "/api/hero/slides" && method === "GET") {
    return { role: "main", method, path };
  }
  if (path.startsWith("/api/hero")) return { role: "admin", method, path };

  if (path.startsWith("/api/portfolio")) {
    return { role: method === "GET" ? "main" : "admin", method, path };
  }

  if (path.startsWith("/api/community")) {
    return { role: method === "GET" ? "main" : "admin", method, path };
  }

  if (path.startsWith("/api/marketing-links")) {
    return { role: "admin", method, path };
  }

  // 문자발송 전체(템플릿·발송 이력·발송·자동 발송 문구). 라우트는 index.js 의 /api/sms 분기, 인증은 sms.js.
  // 문자 발송은 비용이 들고 고객에게 바로 나가므로 다른 관리자 기능처럼 관리자 화면 출처만 받는다.
  // 예전에는 auto-templates 만 여기 있고 나머지는 unknown(홈페이지 출처도 통과, 로그인 검사만)이었다(2026-12-01).
  // 부르는 곳은 관리자 sms.js·estimates.js 뿐이다(모바일 앱은 /api/mobile, 봇은 쓰지 않음).
  if (path.startsWith("/api/sms")) {
    return { role: "admin", method, path };
  }

  if (path.startsWith("/api/meta-ads")) {
    return { role: "admin", method, path };
  }

  // 관리자 「네이버 광고」 요약(검색광고·GFA·자체 측정). 라우트는 index.js 에서 연결한다
  // 관리자 「콘텐츠 배포현황」 조회. 라우트는 index.js, 인증은 content-status.js
  if (path === "/api/content-status") {
    return { role: "admin", method, path };
  }
  if (path === "/api/naver-ads" || path.startsWith("/api/naver-ads/")) {
    return { role: "admin", method, path };
  }

  // 검색 트렌드: GET 은 어드민(브라우저), POST 는 맥미니 collector(server-to-server).
  // POST 는 Origin 없는 서버 호출이라 integration 으로 origin 검사 우회 →
  // 라우트에서 SEARCH_VOLUME_TOKEN 으로 자체 인증.
  if (path.startsWith("/api/admin/search-volume")) {
    return {
      role: method === "POST" ? "integration" : "admin",
      method,
      path,
    };
  }

  // 픽셀 이벤트: 공개 비콘 POST(main) / 어드민 집계 GET(admin)
  if (path === "/api/pixel-events") {
    return { role: method === "POST" ? "main" : "unknown", method, path };
  }
  if (path.startsWith("/api/admin/pixel-events")) {
    return { role: "admin", method, path };
  }

  if (path.startsWith("/api/audit")) {
    return { role: "admin", method, path };
  }

  // 업무관리: 어드민 호스트(공유 로그인)에서 사용, 작성권한은 phone4 로 라우트가 구분.
  if (
    path === "/api/whoami" ||
    path === "/api/clients" ||
    path === "/api/works" ||
    path.startsWith("/api/works/")
  ) {
    return { role: "admin", method, path };
  }

  return { role: "unknown", method, path };
}

export function authorizeRequest(request, env, opts = {}) {
  const rule = classifyAccess(request, opts);
  if (rule.role === "integration") return { ok: true, rule };

  let origin = request.headers.get("origin");

  // Vercel rewrite same-origin proxy 케이스: 브라우저가 same-origin 요청에
  // Origin 헤더를 안 붙이지만 Vercel proxy 가 x-forwarded-host 를 추가함.
  // 이 헤더로 admin/main host 를 추정해 fallback origin 으로 사용.
  if (!origin) {
    const xfHost = request.headers.get("x-forwarded-host") || "";
    if (xfHost) {
      const candidate = `https://${xfHost}`;
      if (isAdminOrigin(candidate, env) || isMainOrigin(candidate, env)) {
        origin = candidate;
      }
    }
  }

  const allowedOrigin = matchOrigin(origin, getAllowedOrigins(env));
  if (!allowedOrigin) {
    return {
      ok: false,
      status: 403,
      code: "origin_required",
      message: "Forbidden",
      rule,
    };
  }

  if (rule.role === "admin" && !isAdminOrigin(allowedOrigin, env)) {
    return {
      ok: false,
      status: 403,
      code: "admin_origin_required",
      message: "Forbidden",
      rule,
    };
  }

  if (
    rule.role === "main" &&
    !isMainOrigin(allowedOrigin, env) &&
    !isAdminOrigin(allowedOrigin, env)
  ) {
    return {
      ok: false,
      status: 403,
      code: "site_origin_required",
      message: "Forbidden",
      rule,
    };
  }

  return { ok: true, origin: allowedOrigin, rule };
}

export function accessDenied(access) {
  return jsonError(access.status || 403, access.message || "Forbidden", {
    code: access.code || "forbidden",
  });
}
