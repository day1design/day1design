// day1design-guard: 홈페이지 미들웨어(site/middleware.js)가 보내는 스캐너 신고를 받아 Vercel 방화벽에 차단 IP 를 올린다(2026-11-13).
// 폴라애드 polarad-guard 를 옮겼다. 설명 · 운영 명령은 workers/guard/README.md, 차단 규칙은 src/guard.js 맨 위.
// 견적 접수 Worker(day1design-api)와 코드 · D1 을 나누지 않는다. 이 Worker 가 멈춰도 접수는 영향받지 않는다.
//
// 경로(이 밖은 모두 404):
//   GET  /health                         → {"status":"ok"}
//   POST /guard-report                   → 홈페이지 미들웨어 전용. HMAC 서명(GUARD_SECRET) · 5분 안의 시각만 받는다
//   GET|POST|DELETE /admin/guard/blocks  → 차단 목록 · 직접 차단 · 해제(Bearer GUARD_ADMIN_TOKEN)
//   POST /admin/guard/sync               → Vercel 규칙 다시 올리기(Bearer)
// 크론(6시간): 기한 지난 차단을 규칙에서 빼고, 묶어 둔 차단을 요약해 알리고, 오래된 기록을 지운다.
// 호출 방향: 홈페이지 → 이 Worker → Vercel API · 텔레그램. 이 Worker 는 홈페이지를 부르지 않는다.

import {
  firstInWindow,
  guardAdmin,
  guardCron,
  handleGuardReport,
  hmacHex,
  sameHex,
} from "./guard.js";

const URL_MAX = 2048;

function json(obj, status = 200, _origin = null, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const KST = 9 * 3600e3;
function kstStamp(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return String(iso || "");
  return new Date(t + KST).toISOString().slice(0, 16).replace("T", " ");
}

/** 인프라봇 채널로 보낸다(견적 접수 알림 채널이 아니다). 실패해도 던지지 않는다. */
async function notifyInfra(env, text) {
  if (!env.INFRA_BOT_TOKEN || !env.INFRA_CHAT_ID) return false;
  // TELEGRAM_API_BASE 는 로컬 검증용(가짜 텔레그램 서버)이다. 운영에서는 넣지 않는다.
  const base = String(env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/bot${env.INFRA_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.INFRA_CHAT_ID,
        text: String(text).slice(0, 3900),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(8000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const DEPS = {
  notifyInfra,
  escapeHtml,
  kstStamp,
};

function errorAlert(route, request, e) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return `🚨 <b>[데이원 보안/${escapeHtml(route)}] 500</b>\n├ IP: ${escapeHtml(ip)}\n└ 오류: ${escapeHtml(String(e?.message || e).slice(0, 200))}\n시각: ${escapeHtml(kstStamp(new Date().toISOString()))} KST`;
}

/** Bearer GUARD_ADMIN_TOKEN. 길이 차이도 드러나지 않게 양쪽을 HMAC 으로 바꿔 비교한다. 실패면 응답, 통과면 null. */
async function requireAdmin(request, env) {
  if (!env.GUARD_ADMIN_TOKEN) return json({ error: "server_error" }, 500);
  const m = /^Bearer\s+(\S{1,256})$/.exec(request.headers.get("Authorization") || "");
  if (!m) return json({ error: "unauthorized" }, 401);
  const k = "admin-compare";
  const [a, b] = await Promise.all([hmacHex(k, m[1]), hmacHex(k, env.GUARD_ADMIN_TOKEN)]);
  return sameHex(a, b) ? null : json({ error: "unauthorized" }, 401);
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      guardCron(env, DEPS).catch(async (e) => {
        if (await firstInWindow(env, "guard-cron-error", 6 * 3600).catch(() => true))
          await notifyInfra(
            env,
            `🚨 <b>[데이원 보안/cron] 차단 정리 오류</b>\n└ 오류: ${escapeHtml(String(e?.message || e).slice(0, 160))}\n시각: ${escapeHtml(kstStamp(new Date().toISOString()))} KST`,
          );
      }),
    );
  },

  async fetch(request, env, ctx) {
    // 자기 호출(Worker 가 Worker 를 부르는 순환) 차단
    if (request.headers.get("cf-worker") || request.headers.get("cf-ew-via"))
      return json({ error: "loop_detected" }, 508);
    if (request.url.length > URL_MAX) return json({ error: "uri_too_long" }, 414);

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/health") {
      if (request.method !== "GET" && request.method !== "HEAD")
        return json({ error: "method_not_allowed" }, 405);
      return json({ status: "ok" });
    }

    if (path === "/guard-report") {
      if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
      try {
        return await handleGuardReport(request, env, ctx, DEPS, json);
      } catch (e) {
        ctx.waitUntil(notifyInfra(env, errorAlert("guard-report", request, e)));
        return json({ error: "server_error" }, 500);
      }
    }

    if (path === "/admin" || path.startsWith("/admin/")) {
      const fail = await requireAdmin(request, env);
      if (fail) return fail;
      const seg = path.split("/").slice(2); // ["guard", "blocks"]
      if (seg[0] !== "guard") return json({ error: "not_found" }, 404);
      try {
        return await guardAdmin(request, env, seg, json, DEPS);
      } catch (e) {
        ctx.waitUntil(notifyInfra(env, errorAlert("admin", request, e)));
        return json({ error: "server_error" }, 500);
      }
    }

    return json({ error: "not_found" }, 404);
  },
};
