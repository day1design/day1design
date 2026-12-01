// ╔══════════════════════════════════════════════════════════════════════╗
// ║  이탈 방지 팝업 성과 기록 회귀 가드                                     ║
// ║                                                                       ║
// ║  기록은 홈페이지에서 누구나 남길 수 있어야 하고(공개 POST), 집계 조회는  ║
// ║  관리자만 볼 수 있어야 한다. 봇 트래픽은 태깅해 집계에서 빼되 버리지     ║
// ║  않는다(유입통계와 같은 규칙).                                          ║
// ╚══════════════════════════════════════════════════════════════════════╝
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";

import { handleExitGuard } from "../src/routes/exit-guard.js";
import { sign as signJwt } from "../src/lib/jwt.js";

let previousCaches;

beforeEach(() => {
  previousCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match() {
        return null;
      },
      async put() {},
      async delete() {
        return true;
      },
    },
  };
});

afterEach(() => {
  globalThis.caches = previousCaches;
});

// bind 로 넘어온 값을 그대로 붙잡아 두는 최소 D1 스텁
function makeDb(captured) {
  return {
    prepare(sql) {
      const stmt = {
        sql,
        bound: [],
        bind(...args) {
          stmt.bound = args;
          captured.push({ sql, args });
          return stmt;
        },
        async run() {
          return { success: true };
        },
        async all() {
          return { results: [] };
        },
      };
      return stmt;
    },
    async batch(stmts) {
      return stmts.map(() => ({ results: [] }));
    },
  };
}

function trackRequest(events, headers = {}) {
  return new Request("https://api.example.test/api/exit-guard/track", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.70",
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
      ...headers,
    },
    body: JSON.stringify({ events }),
  });
}

test("[invariant] 팝업 결과 기록은 홈페이지에서 인증 없이 남길 수 있다", async () => {
  const captured = [];
  const tasks = [];
  const res = await handleExitGuard(
    trackRequest([
      {
        type: "shown",
        page: "/pages/portfolio",
        device: "pc",
        session_id: "sess-1",
        shown_seq: 1,
      },
    ]),
    { DB: makeDb(captured) },
    { waitUntil: (t) => tasks.push(t) },
  );
  const body = await res.json();
  await Promise.allSettled(tasks);

  assert.equal(res.status, 200);
  assert.equal(body.stored, 1);
  assert.equal(captured.length, 1);
  assert.ok(
    captured[0].sql.includes("INSERT INTO ExitGuardEvents"),
    "ExitGuardEvents 에 적재되어야 함",
  );
  assert.equal(captured[0].args[1], "sess-1", "SessionId 를 그대로 남겨야 함");
  assert.equal(captured[0].args[2], "shown");
  assert.equal(captured[0].args[17], 0, "정상 브라우저는 IsBot=0");
});

test("[invariant] 알 수 없는 이벤트 종류는 버린다", async () => {
  const captured = [];
  const res = await handleExitGuard(
    trackRequest([
      { type: "hacked", page: "/", device: "pc" },
      { type: "", page: "/", device: "pc" },
    ]),
    { DB: makeDb(captured) },
    { waitUntil() {} },
  );
  const body = await res.json();
  assert.equal(body.stored, 0);
  assert.equal(captured.length, 0, "허용 목록 밖의 값이 적재되면 안 된다");
});

test("[invariant] 봇 트래픽은 버리지 않고 IsBot=1 로 태깅한다", async () => {
  const captured = [];
  const tasks = [];
  await handleExitGuard(
    trackRequest(
      [{ type: "shown", page: "/", device: "pc", session_id: "bot-1" }],
      { "user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" },
    ),
    { DB: makeDb(captured) },
    { waitUntil: (t) => tasks.push(t) },
  );
  await Promise.allSettled(tasks);
  assert.equal(captured.length, 1, "봇도 기록은 남긴다");
  assert.equal(captured[0].args[17], 1, "봇은 IsBot=1 로 태깅되어야 함");
});

test("[invariant] JSON 이 아닌 요청은 415 로 막는다", async () => {
  const res = await handleExitGuard(
    new Request("https://api.example.test/api/exit-guard/track", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "cf-connecting-ip": "203.0.113.71",
      },
      body: "events=1",
    }),
    { DB: makeDb([]) },
    { waitUntil() {} },
  );
  assert.equal(res.status, 415);
});

test("[invariant] 집계 조회는 관리자 인증을 요구한다", async () => {
  const res = await handleExitGuard(
    new Request("https://api.example.test/api/exit-guard/stats?days=30", {
      method: "GET",
      headers: { "cf-connecting-ip": "203.0.113.72" },
    }),
    { DB: makeDb([]), JWT_SECRET: "s" },
    { waitUntil() {} },
  );
  assert.equal(res.status, 401, "인증 없이 성과 통계가 열리면 안 된다");
});

