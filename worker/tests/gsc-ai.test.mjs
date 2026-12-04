// ╔══════════════════════════════════════════════════════════════════════╗
// ║  서치콘솔 생성형 AI 수치 수신·요약 회귀 가드                            ║
// ║                                                                       ║
// ║  수집기 경로(GET /api/gsc-ai/state, POST /api/gsc-ai/ingest)는 맥미니1   ║
// ║  수집기의 시크릿 헤더로만 열린다. daily 수신은 값이 바뀐 행만 쓰고,      ║
// ║  같은 요청을 다시 보내면 수신 기록 1행 말고는 쓰지 않는다. 실패 보고는   ║
// ║  기록과 알림을 남긴다. 요약(GET /api/analytics/gsc-ai)은 관리자 인증이   ║
// ║  필수이고, 표는 선택 기간의 날짜별 행만 합친다.                          ║
// ╚══════════════════════════════════════════════════════════════════════╝
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";

import worker from "../src/index.js";
import { sign as signJwt } from "../src/lib/jwt.js";
import {
  canonicalPagePath,
  handleGscAiCollector,
  handleGscAiSummary,
} from "../src/routes/gsc-ai.js";

const SECRET = "gsc-ai-test-secret";
const JWT_SECRET = "gsc-ai-jwt-secret";
const MIGRATIONS = ["0110_gsc_ai.sql", "0111_gsc_ai_day_breakdown.sql"].map(
  (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"),
);
const WEB_PAGE_ROW_LIMIT = 25000;

// 서치콘솔 API 목업이 돌려주는 구글 웹검색 전체. 요청의 startDate~endDate 안의 날만 준다
const WEB_DAYS = [
  ["2026-11-26", 20, 300],
  ["2026-11-27", 25, 310],
  ["2026-11-28", 30, 320],
];
const WEB_PAGES = [
  ["2026-11-26", "https://day1design.co.kr/", 30, 440],
  [
    "2026-11-26",
    "https://www.day1design.co.kr/pages/community-detail?idx=169187877",
    3,
    100,
  ],
  ["2026-11-26", "https://day1design.co.kr/pages/about", 4, 105],
  ["2026-11-27", "https://day1design.co.kr/", 30, 440],
  [
    "2026-11-27",
    "https://day1design.co.kr/pages/community-detail.html?bmode=view&idx=169187877",
    1,
    73,
  ],
  ["2026-11-27", "https://day1design.co.kr/pages/about", 4, 105],
  ["2026-11-28", "https://day1design.co.kr/", 30, 439],
  ["2026-11-28", "https://day1design.co.kr/pages/about", 4, 105],
];

// 수집기가 보내는 날짜별 AI 표. 3일 합계는 홈 8/201, 커뮤니티 글 1/16(주소 변형 2개),
// 견적문의 2/24, 한국 11/365, 미국 1/9, 데스크톱 7/253, 모바일 7/116 이다
const AI_DAYS = [
  {
    date: "2026-11-26",
    clicks: 1,
    impressions: 10,
    pages: [
      { key: "https://day1design.co.kr/", clicks: 3, impressions: 70 },
      {
        key: "https://day1design.co.kr/pages/community-detail?idx=169187877",
        clicks: 0,
        impressions: 10,
      },
    ],
    countries: [{ key: "South Korea", clicks: 4, impressions: 120 }],
    devices: [
      { key: "Desktop", clicks: 3, impressions: 90 },
      { key: "Mobile", clicks: 1, impressions: 40 },
    ],
  },
  {
    date: "2026-11-27",
    clicks: 0,
    impressions: 7,
    pages: [
      { key: "https://day1design.co.kr/", clicks: 2, impressions: 61 },
      {
        key: "https://day1design.co.kr/pages/community-detail?bmode=view&idx=169187877",
        clicks: 1,
        impressions: 6,
      },
      {
        key: "https://day1design.co.kr/pages/estimates",
        clicks: 0,
        impressions: 4,
      },
    ],
    countries: [
      { key: "South Korea", clicks: 3, impressions: 115 },
      { key: "United States", clicks: 1, impressions: 9 },
    ],
    devices: [
      { key: "Desktop", clicks: 2, impressions: 80 },
      { key: "Mobile", clicks: 2, impressions: 36 },
    ],
  },
  {
    date: "2026-11-28",
    clicks: 2,
    impressions: 12,
    pages: [
      { key: "https://day1design.co.kr/", clicks: 3, impressions: 70 },
      {
        key: "https://day1design.co.kr/pages/estimates",
        clicks: 2,
        impressions: 20,
      },
    ],
    countries: [{ key: "South Korea", clicks: 4, impressions: 130 }],
    devices: [
      { key: "Desktop", clicks: 2, impressions: 83 },
      { key: "Mobile", clicks: 4, impressions: 40 },
    ],
  },
];

let previousFetch;
let previousCaches;
let fetchCalls;
let gscFails;
let webPages;
let webFiller;
let cacheStore;

beforeEach(() => {
  previousFetch = globalThis.fetch;
  previousCaches = globalThis.caches;
  fetchCalls = [];
  gscFails = false;
  webPages = WEB_PAGES;
  webFiller = 0;
  cacheStore = new Map();
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    const body = init.body ? String(init.body) : "";
    fetchCalls.push({ url, body });
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return Response.json({ access_token: "access-token" });
    }
    if (url.includes("/searchAnalytics/query")) {
      if (gscFails) return new Response("forbidden", { status: 403 });
      const req = JSON.parse(body);
      const inRange = (date) => date >= req.startDate && date <= req.endDate;
      if (req.dimensions.length === 1 && req.dimensions[0] === "date") {
        return Response.json({
          rows: WEB_DAYS.filter(([date]) => inRange(date)).map(
            ([date, clicks, impressions]) => ({
              keys: [date],
              clicks,
              impressions,
            }),
          ),
        });
      }
      const rows = webPages
        .filter(([date]) => inRange(date))
        .map(([date, page, clicks, impressions]) => ({
          keys: [date, page],
          clicks,
          impressions,
        }));
      // 행 상한에 닿은 응답을 흉내 낸다. 범위 밖 날짜라 저장되지는 않고 개수만 채운다
      for (let i = 0; i < webFiller; i += 1) {
        rows.push({
          keys: ["1999-01-01", `https://day1design.co.kr/filler-${i}`],
          clicks: 0,
          impressions: 1,
        });
      }
      return Response.json({ rows });
    }
    if (url.startsWith("https://api.telegram.org/")) {
      return Response.json({ ok: true });
    }
    return new Response("unexpected", { status: 599 });
  };
  globalThis.caches = {
    default: {
      async match(request) {
        const text = cacheStore.get(String(request.url || request));
        return text === undefined ? undefined : new Response(text);
      },
      async put(request, response) {
        cacheStore.set(String(request.url || request), await response.text());
      },
      async delete() {
        return true;
      },
    },
  };
});

