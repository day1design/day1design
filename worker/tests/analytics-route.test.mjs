import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { handleAnalytics } from "../src/routes/analytics.js";
import { sign as signJwt } from "../src/lib/jwt.js";

const JWT_SECRET = "test-secret";

async function adminCookie() {
  const jwt = await signJwt({ sub: "admin" }, JWT_SECRET, 3600);
  return `day1_admin=${encodeURIComponent(jwt)}`;
}

const originalFetch = globalThis.fetch;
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
  globalThis.fetch = originalFetch;
  globalThis.caches = originalCaches;
});

function createServices() {
  const snapshots = [];
  const raw = [];
  return {
    snapshots,
    raw,
    analyticsSnapshots: {
      async list({ where }) {
        return {
          records: snapshots.filter(
            (record) =>
              record.fields.RangeKey === where.RangeKey &&
              record.fields.StartDate === where.StartDate &&
              record.fields.EndDate === where.EndDate &&
              record.fields.Source === where.Source,
          ),
        };
      },
      async create(fields) {
        const record = { id: "recAnalytics0001", fields };
        snapshots.unshift(record);
        return record;
      },
    },
    analyticsRaw: {
      async putJson(key, data) {
        raw.push({ key, data });
        return key;
      },
    },
  };
}

function createAnalyticsDb() {
  const refreshLogs = [];
  const queries = [];
  return {
    refreshLogs,
    queries,
    prepare(sql) {
      queries.push(sql);
      return {
        bind(...args) {
          return {
            async first() {
              if (sql.includes("COUNT(*) AS Touches")) {
                return {
                  Touches: 4,
                  Pageviews: 8,
                  ReturningVisitors: 1,
                };
              }
              if (sql.includes("AVG(")) return { AvgDwell: 45 };
              if (sql.includes("substr(HourKey")) return { Hour: "14", Cnt: 5 };
              if (sql.includes("FROM Estimates")) return { Cnt: 1 };
              if (sql.includes("COUNT(DISTINCT SessionId) AS Touches")) {
                return { Touches: 4 };
              }
              return null;
            },
            async all() {
              if (sql.includes("GROUP BY Device")) {
                return {
                  results: [
                    { Device: "pc", Cnt: 3 },
                    { Device: "mobile", Cnt: 1 },
                  ],
                };
              }
              if (sql.includes("GROUP BY City, Country")) {
                return {
                  results: [{ City: "Seoul", Country: "KR", Cnt: 4 }],
                };
              }
              if (sql.includes("GROUP BY ranked.src, ranked.med, ranked.ref")) {
                // 방문자 4 명이 채널 두 곳에 나뉘어 귀속된 상태 — 합계가 touches 와
                // 같아야 중복집계가 없는 것이다.
                return {
                  results: [
                    {
                      src: "google",
                      med: "organic",
                      ref: "",
                      Visitors: 3,
                      Pageviews: 6,
                    },
                    {
                      src: "(none)",
                      med: "",
                      ref: "",
                      Visitors: 1,
                      Pageviews: 2,
                    },
                  ],
                };
              }
              if (sql.includes("GROUP BY DayKey")) {
                return {
                  results: [{ d: "2026-05-12", Visitors: 4, Pageviews: 8 }],
                };
              }
              return { results: [] };
            },
            async run() {
              if (sql.includes("INSERT INTO AnalyticsRefreshLog")) {
                refreshLogs.push(args);
              }
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
}

function createVisitorDb() {
  const events = [];
  const seen = new Set();
  const hourly = new Map();
  const seenKey = (hourKey, locationKey, ipHash) =>
    `${hourKey}|${locationKey}|${ipHash}`;
  const hourlyKey = (hourKey, locationKey) => `${hourKey}|${locationKey}`;
  const eventsInRange = (start, end) =>
    events.filter((row) => row.DayKey >= start && row.DayKey <= end);

  return {
    events,
    hourly,
    // D1 batch 처럼 문장을 차례로 실행한다(방문 한 건은 batch 한 번으로 쓴다)
    async batch(statements) {
      const out = [];
      for (const statement of statements) {
        out.push(
          /^\s*SELECT/i.test(statement.sql)
            ? await statement.all()
            : await statement.run(),
        );
      }
      return out;
    },
    prepare(sql) {
      return {
        bind(...args) {
          return {
            sql,
            async first() {
              if (
                sql.includes("FROM VisitorIpEvents") &&
                sql.includes("COUNT(DISTINCT LocationKey)")
              ) {
                const rows = eventsInRange(args[0], args[1]);
                return {
                  Visits: rows.length,
                  UniqueIps: new Set(rows.map((row) => row.IpHash)).size,
                  Locations: new Set(rows.map((row) => row.LocationKey)).size,
                  FirstSeenAt: rows
                    .map((row) => row.EventAt)
                    .sort((a, b) => a.localeCompare(b))[0] || "",
                  LastSeenAt: rows
                    .map((row) => row.EventAt)
                    .sort((a, b) => b.localeCompare(a))[0] || "",
                };
              }
              if (sql.includes("FROM VisitorLocationIpHourly")) {
                return seen.has(seenKey(args[0], args[1], args[2]))
                  ? { ok: 1 }
                  : null;
              }
              if (sql.includes("substr(HourKey")) {
                const [start, end, locationKey] = args;
                const rows = Array.from(hourly.values())
                  .filter(
                    (row) =>
                      row.DayKey >= start &&
                      row.DayKey <= end &&
                      row.LocationKey === locationKey,
                  )
                  .reduce((map, row) => {
                    const hour = row.HourKey.slice(11, 13);
                    map.set(hour, (map.get(hour) || 0) + row.Visits);
                    return map;
                  }, new Map());
                const best = Array.from(rows.entries()).sort(
                  (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
                )[0];
                return best ? { Hour: best[0], Visits: best[1] } : null;
              }
              return null;
            },
            async run() {
              if (sql.includes("INSERT INTO VisitorIpEvents")) {
                events.push({
                  id: args[0],
                  EventAt: args[1],
                  DayKey: args[2],
                  HourKey: args[3],
                  IpHash: args[4],
                  IpPrefix: args[5],
                  Country: args[6],
                  Region: args[7],
                  City: args[8],
                  Timezone: args[9],
                  Latitude: args[10],
                  Longitude: args[11],
                  LocationKey: args[12],
                  Path: args[13],
                  ReferrerHost: args[14],
                  UserAgentHash: args[15],
                  RawR2Key: args[16],
                  CreatedAt: args[17],
                });
                return { meta: { changes: 1 } };
              }
              if (sql.includes("INTO VisitorLocationIpHourly")) {
                const key = seenKey(args[0], args[1], args[2]);
                const fresh = !seen.has(key);
                seen.add(key);
                return { meta: { changes: fresh ? 1 : 0 } };
              }
              if (sql.includes("INSERT INTO VisitorLocationHourly")) {
                // 처음 보는 IP 인지는 같은 문장 안의 EXISTS 가 VisitorLocationIpHourly 로 센다(args 7~9)
                const unique = seen.has(seenKey(args[7], args[8], args[9])) ? 0 : 1;
                const key = hourlyKey(args[0], args[1]);
                const current = hourly.get(key) || {
                  HourKey: args[0],
                  LocationKey: args[1],
                  DayKey: args[2],
                  Country: args[3],
                  Region: args[4],
                  City: args[5],
                  Timezone: args[6],
                  Visits: 0,
                  UniqueIps: 0,
                  UpdatedAt: args[10],
                };
                current.Visits += 1;
                current.UniqueIps += unique;
                current.UpdatedAt = args[10];
                hourly.set(key, current);
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
            async all() {
              if (
                sql.includes("FROM VisitorIpEvents") &&
                sql.includes("COUNT(DISTINCT LocationKey)") &&
                !sql.includes("GROUP BY")
              ) {
                return { results: [await this.first()] };
              }
              if (sql.includes("GROUP BY LocationKey, substr(HourKey, 12, 2)")) {
                const [start, end, ...keys] = args;
                const grouped = new Map();
                for (const row of hourly.values()) {
                  if (row.DayKey < start || row.DayKey > end) continue;
                  if (!keys.includes(row.LocationKey)) continue;
                  const hour = row.HourKey.slice(11, 13);
                  const key = `${row.LocationKey}|${hour}`;
                  const current = grouped.get(key) || {
                    LocationKey: row.LocationKey,
                    Hour: hour,
                    Visits: 0,
                  };
                  current.Visits += row.Visits;
                  grouped.set(key, current);
                }
                return { results: Array.from(grouped.values()) };
              }
              if (
                sql.includes("FROM VisitorIpEvents") &&
                sql.includes("GROUP BY LocationKey")
              ) {
                const [start, end, limit] = args;
                const grouped = new Map();
                for (const row of eventsInRange(start, end)) {
                  const current = grouped.get(row.LocationKey) || {
                    LocationKey: row.LocationKey,
                    Country: row.Country,
                    Region: row.Region,
                    City: row.City,
                    Timezone: row.Timezone,
                    Visits: 0,
                    ips: new Set(),
                    LastSeenAt: "",
                  };
                  current.Visits += 1;
                  current.ips.add(row.IpHash);
                  if (row.EventAt > current.LastSeenAt) {
                    current.LastSeenAt = row.EventAt;
                  }
                  grouped.set(row.LocationKey, current);
                }
                return {
                  results: Array.from(grouped.values())
                    .map((row) => ({
                      ...row,
                      UniqueIps: row.ips.size,
                      ips: undefined,
                    }))
                    .sort(
                      (a, b) =>
                        b.Visits - a.Visits ||
                        b.UniqueIps - a.UniqueIps ||
                        b.LastSeenAt.localeCompare(a.LastSeenAt),
                    )
                    .slice(0, Number(limit || 5)),
                };
              }
              if (
                sql.includes("FROM VisitorIpEvents") &&
                sql.includes("GROUP BY substr(DayKey")
              ) {
                const [start, end, limit] = args;
                const grouped = new Map();
                for (const row of eventsInRange(start, end)) {
                  const monthKey = row.DayKey.slice(0, 7);
                  const current = grouped.get(monthKey) || {
                    MonthKey: monthKey,
                    Visits: 0,
                    ips: new Set(),
                    locations: new Set(),
                  };
                  current.Visits += 1;
                  current.ips.add(row.IpHash);
                  current.locations.add(row.LocationKey);
                  grouped.set(monthKey, current);
                }
                return {
                  results: Array.from(grouped.values())
                    .map((row) => ({
                      MonthKey: row.MonthKey,
                      Visits: row.Visits,
                      UniqueIps: row.ips.size,
                      Locations: row.locations.size,
                    }))
                    .sort((a, b) => b.MonthKey.localeCompare(a.MonthKey))
                    .slice(0, Number(limit || 36)),
                };
              }
              if (
                sql.includes("FROM VisitorIpEvents") &&
                sql.includes("GROUP BY DayKey")
              ) {
                const [start, end, limit] = args;
                const grouped = new Map();
                for (const row of eventsInRange(start, end)) {
                  const current = grouped.get(row.DayKey) || {
                    MonthKey: row.DayKey.slice(0, 7),
                    DayKey: row.DayKey,
                    Visits: 0,
                    ips: new Set(),
                    locations: new Set(),
                  };
                  current.Visits += 1;
                  current.ips.add(row.IpHash);
                  current.locations.add(row.LocationKey);
                  grouped.set(row.DayKey, current);
                }
                return {
                  results: Array.from(grouped.values())
                    .map((row) => ({
                      MonthKey: row.MonthKey,
                      DayKey: row.DayKey,
                      Visits: row.Visits,
                      UniqueIps: row.ips.size,
                      Locations: row.locations.size,
                    }))
                    .sort((a, b) => b.DayKey.localeCompare(a.DayKey))
                    .slice(0, Number(limit || 370)),
                };
              }
              if (
                sql.includes("FROM VisitorIpEvents") &&
                sql.includes("ORDER BY EventAt DESC")
              ) {
                const [start, end, limit] = args;
                return {
                  results: eventsInRange(start, end)
                    .sort((a, b) => b.EventAt.localeCompare(a.EventAt))
                    .slice(0, Number(limit || 80)),
                };
              }
              if (sql.includes("GROUP BY LocationKey")) {
                const [start, end, limit] = args;
                const grouped = new Map();
                for (const row of hourly.values()) {
                  if (row.DayKey < start || row.DayKey > end) continue;
                  const current = grouped.get(row.LocationKey) || {
                    LocationKey: row.LocationKey,
                    Country: row.Country,
                    Region: row.Region,
                    City: row.City,
                    Timezone: row.Timezone,
                    Visits: 0,
                    UniqueIps: 0,
                    LastSeenAt: "",
                  };
                  current.Visits += row.Visits;
                  current.UniqueIps += row.UniqueIps;
                  if (row.UpdatedAt > current.LastSeenAt) {
                    current.LastSeenAt = row.UpdatedAt;
                  }
                  grouped.set(row.LocationKey, current);
                }
                return {
                  results: Array.from(grouped.values())
                    .sort(
                      (a, b) =>
                        b.Visits - a.Visits ||
                        b.UniqueIps - a.UniqueIps ||
                        b.LastSeenAt.localeCompare(a.LastSeenAt),
                    )
                    .slice(0, Number(limit || 5)),
                };
              }
              return { results: [] };
            },
          };
        },
      };
    },
  };
}

function visitorRequest(city, ip = "203.0.113.42") {
  const request = new Request("https://api.example.test/api/analytics/visit", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": ip,
      "user-agent": "node-test",
    },
    body: JSON.stringify({
      path: "/pages/about.html",
      referrer: "https://google.com/search?q=dayone",
    }),
  });
  Object.defineProperty(request, "cf", {
    value: {
      country: "KR",
      region: city,
      city,
      timezone: "Asia/Seoul",
    },
  });
  return request;
}

test("analytics summary refresh stores GA4 payload in D1 and R2", async () => {
  const services = createServices();
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const href = String(url);
    calls.push(href);
    if (href === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "access-token" });
    }
    const body = JSON.parse(opts.body || "{}");
    if (!body.dimensions) {
      return Response.json({
        rows: [
          {
            metricValues: [
              { value: "12" },
              { value: "34" },
              { value: "56" },
              { value: "0.12" },
              { value: "20" },
            ],
          },
        ],
      });
    }
    const dim = body.dimensions[0].name;
    if (dim === "date") {
      return Response.json({
        rows: [
          {
            dimensionValues: [{ value: "20260512" }],
            metricValues: [{ value: "12" }, { value: "34" }],
          },
        ],
      });
    }
    if (dim === "pagePath") {
      return Response.json({
        rows: [
          {
            dimensionValues: [{ value: "/" }],
            metricValues: [{ value: "34" }, { value: "12" }],
          },
        ],
      });
    }
    if (dim === "sessionSource") {
      return Response.json({
        rows: [
          {
            dimensionValues: [
              { value: "google" },
              { value: "organic" },
              { value: "Organic Search" },
            ],
            metricValues: [{ value: "11" }, { value: "7" }],
          },
          {
            dimensionValues: [
              { value: "l.facebook.com" },
              { value: "referral" },
              { value: "Organic Social" },
            ],
            metricValues: [{ value: "9" }, { value: "5" }],
          },
        ],
      });
    }
    return Response.json({
      rows: [
        {
          dimensionValues: [{ value: "Organic Search" }],
          metricValues: [{ value: "20" }],
        },
      ],
    });
  };

  const res = await handleAnalytics(
    new Request("https://api.example.test/api/analytics/summary?range=30&refresh=1", {
      headers: { cookie: await adminCookie() },
    }),
    {
      JWT_SECRET,
      GA4_PROPERTY_ID: "537274300",
      GOOGLE_CLIENT_ID: "client",
      GOOGLE_CLIENT_SECRET: "secret",
      GA4_REFRESH_TOKEN: "refresh",
    },
    {},
    services,
  );
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.summary.visitors, 12);
  assert.equal(body.freshness.self.state, "error");
  assert.equal(body.topPages[0].path, "/");
  assert.deepEqual(
    body.sources.map((source) => ({
      key: source.key,
      name: source.name,
      sessions: source.sessions,
      visitors: source.visitors,
    })),
    [
      { key: "google", name: "Google", sessions: 11, visitors: 7 },
      { key: "facebook", name: "FB", sessions: 9, visitors: 5 },
    ],
  );
  assert.equal(services.snapshots.length, 1);
  assert.equal(services.raw.length, 1);
  assert.match(services.raw[0].key, /^analytics\/snapshots\//);
  assert.equal(calls.filter((url) => url.includes("analyticsdata.googleapis.com")).length, 4);
});

test("analytics summary persists self rollups and preserves the existing response fields", async () => {
  const services = createServices();
  const db = createAnalyticsDb();
  const res = await handleAnalytics(
    new Request(
      "https://api.example.test/api/analytics/summary?range=custom&start=2026-05-12&end=2026-05-12&refresh=1",
      { headers: { cookie: await adminCookie() } },
    ),
    { DB: db, JWT_SECRET },
    {},
    services,
  );
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.summary.touches, 4);
  assert.equal(body.summary.newVisitors, 3);
  assert.equal(body.summary.returningVisitors, 1);
  assert.equal(body.self.pageviews, 8);
  assert.equal(body.self.avgPageviewsPerSession, 2);
  assert.equal(body.self.avgDwellSec, 45);
  assert.equal(body.self.peakHour, 14);
  assert.deepEqual(body.self.devices, { pc: 3, mobile: 1 });
  assert.equal(body.self.topLocations[0].city, "Seoul");
  assert.equal(body.self.submissions, 1);
  assert.equal(body.freshness.self.state, "fresh");
  assert.equal(services.snapshots[0].fields.Source, "self");
  assert.equal(services.raw.length, 1);
  assert.equal(db.refreshLogs.length, 1);
});

// [가드] 유입 출처 중복집계 회귀 방지.
// 옛 집계는 페이지뷰마다 (UtmSource, UtmMedium, Referrer) 로 묶어서 세었다.
// 방문자가 사이트 안을 돌아다니는 사이에 출처가 사라지므로(tracker 는 자기 호스트
// referrer 를 빈값으로 보내고 UTM 도 다음 페이지에는 없다) 같은 사람이 광고 채널과
// '직접 유입' 양쪽에 각각 세어졌다. 실측(2026-08-04~09-03) 결과 직접 유입이
// 246 명인데 1,836 으로 표시됐고, 채널 비중을 재는 값에는 세션 수가 아니라
// 페이지뷰가 들어가 있었다. 아래 세 가지가 깨지면 그 회귀다.
test("[가드] 유입 출처는 방문자 한 명을 채널 하나에만 귀속한다", async () => {
  const services = createServices();
  const db = createAnalyticsDb();
  const res = await handleAnalytics(
    new Request(
      "https://api.example.test/api/analytics/summary?range=custom&start=2026-05-12&end=2026-05-12&refresh=1",
      { headers: { cookie: await adminCookie() } },
    ),
    { DB: db, JWT_SECRET },
    {},
    services,
  );
  const body = await res.json();
  assert.equal(res.status, 200);

  // 1) 채널별 합계가 전체 방문자 수(touches)를 넘지 않는다.
  const sessionsSum = body.sources.reduce(
    (sum, row) => sum + Number(row.sessions || 0),
    0,
  );
  assert.equal(sessionsSum, body.summary.touches);
  const visitorsSum = body.sources.reduce(
    (sum, row) => sum + Number(row.visitors || 0),
    0,
  );
  assert.equal(visitorsSum, body.summary.touches);

  // 2) 페이지뷰는 채널 비중을 재는 자리가 아니라 별도 지표로 실린다.
  const pageviewsSum = body.sources.reduce(
    (sum, row) => sum + Number(row.pageviews || 0),
    0,
  );
  assert.equal(pageviewsSum, body.self.pageviews);
  assert.notEqual(sessionsSum, pageviewsSum);

  // 3) 출처·디바이스·지역 집계는 세션당 대표 행 하나(first-touch)만 센다.
  const perSessionQueries = db.queries.filter((sql) =>
    sql.includes("PARTITION BY SessionId"),
  );
  assert.equal(perSessionQueries.length, 3);
  for (const sql of perSessionQueries) {
    assert.match(sql, /ROW_NUMBER\(\) OVER/);
    assert.match(sql, /rn = 1/);
  }
});

test("analytics summary exposes R2 archive failure while keeping the D1 snapshot", async () => {
  const services = createServices();
  services.analyticsRaw.putJson = async () => {
    throw new Error("r2_archive_unavailable");
  };
  const db = createAnalyticsDb();
  const res = await handleAnalytics(
    new Request(
      "https://api.example.test/api/analytics/summary?range=custom&start=2026-05-12&end=2026-05-12&refresh=1",
      { headers: { cookie: await adminCookie() } },
    ),
    { DB: db, JWT_SECRET },
    {},
    services,
  );
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.summary.touches, 4);
  assert.equal(body.freshness.self.state, "fresh_archive_failed");
  assert.equal(body.freshness.self.errorCode, "r2_archive_unavailable");
  assert.equal(services.snapshots.length, 1);
  assert.equal(services.snapshots[0].fields.RawR2Key, "");
  assert.equal(db.refreshLogs[0][6], "fresh_archive_failed");
  assert.equal(db.refreshLogs[0][9], "r2_archive_unavailable");
});

test("analytics summary stays available when the snapshot lookup fails", async () => {
  const services = createServices();
  services.analyticsSnapshots.list = async () => {
    throw new Error("snapshot_read_unavailable");
  };
  const db = createAnalyticsDb();

  const res = await handleAnalytics(
    new Request(
      "https://api.example.test/api/analytics/summary?range=custom&start=2026-05-12&end=2026-05-12",
      { headers: { cookie: await adminCookie() } },
    ),
    { DB: db, JWT_SECRET },
    {},
    services,
  );
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.summary.touches, 4);
  assert.equal(body.self.pageviews, 8);
  assert.equal(body.freshness.self.state, "fresh");
  assert.equal(body.freshness.snapshotRead.state, "error");
  assert.equal(
    body.freshness.snapshotRead.errorCode,
    "snapshot_read_unavailable",
  );
});

test("analytics summary falls back to latest D1 snapshot when Google is unavailable", async () => {
  const services = createServices();
  services.snapshots.push({
    id: "recPersisted",
    fields: {
      RangeKey: "custom",
      StartDate: "2026-04-13",
      EndDate: "2026-05-12",
      Source: "google",
      Payload: JSON.stringify({
        ok: true,
        summary: { visitors: 3, pageviews: 5 },
        range: { key: "custom", startDate: "2026-04-13", endDate: "2026-05-12" },
      }),
      RawR2Key: "analytics/snapshots/demo.json",
      CreatedAt: "2026-05-12T00:00:00.000Z",
    },
  });
  globalThis.fetch = async () => new Response("fail", { status: 500 });

  const res = await handleAnalytics(
    new Request("https://api.example.test/api/analytics/summary?range=custom&start=2026-04-13&end=2026-05-12&refresh=1", {
      headers: { cookie: await adminCookie() },
    }),
    {
      JWT_SECRET,
      GA4_PROPERTY_ID: "537274300",
      GOOGLE_CLIENT_ID: "client",
      GOOGLE_CLIENT_SECRET: "secret",
      GA4_REFRESH_TOKEN: "refresh",
    },
    {},
    services,
  );
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.cached, true);
  assert.equal(body.stale, true);
  assert.equal(body.summary.visitors, 3);
  assert.equal(services.raw.length, 0);
});

