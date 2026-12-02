// 2026-12-02 히트맵 저장 구조 개편 가드.
// - 클릭·스크롤은 HeatmapPoints(1건 1행 쓰기), page_view 는 HeatmapEvents 에 그대로.
// - 세션-일 집계는 요청 단위로 더한다(하루치를 다시 읽지 않는다). 결과는 예전 전체 재계산과 같아야 한다.
// - 관리자 히트맵은 어제(KST)까지의 기록을 하루 한 번 계산해 자정까지 캐시한다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";

import { handleHeatmap } from "../src/routes/heatmap.js";
import {
  buildAnalyticsRollupStatements,
  kstKeysFromIso,
  kstRangeToUtc,
} from "../src/lib/analytics-rollups.js";
import { sign as signJwt } from "../src/lib/jwt.js";

let originalCaches;
beforeEach(() => {
  originalCaches = globalThis.caches;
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
});
afterEach(() => {
  globalThis.caches = originalCaches;
});

const migration = (name) =>
  readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");

function makeSqlite() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE HeatmapEvents (
      id TEXT PRIMARY KEY, CrmTenantId TEXT, Page TEXT, EventType TEXT, Device TEXT,
      XPct REAL, YPct REAL, ScrollDepthPct REAL, PageW INTEGER, PageH INTEGER,
      ViewportW INTEGER, ViewportH INTEGER, SessionId TEXT, IP TEXT, Country TEXT,
      Region TEXT, City TEXT, Referrer TEXT, RefPath TEXT, UtmSource TEXT,
      UtmMedium TEXT, UtmCampaign TEXT, CreatedAt TEXT, IsBot INTEGER DEFAULT 0,
      InflowApp TEXT
    );
    CREATE INDEX idx_heatmap_page_device ON HeatmapEvents(Page, Device, EventType);
    CREATE INDEX idx_heatmap_isbot_created ON HeatmapEvents(IsBot, CreatedAt);
    CREATE TABLE HeatmapScreenshots (
      Page TEXT, Device TEXT, Url TEXT, PageW INTEGER, PageH INTEGER, CapturedAt TEXT,
      PRIMARY KEY (Page, Device)
    );
  `);
  sqlite.exec(migration("0030_analytics_rollups.sql"));
  sqlite.exec(migration("0105_heatmap_points.sql"));
  return sqlite;
}

// node:sqlite 를 D1 처럼 쓰게 하는 얇은 어댑터. 실행한 SQL 을 log 에 남긴다.
function d1(sqlite) {
  const log = [];
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind: (...next) => stmt(sql, next),
    async all() {
      log.push(sql);
      return { results: sqlite.prepare(sql).all(...args) };
    },
    async first() {
      log.push(sql);
      return sqlite.prepare(sql).get(...args) ?? null;
    },
    async run() {
      log.push(sql);
      sqlite.prepare(sql).run(...args);
      return { meta: {} };
    },
  });
  return {
    log,
    prepare: (sql) => stmt(sql),
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        for (const s of statements) {
          log.push(s.sql);
          sqlite.prepare(s.sql).run(...s.args);
        }
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      return statements.map(() => ({ meta: { changes: 1 } }));
    },
  };
}

function track(events, ua = "Mozilla/5.0") {
  return new Request("https://api.example.test/api/heatmap/track", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.70",
      "user-agent": ua,
    },
    body: JSON.stringify({ events }),
  });
}

// 2026-12-02 진단: 봇의 클릭·스크롤은 히트맵 그림·페이지 목록 어디서도 읽지 않아(IsBot = 0 만 읽는다)
// 저장하지 않는다. 봇 page_view 는 유입 분석이 IsBot=1 로 거르므로 그대로 남긴다.
test("click and scroll go to HeatmapPoints, page_view stays in HeatmapEvents, bot clicks are not stored", async () => {
  const sqlite = makeSqlite();
  const db = d1(sqlite);
  const env = { DB: db };
  const base = { page: "/lp/all", device: "mobile", session_id: "s1", page_w: 390, page_h: 4000 };

  const res = await handleHeatmap(
    track([
      { ...base, type: "page_view" },
      { ...base, type: "click", x_pct: 0.5, y_pct: 0.2 },
      { ...base, type: "scroll", scroll_depth_pct: 0.4 },
    ]),
    env,
    {},
    {},
  );
  assert.equal((await res.json()).accepted, 3);
  const botRes = await handleHeatmap(
    track(
      [
        { ...base, session_id: "b1", type: "click", x_pct: 0.1, y_pct: 0.1 },
        { ...base, session_id: "b1", type: "scroll", scroll_depth_pct: 0.9 },
        { ...base, session_id: "b1", type: "page_view" },
      ],
      "curl/8.0",
    ),
    env,
    {},
    {},
  );
  assert.equal((await botRes.json()).accepted, 1); // 봇 page_view 한 건만

  const events = sqlite.prepare("SELECT EventType, IsBot FROM HeatmapEvents ORDER BY IsBot").all();
  assert.deepEqual(events.map((r) => [r.EventType, r.IsBot]), [["page_view", 0], ["page_view", 1]]);
  const points = sqlite
    .prepare("SELECT EventType, IsBot, SessionId, XPct, ScrollDepthPct FROM HeatmapPoints ORDER BY SessionId, EventType")
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(points, [
    { EventType: "click", IsBot: 0, SessionId: "s1", XPct: 0.5, ScrollDepthPct: null },
    { EventType: "scroll", IsBot: 0, SessionId: "s1", XPct: null, ScrollDepthPct: 0.4 },
  ]);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM AnalyticsEvents").get().n, 0);
  const day = sqlite.prepare("SELECT SessionId, Pageviews, EventCount FROM AnalyticsSessionDays").all();
  assert.deepEqual(day.map((r) => ({ ...r })), [{ SessionId: "s1", Pageviews: 1, EventCount: 3 }]);
  // 저장 경로는 세션-일 집계를 읽지 않는다(상한 확인 1행 조회만).
  const rollupReads = db.log.filter((sql) => /FROM AnalyticsEvents/.test(sql));
  assert.equal(rollupReads.length, 0);
});

// 예전 방식(요청마다 그 세션의 하루치를 처음부터 다시 집계)과 새 방식(요청 단위로 더하기)이
// 같은 세션-일 집계를 만드는지 무작위 요청 수백 건으로 비교한다.
test("incremental session-day rollups equal the old full rebuild", () => {
  let seed = 20261202;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  // ｚ(U+FF5A)와 😀(U+1F600)는 UTF-16 과 SQLite(코드 포인트) 비교 순서가 반대다.
  const texts = ["", "KR", "Seoul", "서울", "강남구", "naver.com", "ｚ", "😀promo", "google"];

  const sqlite = makeSqlite();
  const factory = { prepare: (sql) => ({ bind: (...args) => ({ sql, args }) }) };
  const all = [];
  let clock = Date.parse("2026-11-28T13:00:00.000Z"); // KST 22:00 — 자정을 넘기는 요청을 섞는다
  for (let r = 0; r < 400; r += 1) {
    clock += Math.floor(rand() * 60000);
    const createdAt = new Date(clock).toISOString();
    const sessionId = `s${Math.floor(rand() * 25)}`;
    const isBot = rand() < 0.05;
    const batch = Array.from({ length: 1 + Math.floor(rand() * 5) }, (_, i) => ({
      id: `e${r}-${i}`,
      type: pick(["page_view", "click", "click", "scroll"]),
      page: "/",
      device: pick(["pc", "mobile", ""]),
      sessionId,
      country: pick(texts),
      region: pick(texts),
      city: pick(texts),
      referrer: pick(texts),
      utmSource: pick(texts),
      utmMedium: pick(texts),
      utmCampaign: pick(texts),
      createdAt,
      isBot,
    }));
    for (const s of buildAnalyticsRollupStatements({ DB: factory }, batch)) {
      sqlite.prepare(s.sql).run(...s.args);
    }
    all.push(...batch.filter((e) => !e.isBot));
  }

  const oracle = new DatabaseSync(":memory:");
  oracle.exec(`CREATE TABLE ev (DayKey, SessionId, CreatedAt, EventType, Device, Country, Region, City, Referrer, UtmSource, UtmMedium, UtmCampaign)`);
  const insert = oracle.prepare("INSERT INTO ev VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  for (const e of all) {
    insert.run(kstKeysFromIso(e.createdAt).dayKey, e.sessionId, e.createdAt, e.type, e.device, e.country, e.region, e.city, e.referrer, e.utmSource, e.utmMedium, e.utmCampaign);
  }
  const columns = "Device, Country, Region, City, Referrer, UtmSource, UtmMedium, UtmCampaign";
  const expected = oracle
    .prepare(
      `SELECT DayKey, SessionId, MIN(CreatedAt) AS FirstSeenAt, MAX(CreatedAt) AS LastSeenAt,
              SUM(CASE WHEN EventType = 'page_view' THEN 1 ELSE 0 END) AS Pageviews, COUNT(*) AS EventCount,
              ${columns.split(", ").map((c) => `MAX(${c}) AS ${c}`).join(", ")}
         FROM ev GROUP BY DayKey, SessionId ORDER BY DayKey, SessionId`,
    )
    .all()
    .map((r) => ({ ...r }));
  const actual = sqlite
    .prepare(
      `SELECT DayKey, SessionId, FirstSeenAt, LastSeenAt, Pageviews, EventCount, ${columns}
         FROM AnalyticsSessionDays ORDER BY DayKey, SessionId`,
    )
    .all()
    .map((r) => ({ ...r }));
  assert.ok(expected.length > 30);
  assert.equal(new Set(expected.map((r) => r.DayKey)).size, 2, "자정을 넘긴 요청이 있어야 한다");
  assert.deepEqual(actual, expected);

  // 방문자 집계(재방문 일수·총 페이지뷰)도 세션-일 집계에서 다시 계산한 값과 같다.
  const sessionsExpected = sqlite
    .prepare(
      `SELECT SessionId, SUM(CASE WHEN Pageviews > 0 THEN 1 ELSE 0 END) AS ActiveDayCount,
              SUM(Pageviews) AS TotalPageviews,
              MIN(CASE WHEN Pageviews > 0 THEN DayKey END) AS FirstDayKey,
              MAX(CASE WHEN Pageviews > 0 THEN DayKey END) AS LastDayKey
         FROM AnalyticsSessionDays GROUP BY SessionId HAVING SUM(Pageviews) > 0 ORDER BY SessionId`,
    )
    .all()
    .map((r) => ({ ...r }));
  const sessionsActual = sqlite
    .prepare(
      `SELECT SessionId, ActiveDayCount, TotalPageviews, FirstDayKey, LastDayKey
         FROM AnalyticsSessions ORDER BY SessionId`,
    )
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(sessionsActual, sessionsExpected);
});

// ── 관리자 히트맵: 어제까지 하루 한 번 계산 ──
function dayBounds() {
  const { dayKey } = kstKeysFromIso(new Date().toISOString());
  const todayStart = Date.parse(kstRangeToUtc(dayKey, dayKey).startUtc);
  return { todayStart, at: (ms) => new Date(todayStart + ms).toISOString() };
}
const HOUR = 3600000;
const DAY = 24 * HOUR;

async function adminGet(env, path) {
  const jwt = await signJwt({ sub: "admin" }, env.JWT_SECRET, 3600);
  return handleHeatmap(
    new Request(`https://api.example.test/api/heatmap${path}`, {
      headers: { authorization: `Bearer ${jwt}` },
    }),
    env,
    {},
    {},
  );
}