afterEach(() => {
  globalThis.fetch = previousFetch;
  globalThis.caches = previousCaches;
});

// node:sqlite 위에 D1 의 prepare/bind/first/all/run/batch 를 얹은 목업.
// batch 결과에도 D1 처럼 meta.changes(실제로 바뀐 행 수)를 담는다
function d1(sqlite, observe = () => {}) {
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind(...values) {
      return stmt(sql, values);
    },
    async first() {
      observe(sql);
      return sqlite.prepare(sql).get(...args) || null;
    },
    async all() {
      observe(sql);
      return { results: sqlite.prepare(sql).all(...args) };
    },
    async run() {
      observe(sql);
      const result = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(result.changes || 0) } };
    },
  });
  return {
    prepare: (sql) => stmt(sql),
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const out = statements.map((s) => {
          observe(s.sql);
          const prepared = sqlite.prepare(s.sql);
          if (/^\s*SELECT/i.test(s.sql)) {
            return { results: prepared.all(...s.args), meta: { changes: 0 } };
          }
          const result = prepared.run(...s.args);
          return { results: [], meta: { changes: Number(result.changes || 0) } };
        });
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const sql of MIGRATIONS) sqlite.exec(sql);
  sqlite.exec(`
    CREATE TABLE AnalyticsSessionDays(DayKey TEXT, SessionId TEXT, Pageviews INTEGER, Referrer TEXT, UtmSource TEXT, PRIMARY KEY(DayKey, SessionId));
    CREATE TABLE Estimates(id TEXT PRIMARY KEY, SubmittedAt TEXT, Status TEXT, Source TEXT, FirstReferrer TEXT, UtmSource TEXT);
    CREATE TABLE Community(id TEXT PRIMARY KEY, Idx TEXT UNIQUE, Title TEXT);
    INSERT INTO Community VALUES('c1', '169187877', '분당 정자동 로얄팰리스 50평대 아파트 디자인 컨셉 제안');
  `);
  const sqlLog = [];
  return { sqlite, sqlLog, DB: d1(sqlite, (sql) => sqlLog.push(sql)) };
}

function makeEnv(DB, extra = {}) {
  return {
    DB,
    GSC_AI_INGEST_SECRET: SECRET,
    JWT_SECRET,
    GOOGLE_CLIENT_ID: "client-id",
    GOOGLE_CLIENT_SECRET: "client-secret",
    GSC_REFRESH_TOKEN: "refresh-token",
    GSC_SITE_URL: "sc-domain:day1design.co.kr",
    TELEGRAM_BOT_TOKEN: "bot-token",
    TELEGRAM_CHAT_ID: "-1000000000000",
    ...extra,
  };
}

function makeCtx() {
  const tasks = [];
  return {
    tasks,
    waitUntil(promise) {
      tasks.push(promise);
    },
  };
}

function payload(overrides = {}) {
  return {
    status: "ok",
    reason: null,
    kind: "daily",
    collectedAt: "2026-12-04T01:02:00.000Z",
    days: structuredClone(AI_DAYS),
    ...overrides,
  };
}

function emptyDay(date) {
  return {
    date,
    clicks: 0,
    impressions: 0,
    pages: [],
    countries: [],
    devices: [],
  };
}

function dateAt(offset) {
  return new Date(Date.UTC(2026, 0, 1 + offset)).toISOString().slice(0, 10);
}