test("analytics summary keeps the last GA4 snapshot when only Search Console answers", async () => {
  const services = createServices();
  services.snapshots.push({
    id: "recGood",
    fields: {
      RangeKey: "custom",
      StartDate: "2026-04-13",
      EndDate: "2026-05-12",
      Source: "google",
      Payload: JSON.stringify({
        ok: true,
        configured: { ga4: true, gsc: true },
        errors: [],
        summary: { visitors: 7, pageviews: 9 },
        topPages: [{ path: "/pages/estimates", views: 4 }],
      }),
      RawR2Key: "",
      CreatedAt: "2026-05-12T00:00:00.000Z",
    },
  });
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "access-token" });
    }
    if (href.includes("analyticsdata")) {
      throw new Error("The operation was aborted due to timeout");
    }
    return Response.json({ rows: [{ keys: ["데이원디자인"], clicks: 3, impressions: 9, ctr: 0.3, position: 1 }] });
  };

  const res = await handleAnalytics(
    new Request("https://api.example.test/api/analytics/summary?range=custom&start=2026-04-13&end=2026-05-12&refresh=1", {
      headers: { cookie: await adminCookie() },
    }),
    {
      JWT_SECRET,
      GA4_PROPERTY_ID: "537274300",
      GSC_SITE_URL: "sc-domain:day1design.co.kr",
      GOOGLE_CLIENT_ID: "client",
      GOOGLE_CLIENT_SECRET: "secret",
      GA4_REFRESH_TOKEN: "refresh",
      GSC_REFRESH_TOKEN: "refresh",
    },
    {},
    services,
  );
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.stale, true);
  assert.equal(body.summary.visitors, 7);
  assert.equal(body.topPages.length, 1);
  assert.equal(services.snapshots.length, 1, "GA4 가 실패한 회차는 저장하지 않는다");
  assert.ok(body.errors.some((e) => e.source === "ga4"));
});

