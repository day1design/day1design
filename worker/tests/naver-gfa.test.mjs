// 네이버 GFA 일별 통계 저장 창구 가드 (2026-11-30)
// 1) 시크릿이 없거나 틀리면 아무것도 쓰지 않는다(500/403). 형식이 틀린 행이 하나라도 있으면 통째로 거절한다.
// 2) 같은 값을 다시 보내면 쓰지 않고, 바뀐 값만 갱신한다(맥1 은 매 회차 최근 35일을 다시 보낸다).
// 3) 맥1 이 실패를 보고하면 기록하고 인프라봇에 알린다.
// 4) 마지막 성공이 30시간을 넘으면 하루 한 번만 알린다. 한 번도 성공한 적 없으면 알리지 않는다.
// 5) 접근 가드: Origin 없는 서버-서버 요청이 핸들러까지 닿는다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";

import { classifyAccess } from "../src/lib/access.js";
import { checkNaverGfaStale, handleNaverGfaIngest } from "../src/routes/naver-gfa.js";

const MIGRATION = readFileSync(new URL("../migrations/0102_naver_gfa_stats.sql", import.meta.url), "utf8");
const SECRET = "test-secret-0123456789";

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION);
  return {
    sqlite,
    prepare(sql) {
      let args = [];
      const q = {
        bind(...v) {
          args = v;
          return q;
        },
        async first() {
          return sqlite.prepare(sql).get(...args) || null;
        },
        async all() {
          return { success: true, results: sqlite.prepare(sql).all(...args) };
        },
        async run() {
          return sqlite.prepare(sql).run(...args);
        },
      };
      return q;
    },
    async batch(statements) {
      return Promise.all(statements.map((s) => s.run()));
    },
  };
}

const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
};
afterEach(() => {
  sent.length = 0;
});
process.on("exit", () => {
  globalThis.fetch = realFetch;
});