function ingestRequest(body, { secret = SECRET, contentType } = {}) {
  const headers = { "content-type": contentType || "application/json" };
  if (secret !== null) headers["x-gsc-ai-secret"] = secret;
  return new Request("https://api.day1design.co.kr/api/gsc-ai/ingest", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function stateRequest({ secret = SECRET, method = "GET" } = {}) {
  const headers = {};
  if (secret !== null) headers["x-gsc-ai-secret"] = secret;
  return new Request("https://api.day1design.co.kr/api/gsc-ai/state", {
    method,
    headers,
  });
}

async function summaryRequest(query, { auth = true } = {}) {
  const headers = {};
  if (auth) {
    headers.authorization = `Bearer ${await signJwt({ sub: "admin" }, JWT_SECRET, 3600)}`;
  }
  return new Request(
    `https://api.day1design.co.kr/api/analytics/gsc-ai${query}`,
    { headers },
  );
}

async function ingest(env, body, ctx = makeCtx()) {
  const res = await handleGscAiCollector(ingestRequest(body), env, ctx);
  await Promise.all(ctx.tasks);
  return res;
}

async function summary(env, query) {
  const res = await handleGscAiSummary(
    await summaryRequest(query),
    env,
    makeCtx(),
  );
  assert.equal(res.status, 200);
  return res.json();
}

function count(sqlite, sql, ...args) {
  return Number(sqlite.prepare(sql).get(...args).n);
}

function totalChanges(sqlite) {
  return Number(sqlite.prepare("SELECT total_changes() AS n").get().n);
}

function gscQueries() {
  return fetchCalls
    .filter((call) => call.url.includes("/searchAnalytics/query"))
    .map((call) => JSON.parse(call.body));
}

// ── 수집기 경로 인증 ─────────────────────────────────────────

test("[invariant] 수신: 시크릿 헤더가 없거나 틀리면 401 이고 아무것도 쓰지 않는다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);

  const missing = await handleGscAiCollector(
    ingestRequest(payload(), { secret: null }),
    env,
    makeCtx(),
  );
  assert.equal(missing.status, 401);

  const wrong = await handleGscAiCollector(
    ingestRequest(payload(), { secret: "not-the-secret" }),
    env,
    makeCtx(),
  );
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { ok: false, error: "Unauthorized" });

  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily"), 0);
  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscAiDayBreakdown"), 0);
  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscAiIngestLog"), 0);
});

test("[invariant] 수집기 경로: 워커에 시크릿이 설정되지 않았으면 열어 두지 않고 500", async () => {
  const { DB } = fixture();
  const env = makeEnv(DB, { GSC_AI_INGEST_SECRET: "" });
  for (const request of [ingestRequest(payload()), stateRequest()]) {
    const res = await handleGscAiCollector(request, env, makeCtx());
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.ok(!JSON.stringify(body).includes("GSC_AI_INGEST_SECRET"));
  }
});

// ── 마지막 저장일 ────────────────────────────────────────────

test("[invariant] 상태: 시크릿이 없거나 틀리면 401, GET 이 아니면 405", async () => {
  const { DB } = fixture();
  const env = makeEnv(DB);
  const missing = await handleGscAiCollector(
    stateRequest({ secret: null }),
    env,
    makeCtx(),
  );
  assert.equal(missing.status, 401);
  const wrong = await handleGscAiCollector(
    stateRequest({ secret: "not-the-secret" }),
    env,
    makeCtx(),
  );
  assert.equal(wrong.status, 401);
  const post = await handleGscAiCollector(
    stateRequest({ method: "POST" }),
    env,
    makeCtx(),
  );
  assert.equal(post.status, 405);
});

test("상태: daily 저장 전에는 lastDay 가 null 이고, 저장 뒤에는 daily 가 저장한 마지막 날이다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);
  const state = async () => {
    const res = await handleGscAiCollector(stateRequest(), env, makeCtx());
    assert.equal(res.status, 200);
    return res.json();
  };

  assert.deepEqual(await state(), {
    ok: true,
    lastDay: null,
    revisitDays: 7,
  });

  // 0110 rolling 수신이 남긴 일별 행만 있으면 날짜별 표가 없으므로 처음부터 다시 받게 한다
  sqlite.exec(`
    INSERT INTO GscDaily(Day, Surface, Clicks, Impressions, UpdatedAt) VALUES('2026-11-30', 'ai', 1, 10, '');
    INSERT INTO GscAiIngestLog(ReceivedAt, CollectedAt, Kind, PeriodStart, PeriodEnd, Status, Reason, Rows)
      VALUES('2026-12-03T01:00:00.000Z', '', 'rolling', '2026-09-01', '2026-11-30', 'ok', '', 10);
  `);
  assert.equal((await state()).lastDay, null);

  // 실패한 daily 수신은 저장한 날이 없으므로 세지 않는다
  await ingest(env, {
    status: "failed",
    reason: "login_expired",
    kind: "daily",
    days: [],
  });
  assert.equal((await state()).lastDay, null);

  // 처음 몰아 받기를 오래된 날짜부터 나눠 보내도 rolling 의 마지막 날(11-30)로 건너뛰지 않는다
  await ingest(env, payload({ days: structuredClone(AI_DAYS.slice(0, 2)) }));
  assert.equal((await state()).lastDay, "2026-11-27");

  await ingest(env, payload());
  assert.deepEqual(await state(), {
    ok: true,
    lastDay: "2026-11-28",
    revisitDays: 7,
  });
});

// ── 수신 형식 ────────────────────────────────────────────────

