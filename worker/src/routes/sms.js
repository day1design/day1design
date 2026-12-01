import { jsonOk, jsonError } from "../lib/response.js";
import { verifyAdmin } from "../lib/auth.js";
import { createServices } from "../lib/services.js";
import {
  sendNcpSens,
  buildCustomerSms,
  CUSTOMER_SMS_SUBJECT,
  utf8ByteLength,
  pickSmsType,
} from "../lib/sens.js";
import { edgeCacheGet, edgeCachePut } from "../lib/edge-cache.js";
import { clientIP } from "../lib/security.js";
import { notifyTelegram } from "../lib/telegram.js";

const TEMPLATE_NAME_MAX = 60;
const TEMPLATE_SUBJECT_MAX = 40; // LMS subject 40자 제한
const TEMPLATE_CONTENT_MAX = 2000; // LMS 본문 안전 상한 (NCP 공식 2000byte)
const LOG_LIST_LIMIT = 200;

// ─── 자동 발송 문구(읽기 전용) ───
// 접수확인 문자 3종을 실제 발송 코드(sens.js buildCustomerSms)로 만들어 그대로 보여 준다.
// 관리자 화면에 문구를 따로 두지 않는다(두 벌이 되면 어긋난다). 관리자가 고쳐도 발송 문구는 바뀌지 않는다.
// 최근 발송 기록은 IntakeEvents(접수 1건당 1행, Channel + Steps.lms)에서 센다.
// 홈페이지 자동 문자는 SmsLogs 에 남지 않고, Meta 2종은 SmsLogs 에서 채널이 구분되지 않기 때문이다.
export const AUTO_TEMPLATES = [
  { channel: "homepage", label: "홈페이지 견적문의" },
  { channel: "instagram", label: "인스타그램 상담 양식" },
  { channel: "facebook", label: "페이스북 상담 양식" },
];
export const AUTO_STATS_DAYS = 30;
const AUTO_STATS_TTL = 300; // 발송 기록만 5분 캐시. 문구는 요청마다 빌더로 만든다(배포 즉시 반영)
const AUTO_STATS_CACHE = "sms-auto-stats:v1";

// idx_intakeevents_at 범위(최근 30일)만 읽는다. GROUP BY 없이 한 행으로 모아 임시 정렬이 없다.
export const AUTO_STATS_SQL = `SELECT ${AUTO_TEMPLATES.map(
  ({ channel: c }) =>
    `COALESCE(SUM(CASE WHEN Channel = '${c}' THEN 1 ELSE 0 END), 0) AS ${c}Sent, MAX(CASE WHEN Channel = '${c}' THEN At END) AS ${c}Last`,
).join(", ")}
  FROM IntakeEvents
 WHERE At >= ? AND Steps LIKE '%"lms":"ok"%'`;

function nowIso() {
  return new Date().toISOString();
}

function sanitize(value, max) {
  return String(value ?? "")
    .replace(/\r/g, "")
    .slice(0, max)
    .trim();
}

function normalizePhone(p) {
  return String(p || "").replace(/\D/g, "");
}

function validateTemplatePayload(body) {
  const errors = [];
  const name = sanitize(body?.Name, TEMPLATE_NAME_MAX);
  const subject = sanitize(body?.Subject, TEMPLATE_SUBJECT_MAX);
  const content = sanitize(body?.Content, TEMPLATE_CONTENT_MAX);
  if (!name) errors.push("Name");
  if (!subject) errors.push("Subject");
  if (!content) errors.push("Content");
  return { errors, fields: { Name: name, Subject: subject, Content: content } };
}

export async function handleSms(
  request,
  env,
  ctx,
  services = createServices(env),
) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/sms/, "") || "/";

  if (!(await verifyAdmin(request, env))) {
    return jsonError(401, "Unauthorized");
  }

  // ─── 템플릿 ───
  if (path === "/templates") {
    if (request.method === "GET") return listTemplates(env, services);
    if (request.method === "POST") return createTemplate(request, services);
    return jsonError(405, "Method Not Allowed");
  }
  const tplMatch = path.match(/^\/templates\/([a-zA-Z0-9_-]+)$/);
  if (tplMatch) {
    const id = tplMatch[1];
    if (request.method === "PATCH")
      return updateTemplate(request, services, id);
    if (request.method === "DELETE") return deleteTemplate(services, id);
    return jsonError(405, "Method Not Allowed");
  }

  // ─── 자동 발송 문구(접수확인 3종, 읽기 전용) ───
  if (path === "/auto-templates") {
    if (request.method !== "GET") return jsonError(405, "Method Not Allowed");
    return listAutoTemplates(env, ctx);
  }

  // ─── 발송 이력 ───
  if (path === "/logs") {
    if (request.method !== "GET") return jsonError(405, "Method Not Allowed");
    return listLogs(env, services, url);
  }

  // ─── 발송 ───
  if (path === "/send") {
    if (request.method !== "POST") return jsonError(405, "Method Not Allowed");
    return sendMessage(request, env, ctx, services);
  }

  return jsonError(404, "Not Found");
}

// ─── 템플릿 CRUD ──────────────────────────────────────────────────

async function listTemplates(env, services) {
  const records = await services.messageTemplates.listAll({
    sort: [{ field: "UpdatedAt", direction: "desc" }],
  });
  return jsonOk({
    records: records.map((r) => ({ id: r.id, ...r.fields })),
  });
}

async function createTemplate(request, services) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Invalid JSON");
  }
  const { errors, fields } = validateTemplatePayload(body);
  if (errors.length) return jsonError(400, "Validation failed", { errors });
  const now = nowIso();
  const record = await services.messageTemplates.create({
    ...fields,
    CreatedAt: now,
    UpdatedAt: now,
  });
  return jsonOk({ id: record.id, ...record.fields });
}