// ── 2026-12-01 과다 읽기 가드 ──
// 붙잡힌 뒤 조회수 쿼리가 (IsBot, CreatedAt) 색인을 골라 세션마다 그 시각 뒤의 방문 기록
// 전체를 훑었다(30일 조회 1회 1,045만 행). 세션 색인을 쓰고, 결과는 10분 캐시한다.

async function statsRequest(days = 30) {
  const jwt = await signJwt({ sub: "admin" }, "jwt-secret", 3600);
  return new Request(`https://api.example.test/api/exit-guard/stats?days=${days}`, {
    method: "GET",
    headers: { authorization: `Bearer ${jwt}` },
  });
}

test("[invariant] 붙잡힌 뒤 조회수 쿼리는 세션 색인으로 찾는다", async () => {
  const captured = [];
  const res = await handleExitGuard(
    await statsRequest(),
    { DB: makeDb(captured), JWT_SECRET: "jwt-secret" },
    { waitUntil() {} },
  );
  assert.equal(res.status, 200);
  const retention = captured.find((c) => c.sql.includes("after_views"));
  assert.ok(retention, "붙잡힌 뒤 조회수 쿼리가 있어야 한다");

  // 운영과 같은 색인을 만든 SQLite 에서 실행 계획을 본다
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE HeatmapEvents (id TEXT PRIMARY KEY, CrmTenantId TEXT, Page TEXT,
        EventType TEXT, Device TEXT, SessionId TEXT, IsBot INTEGER, CreatedAt TEXT);
      CREATE INDEX idx_heatmap_page_device ON HeatmapEvents(Page, Device, EventType);
      CREATE INDEX idx_heatmap_created_at ON HeatmapEvents(CreatedAt);
      CREATE INDEX idx_heatmap_session_created ON HeatmapEvents(SessionId, CreatedAt);
      CREATE INDEX idx_heatmap_isbot_created ON HeatmapEvents(IsBot, CreatedAt);
      CREATE INDEX idx_heatmap_pages_agg ON HeatmapEvents(IsBot, Page, SessionId, Device, EventType, CreatedAt);
      CREATE TABLE ExitGuardEvents (id TEXT PRIMARY KEY, SessionId TEXT, EventType TEXT,
        IsBot INTEGER, DayKey TEXT, CreatedAt TEXT);
      CREATE INDEX idx_exitguard_day ON ExitGuardEvents (DayKey, EventType);
      CREATE INDEX idx_exitguard_session ON ExitGuardEvents (SessionId, CreatedAt);
    `);
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${retention.sql}`)
      .all(...retention.args)
      .map((r) => r.detail)
      .join("\n");
    assert.match(plan, /SEARCH h USING (COVERING )?INDEX idx_heatmap_session_created/);
    assert.doesNotMatch(plan, /idx_heatmap_isbot_created/);

    sqlite.exec(`
      INSERT INTO ExitGuardEvents VALUES ('g1','s1','shown',0,'2099-01-01','2099-01-01T00:00:00Z');
      INSERT INTO HeatmapEvents VALUES ('h1','day1design','/','page_view','pc','s1',0,'2099-01-01T00:01:00Z');
      INSERT INTO HeatmapEvents VALUES ('h2','day1design','/','page_view','pc','s1',1,'2099-01-01T00:02:00Z');
      INSERT INTO HeatmapEvents VALUES ('h3','day1design','/','click','pc','s1',0,'2099-01-01T00:03:00Z');
      INSERT INTO HeatmapEvents VALUES ('h4','day1design','/','page_view','pc','s1',0,'2098-12-31T23:59:00Z');
    `);
    const row = sqlite.prepare(retention.sql).get(...retention.args);
    assert.deepEqual(
      { held: row.held_sessions, after: row.after_views, more: row.with_more },
      { held: 1, after: 1, more: 1 },
      "노출 뒤·봇 아님·page_view 인 것만 센다",
    );
  } finally {
    sqlite.close();
  }
});

test("[invariant] 같은 기간 통계는 10분 동안 DB 를 다시 읽지 않는다", async () => {
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(key) {
        const k = key?.url || String(key);
        return store.has(k) ? new Response(store.get(k)) : null;
      },
      async put(key, response) {
        store.set(key?.url || String(key), await response.text());
      },
    },
  };
  let batches = 0;
  const db = makeDb([]);
  const batch = db.batch.bind(db);
  db.batch = async (stmts) => {
    batches++;
    return batch(stmts);
  };
  const env = { DB: db, JWT_SECRET: "jwt-secret" };
  const first = await handleExitGuard(await statsRequest(30), env, { waitUntil() {} });
  const second = await handleExitGuard(await statsRequest(30), env, { waitUntil() {} });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), await first.json());
  assert.equal(batches, 1, "두 번째 조회는 캐시에서 답한다");
  await handleExitGuard(await statsRequest(7), env, { waitUntil() {} });
  assert.equal(batches, 2, "기간이 다르면 따로 계산한다");
  const [[, cached]] = [...store.entries()].filter(([k]) => k.includes("30"));
  assert.ok(cached, "30일 통계가 캐시에 있어야 한다");
});