test("수신: JSON 이 아니면 415, 깨진 JSON·형식 오류는 400 이며 수신 기록에 남긴다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);

  const wrongType = await handleGscAiCollector(
    ingestRequest(payload(), { contentType: "text/plain" }),
    env,
    makeCtx(),
  );
  assert.equal(wrongType.status, 415);

  const broken = await handleGscAiCollector(
    ingestRequest("{not json"),
    env,
    makeCtx(),
  );
  assert.equal(broken.status, 400);

  const withDay0 = (patch) => {
    const body = payload();
    patch(body.days[0], body);
    return body;
  };
  const invalidCases = [
    [payload({ kind: "rolling" }), "kind"],
    [payload({ collectedAt: undefined }), "collectedAt"],
    [payload({ days: null }), "days"],
    [
      payload({ days: Array.from({ length: 101 }, (_, i) => emptyDay(dateAt(i))) }),
      "days",
    ],
    [withDay0((d) => (d.date = "2026-13-01")), "days[0].date"],
    [
      payload({ days: [emptyDay("2026-11-26"), emptyDay("2026-11-26")] }),
      "days[1].duplicate",
    ],
    [withDay0((d) => (d.clicks = -1)), "days[0].counts"],
    [withDay0((d) => delete d.countries), "days[0].countries"],
    [
      withDay0((d) => (d.pages[0].key = "x".repeat(501))),
      "days[0].pages[0].key",
    ],
    [
      withDay0((d) => (d.pages[1].key = d.pages[0].key)),
      "days[0].pages[1].duplicate",
    ],
    [
      withDay0(
        (d) =>
          (d.pages = Array.from({ length: 1001 }, (_, i) => ({
            key: `https://day1design.co.kr/p${i}`,
            clicks: 0,
            impressions: 1,
          }))),
      ),
      "days[0].pages",
    ],
  ];
  for (const [body] of invalidCases) {
    const res = await handleGscAiCollector(ingestRequest(body), env, makeCtx());
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { ok: false, error: "Invalid payload" });
  }

  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily"), 0);
  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscAiDayBreakdown"), 0);
  const logs = sqlite
    .prepare("SELECT Status, Reason FROM GscAiIngestLog ORDER BY Id")
    .all();
  assert.ok(logs.every((row) => row.Status === "failed"));
  assert.deepEqual(
    logs.map((row) => row.Reason),
    [
      "invalid_json",
      ...invalidCases.map(([, field]) => `invalid_payload:${field}`),
    ],
  );
});

// ── daily 저장 ───────────────────────────────────────────────

test("[invariant] 수신: daily 표를 날짜별로 저장하고 받은 날짜 범위의 웹검색을 2번만 조회한다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);

  const res = await ingest(env, payload());
  assert.equal(res.status, 200);
  // AI 일별 3 + AI 표 17(5·7·5) + 웹 일별 3 + 웹 페이지 8(3·3·2)
  assert.deepEqual(await res.json(), { ok: true, days: 3, changed: 31 });

  assert.equal(
    count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily WHERE Surface = 'ai'"),
    3,
  );
  assert.equal(
    count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily WHERE Surface = 'web'"),
    3,
  );
  const perDay = sqlite
    .prepare(
      "SELECT Day, Dim, COUNT(*) AS n FROM GscAiDayBreakdown GROUP BY Day, Dim ORDER BY Day, Dim",
    )
    .all()
    .map((row) => `${row.Day} ${row.Dim} ${row.n}`);
  assert.deepEqual(perDay, [
    "2026-11-26 country 1",
    "2026-11-26 device 2",
    "2026-11-26 page 2",
    "2026-11-26 web_page 3",
    "2026-11-27 country 2",
    "2026-11-27 device 2",
    "2026-11-27 page 3",
    "2026-11-27 web_page 3",
    "2026-11-28 country 1",
    "2026-11-28 device 2",
    "2026-11-28 page 2",
    "2026-11-28 web_page 2",
  ]);
  assert.deepEqual(
    {
      ...sqlite
        .prepare(
          "SELECT Clicks, Impressions FROM GscAiDayBreakdown WHERE Day = '2026-11-27' AND Dim = 'country' AND KeyName = 'United States'",
        )
        .get(),
    },
    { Clicks: 1, Impressions: 9 },
  );

  const queries = gscQueries();
  assert.equal(queries.length, 2);
  assert.deepEqual(
    queries.map((q) => q.dimensions.join("+")).sort(),
    ["date", "date+page"],
  );
  for (const q of queries) {
    assert.equal(q.startDate, "2026-11-26");
    assert.equal(q.endDate, "2026-11-28");
    assert.equal(q.dataState, "all");
    assert.equal(q.type, "web");
  }
  assert.equal(
    queries.find((q) => q.dimensions.length === 2).rowLimit,
    WEB_PAGE_ROW_LIMIT,
  );

  const log = sqlite
    .prepare(
      "SELECT Kind, PeriodStart, PeriodEnd, Status, Reason, Rows FROM GscAiIngestLog",
    )
    .get();
  assert.deepEqual(
    { ...log },
    {
      Kind: "daily",
      PeriodStart: "2026-11-26",
      PeriodEnd: "2026-11-28",
      Status: "ok",
      Reason: "",
      Rows: 31,
    },
  );
});

