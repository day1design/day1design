// 문자발송 「자동 발송 문구」 가드 (2026-12-01)
// 1) 관리자 경로로 분류되고, Origin 없음·홈페이지 출처는 403, 토큰 없음·잘못된 토큰은 401, GET 외에는 405.
// 2) 접수확인 3종(홈페이지·인스타그램·페이스북)을 실제 발송 빌더(buildCustomerSms)가 만든 문구 그대로 돌려준다.
// 3) 최근 30일 발송 기록은 IntakeEvents 의 lms=ok 만 채널별로 세고, 기간 밖·건너뜀·실패·다른 채널은 뺀다.
// 4) 발송 기록은 5분 캐시에서 꺼내 같은 화면 재진입 때 DB 를 다시 읽지 않는다. 조회가 실패해도 문구는 나온다.
// 5) 실제 마이그레이션 스키마에서 기록 조회가 idx_intakeevents_at 범위만 읽고 전체 스캔·임시 정렬이 없다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";

import worker from "../src/index.js";
import { classifyAccess } from "../src/lib/access.js";
import { sign as signJwt } from "../src/lib/jwt.js";
import { buildCustomerSms, CUSTOMER_SMS_SUBJECT } from "../src/lib/sens.js";
import { AUTO_STATS_DAYS, AUTO_STATS_SQL } from "../src/routes/sms.js";

const mig = (name) =>
  readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(mig("0027_health_intake.sql"));
  let reads = 0;
  const stmt = (sql, args = []) => ({
    bind: (...values) => stmt(sql, values),
    async first() {
      reads++;
      return sqlite.prepare(sql).get(...args) || null;
    },
    async all() {
      reads++;
      return { success: true, results: sqlite.prepare(sql).all(...args) };
    },
    async run() {
      return sqlite.prepare(sql).run(...args);
    },
  });
  return {
    sqlite,
    prepare: (sql) => stmt(sql),
    get reads() {
      return reads;
    },
  };
}

const DAY = 86400000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const steps = (lms) => JSON.stringify({ d1: "ok", lms, telegram: "ok" });

function seed(sqlite) {
  const p = sqlite.prepare(
    "INSERT INTO IntakeEvents (id, At, Channel, Source, Steps) VALUES (?,?,?,?,?)",
  );
  const rows = [
    ["h1", ago(2 * DAY), "homepage", "homepage", steps("ok")],
    ["h2", ago(1 * 3600000), "homepage", "homepage", steps("ok")], // 가장 최근 홈페이지 발송
    ["h3", ago(3 * DAY), "homepage", "homepage", steps("skip")], // 건너뜀
    ["h4", ago(31 * DAY), "homepage", "homepage", steps("ok")], // 30일 밖
    ["i1", ago(5 * DAY), "instagram", "meta", steps("ok")],
    ["f1", ago(1 * DAY), "facebook", "meta", steps("fail")], // 실패
    ["x1", ago(1 * DAY), "exit_guard", "homepage", JSON.stringify({ d1: "ok", stage: "작성중" })],
  ];
  for (const r of rows) p.run(...r);
  return rows;
}

// ── 접근 가드 + 캐시: worker.fetch 를 그대로 거친다 ──
const JWT_SECRET = "jwt-secret";
const ADMIN = "https://admin.day1design.co.kr";
const baseEnv = {
  ALLOWED_ORIGINS:
    "https://day1design.co.kr,https://www.day1design.co.kr,https://admin.day1design.co.kr",
  MAIN_ORIGINS: "https://day1design.co.kr,https://www.day1design.co.kr",
  ADMIN_ORIGINS: ADMIN,
  JWT_SECRET,
};
let previousCaches;
let store;
beforeEach(() => {
  previousCaches = globalThis.caches;
  store = new Map();
  globalThis.caches = {
    default: {
      async match(req) {
        const hit = store.get(req.url);
        return hit ? new Response(hit) : undefined;
      },
      async put(req, res) {
        store.set(req.url, await res.text());
      },
      async delete(req) {
        return store.delete(req.url);
      },
    },
  };
});
afterEach(() => {
  globalThis.caches = previousCaches;
});
const ctx = () => ({ waitUntil() {} });
const PATH = "/api/sms/auto-templates";
const call = ({ origin, token, method = "GET", env }) => {
  const headers = {};
  if (origin) headers.origin = origin;
  if (token) headers.authorization = `Bearer ${token}`;
  return worker.fetch(
    new Request(`https://api.day1design.co.kr${PATH}`, { method, headers }),
    env,
    ctx(),
  );
};

