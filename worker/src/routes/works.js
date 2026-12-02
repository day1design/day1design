// ─── 업무관리(Works) — 캘린더 히트맵 + 날짜별 업무 + 코멘트 스레드 ───
// 폴라애드가 데이원디자인 업무를 기록/완료처리하고, 데이원디자인(광고주)이 코멘트로 피드백.
// 작성자 식별: 전화번호 뒤 4자리(/api/whoami). 폴라애드=WORKS_ADMIN_PHONE4(기본 9834),
//             광고주=Clients.Phone4. 작성/수정/완료처리=관리자(폴라애드)만, 코멘트=양쪽.
//
//   POST   /api/whoami                       → {phone} 뒤4자리로 역할 식별 (미등록은 ok:false 200)
//   GET    /api/clients                      → 광고주 목록 (id, brand) — phone4 비노출
//   GET    /api/works?client=&month=         → 해당 광고주·월 업무 목록
//   POST   /api/works                        → 업무 기록 추가 (관리자만)
//   PATCH  /api/works/:id                    → 업무 수정/완료처리 (관리자만)
//   GET    /api/works/:id/comments           → 코멘트 목록
//   POST   /api/works/:id/comments           → 코멘트 등록 (등록된 번호면 양쪽)
//
// 접근: 모든 엔드포인트는 admin origin + 어드민 로그인(verifyAdmin) 필요(어드민 셸 공통).
//      그 위에 phone4 로 작성권한(역할)을 구분한다.

import { json, jsonOk, jsonError } from "../lib/response.js";
import { verifyAdmin, timingSafeEqual } from "../lib/auth.js";
import { clientIP, escapeHtml } from "../lib/security.js";
import { createServices } from "../lib/services.js";
import { notifyTelegram } from "../lib/telegram.js";

const TYPES = ["완료", "진행", "특이사항"];

function phone4Of(p) {
  return String(p || "")
    .replace(/\D/g, "")
    .slice(-4);
}

// KST 타임스탬프 (텔레그램 알림용)
function kstNow() {
  return (
    new Date(Date.now() + 9 * 3600000)
      .toISOString()
      .replace("T", " ")
      .slice(0, 19) + " KST"
  );
}

// 광고주 브랜드명 조회 (실패해도 알림 흐름을 막지 않음)
async function brandOf(services, clientId) {
  try {
    const c = await services.clients.get(String(clientId || ""));
    return c.fields.Brand || "광고주";
  } catch {
    return "광고주";
  }
}

// 모든 업무관리 봇 메시지 머리글: 네임태그 + 업체명 뱃지(항상 부착).
// 텔레그램 <code> 는 회색 알약 배경으로 렌더되어 뱃지처럼 보인다.
function worksHeader(action, brand) {
  return [
    `<b>[day1design/works]</b> ${action}`,
    `🏢 <code>${escapeHtml(brand || "광고주")}</code>`,
  ];
}

// 업무관리 전용 텔레그램 봇으로 알림. 미설정이면 조용히 skip.
// 알림 실패가 업무 저장(응답)을 막지 않도록 ctx.waitUntil 으로 분리.
function notifyWorks(env, ctx, text) {
  const botToken = String(env.WORKS_BOT_TOKEN || "").trim();
  const chatId = String(env.WORKS_CHAT_ID || "").trim();
  if (!botToken || !chatId) return;
  const p = notifyTelegram(env, text, { botToken, chatId });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
}

// YYYY-MM-DD 형식 + 실제 달력 유효성 (2026-13-99 등 차단)
function isYmd(d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const dt = new Date(d + "T00:00:00Z");
  return !isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === d;
}

async function identify(env, services, phone) {
  const p4 = phone4Of(phone);
  if (p4.length !== 4) return null;
  const adminP4 = String(env.WORKS_ADMIN_PHONE4 || "9834");
  if (timingSafeEqual(p4, adminP4)) return { role: "admin", label: "폴라애드" };
  const clients = await services.clients.listAll({
    sort: [{ field: "Order", direction: "asc" }],
  });
  const row = clients.find((c) =>
    timingSafeEqual(p4, String(c.fields.Phone4 || "")),
  );
  return row
    ? { role: "client", label: row.fields.Brand || "광고주", clientId: row.id }
    : null;
}

