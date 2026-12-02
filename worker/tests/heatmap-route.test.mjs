import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";

import { handleHeatmap } from "../src/routes/heatmap.js";
import { buildAnalyticsRollupStatements } from "../src/lib/analytics-rollups.js";

let originalCaches;

beforeEach(() => {
  originalCaches = globalThis.caches;
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(key) {
        const cacheKey = key?.url || String(key);
        if (!store.has(cacheKey)) return null;
        return new Response(store.get(cacheKey));
      },
      async put(key, response) {
        const cacheKey = key?.url || String(key);
        store.set(cacheKey, await response.text());
      },
    },
  };
});

afterEach(() => {
  globalThis.caches = originalCaches;
});

test("page_view tracking stores raw events before durable analytics rollups", async () => {
  const statements = [];
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return { sql, args };
        },
      };
    },
    async batch(batch) {
      statements.push(...batch);
      return batch.map(() => ({ meta: { changes: 1 } }));
    },
  };
  const request = new Request(
    "https://api.example.test/api/heatmap/track",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.50",
        "user-agent": "Mozilla/5.0",
      },
      body: JSON.stringify({
        events: [
          {
            type: "page_view",
            page: "/pages/about",
            device: "pc",
            session_id: "session-1",
            referrer: "https://www.google.com/search?q=dayone",
            utm: {
              source: "google",
              medium: "organic",
              campaign: "brand",
            },
          },
        ],
      }),
    },
  );
  Object.defineProperty(request, "cf", {
    value: {
      country: "KR",
      region: "Seoul",
      city: "Seoul",
    },
  });

  const response = await handleHeatmap(request, { DB: db }, {}, {});
  const body = await response.json();
  const sql = statements.map((statement) => statement.sql).join("\n");

  assert.equal(response.status, 200);
  assert.equal(body.accepted, 1);
  assert.equal(statements.length, 4);
  assert.match(sql, /INSERT INTO HeatmapEvents/);
  assert.match(sql, /id, CrmTenantId, Page/);
  assert.ok(statements[0].args.includes("day1design"));
  // 2026-12-02 부터 모든 기록의 복사본(AnalyticsEvents)은 쓰지 않는다.
  assert.doesNotMatch(sql, /AnalyticsEvents/);
  assert.match(sql, /INSERT INTO AnalyticsSessionDays/);
  assert.match(sql, /INSERT OR IGNORE INTO AnalyticsPageViews/);
  assert.match(sql, /INSERT INTO AnalyticsSessions/);
});

test("rollup failure does not fail or discard the raw tracking request", async () => {
  const batches = [];
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return { sql, args };
        },
      };
    },
    async batch(batch) {
      batches.push(batch);
      if (batches.length === 2) throw new Error("rollup_unavailable");
      return batch.map(() => ({ meta: { changes: 1 } }));
    },
  };
  const request = new Request(
    "https://api.example.test/api/heatmap/track",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.51",
        "user-agent": "Mozilla/5.0",
      },
      body: JSON.stringify({
        events: [
          {
            type: "page_view",
            page: "/",
            device: "mobile",
            session_id: "session-rollup-failure",
          },
        ],
      }),
    },
  );

  const response = await handleHeatmap(request, { DB: db }, {}, {});
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.accepted, 1);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 1);
  assert.match(batches[0][0].sql, /INSERT INTO HeatmapEvents/);
});

test("rollup writes stay bounded for a full 50-event tracking batch", () => {
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return { sql, args };
        },
      };
    },
  };
  const events = Array.from({ length: 50 }, (_, index) => ({
    id: `event-${index}`,
    type: "page_view",
    page: `/page-${index}`,
    device: "pc",
    sessionId: "session-1",
    country: "KR",
    region: "Seoul",
    city: "Seoul",
    referrer: "",
    utmSource: "",
    utmMedium: "",
    utmCampaign: "",
    createdAt: "2026-07-23T01:00:00.000Z",
    isBot: false,
  }));

  const statements = buildAnalyticsRollupStatements({ DB: db }, events);

  // 페이지뷰 8문(7행씩) + 세션-일 1문 + 세션 1문
  assert.equal(statements.length, 10);
  assert.equal(statements[0].args.length, 98);
  assert.equal(Math.max(...statements.map((statement) => statement.args.length)), 98);
  assert.equal(statements.at(-1).args.length, 1);
});