test("접근: 관리자 경로로 분류되고, 인증·출처가 맞아야 열린다", async () => {
  assert.equal(classifyAccess(new Request(`https://api.day1design.co.kr${PATH}`)).role, "admin");

  const db = fixture();
  seed(db.sqlite);
  const env = { ...baseEnv, DB: db };
  try {
    assert.equal((await call({ env })).status, 403, "Origin 없음");
    const main = await call({ env, origin: "https://day1design.co.kr" });
    assert.equal(main.status, 403);
    assert.equal((await main.json()).code, "admin_origin_required");
    const anon = await call({ env, origin: ADMIN });
    assert.equal(anon.status, 401, "토큰 없음");
    assert.equal((await anon.json()).ok, false);
    assert.equal((await call({ env, origin: ADMIN, token: "bad.token.value" })).status, 401);
    const token = await signJwt({ sub: "admin" }, JWT_SECRET, 3600);
    assert.equal((await call({ env, origin: ADMIN, token, method: "POST" })).status, 405);
    assert.equal(db.reads, 0, "거절된 요청은 DB 를 읽지 않는다");
  } finally {
    db.sqlite.close();
  }
});

test("문구: 접수확인 3종을 발송 빌더 문구 그대로, 발송 기록과 함께 돌려준다. 기록은 캐시에서 다시 꺼낸다", async () => {
  const db = fixture();
  const rows = seed(db.sqlite);
  const env = { ...baseEnv, DB: db };
  try {
    const token = await signJwt({ sub: "admin" }, JWT_SECRET, 3600);
    const res = await call({ env, origin: ADMIN, token });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.days, AUTO_STATS_DAYS);
    assert.deepEqual(
      body.records.map((r) => r.channel),
      ["homepage", "instagram", "facebook"],
    );
    for (const r of body.records) {
      assert.equal(r.Subject, CUSTOMER_SMS_SUBJECT);
      assert.equal(r.Content, buildCustomerSms(r.channel), `${r.channel} 문구가 발송 문구와 같다`);
      assert.equal(r.bytes, new TextEncoder().encode(r.Content).length);
      assert.equal(r.smsType, "LMS");
      assert.ok(r.label);
    }
    const by = Object.fromEntries(body.records.map((r) => [r.channel, r.recent]));
    // 홈페이지: h1·h2 (h3 건너뜀, h4 30일 밖)
    assert.deepEqual(by.homepage, { sent: 2, lastSentAt: rows[1][1] });
    assert.deepEqual(by.instagram, { sent: 1, lastSentAt: rows[4][1] });
    // 페이스북: 실패만 있어 0건
    assert.deepEqual(by.facebook, { sent: 0, lastSentAt: null });
    assert.equal(db.reads, 1);

    const again = await call({ env, origin: ADMIN, token });
    assert.deepEqual(await again.json(), body);
    assert.equal(db.reads, 1, "같은 화면 재진입은 캐시에서 꺼낸다");
  } finally {
    db.sqlite.close();
  }
});

test("조회 실패: 발송 기록이 없어도 문구 3종은 그대로 나온다", async () => {
  const env = {
    ...baseEnv,
    DB: {
      prepare() {
        throw new Error("D1 down");
      },
    },
  };
  const token = await signJwt({ sub: "admin" }, JWT_SECRET, 3600);
  const res = await call({ env, origin: ADMIN, token });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.records.length, 3);
  assert.ok(body.records.every((r) => r.recent === null && r.Content));
  assert.equal(store.size, 0, "실패한 조회 결과는 캐시에 넣지 않는다");
});

test("인덱스: 기록 조회는 idx_intakeevents_at 범위만 읽는다", () => {
  const db = fixture();
  try {
    const plan = db.sqlite
      .prepare(`EXPLAIN QUERY PLAN ${AUTO_STATS_SQL}`)
      .all(ago(30 * DAY))
      .map((r) => r.detail);
    assert.ok(plan.some((d) => /SEARCH IntakeEvents USING INDEX idx_intakeevents_at \(At>\?\)/.test(d)), plan.join(" | "));
    assert.ok(!plan.some((d) => /^SCAN |TEMP B-TREE/.test(d)), plan.join(" | "));
  } finally {
    db.sqlite.close();
  }
});

test("발송 이력은 최근 200건만 읽는다(전체를 읽고 자르지 않는다)", async () => {
  const { handleSms } = await import("../src/routes/sms.js");
  const calls = [];
  const services = {
    smsLogs: {
      async list(opts) {
        calls.push(opts);
        return { records: [{ id: "s1", fields: { SentAt: "2026-12-01T00:00:00.000Z" } }] };
      },
      async listAll() {
        throw new Error("listAll 은 쓰지 않는다");
      },
    },
  };
  const token = await signJwt({ sub: "admin" }, JWT_SECRET, 3600);
  const res = await handleSms(
    new Request("https://api.day1design.co.kr/api/sms/logs?estimateId=rec1", {
      headers: { authorization: `Bearer ${token}` },
    }),
    baseEnv,
    ctx(),
    services,
  );
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].limit, 200);
  assert.deepEqual(calls[0].where, { EstimateId: "rec1" });
  assert.deepEqual((await res.json()).records[0].id, "s1");
});