function workToJson(r) {
  const f = r.fields;
  return {
    id: r.id,
    client_id: f.ClientId || "",
    date: f.Date || "",
    type: f.Type || "",
    title: f.Title || "",
    body: f.Body || "",
    author_label: f.AuthorLabel || "",
    ip: f.IP || "",
    created_at: f.CreatedAt || "",
    completed_at: f.CompletedAt || null,
  };
}

function commentToJson(r) {
  const f = r.fields;
  return {
    role: f.Role || "",
    label: f.Label || "",
    body: f.Body || "",
    ip: f.IP || "",
    created_at: f.CreatedAt || "",
  };
}

export async function handleWorks(
  request,
  env,
  ctx,
  services = createServices(env),
) {
  if (!(await verifyAdmin(request, env))) return jsonError(401, "Unauthorized");

  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const ip = clientIP(request);

  // ── 작성자 식별 ──
  if (path === "/api/whoami") {
    if (method !== "POST") return jsonError(405, "Method Not Allowed");
    let b;
    try {
      b = await request.json();
    } catch {
      return jsonError(400, "Invalid JSON");
    }
    const who = await identify(env, services, b.phone);
    // 미등록 번호 = ok:false 200 (401 금지 — 프론트 전역 로그아웃 리다이렉트 방지)
    if (!who) return json({ ok: false });
    return jsonOk({ role: who.role, label: who.label });
  }

  // ── 광고주 목록 (phone4 비노출) ──
  if (path === "/api/clients") {
    if (method !== "GET") return jsonError(405, "Method Not Allowed");
    const clients = await services.clients.listAll({
      sort: [{ field: "Order", direction: "asc" }],
    });
    return jsonOk({
      items: clients.map((c) => ({ id: c.id, brand: c.fields.Brand || "" })),
    });
  }

  // ── 월별 업무 목록 ──
  if (path === "/api/works" && method === "GET") {
    const client = url.searchParams.get("client") || "";
    const month = url.searchParams.get("month") || "";
    if (!/^\d{4}-\d{2}$/.test(month)) return jsonError(400, "bad month");
    // 그 달만 읽는다(idx_works_client_date). 예전에는 광고주의 전 기간 기록을 읽은 뒤 화면용으로 한 달만 걸렀다.
    const [y, m] = month.split("-").map(Number);
    const nextMonth = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
    const { results } = await env.DB.prepare(
      `SELECT * FROM Works
        WHERE ClientId = ? AND Date >= ? AND Date < ?
        ORDER BY Date ASC, CreatedAt ASC
        LIMIT 1000`,
    )
      .bind(client, `${month}-01`, `${nextMonth}-01`)
      .all();
    const items = (results || []).map((row) => workToJson({ id: row.id, fields: row }));
    return jsonOk({ items });
  }

  // ── 업무 기록 추가 (관리자만) ──
  if (path === "/api/works" && method === "POST") {
    let b;
    try {
      b = await request.json();
    } catch {
      return jsonError(400, "Invalid JSON");
    }
    const who = await identify(env, services, b.phone);
    if (!who || who.role !== "admin")
      return jsonError(
        403,
        "업무 기록은 폴라애드(관리자)만 작성할 수 있습니다",
      );
    const date = String(b.date || "");
    const type = String(b.type || "완료");
    const title = String(b.title || "").trim();
    if (!isYmd(date)) return jsonError(400, "bad date");
    if (!TYPES.includes(type)) return jsonError(400, "bad type");
    if (!title || title.length > 200) return jsonError(400, "bad title");
    let cl;
    try {
      cl = await services.clients.get(String(b.client_id || ""));
    } catch (e) {
      if (e.notFound) return jsonError(400, "bad client");
      throw e;
    }
    const body = String(b.body || "").slice(0, 2000);
    const rec = await services.works.create({
      ClientId: cl.id,
      Date: date,
      Type: type,
      Title: title,
      Body: body,
      AuthorLabel: who.label,
      IP: ip,
      CreatedAt: new Date().toISOString(),
    });
    notifyWorks(
      env,
      ctx,
      [
        ...worksHeader("🆕 업무 등록", cl.fields.Brand),
        `유형: ${escapeHtml(type)} · 일자: ${escapeHtml(date)}`,
        `제목: ${escapeHtml(title)}`,
        ...(body ? [`내용: ${escapeHtml(body.slice(0, 300))}`] : []),
        `작성: ${escapeHtml(who.label)}`,
        "",
        kstNow(),
      ].join("\n"),
    );
    return jsonOk({ id: rec.id });
  }

  // ── 코멘트 ──
  let m = path.match(/^\/api\/works\/([A-Za-z0-9_-]+)\/comments$/);
  if (m && method === "GET") {
    const all = await services.workComments.listAll({
      where: { WorkId: m[1] },
      sort: [{ field: "CreatedAt", direction: "asc" }],
    });
    return jsonOk({ items: all.map(commentToJson) });
  }
  if (m && method === "POST") {
    let b;
    try {
      b = await request.json();
    } catch {
      return jsonError(400, "Invalid JSON");
    }
    const who = await identify(env, services, b.phone);
    if (!who) return jsonError(403, "등록되지 않은 번호입니다");
    const body = String(b.body || "").trim();
    if (!body || body.length > 1000) return jsonError(400, "bad body");
    try {
      await services.works.get(m[1]);
    } catch (e) {
      if (e.notFound) return jsonError(404, "not found");
      throw e;
    }
    await services.workComments.create({
      WorkId: m[1],
      Role: who.role,
      Label: who.label,
      Body: body,
      IP: ip,
      CreatedAt: new Date().toISOString(),
    });
    return jsonOk({});
  }

  // ── 업무 수정/완료처리 (관리자만) ──
  m = path.match(/^\/api\/works\/([A-Za-z0-9_-]+)$/);
  if (m && method === "PATCH") {
    let b;
    try {
      b = await request.json();
    } catch {
      return jsonError(400, "Invalid JSON");
    }
    const who = await identify(env, services, b.phone);
    if (!who || who.role !== "admin")
      return jsonError(403, "업무 변경은 폴라애드(관리자)만 가능합니다");
    let cur;
    try {
      cur = await services.works.get(m[1]);
    } catch (e) {
      if (e.notFound) return jsonError(404, "not found");
      throw e;
    }
    const fields = {};
    if (b.type !== undefined) {
      if (!TYPES.includes(b.type)) return jsonError(400, "bad type");
      fields.Type = b.type;
      // 완료 전환 시 완료시각 기록(기존 없을 때만), 완료 해제 시 비움
      if (b.type === "완료") {
        if (!cur.fields.CompletedAt)
          fields.CompletedAt = new Date().toISOString();
      } else {
        fields.CompletedAt = "";
      }
    }
    if (b.date !== undefined) {
      const d = String(b.date || "");
      if (!isYmd(d)) return jsonError(400, "bad date");
      fields.Date = d;
    }
    if (b.title !== undefined) {
      const t = String(b.title || "").trim();
      if (!t || t.length > 200) return jsonError(400, "bad title");
      fields.Title = t;
    }
    if (b.body !== undefined) {
      fields.Body = String(b.body || "").slice(0, 2000);
    }
    if (!Object.keys(fields).length) return jsonError(400, "no fields");
    await services.works.update(m[1], fields);

    // 변경 요약 (완료 전환은 강조)
    const completed = fields.Type === "완료" && cur.fields.Type !== "완료";
    const changes = [];
    if (fields.Type !== undefined)
      changes.push(`유형 → ${escapeHtml(fields.Type)}`);
    if (fields.Date !== undefined)
      changes.push(`일자 → ${escapeHtml(fields.Date)}`);
    if (fields.Title !== undefined)
      changes.push(`제목 → ${escapeHtml(fields.Title)}`);
    if (fields.Body !== undefined) changes.push(`내용 수정`);
    const brand = await brandOf(services, cur.fields.ClientId);
    notifyWorks(
      env,
      ctx,
      [
        ...worksHeader(completed ? "✅ 업무 완료처리" : "✏️ 업무 수정", brand),
        `대상: ${escapeHtml(cur.fields.Title || "(제목없음)")}`,
        `변경: ${changes.join(" · ")}`,
        "",
        kstNow(),
      ].join("\n"),
    );
    return jsonOk({});
  }

  return jsonError(404, "Not Found");
}