function seedHeatmap(sqlite) {
  const { at } = dayBounds();
  const oldRow = sqlite.prepare(
    `INSERT INTO HeatmapEvents (id, Page, EventType, Device, XPct, YPct, ScrollDepthPct, PageW, PageH, SessionId, CreatedAt, IsBot)
     VALUES (?, '/lp/all', ?, 'mobile', ?, ?, ?, 390, 4000, ?, ?, ?)`,
  );
  const newRow = sqlite.prepare(
    `INSERT INTO HeatmapPoints (Page, Device, EventType, CreatedAt, Id, IsBot, XPct, YPct, ScrollDepthPct, PageW, PageH, SessionId)
     VALUES ('/lp/all', 'mobile', ?, ?, ?, ?, ?, ?, ?, 390, 4000, ?)`,
  );
  // 옛 표(전환 전): 클릭 2건, 스크롤(세션 s1 0.3, 세션 없음 0.5·0.6), 40일 전 클릭 1건, 봇 클릭
  oldRow.run("o1", "click", 0.11, 0.1, null, "s9", at(-3 * DAY), 0);
  oldRow.run("o2", "click", 0.12, 0.1, null, "s9", at(-2 * DAY), 0);
  oldRow.run("o3", "click", 0.13, 0.1, null, "s9", at(-40 * DAY), 0);
  oldRow.run("o4", "click", 0.99, 0.1, null, "bot", at(-2 * DAY), 1);
  oldRow.run("o5", "scroll", null, null, 0.3, "s1", at(-2 * DAY), 0);
  oldRow.run("o6", "scroll", null, null, 0.5, "", at(-2 * DAY), 0);
  oldRow.run("o7", "scroll", null, null, 0.6, "", at(-2 * DAY), 0);
  oldRow.run("o8", "page_view", null, null, null, "s1", at(-2 * DAY), 0);
  // 새 표: 어제 클릭 2건, 세션 s1 스크롤 0.8, 오늘 클릭 1건(빠져야 한다), 봇 스크롤
  newRow.run("click", at(-10 * HOUR), "n1", 0, 0.21, 0.2, null, "s1");
  newRow.run("click", at(-5 * HOUR), "n2", 0, 0.22, 0.2, null, "s1");
  newRow.run("scroll", at(-5 * HOUR), "n3", 0, null, null, 0.8, "s1");
  newRow.run("click", at(1), "n4", 0, 0.5, 0.5, null, "s1");
  newRow.run("scroll", at(-5 * HOUR), "n5", 1, null, null, 1, "bot");
}