const env = (db, extra = {}) => ({ DB: db, NAVER_GFA_INGEST_SECRET: SECRET, INFRA_BOT_TOKEN: "bot", INFRA_CHAT_ID: "-100", ...extra });
const req = (body, headers = {}) =>
  new Request("https://api.day1design.co.kr/api/naver-gfa/ingest", {
    method: "POST",
    headers: { "content-type": "application/json", "x-naver-gfa-secret": SECRET, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const ENTITIES = [
  { level: "campaign", id: "1712747", campaignId: "1712747", adSetId: "", name: "261126_네이버_웹사이트전환", status: "ON", objective: "CONVERSION", dailyBudget: 0, detail: { activated: true } },
  { level: "adset", id: "4791336", campaignId: "1712747", adSetId: "4791336", name: "261126_네이버_웹사이트전환", status: "LEARNING", objective: "CONVERSION", dailyBudget: 50000, detail: {} },
  { level: "creative", id: "40707859", campaignId: "1712747", adSetId: "4791336", name: "B1", status: "ACCEPT", detail: { creativeType: "IMAGE_BANNER" } },
];
const DAILY = [
  { date: "2026-11-27", level: "campaign", id: "1712747", campaignId: "1712747", adSetId: "", impressions: 10813, clicks: 50, cost: 49491, results: 0, conv: { conversion: { convCurrency: "KRW" } } },
  { date: "2026-11-27", level: "creative", id: "40707859", campaignId: "1712747", adSetId: "4791336", impressions: 7263, clicks: 31, cost: 28477, results: 0, conv: {} },
];
const OK = { status: "ok", job: "gfa-collect", range: { from: "2026-10-26", to: "2026-11-29" }, entities: ENTITIES, daily: DAILY };

test("[가드] 시크릿이 없거나 틀리면 쓰지 않는다", async () => {
  const db = fixture();
  assert.equal((await handleNaverGfaIngest(req(OK), env(db, { NAVER_GFA_INGEST_SECRET: "" }))).status, 500);
  assert.equal((await handleNaverGfaIngest(req(OK, { "x-naver-gfa-secret": "wrong-secret-xxxxxxxx" }), env(db))).status, 403);
  assert.equal((await handleNaverGfaIngest(req(OK, { "content-type": "text/plain" }), env(db))).status, 415);
  assert.equal((await handleNaverGfaIngest(req("{bad json"), env(db))).status, 400);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM NaverGfaDaily").get().n, 0);
});

test("[가드] 형식이 틀린 행이 하나라도 있으면 통째로 거절한다", async () => {
  const db = fixture();
  const bad = { ...OK, daily: [...DAILY, { ...DAILY[0], date: "2026.11.27." }] };
  assert.equal((await handleNaverGfaIngest(req(bad), env(db))).status, 400);
  const badLevel = { ...OK, entities: [...ENTITIES, { ...ENTITIES[0], level: "ad" }] };
  assert.equal((await handleNaverGfaIngest(req(badLevel), env(db))).status, 400);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM NaverGfaEntities").get().n, 0);
});

test("[가드] 같은 값은 다시 쓰지 않고 바뀐 값만 갱신한다", async () => {
  const db = fixture();
  const res = await handleNaverGfaIngest(req(OK), env(db));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, entities: 3, daily: 2 });
  const row = () => db.sqlite.prepare("SELECT Cost, Clicks, FetchedAt FROM NaverGfaDaily WHERE Level='campaign' AND Date='2026-11-27'").get();
  const first = row();
  assert.equal(first.Cost, 49491);

  await new Promise((r) => setTimeout(r, 5));
  await handleNaverGfaIngest(req(OK), env(db));
  assert.equal(row().FetchedAt, first.FetchedAt, "값이 같으면 FetchedAt 도 그대로");

  await new Promise((r) => setTimeout(r, 5));
  const changed = { ...OK, daily: [{ ...DAILY[0], clicks: 51, cost: 49999 }, DAILY[1]] };
  await handleNaverGfaIngest(req(changed), env(db));
  assert.equal(row().Cost, 49999);
  assert.notEqual(row().FetchedAt, first.FetchedAt);

  const state = Object.fromEntries(db.sqlite.prepare("SELECT Key, Value FROM NaverGfaSyncState").all().map((r) => [r.Key, r.Value]));
  assert.ok(state.lastSuccessAt);
  assert.equal(state.lastRange, "2026-10-26~2026-11-29");
});

test("[가드] 맥1 실패 보고는 기록하고 인프라봇에 알린다", async () => {
  const db = fixture();
  const res = await handleNaverGfaIngest(req({ status: "error", job: "gfa-collect", phase: "session", message: "광고계정 화면에 들어가지 못했습니다" }), env(db));
  assert.equal(res.status, 200);
  const tg = sent.filter((s) => s.url.includes("api.telegram.org/botbot/"));
  assert.equal(tg.length, 1);
  assert.match(tg[0].body.text, /^\[day1design\/naver-gfa\]/);
  assert.equal(tg[0].body.chat_id, "-100");
  assert.match(db.sqlite.prepare("SELECT Value FROM NaverGfaSyncState WHERE Key='lastError'").get().Value, /session/);
});

test("[가드] 30시간 넘게 성공이 없으면 하루 한 번만 알린다", async () => {
  const db = fixture();
  const now = Date.parse("2026-12-02T03:00:00Z");
  assert.deepEqual(await checkNaverGfaStale(env(db), now), { skipped: "never" });
  db.sqlite.prepare("INSERT INTO NaverGfaSyncState (Key, Value, UpdatedAt) VALUES ('lastSuccessAt', ?, '')").run(new Date(now - 20 * 3600e3).toISOString());
  assert.equal((await checkNaverGfaStale(env(db), now)).ok, true);
  assert.equal(sent.length, 0);

  db.sqlite.prepare("UPDATE NaverGfaSyncState SET Value = ? WHERE Key = 'lastSuccessAt'").run(new Date(now - 31 * 3600e3).toISOString());
  assert.equal((await checkNaverGfaStale(env(db), now)).alerted, true);
  assert.equal((await checkNaverGfaStale(env(db), now + 3600e3)).skipped, "alerted");
  assert.equal(sent.filter((s) => s.url.includes("api.telegram.org")).length, 1);
});

test("[가드] Origin 없는 서버-서버 요청이 접근 가드를 통과한다", () => {
  const r = new Request("https://api.day1design.co.kr/api/naver-gfa/ingest", { method: "POST" });
  assert.equal(classifyAccess(r).role, "integration");
  const other = new Request("https://api.day1design.co.kr/api/naver-gfa/other", { method: "POST" });
  assert.notEqual(classifyAccess(other).role, "integration");
});