async function updateTemplate(request, services, id) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Invalid JSON");
  }
  const { errors, fields } = validateTemplatePayload(body);
  if (errors.length) return jsonError(400, "Validation failed", { errors });
  let record;
  try {
    record = await services.messageTemplates.update(id, {
      ...fields,
      UpdatedAt: nowIso(),
    });
  } catch (e) {
    if (e.notFound) return jsonError(404, "Template not found");
    throw e;
  }
  return jsonOk({ id: record.id, ...record.fields });
}

async function deleteTemplate(services, id) {
  try {
    await services.messageTemplates.delete(id);
  } catch (e) {
    if (e.notFound) return jsonError(404, "Template not found");
    throw e;
  }
  return jsonOk({ deleted: true, id });
}

// ─── 자동 발송 문구 ───────────────────────────────────────────────

export async function loadAutoStats(env, ctx, now = Date.now()) {
  const cached = await edgeCacheGet(AUTO_STATS_CACHE);
  if (cached) return cached;
  try {
    const since = new Date(now - AUTO_STATS_DAYS * 86400000).toISOString();
    const row = await env.DB.prepare(AUTO_STATS_SQL).bind(since).first();
    const stats = Object.fromEntries(
      AUTO_TEMPLATES.map(({ channel: c }) => [
        c,
        {
          sent: Number(row?.[`${c}Sent`]) || 0,
          lastSentAt: row?.[`${c}Last`] || null,
        },
      ]),
    );
    await edgeCachePut(AUTO_STATS_CACHE, stats, AUTO_STATS_TTL, ctx);
    return stats;
  } catch {
    return null; // 기록 조회가 실패해도 문구는 보여 준다
  }
}

async function listAutoTemplates(env, ctx) {
  const stats = await loadAutoStats(env, ctx);
  return jsonOk({
    days: AUTO_STATS_DAYS,
    records: AUTO_TEMPLATES.map(({ channel, label }) => {
      const content = buildCustomerSms(channel);
      return {
        channel,
        label,
        Subject: CUSTOMER_SMS_SUBJECT,
        Content: content,
        bytes: utf8ByteLength(content),
        smsType: pickSmsType(content),
        recent: stats?.[channel] || null,
      };
    }),
  });
}

// ─── 발송 이력 ───────────────────────────────────────────────────

async function listLogs(env, services, url) {
  const estimateId = url.searchParams.get("estimateId");
  const where = estimateId ? { EstimateId: estimateId } : undefined;
  // 전부 읽고 자르던 것을 최근 200건만 읽게 한다(idx_sms_logs_sent_at · idx_sms_logs_estimate).
  const { records = [] } = await services.smsLogs.list({
    where,
    sort: [{ field: "SentAt", direction: "desc" }],
    limit: LOG_LIST_LIMIT,
  });
  return jsonOk({
    records: records.map((r) => ({
      id: r.id,
      ...r.fields,
    })),
  });
}

// ─── 발송 ───────────────────────────────────────────────────────

async function sendMessage(request, env, ctx, services) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Invalid JSON");
  }

  const toPhone = normalizePhone(body?.to);
  const subject = sanitize(body?.subject, TEMPLATE_SUBJECT_MAX);
  const content = sanitize(body?.content, TEMPLATE_CONTENT_MAX);
  const estimateId = sanitize(body?.estimateId, 32);
  const templateId = sanitize(body?.templateId, 32);

  const errors = [];
  if (!/^010\d{7,8}$/.test(toPhone)) errors.push("to");
  if (!subject) errors.push("subject");
  if (!content) errors.push("content");
  if (errors.length) return jsonError(400, "Validation failed", { errors });

  // 항상 LMS 강제 (요구사항: 장문문자)
  const result = await sendNcpSens(env, {
    to: toPhone,
    subject,
    content,
    type: "LMS",
  });

  const sentAt = nowIso();
  const ip = clientIP(request);
  let status;
  let detail;
  if (result.ok) {
    status = "sent";
    detail = `status=${result.status || ""}`;
  } else if (result.skipped) {
    status = "skipped";
    detail = `reason=${result.reason || ""}`;
  } else {
    status = "failed";
    detail = `status=${result.status || ""} body=${(result.body || "").slice(0, 160)}`;
  }

  const log = await services.smsLogs.create({
    EstimateId: estimateId,
    TemplateId: templateId,
    ToPhone: toPhone,
    Subject: subject,
    Content: content,
    SmsType: "LMS",
    Status: status,
    Detail: detail.slice(0, 480),
    SentAt: sentAt,
    SentBy: ip,
  });

  // 영속 백업: D1 row 와 동일한 본문을 R2 에도 개별 객체로 저장.
  // D1 정리/한도 초과 시에도 발송 이력은 R2 에 영구 보존.
  if (env.IMAGES) {
    const d = new Date(sentAt);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(d.getUTCDate()).padStart(2, "0");
    const r2Key = `sms-logs/${yyyy}/${mm}/${dd}/${log.id}.json`;
    const archive = {
      id: log.id,
      estimateId,
      templateId,
      to: toPhone,
      subject,
      content,
      smsType: "LMS",
      status,
      detail,
      sentAt,
      sentBy: ip,
    };
    ctx.waitUntil(
      env.IMAGES.put(r2Key, JSON.stringify(archive, null, 2), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      }).catch(() => {}),
    );
  }

  if (status === "failed") {
    ctx.waitUntil(
      notifyTelegram(
        env,
        `[day1design/sms] 발송 실패\nto: ${toPhone}\n${detail.slice(0, 200)}`,
      ),
    );
  }

  return jsonOk({
    sent: status === "sent",
    status,
    detail,
    logId: log.id,
  });
}