test("heatmap points read new rows first, fill from the old table, and exclude today", async () => {
  const sqlite = makeSqlite();
  seedHeatmap(sqlite);
  const db = d1(sqlite);
  const env = { DB: db, JWT_SECRET: "jwt-secret" };

  const res = await adminGet(env, "/events?page=/lp/all&device=mobile&type=click&range=7&limit=3");
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(body.events.map((e) => e.XPct), [0.22, 0.21, 0.12]);
  assert.match(res.headers.get("cache-control"), /^private, max-age=\d+$/);
  const maxAge = Number(res.headers.get("cache-control").split("=")[1]);
  assert.ok(maxAge >= 60 && maxAge <= 86400);
  assert.equal(body.asOf, kstKeysFromIso(new Date(dayBounds().todayStart - 1).toISOString()).dayKey);

  // 같은 날 같은 조회는 D1 을 읽지 않는다.
  const before = db.log.length;
  const again = await adminGet(env, "/events?page=/lp/all&device=mobile&type=click&range=7&limit=3");
  assert.deepEqual((await again.json()).events, body.events);
  assert.equal(db.log.length, before);

  const all = await (await adminGet(env, "/events?page=/lp/all&device=mobile&type=click&range=all")).json();
  assert.deepEqual(all.events.map((e) => e.XPct), [0.22, 0.21, 0.12, 0.11, 0.13]);

  // 예전 화면이 보내던 from·to 도 가장 가까운 기간으로 받는다.
  const from = new Date(Date.now() - 7 * DAY).toISOString();
  const legacy = await (await adminGet(env, `/events?page=/lp/all&device=mobile&type=click&from=${from}`)).json();
  assert.equal(legacy.range, "7");
  assert.deepEqual(legacy.events.map((e) => e.XPct), [0.22, 0.21, 0.12, 0.11]);
});