test("[invariant] 수신: 같은 요청을 다시 보내면 수신 기록 1행 말고는 쓰지 않는다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);
  await ingest(env, payload());

  const before = totalChanges(sqlite);
  const again = await ingest(env, payload());
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ok: true, days: 3, changed: 0 });
  assert.equal(totalChanges(sqlite) - before, 1);

  // 값 하나가 바뀌면 그 행만 쓴다
  const changed = payload();
  changed.days[2].pages[1].clicks = 3;
  const beforeChange = totalChanges(sqlite);
  const third = await ingest(env, changed);
  assert.deepEqual(await third.json(), { ok: true, days: 3, changed: 1 });
  assert.equal(totalChanges(sqlite) - beforeChange, 2);

  assert.deepEqual(
    sqlite
      .prepare("SELECT Rows FROM GscAiIngestLog ORDER BY Id")
      .all()
      .map((row) => row.Rows),
    [31, 0, 1],
  );
});

test("수신: 이번에 오지 않은 key 는 그날 그 표에서만 지운다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);
  await ingest(env, payload());

  const day27 = structuredClone(AI_DAYS[1]);
  day27.pages = day27.pages.slice(0, 1);
  day27.countries = day27.countries.slice(0, 1);
  const res = await ingest(env, payload({ days: [day27] }));
  // 페이지 2행 + 국가 1행 삭제. 일별 합계와 웹검색은 그대로다
  assert.deepEqual(await res.json(), { ok: true, days: 1, changed: 3 });

  assert.deepEqual(
    sqlite
      .prepare(
        "SELECT KeyName FROM GscAiDayBreakdown WHERE Day = '2026-11-27' AND Dim IN ('page', 'country') ORDER BY Dim, KeyName",
      )
      .all()
      .map((row) => row.KeyName),
    ["South Korea", "https://day1design.co.kr/"],
  );
  for (const day of ["2026-11-26", "2026-11-28"]) {
    assert.equal(
      count(
        sqlite,
        "SELECT COUNT(*) AS n FROM GscAiDayBreakdown WHERE Day = ? AND Dim <> 'web_page'",
        day,
      ),
      5,
    );
  }
  assert.equal(
    count(
      sqlite,
      "SELECT COUNT(*) AS n FROM GscAiDayBreakdown WHERE Day = '2026-11-27' AND Dim = 'web_page'",
    ),
    3,
  );
});

test("수신: 노출 0인 날은 빈 표로 받아 그날 행을 비우고, 날짜 100개까지 한 번에 받는다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);
  await ingest(env, payload());

  const zero = await ingest(env, payload({ days: [emptyDay("2026-11-28")] }));
  assert.equal(zero.status, 200);
  // 일별 합계 1행 수정 + 그날 AI 표 5행 삭제
  assert.deepEqual(await zero.json(), { ok: true, days: 1, changed: 6 });
  assert.deepEqual(
    {
      ...sqlite
        .prepare(
          "SELECT Clicks, Impressions FROM GscDaily WHERE Day = '2026-11-28' AND Surface = 'ai'",
        )
        .get(),
    },
    { Clicks: 0, Impressions: 0 },
  );
  assert.equal(
    count(
      sqlite,
      "SELECT COUNT(*) AS n FROM GscAiDayBreakdown WHERE Day = '2026-11-28' AND Dim <> 'web_page'",
    ),
    0,
  );
  // 웹검색 페이지는 서치콘솔 API 가 그날 값을 주므로 그대로 남는다
  assert.equal(
    count(
      sqlite,
      "SELECT COUNT(*) AS n FROM GscAiDayBreakdown WHERE Day = '2026-11-28' AND Dim = 'web_page'",
    ),
    2,
  );

  const hundred = await ingest(
    env,
    payload({ days: Array.from({ length: 100 }, (_, i) => emptyDay(dateAt(i))) }),
  );
  assert.equal(hundred.status, 200);
  assert.deepEqual(await hundred.json(), { ok: true, days: 100, changed: 100 });
  assert.equal(
    count(
      sqlite,
      "SELECT COUNT(*) AS n FROM GscDaily WHERE Surface = 'ai' AND Day BETWEEN ? AND ?",
      dateAt(0),
      dateAt(99),
    ),
    100,
  );
});

test("수신: 웹검색 페이지 조회가 행 상한에 닿으면 넣기만 하고 지우지 않는다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);
  await ingest(env, payload());

  webPages = WEB_PAGES.filter(
    ([date, page]) => !(date === "2026-11-28" && page.endsWith("/about")),
  );
  webFiller = WEB_PAGE_ROW_LIMIT;
  const res = await ingest(env, payload({ days: [AI_DAYS[2]] }));
  assert.equal(res.status, 200);
  assert.equal(
    count(
      sqlite,
      "SELECT COUNT(*) AS n FROM GscAiDayBreakdown WHERE Day = '2026-11-28' AND Dim = 'web_page'",
    ),
    2,
  );
  const log = sqlite
    .prepare("SELECT Status, Reason FROM GscAiIngestLog ORDER BY Id DESC")
    .get();
  assert.equal(log.Status, "ok");
  assert.equal(log.Reason, "web_page_truncated");
});