test("analytics summary skips an older stored snapshot that has no GA4 values", async () => {
  const services = createServices();
  const fields = (id, payload, createdAt) => ({
    id,
    fields: {
      RangeKey: "custom",
      StartDate: "2026-04-13",
      EndDate: "2026-05-12",
      Source: "google",
      Payload: JSON.stringify(payload),
      RawR2Key: "",
      CreatedAt: createdAt,
    },
  });
  // 목록은 최신순: 맨 앞이 GA4 타임아웃 회차, 그다음이 정상 회차다.
  services.snapshots.push(
    fields(
      "recPartial",
      { ok: true, configured: { ga4: true, gsc: true }, errors: [{ source: "ga4", code: "timeout" }], summary: { touches: 5 } },
      "2026-05-12T06:00:00.000Z",
    ),
    fields(
      "recGood",
      { ok: true, configured: { ga4: true, gsc: true }, errors: [], summary: { visitors: 11, pageviews: 20 } },
      "2026-05-12T00:00:00.000Z",
    ),
  );
  globalThis.fetch = async () => new Response("fail", { status: 500 });

  const res = await handleAnalytics(
    new Request("https://api.example.test/api/analytics/summary?range=custom&start=2026-04-13&end=2026-05-12", {
      headers: { cookie: await adminCookie() },
    }),
    {
      JWT_SECRET,
      GA4_PROPERTY_ID: "537274300",
      GOOGLE_CLIENT_ID: "client",
      GOOGLE_CLIENT_SECRET: "secret",
      GA4_REFRESH_TOKEN: "refresh",
    },
    {},
    services,
  );
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.summary.visitors, 11);
  assert.equal(body.persisted.id, "recGood");
});