test("the scroll bar counts each visitor once at their deepest point across both tables", async () => {
  const sqlite = makeSqlite();
  seedHeatmap(sqlite);
  const env = { DB: d1(sqlite), JWT_SECRET: "jwt-secret" };

  const body = await (await adminGet(env, "/events?page=/lp/all&device=mobile&type=scroll&range=7")).json();
  assert.ok(body.events.every((e) => e.EventType === "scroll"));
  // s1 은 옛 표 0.3·새 표 0.8 중 0.8 한 번, 세션 없는 옛 기록 0.5·0.6 은 각각 한 번, 봇 제외
  assert.deepEqual(body.events.map((e) => e.ScrollDepthPct).sort(), [0.5, 0.6, 0.8]);

  const both = await (await adminGet(env, "/events?page=/lp/all&device=mobile&range=7")).json();
  assert.equal(both.events.filter((e) => e.EventType === "click").length, 4);
  assert.equal(both.events.filter((e) => e.EventType === "scroll").length, 3);
  assert.ok(!both.events.some((e) => e.EventType === "page_view"));
});

test("the page list adds both tables up to yesterday and is computed once a day", async () => {
  const sqlite = makeSqlite();
  seedHeatmap(sqlite);
  const db = d1(sqlite);
  const env = { DB: db, JWT_SECRET: "jwt-secret" };

  const res = await adminGet(env, "/pages");
  const body = await res.json();
  const page = body.pages.find((p) => p.Page === "/lp/all");
  // 클릭: 옛 표 3(봇 제외) + 새 표 2(오늘 1건 제외), 스크롤: 옛 표 3 + 새 표 1(봇 제외)
  assert.deepEqual({ clicks: page.Clicks, scrolls: page.Scrolls, views: page.PageViews }, { clicks: 5, scrolls: 4, views: 1 });
  assert.equal(res.headers.get("cache-control"), null, "캡처가 바로 바뀌어야 하므로 브라우저 캐시를 쓰지 않는다");

  const before = db.log.length;
  await adminGet(env, "/pages");
  const reads = db.log.slice(before);
  assert.equal(reads.length, 1);
  assert.match(reads[0], /FROM HeatmapScreenshots/);
});

