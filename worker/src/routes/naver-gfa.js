// 네이버 GFA(성과형 디스플레이) 일별 성과 저장 창구 (2026-11-30)
//
// 수집은 데이원 맥1(~/day1-naver/gfa-collect.mjs, 데이원 에이전트 운영)이 하고, 워커는 받아서 D1 에 쌓기만 한다.
// GFA API 는 네이버 공식 파트너사 전용이라 워커가 직접 부를 수 없다.
//
//   POST /api/naver-gfa/ingest   헤더 x-naver-gfa-secret = NAVER_GFA_INGEST_SECRET
//     { status:"ok", job, range{from,to}, entities[], daily[] }  → 값이 바뀐 행만 쓴다
//     { status:"error", job, phase, message }                   → 기록 + 인프라봇 알림
//
// 매시간 cron 의 checkNaverGfaStale 이 마지막 성공이 30시간을 넘으면 하루 한 번 알린다(맥1 꺼짐·세션 끊김 대비).
import { timingSafeEqual } from "../lib/auth.js";
import { json, jsonError } from "../lib/response.js";
import { notifyInfra } from "../lib/telegram.js";

const MAX_BODY_CHARS = 2_000_000;
// 한 요청이 보내는 D1 batch 수를 무료 플랜 subrequest 한도(50) 안에 묶는다.
// (500 + 3,500 + 상태 3) ÷ 100 = 최대 41회. 수집기는 35일 × 엔티티 수십 개(수백 행)를 보낸다.
// 예전 상한(2천 + 2만 ÷ 50 = 440회)이면 한도에 걸려 중간까지만 저장될 수 있었다.
const MAX_ENTITIES = 500;
const MAX_DAILY = 3_500;
const BATCH_SIZE = 100;
const LEVELS = new Set(["campaign", "adset", "creative"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^\d{1,20}$/;
const OPT_ID_RE = /^\d{0,20}$/;
export const STALE_HOURS = 30;

const text = (v, max = 200) =>
  String(v ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, max);
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};
const jsonText = (v, max = 4000) => {
  const s = JSON.stringify(v && typeof v === "object" ? v : {});
  return s.length > max ? "{}" : s;
};

// 형식이 틀린 행이 하나라도 있으면 통째로 거절한다(일부만 저장하면 하루 합계가 어긋난다).
export function validatePayload(body) {
  const entities = Array.isArray(body?.entities) ? body.entities : null;
  const daily = Array.isArray(body?.daily) ? body.daily : null;
  if (!entities || !daily) return { error: "entities·daily 배열이 필요합니다" };
  if (entities.length > MAX_ENTITIES || daily.length > MAX_DAILY)
    return { error: "행이 너무 많습니다" };
  const outE = [];
  for (const e of entities) {
    if (!LEVELS.has(e?.level) || !ID_RE.test(String(e?.id ?? "")))
      return { error: "entity level·id 형식 오류" };
    if (
      !OPT_ID_RE.test(String(e.campaignId ?? "")) ||
      !OPT_ID_RE.test(String(e.adSetId ?? ""))
    )
      return { error: "entity 상위 id 형식 오류" };
    outE.push({
      level: e.level,
      id: String(e.id),
      campaignId: String(e.campaignId ?? ""),
      adSetId: String(e.adSetId ?? ""),
      name: text(e.name),
      status: text(e.status, 40),
      objective: text(e.objective, 40),
      dailyBudget: num(e.dailyBudget),
      detail: jsonText(e.detail),
    });
  }
  const outD = [];
  for (const d of daily) {
    if (
      !DATE_RE.test(String(d?.date ?? "")) ||
      !LEVELS.has(d?.level) ||
      !ID_RE.test(String(d?.id ?? ""))
    ) {
      return { error: "daily date·level·id 형식 오류" };
    }
    if (
      !OPT_ID_RE.test(String(d.campaignId ?? "")) ||
      !OPT_ID_RE.test(String(d.adSetId ?? ""))
    )
      return { error: "daily 상위 id 형식 오류" };
    outD.push({
      date: d.date,
      level: d.level,
      id: String(d.id),
      campaignId: String(d.campaignId ?? ""),
      adSetId: String(d.adSetId ?? ""),
      impressions: Math.round(num(d.impressions)),
      clicks: Math.round(num(d.clicks)),
      cost: num(d.cost),
      results: num(d.results),
      conv: jsonText(d.conv),
    });
  }
  return { entities: outE, daily: outD };
}

export function entityStatements(db, entities, at) {
  return entities.map((e) =>
    db
      .prepare(
        `INSERT INTO NaverGfaEntities (Level, EntityId, CampaignId, AdSetId, Name, Status, Objective, DailyBudget, Detail, UpdatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(Level, EntityId) DO UPDATE SET
           CampaignId = excluded.CampaignId, AdSetId = excluded.AdSetId, Name = excluded.Name,
           Status = excluded.Status, Objective = excluded.Objective, DailyBudget = excluded.DailyBudget,
           Detail = excluded.Detail, UpdatedAt = excluded.UpdatedAt
         WHERE NaverGfaEntities.Name IS NOT excluded.Name
            OR NaverGfaEntities.Status IS NOT excluded.Status
            OR NaverGfaEntities.Objective IS NOT excluded.Objective
            OR NaverGfaEntities.DailyBudget IS NOT excluded.DailyBudget
            OR NaverGfaEntities.Detail IS NOT excluded.Detail
            OR NaverGfaEntities.CampaignId IS NOT excluded.CampaignId
            OR NaverGfaEntities.AdSetId IS NOT excluded.AdSetId`,
      )
      .bind(
        e.level,
        e.id,
        e.campaignId,
        e.adSetId,
        e.name,
        e.status,
        e.objective,
        e.dailyBudget,
        e.detail,
        at,
      ),
  );
}

export function dailyStatements(db, daily, at) {
  return daily.map((d) =>
    db
      .prepare(
        `INSERT INTO NaverGfaDaily
           (Date, Level, EntityId, CampaignId, AdSetId, Impressions, Clicks, Cost, Results, ConvRaw, FetchedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(Date, Level, EntityId) DO UPDATE SET
           CampaignId = excluded.CampaignId, AdSetId = excluded.AdSetId,
           Impressions = excluded.Impressions, Clicks = excluded.Clicks, Cost = excluded.Cost,
           Results = excluded.Results, ConvRaw = excluded.ConvRaw, FetchedAt = excluded.FetchedAt
         WHERE NaverGfaDaily.Impressions IS NOT excluded.Impressions
            OR NaverGfaDaily.Clicks IS NOT excluded.Clicks
            OR NaverGfaDaily.Cost IS NOT excluded.Cost
            OR NaverGfaDaily.Results IS NOT excluded.Results
            OR NaverGfaDaily.ConvRaw IS NOT excluded.ConvRaw`,
      )
      .bind(
        d.date,
        d.level,
        d.id,
        d.campaignId,
        d.adSetId,
        d.impressions,
        d.clicks,
        d.cost,
        d.results,
        d.conv,
        at,
      ),
  );
}

function stateStatements(db, pairs, at) {
  return Object.entries(pairs).map(([key, value]) =>
    db
      .prepare(
        `INSERT INTO NaverGfaSyncState (Key, Value, UpdatedAt) VALUES (?, ?, ?)
         ON CONFLICT(Key) DO UPDATE SET Value = excluded.Value, UpdatedAt = excluded.UpdatedAt`,
      )
      .bind(key, String(value), at),
  );
}

async function runBatches(db, statements) {
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    await db.batch(statements.slice(i, i + BATCH_SIZE));
  }
}