test("analytics summary does not call Google again for 10 minutes after a GA4 failure", async () => {
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(req) {
        const hit = store.get(req.url);
        return hit ? new Response(hit) : undefined;
      },
      async put(req, res) {
        store.set(req.url, await res.text());
      },
    },
  };
  try {
    const services = createServices();
    let googleCalls = 0;
    globalThis.fetch = async (url) => {
      const href = String(url);
      if (href.includes("googleapis.com")) googleCalls += 1;
      if (href === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "access-token" });
      }
      throw new Error("The operation was aborted due to timeout");
    };
    const env = {
      JWT_SECRET,
      GA4_PROPERTY_ID: "537274300",
      GOOGLE_CLIENT_ID: "client",
      GOOGLE_CLIENT_SECRET: "secret",
      GA4_REFRESH_TOKEN: "refresh",
    };
    const ask = async (refresh = "") =>
      handleAnalytics(
        new Request(`https://api.example.test/api/analytics/summary?range=custom&start=2026-04-13&end=2026-05-12${refresh}`, {
          headers: { cookie: await adminCookie() },
        }),
        env,
        {},
        services,
      );

    assert.equal((await ask()).status, 200);
    const afterFirst = googleCalls;
    assert.ok(afterFirst > 0, "첫 요청은 구글을 부른다");
    assert.equal((await ask()).status, 200);
    assert.equal((await ask()).status, 200);
    assert.equal(googleCalls, afterFirst, "실패 직후 같은 기간 요청은 구글을 다시 부르지 않는다");
    await ask("&refresh=1");
    assert.ok(googleCalls > afterFirst, "수동 새로고침은 한 번 다시 묻는다");
    assert.equal(services.snapshots.length, 0, "실패 회차는 저장하지 않는다");
  } finally {
    delete globalThis.caches;
  }
});