test("two tracking requests add up in the rollups without rereading the day", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const migrationSql = readFileSync(
      new URL("../migrations/0030_analytics_rollups.sql", import.meta.url),
      "utf8",
    );
    sqlite.exec(migrationSql);
    const statementFactory = {
      prepare(sql) {
        return {
          bind(...args) {
            return { sql, args };
          },
        };
      },
    };
    const events = [
      {
        id: "event-page-1",
        type: "page_view",
        page: "/",
        device: "pc",
        sessionId: "session-replay",
        country: "KR",
        region: "Seoul",
        city: "Seoul",
        referrer: "google.com",
        utmSource: "google",
        utmMedium: "organic",
        utmCampaign: "",
        createdAt: "2026-07-23T01:00:00.000Z",
        isBot: false,
      },
      {
        id: "event-click-1",
        type: "click",
        page: "/",
        device: "pc",
        sessionId: "session-replay",
        country: "KR",
        region: "Seoul",
        city: "Seoul",
        referrer: "google.com",
        utmSource: "google",
        utmMedium: "organic",
        utmCampaign: "",
        createdAt: "2026-07-23T01:00:10.000Z",
        isBot: false,
      },
      {
        id: "event-page-2",
        type: "page_view",
        page: "/pages/about",
        device: "pc",
        sessionId: "session-replay",
        country: "KR",
        region: "Seoul",
        city: "Seoul",
        referrer: "google.com",
        utmSource: "google",
        utmMedium: "organic",
        utmCampaign: "",
        createdAt: "2026-07-23T01:00:20.000Z",
        isBot: false,
      },
    ];

    const applyRollups = (batch) => {
      const statements = buildAnalyticsRollupStatements(
        { DB: statementFactory },
        batch,
      );
      for (const statement of statements) {
        sqlite.prepare(statement.sql).run(...statement.args);
      }
    };

    // 요청 1: 페이지뷰 + 클릭, 요청 2: 페이지뷰. 집계는 요청 건수를 더하고 하루치를 다시 읽지 않는다.
    applyRollups(events.slice(0, 2));
    applyRollups(events.slice(2));

    const facts = sqlite
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM AnalyticsEvents) AS Events,
           (SELECT COUNT(*) FROM AnalyticsPageViews) AS Pageviews`,
      )
      .get();
    const times = sqlite
      .prepare(
        `SELECT FirstSeenAt, LastSeenAt FROM AnalyticsSessionDays
         WHERE DayKey = ? AND SessionId = ?`,
      )
      .get("2026-07-23", "session-replay");
    assert.deepEqual(
      { first: times.FirstSeenAt, last: times.LastSeenAt },
      { first: "2026-07-23T01:00:00.000Z", last: "2026-07-23T01:00:20.000Z" },
    );
    const day = sqlite
      .prepare(
        `SELECT Pageviews, EventCount
         FROM AnalyticsSessionDays
         WHERE DayKey = ? AND SessionId = ?`,
      )
      .get("2026-07-23", "session-replay");
    const session = sqlite
      .prepare(
        `SELECT ActiveDayCount, TotalPageviews
         FROM AnalyticsSessions
         WHERE SessionId = ?`,
      )
      .get("session-replay");

    assert.deepEqual(
      { events: facts.Events, pageviews: facts.Pageviews },
      { events: 0, pageviews: 2 },
    );
    assert.deepEqual(
      { pageviews: day.Pageviews, events: day.EventCount },
      { pageviews: 2, events: 3 },
    );
    assert.deepEqual(
      {
        activeDays: session.ActiveDayCount,
        totalPageviews: session.TotalPageviews,
      },
      { activeDays: 1, totalPageviews: 2 },
    );
  } finally {
    sqlite.close();
  }
});

test("a full 50-event request stays below the D1 query limit", async () => {
  const batches = [];
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return { sql, args };
        },
      };
    },
    async batch(batch) {
      batches.push(batch);
      return batch.map(() => ({ meta: { changes: 1 } }));
    },
  };
  const events = Array.from({ length: 50 }, (_, index) => ({
    type: "page_view",
    page: `/page-${index}`,
    device: index % 2 ? "pc" : "mobile",
    session_id: `session-${index}`,
  }));
  const request = new Request(
    "https://api.example.test/api/heatmap/track",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.52",
        "user-agent": "Mozilla/5.0",
      },
      body: JSON.stringify({ events }),
    },
  );

  const response = await handleHeatmap(request, { DB: db }, {}, {});
  const statementCount = batches.flat().length;

  assert.equal(response.status, 200);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 13);
  // 페이지뷰 8문 + 세션-일 8문(7세션씩) + 세션 1문
  assert.equal(batches[1].length, 17);
  assert.ok(statementCount < 50);
  assert.ok(
    batches
      .flat()
      .every((statement) => statement.args.length <= 100),
  );
});

// ── 2026-12-01 세션-일 상한 ──
// 자동 클릭 세션 하나가 하루 10,619건을 보내, 요청마다 그 세션 하루치를 다시 읽는 집계가
// 하루 2,170만 행을 읽었다. 오늘 기록이 상한에 닿은 세션은 저장도 집계도 하지 않는다.
function capDb({ overCap }) {
  const reads = [];
  const batches = [];
  return {
    reads,
    batches,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            sql,
            args,
            async all() {
              reads.push({ sql, args });
              return {
                results: overCap.filter((id) => args.includes(id)).map((SessionId) => ({ SessionId })),
              };
            },
          };
        },
      };
    },
    async batch(batch) {
      batches.push(batch);
      return batch.map(() => ({ meta: { changes: 1 } }));
    },
  };
}

function clickRequest(sessionId, count = 3) {
  return new Request("https://api.example.test/api/heatmap/track", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.60",
      "user-agent": "Mozilla/5.0",
    },
    body: JSON.stringify({
      events: Array.from({ length: count }, () => ({
        type: "click",
        page: "/lp/all",
        device: "mobile",
        x_pct: 0.83,
        y_pct: 0.13,
        session_id: sessionId,
      })),
    }),
  });
}

test("a session over its daily cap stores nothing and skips the rollup", async () => {
  const db = capDb({ overCap: ["session-runaway"] });
  const response = await handleHeatmap(clickRequest("session-runaway"), { DB: db }, {}, {});
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.accepted, 0);
  assert.equal(body.capped, true);
  assert.equal(db.batches.length, 0, "HeatmapEvents·집계 모두 쓰지 않는다");
  assert.equal(db.reads.length, 1);
  assert.match(db.reads[0].sql, /FROM AnalyticsSessionDays\s+WHERE DayKey = \? AND SessionId IN \(\?\)/);
  assert.equal(db.reads[0].args.at(-1), 2000);
});

test("a session under the cap is stored and rolled up as before", async () => {
  const db = capDb({ overCap: [] });
  const response = await handleHeatmap(clickRequest("session-normal"), { DB: db }, {}, {});
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.accepted, 3);
  assert.equal(db.reads.length, 1, "상한 확인은 한 번만 읽는다");
  assert.deepEqual(db.reads[0].args.slice(1, -1), ["session-normal"]);
  assert.match(db.reads[0].args[0], /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(db.batches.length, 2);
  assert.match(db.batches[0][0].sql, /INSERT INTO HeatmapPoints/);
  assert.ok(db.batches[1].some((s) => /INSERT INTO AnalyticsSessionDays/.test(s.sql)));
});

test("only the capped session is dropped from a mixed request", async () => {
  const db = capDb({ overCap: ["session-runaway"] });
  const request = new Request("https://api.example.test/api/heatmap/track", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.61",
      "user-agent": "Mozilla/5.0",
    },
    body: JSON.stringify({
      events: [
        { type: "click", page: "/", device: "pc", x_pct: 0.1, y_pct: 0.1, session_id: "session-runaway" },
        { type: "page_view", page: "/", device: "pc", session_id: "session-normal" },
      ],
    }),
  });
  const response = await handleHeatmap(request, { DB: db }, {}, {});
  const body = await response.json();

  assert.equal(body.accepted, 1);
  const raw = db.batches[0][0];
  assert.ok(raw.args.includes("session-normal"));
  assert.ok(!raw.args.includes("session-runaway"));
});