test("the old table is skipped once the range starts after the first new point", async () => {
  const sqlite = makeSqlite();
  seedHeatmap(sqlite);
  const { at } = dayBounds();
  // 이 페이지의 첫 새 좌표를 그제로 둔다. 어제 하루(range=1)는 그 뒤에서 시작하므로 옛 표를 읽지 않는다.
  sqlite
    .prepare(
      `INSERT INTO HeatmapPoints (Page, Device, EventType, CreatedAt, Id, IsBot, XPct, YPct, ScrollDepthPct, PageW, PageH, SessionId)
       VALUES ('/lp/all', 'mobile', 'click', ?, 'n0', 0, 0.3, 0.3, NULL, 390, 4000, 's2'),
              ('/lp/all', 'mobile', 'scroll', ?, 'n6', 0, NULL, NULL, 0.2, 390, 4000, 's2')`,
    )
    .run(at(-2 * DAY), at(-2 * DAY));
  const db = d1(sqlite);
  const env = { DB: db, JWT_SECRET: "jwt-secret" };

  const body = await (await adminGet(env, "/events?page=/lp/all&device=mobile&range=1")).json();
  assert.deepEqual(body.events.filter((e) => e.EventType === "click").map((e) => e.XPct), [0.22, 0.21]);
  assert.deepEqual(body.events.filter((e) => e.EventType === "scroll").map((e) => e.ScrollDepthPct), [0.8]);
  assert.ok(!db.log.some((sql) => /FROM HeatmapEvents/.test(sql)), "옛 표를 읽지 않는다");

  // 7일은 첫 새 좌표보다 앞에서 시작하므로 옛 표까지 읽는다.
  const week = await (await adminGet(env, "/events?page=/lp/all&device=mobile&type=click&range=7")).json();
  assert.deepEqual(week.events.map((e) => e.XPct), [0.22, 0.21, 0.3, 0.12, 0.11]);
});