test("analytics visit stores IP-derived location in D1 with one batch and no per-visit R2 object", async () => {
  const db = createVisitorDb();
  const services = createServices();
  const waitUntil = [];
  const res = await handleAnalytics(
    visitorRequest("Seoul", "203.0.113.45"),
    { DB: db, JWT_SECRET },
    { waitUntil: (task) => waitUntil.push(task) },
    services,
  );
  const body = await res.json();
  await Promise.all(waitUntil);

  assert.equal(res.status, 200);
  assert.equal(body.tracked, true);
  assert.equal(db.events.length, 1);
  assert.equal(db.events[0].City, "Seoul");
  assert.equal(db.events[0].IpPrefix, "203.0.113.0/24");
  assert.notEqual(db.events[0].IpHash, "");
  assert.equal(db.events[0].IP, undefined);
  // 2026-12-02: 방문마다 R2 원본을 쓰던 것을 멈췄다(같은 내용이 D1 에 있고 R2 원본을 읽는 곳이 없다)
  assert.equal(services.raw.length, 0);
  assert.equal(db.events[0].RawR2Key, "");
  // 같은 시간·같은 IP 의 두 번째 방문은 방문 수만 늘고 고유 IP 는 그대로다
  await handleAnalytics(
    visitorRequest("Seoul", "203.0.113.45"),
    { DB: db, JWT_SECRET },
    { waitUntil: (task) => waitUntil.push(task) },
    services,
  );
  const [row] = Array.from(db.hourly.values());
  assert.equal(row.Visits, 2);
  assert.equal(row.UniqueIps, 1);
});