test("수신: 서치콘솔 웹검색 조회가 실패해도 AI 수치는 저장하고 성공으로 둔다", async () => {
  const { sqlite, DB } = fixture();
  gscFails = true;
  const res = await ingest(makeEnv(DB), payload());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, days: 3, changed: 20 });
  assert.equal(
    count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily WHERE Surface = 'ai'"),
    3,
  );
  assert.equal(
    count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily WHERE Surface = 'web'"),
    0,
  );
  assert.equal(
    count(
      sqlite,
      "SELECT COUNT(*) AS n FROM GscAiDayBreakdown WHERE Dim = 'web_page'",
    ),
    0,
  );
  const log = sqlite.prepare("SELECT Status, Reason FROM GscAiIngestLog").get();
  assert.equal(log.Status, "ok");
  assert.equal(log.Reason, "web_failed:gsc_query_403");
});

test("수신: 웹검색 OAuth 가 없으면 조회 없이 AI 만 저장하고 이유를 기록한다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB, { GSC_REFRESH_TOKEN: "", GOOGLE_REFRESH_TOKEN: "" });
  const res = await ingest(env, payload());
  assert.equal(res.status, 200);
  assert.equal(fetchCalls.length, 0);
  assert.equal(
    count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily WHERE Surface = 'ai'"),
    3,
  );
  const log = sqlite.prepare("SELECT Reason FROM GscAiIngestLog").get();
  assert.equal(log.Reason, "web_not_configured");
});

test("[invariant] 수신: failed 보고는 수신 기록에 남기고 네임태그를 붙여 텔레그램으로 알린다", async () => {
  const { sqlite, DB } = fixture();
  const res = await ingest(makeEnv(DB), {
    status: "failed",
    reason: "login_expired <script>",
    kind: "daily",
    collectedAt: "2026-12-04T01:00:00.000Z",
    days: [],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, days: 0, changed: 0 });

  const log = sqlite
    .prepare("SELECT Status, Reason, Kind, CollectedAt FROM GscAiIngestLog")
    .get();
  assert.equal(log.Status, "failed");
  assert.equal(log.Reason, "login_expired <script>");
  assert.equal(log.Kind, "daily");
  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily"), 0);
  assert.equal(gscQueries().length, 0);

  const telegram = fetchCalls.filter((call) =>
    call.url.startsWith("https://api.telegram.org/"),
  );
  assert.equal(telegram.length, 1);
  const text = JSON.parse(telegram[0].body).text;
  assert.match(text, /\[day1design\/gsc-ai\]/);
  assert.match(text, /login_expired &lt;script&gt;/);
});

// ── 요약 ────────────────────────────────────────────────────

test("[invariant] 요약: 관리자 인증이 없으면 401", async () => {
  const { DB } = fixture();
  const res = await handleGscAiSummary(
    await summaryRequest("?days=30", { auth: false }),
    makeEnv(DB),
    makeCtx(),
  );
  assert.equal(res.status, 401);
});

test("요약: 커뮤니티 주소 변형을 idx 로 합치고 제목·웹검색 수치를 붙인다", async () => {
  const { DB } = fixture();
  const env = makeEnv(DB);
  await ingest(env, payload());

  const body = await summary(env, "?days=3");
  assert.equal(body.ok, true);
  assert.deepEqual(body.range, { start: "2026-11-26", end: "2026-11-28" });
  assert.deepEqual(body.ai, { clicks: 3, impressions: 29, ctr: 0.1034 });
  assert.deepEqual(body.web, { clicks: 75, impressions: 930, ctr: 0.0806 });
  assert.equal(body.breakdown.periodStart, "2026-11-26");
  assert.equal(body.breakdown.periodEnd, "2026-11-28");

  assert.deepEqual(body.breakdown.pages, [
    {
      path: "/",
      title: "홈",
      clicks: 8,
      impressions: 201,
      webClicks: 90,
      webImpressions: 1319,
    },
    {
      path: "/pages/estimates",
      title: "견적문의",
      clicks: 2,
      impressions: 24,
      webClicks: 0,
      webImpressions: 0,
    },
    {
      path: "/pages/community-detail?idx=169187877",
      title: "분당 정자동 로얄팰리스 50평대 아파트 디자인 컨셉 제안",
      clicks: 1,
      impressions: 16,
      webClicks: 4,
      webImpressions: 173,
    },
  ]);
  assert.deepEqual(body.breakdown.countries, [
    { key: "South Korea", clicks: 11, impressions: 365 },
    { key: "United States", clicks: 1, impressions: 9 },
  ]);
  assert.deepEqual(body.breakdown.devices, [
    { key: "Desktop", clicks: 7, impressions: 253 },
    { key: "Mobile", clicks: 7, impressions: 116 },
  ]);
});