test("heatmap point reads use the primary key without a sort", () => {
  const sqlite = makeSqlite();
  const plan = (sql) =>
    sqlite
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all("", "z", "/lp/all", "mobile", 5000)
      .map((r) => r.detail)
      .join(" | ");
  const clicks = plan(
    `SELECT EventType FROM HeatmapPoints
      WHERE IsBot = 0 AND CreatedAt >= ? AND CreatedAt < ? AND Page = ? AND Device = ? AND EventType = 'click'
      ORDER BY CreatedAt DESC LIMIT ?`,
  );
  assert.match(clicks, /SEARCH HeatmapPoints USING PRIMARY KEY \(Page=\? AND Device=\? AND EventType=\? AND CreatedAt>\? AND CreatedAt<\?\)/);
  assert.doesNotMatch(clicks, /TEMP B-TREE/);
  const first = sqlite
    .prepare(
      `EXPLAIN QUERY PLAN SELECT MIN(CreatedAt) AS first FROM HeatmapPoints
        WHERE Page = ? AND Device = ? AND EventType = ?`,
    )
    .all("/lp/all", "mobile", "click")
    .map((r) => r.detail)
    .join(" | ");
  assert.match(first, /SEARCH HeatmapPoints USING PRIMARY KEY \(Page=\? AND Device=\? AND EventType=\?\)/);
});

// 2026-12-02 진단: 페이지 목록은 지역(콜로)별 엣지 캐시뿐이라 관리자가 다른 지역에서 열면 그날 또
// 두 표 전체를 훑었다. 이제 계산 결과를 비공개 R2 한 파일에 그날 날짜와 함께 두고 어느 지역이든 그 파일을 읽는다.
test("heatmap page list is computed once a day across regions, and events need page and device", async () => {
  const sqlite = makeSqlite();
  const db = d1(sqlite);
  const objects = new Map();
  const CRM_CACHE = {
    async get(key) {
      const o = objects.get(key);
      return o ? { customMetadata: o.meta, json: async () => JSON.parse(o.body), body: { cancel() {} } } : null;
    },
    async put(key, body, opts = {}) {
      objects.set(key, { body, meta: opts.customMetadata || {} });
    },
  };
  sqlite
    .prepare("INSERT INTO HeatmapPoints(Page, Device, EventType, CreatedAt, Id, IsBot) VALUES ('/lp/all','mobile','click','2020-01-01T00:00:00.000Z','p1',0)")
    .run();
  const jwt = await signJwt({ sub: "admin" }, "hm-secret", 3600);
  const env = { DB: db, JWT_SECRET: "hm-secret", CRM_CACHE };
  const get = (path) =>
    handleHeatmap(
      new Request(`https://api.example.test${path}`, { headers: { cookie: `day1_admin=${encodeURIComponent(jwt)}` } }),
      env,
      { waitUntil() {} },
      {},
    );
  const pageReads = () => db.log.filter((sql) => /FROM HeatmapPoints[\s\S]*GROUP BY Page/.test(sql)).length;

  const first = await (await get("/api/heatmap/pages")).json();
  assert.equal(first.pages[0].Page, "/lp/all");
  assert.equal(pageReads(), 1);
  // 다른 지역: 엣지 캐시가 비어 있어도 R2 파일을 읽는다
  globalThis.caches.default.match = async () => null;
  const second = await (await get("/api/heatmap/pages")).json();
  assert.deepEqual(second.pages, first.pages);
  assert.equal(pageReads(), 1);

  assert.equal((await get("/api/heatmap/events?page=%2Flp%2Fall")).status, 400);
  assert.equal((await get("/api/heatmap/events?device=pc")).status, 400);
  assert.equal((await get("/api/heatmap/events?page=%2Flp%2Fall&device=mobile&range=all")).status, 200);
});