test("visitor locations endpoint returns only the top five locations", async () => {
  const db = createVisitorDb();
  const services = createServices();
  const counts = [
    ["Seoul", 6],
    ["Busan", 5],
    ["Incheon", 4],
    ["Daegu", 3],
    ["Daejeon", 2],
    ["Jeju", 1],
  ];

  for (let cityIndex = 0; cityIndex < counts.length; cityIndex++) {
    const [city, count] = counts[cityIndex];
    for (let i = 0; i < count; i++) {
      await handleAnalytics(
        visitorRequest(city, `203.0.${cityIndex}.${i + 1}`),
        { DB: db, JWT_SECRET },
        { waitUntil() {} },
        services,
      );
    }
  }

  // 지역 수와 상관없이 쿼리 2회(상위 지역 + 시간대 합계). 예전에는 1 + 지역 수(6회)였다.
  const prepare = db.prepare.bind(db);
  let queries = 0;
  db.prepare = (sql) => {
    queries += 1;
    return prepare(sql);
  };
  const res = await handleAnalytics(
    new Request("https://api.example.test/api/analytics/visitor-locations?range=all", {
      headers: { cookie: await adminCookie() },
    }),
    { DB: db, JWT_SECRET },
    {},
    services,
  );
  const body = await res.json();
  db.prepare = prepare;

  assert.equal(res.status, 200);
  assert.equal(queries, 2);
  assert.equal(body.topLocations.length, 5);
  assert.deepEqual(
    body.topLocations.map((row) => row.city),
    ["Seoul", "Busan", "Incheon", "Daegu", "Daejeon"],
  );
  assert.equal(body.topLocations.some((row) => row.city === "Jeju"), false);
  assert.equal(body.topLocations[0].visits, 6);
  assert.match(body.topLocations[0].peakHourLabel, /시$/);
});