export async function handleNaverGfaIngest(request, env) {
  if (request.method !== "POST") return jsonError(405, "Method Not Allowed");
  if (!env.NAVER_GFA_INGEST_SECRET)
    return jsonError(500, "Server misconfigured");
  const provided = request.headers.get("x-naver-gfa-secret") || "";
  if (!timingSafeEqual(provided, env.NAVER_GFA_INGEST_SECRET))
    return jsonError(403, "Forbidden");
  if (
    !(request.headers.get("content-type") || "").includes("application/json")
  ) {
    return jsonError(415, "Invalid Content-Type");
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY_CHARS) return jsonError(413, "Payload too large");
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return jsonError(400, "Invalid JSON");
  }

  const at = new Date().toISOString();
  const job = text(body?.job, 40) || "unknown";

  if (body?.status === "error") {
    const phase = text(body.phase, 40) || "unknown";
    const message = text(body.message, 300);
    await runBatches(
      env.DB,
      stateStatements(
        env.DB,
        { lastErrorAt: at, lastError: `${job}/${phase}: ${message}` },
        at,
      ),
    );
    await notifyInfra(
      env,
      `[day1design/naver-gfa] 데이원 맥1 ${job} 실패 (${phase})\n${message.slice(0, 200)}\n재로그인은 하지 않습니다. 세션이면 사람이 확인해야 합니다.`,
    );
    return json({ ok: true, recorded: "error" });
  }
  if (body?.status !== "ok")
    return jsonError(400, "status 는 ok 또는 error 입니다");

  const v = validatePayload(body);
  if (v.error) return jsonError(400, v.error);
  const range =
    DATE_RE.test(body?.range?.from || "") && DATE_RE.test(body?.range?.to || "")
      ? `${body.range.from}~${body.range.to}`
      : "";
  await runBatches(env.DB, [
    ...entityStatements(env.DB, v.entities, at),
    ...dailyStatements(env.DB, v.daily, at),
    ...stateStatements(
      env.DB,
      {
        lastSuccessAt: at,
        lastRange: range,
        lastCounts: `entities ${v.entities.length} · daily ${v.daily.length}`,
      },
      at,
    ),
  ]);
  return json({ ok: true, entities: v.entities.length, daily: v.daily.length });
}

// 매시간 cron: 마지막 성공이 STALE_HOURS 를 넘으면 하루 한 번 인프라봇에 알린다.
// 한 번도 성공한 적이 없으면(수집기 설치 전) 알리지 않는다.
export async function checkNaverGfaStale(env, now = Date.now()) {
  const { results = [] } = await env.DB.prepare(
    "SELECT Key, Value FROM NaverGfaSyncState WHERE Key IN ('lastSuccessAt', 'lastStaleAlertAt') LIMIT 2",
  ).all();
  const state = Object.fromEntries(results.map((r) => [r.Key, r.Value]));
  const last = Date.parse(state.lastSuccessAt || "");
  if (!Number.isFinite(last)) return { skipped: "never" };
  const hours = (now - last) / 3600e3;
  if (hours < STALE_HOURS) return { ok: true, hours };
  const alerted = Date.parse(state.lastStaleAlertAt || "");
  if (Number.isFinite(alerted) && now - alerted < 24 * 3600e3)
    return { skipped: "alerted", hours };
  await notifyInfra(
    env,
    `[day1design/naver-gfa] GFA 통계가 ${Math.floor(hours)}시간째 들어오지 않습니다.\n데이원 맥1 예약 작업 kr.day1design.mac1.naver-gfa 와 세션(~/day1-naver/session.mjs check naver-day1design_co)을 확인하세요.`,
  );
  const at = new Date(now).toISOString();
  await runBatches(
    env.DB,
    stateStatements(env.DB, { lastStaleAlertAt: at }, at),
  );
  return { alerted: true, hours };
}