test("요약: 표는 선택 기간의 날짜별 행만 합친다", async () => {
  const { DB } = fixture();
  const env = makeEnv(DB);
  await ingest(env, payload());

  const body = await summary(env, "?start=2026-11-27&end=2026-11-28");
  assert.deepEqual(body.range, { start: "2026-11-27", end: "2026-11-28" });
  assert.deepEqual(body.ai, { clicks: 2, impressions: 19, ctr: 0.1053 });
  assert.deepEqual(body.web, { clicks: 55, impressions: 630, ctr: 0.0873 });
  assert.equal(body.breakdown.periodStart, "2026-11-27");
  assert.equal(body.breakdown.periodEnd, "2026-11-28");
  assert.deepEqual(body.breakdown.pages, [
    {
      path: "/",
      title: "홈",
      clicks: 5,
      impressions: 131,
      webClicks: 60,
      webImpressions: 879,
    },
    {
      path: "/pages/estimates",
      title: "견적문의",
      clicks: 2,
      impressions: 24,
      webClicks: 0,
      webImpressions: 0,
    },
    {
      path: "/pages/community-detail?idx=169187877",
      title: "분당 정자동 로얄팰리스 50평대 아파트 디자인 컨셉 제안",
      clicks: 1,
      impressions: 6,
      webClicks: 1,
      webImpressions: 73,
    },
  ]);
  assert.deepEqual(body.breakdown.countries, [
    { key: "South Korea", clicks: 7, impressions: 245 },
    { key: "United States", clicks: 1, impressions: 9 },
  ]);
  assert.deepEqual(body.breakdown.devices, [
    { key: "Desktop", clicks: 4, impressions: 163 },
    { key: "Mobile", clicks: 6, impressions: 76 },
  ]);

  // 기간 시작이 마지막 집계일보다 뒤면 표도 비고 기간은 null 이다
  const pending = await summary(env, "?start=2026-12-01&end=2026-12-03");
  assert.deepEqual(pending.range, { start: "2026-12-01", end: "2026-11-28" });
  assert.deepEqual(pending.breakdown, {
    periodStart: null,
    periodEnd: null,
    pages: [],
    countries: [],
    devices: [],
  });
});

test("요약: 페이지 주소 정규화 규칙", () => {
  assert.deepEqual(
    canonicalPagePath(
      "https://www.day1design.co.kr/pages/community-detail/?bmode=view&idx=16816073",
    ),
    { path: "/pages/community-detail?idx=16816073", idx: "16816073" },
  );
  assert.equal(
    canonicalPagePath("https://day1design.co.kr/pages/about.html").path,
    "/pages/about",
  );
  assert.equal(canonicalPagePath("https://day1design.co.kr/index.html").path, "/");
  assert.equal(
    canonicalPagePath("https://day1design.co.kr/pages/community-detail").path,
    "/pages/community-detail",
  );
});

test("요약: end 는 마지막 집계일로 잘리고 직전 기간·주별 합계·구글 밖 AI 유입이 맞다", async () => {
  const { sqlite, DB } = fixture();
  const insertDay = sqlite.prepare(
    "INSERT INTO GscDaily(Day, Surface, Clicks, Impressions, UpdatedAt) VALUES(?, ?, ?, ?, '')",
  );
  for (let d = 1; d <= 28; d += 1) {
    const day = `2026-11-${String(d).padStart(2, "0")}`;
    insertDay.run(day, "ai", 1, 10);
    insertDay.run(day, "web", 5, 100);
  }
  const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString();
  sqlite
    .prepare(
      "INSERT INTO GscAiIngestLog(ReceivedAt, CollectedAt, Kind, Status, Reason, Rows) VALUES(?, ?, 'daily', 'ok', '', 10)",
    )
    .run(twoDaysAgo, twoDaysAgo);
  sqlite
    .prepare(
      "INSERT INTO GscAiIngestLog(ReceivedAt, CollectedAt, Kind, Status, Reason, Rows) VALUES(?, '', 'daily', 'failed', 'login_expired', 0)",
    )
    .run(new Date().toISOString());

  sqlite.exec(`
    INSERT INTO AnalyticsSessionDays VALUES
      ('2026-11-16', 's1', 3, 'chatgpt.com', ''),
      ('2026-11-17', 's1', 1, 'chatgpt.com', ''),
      ('2026-11-18', 's2', 2, '', 'chatgpt.com'),
      ('2026-11-19', 's3', 1, 'www.perplexity.ai', ''),
      ('2026-11-20', 's4', 1, 'claude.ai', ''),
      ('2026-11-20', 's5', 1, 'www.google.com', ''),
      ('2026-11-21', 's6', 0, 'chatgpt.com', ''),
      ('2026-11-10', 's7', 2, 'chatgpt.com', '');
    INSERT INTO Estimates VALUES
      ('e1', '2026-11-20T03:00:00.000Z', '접수대기', '홈페이지', 'https://chatgpt.com/', ''),
      ('e2', '2026-11-21T03:00:00.000Z', '오류', '홈페이지', 'https://chatgpt.com/', ''),
      ('e3', '2026-11-22T03:00:00.000Z', '접수대기', '홈페이지', 'https://www.google.com/', ''),
      ('e4', '2026-11-10T03:00:00.000Z', '접수대기', '홈페이지', '', 'chatgpt.com');
  `);

  const body = await summary(makeEnv(DB), "?start=2026-11-15&end=2026-12-03");

  assert.equal(body.lastDataDate, "2026-11-28");
  assert.deepEqual(body.range, { start: "2026-11-15", end: "2026-11-28" });
  assert.deepEqual(body.ai, { clicks: 14, impressions: 140, ctr: 0.1 });
  assert.deepEqual(body.web, { clicks: 70, impressions: 1400, ctr: 0.05 });
  assert.deepEqual(body.prev, {
    ai: { clicks: 14, impressions: 140 },
    web: { clicks: 70, impressions: 1400 },
    range: { start: "2026-11-01", end: "2026-11-14" },
  });
  assert.deepEqual(body.weekly, [
    {
      weekStart: "2026-11-15",
      aiClicks: 7,
      aiImpressions: 70,
      webClicks: 35,
      webImpressions: 700,
    },
    {
      weekStart: "2026-11-22",
      aiClicks: 7,
      aiImpressions: 70,
      webClicks: 35,
      webImpressions: 700,
    },
  ]);
  assert.deepEqual(body.collector, {
    lastCollectedAt: twoDaysAgo,
    lastStatus: "failed",
    reason: "login_expired",
    staleDays: 2,
  });
  assert.deepEqual(body.external, {
    sessions: { chatgpt: 2, perplexity: 1, gemini: 0, copilot: 0, claude: 1 },
    total: 4,
    leads: 1,
  });
  assert.deepEqual(body.breakdown, {
    periodStart: "2026-11-15",
    periodEnd: "2026-11-28",
    pages: [],
    countries: [],
    devices: [],
  });
});