test("visitor location detail returns cumulative, monthly daily, and masked event logs", async () => {
  const db = createVisitorDb();
  const services = createServices();

  await handleAnalytics(
    visitorRequest("Seoul", "203.0.113.42"),
    { DB: db, JWT_SECRET },
    { waitUntil() {} },
    services,
  );
  await handleAnalytics(
    visitorRequest("Busan", "203.0.114.10"),
    { DB: db, JWT_SECRET },
    { waitUntil() {} },
    services,
  );

  const res = await handleAnalytics(
    new Request(
      "https://api.example.test/api/analytics/visitor-locations/detail?range=all",
      { headers: { cookie: await adminCookie() } },
    ),
    { DB: db, JWT_SECRET },
    {},
    services,
  );
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.configured, true);
  assert.equal(body.cumulative.visits, 2);
  assert.equal(body.cumulative.uniqueIps, 2);
  assert.equal(body.cumulative.locations, 2);
  assert.equal(body.topLocations.length, 2);
  assert.equal(body.months.length, 1);
  assert.equal(body.months[0].days[0].visits, 2);
  assert.equal(body.recentEvents.length, 2);
  assert.match(body.recentEvents[0].ipPrefix, /^203\.0\.\d+\.0\/24$/);
  assert.equal(body.recentEvents[0].ipHash, undefined);
});