test("요약: 같은 기간은 다음 수신 전까지 다시 계산하지 않는다", async () => {
  const { sqlLog, DB } = fixture();
  const env = makeEnv(DB);
  await ingest(env, payload());

  const read = async () => {
    sqlLog.length = 0;
    const res = await handleGscAiSummary(
      await summaryRequest("?days=3"),
      env,
      makeCtx(),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    return res.json();
  };
  const first = await read();
  assert.ok(sqlLog.some((sql) => sql.includes("julianday")));
  const second = await read();
  assert.deepEqual(second, first);
  assert.ok(!sqlLog.some((sql) => sql.includes("julianday")));

  // 새 수신이 들어오면 버전이 바뀌어 다시 계산한다
  const changed = payload();
  changed.days[0].clicks = 9;
  await ingest(env, changed);
  const third = await read();
  assert.ok(sqlLog.some((sql) => sql.includes("julianday")));
  assert.equal(third.ai.clicks, 11);
});

test("인덱스: 표 합계는 (Dim, Day) 인덱스로 기간만 읽고, 날짜별 교체와 상태 조회도 전체를 훑지 않는다", async () => {
  const { sqlite, sqlLog, DB } = fixture();
  const env = makeEnv(DB);
  await ingest(env, payload());
  await summary(env, "?days=3");
  await handleGscAiCollector(stateRequest(), env, makeCtx());

  const statements = [...new Set(sqlLog)].filter(
    (sql) => sql.includes("GscAiDayBreakdown") || sql.includes("AS LastDay"),
  );
  assert.ok(statements.length >= 4);
  let sawSum = false;
  for (const sql of statements) {
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => row.detail);
    assert.ok(
      !plan.some((detail) =>
        /^SCAN (GscAiDayBreakdown|GscDaily|GscAiIngestLog)\b/.test(detail),
      ),
      `${sql}\n${plan.join("\n")}`,
    );
    if (sql.includes("SUM(Clicks)") && sql.includes("GscAiDayBreakdown")) {
      sawSum = true;
      assert.ok(
        plan.some((detail) =>
          detail.includes("idx_gsc_ai_day_breakdown_dim_day"),
        ),
        plan.join("\n"),
      );
    }
  }
  assert.ok(sawSum);
});

test("[invariant] 라우팅: 수집기 경로는 Origin 없이 핸들러까지 닿고 요약은 관리자 경로다", async () => {
  const { DB } = fixture();
  const env = makeEnv(DB, {
    ALLOWED_ORIGINS:
      "https://day1design.co.kr,https://www.day1design.co.kr,https://admin.day1design.co.kr",
    MAIN_ORIGINS: "https://day1design.co.kr,https://www.day1design.co.kr",
    ADMIN_ORIGINS: "https://admin.day1design.co.kr",
  });

  // Origin 이 없는 서버 호출도 origin 가드(403)가 아니라 시크릿 검증(401)에서 판정된다
  const noSecret = await worker.fetch(
    ingestRequest(payload(), { secret: null }),
    env,
    makeCtx(),
  );
  assert.equal(noSecret.status, 401);

  const ctx = makeCtx();
  const ok = await worker.fetch(ingestRequest(payload()), env, ctx);
  await Promise.all(ctx.tasks);
  assert.equal(ok.status, 200);

  const stateNoSecret = await worker.fetch(
    stateRequest({ secret: null }),
    env,
    makeCtx(),
  );
  assert.equal(stateNoSecret.status, 401);
  const state = await worker.fetch(stateRequest(), env, makeCtx());
  assert.equal(state.status, 200);
  assert.equal((await state.json()).lastDay, "2026-11-28");

  const summaryNoOrigin = await worker.fetch(
    await summaryRequest("?days=3"),
    env,
    makeCtx(),
  );
  assert.equal(summaryNoOrigin.status, 403);

  const summaryAdmin = await worker.fetch(
    new Request("https://api.day1design.co.kr/api/analytics/gsc-ai?days=3", {
      headers: { origin: "https://admin.day1design.co.kr" },
    }),
    env,
    makeCtx(),
  );
  assert.equal(summaryAdmin.status, 401);
});
