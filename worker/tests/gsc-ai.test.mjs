// ╔══════════════════════════════════════════════════════════════════════╗
// ║  서치콘솔 생성형 AI 수치 수신·요약 회귀 가드                            ║
// ║                                                                       ║
// ║  수신(POST /api/gsc-ai/ingest)은 맥미니1 수집기의 시크릿 헤더로만 열린다. ║
// ║  같은 표를 여러 번 보내도 행이 늘지 않아야 하고, 실패 보고는 기록과      ║
// ║  알림을 남긴다. 요약(GET /api/analytics/gsc-ai)은 관리자 인증이 필수다.  ║
// ╚══════════════════════════════════════════════════════════════════════╝
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";

import worker from "../src/index.js";
import { sign as signJwt } from "../src/lib/jwt.js";
import {
  canonicalPagePath,
  handleGscAiIngest,
  handleGscAiSummary,
} from "../src/routes/gsc-ai.js";

const SECRET = "gsc-ai-test-secret";
const JWT_SECRET = "gsc-ai-jwt-secret";
const MIGRATION = readFileSync(
  new URL("../migrations/0110_gsc_ai.sql", import.meta.url),
  "utf8",
);

let previousFetch;
let previousCaches;
let fetchCalls;
let gscFails;
let cacheStore;

beforeEach(() => {
  previousFetch = globalThis.fetch;
  previousCaches = globalThis.caches;
  fetchCalls = [];
  gscFails = false;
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
      if (req.dimensions[0] === "date") {
        return Response.json({
          rows: [
            { keys: ["2026-11-26"], clicks: 20, impressions: 300 },
            { keys: ["2026-11-27"], clicks: 25, impressions: 310 },
            { keys: ["2026-11-28"], clicks: 30, impressions: 320 },
          ],
        });
      }
      return Response.json({
        rows: [
          { keys: ["https://day1design.co.kr/"], clicks: 90, impressions: 1319 },
          {
            keys: [
              "https://www.day1design.co.kr/pages/community-detail?idx=169187877",
            ],
            clicks: 3,
            impressions: 100,
          },
          {
            keys: [
              "https://day1design.co.kr/pages/community-detail.html?bmode=view&idx=169187877",
            ],
            clicks: 1,
            impressions: 73,
          },
          {
            keys: ["https://day1design.co.kr/pages/about"],
            clicks: 12,
            impressions: 315,
          },
        ],
      });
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

// node:sqlite 위에 D1 의 prepare/bind/first/all/run/batch 를 얹은 목업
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
            return { results: prepared.all(...s.args) };
          }
          prepared.run(...s.args);
          return { results: [] };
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
  sqlite.exec(MIGRATION);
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
    kind: "rolling",
    collectedAt: "2026-12-04T01:02:00.000Z",
    periodStart: "2026-11-26",
    periodEnd: "2026-11-28",
    totals: { clicks: 3, impressions: 29 },
    days: [
      { date: "2026-11-26", clicks: 1, impressions: 10 },
      { date: "2026-11-27", clicks: 0, impressions: 7 },
      { date: "2026-11-28", clicks: 2, impressions: 12 },
    ],
    pages: [
      { key: "https://day1design.co.kr/", clicks: 8, impressions: 201 },
      {
        key: "https://day1design.co.kr/pages/community-detail?idx=169187877",
        clicks: 0,
        impressions: 10,
      },
      {
        key: "https://day1design.co.kr/pages/community-detail?bmode=view&idx=169187877",
        clicks: 1,
        impressions: 6,
      },
      {
        key: "https://day1design.co.kr/pages/estimates",
        clicks: 2,
        impressions: 24,
      },
    ],
    countries: [
      { key: "South Korea", clicks: 11, impressions: 365 },
      { key: "United States", clicks: 1, impressions: 9 },
    ],
    devices: [
      { key: "Desktop", clicks: 7, impressions: 253 },
      { key: "Mobile", clicks: 7, impressions: 116 },
    ],
    ...overrides,
  };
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
  const res = await handleGscAiIngest(ingestRequest(body), env, ctx);
  await Promise.all(ctx.tasks);
  return res;
}

function count(sqlite, sql, ...args) {
  return Number(sqlite.prepare(sql).get(...args).n);
}

test("[invariant] 수신: 시크릿 헤더가 없거나 틀리면 401 이고 아무것도 쓰지 않는다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);

  const missing = await handleGscAiIngest(
    ingestRequest(payload(), { secret: null }),
    env,
    makeCtx(),
  );
  assert.equal(missing.status, 401);

  const wrong = await handleGscAiIngest(
    ingestRequest(payload(), { secret: "not-the-secret" }),
    env,
    makeCtx(),
  );
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { ok: false, error: "Unauthorized" });

  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily"), 0);
  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscAiIngestLog"), 0);
});

test("[invariant] 수신: 워커에 시크릿이 설정되지 않았으면 열어 두지 않고 500", async () => {
  const { DB } = fixture();
  const res = await handleGscAiIngest(
    ingestRequest(payload()),
    makeEnv(DB, { GSC_AI_INGEST_SECRET: "" }),
    makeCtx(),
  );
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.ok(!JSON.stringify(body).includes("GSC_AI_INGEST_SECRET"));
});

test("수신: JSON 이 아니면 415, 깨진 JSON·형식 오류는 400 이며 수신 기록에 남긴다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);

  const wrongType = await handleGscAiIngest(
    ingestRequest(payload(), { contentType: "text/plain" }),
    env,
    makeCtx(),
  );
  assert.equal(wrongType.status, 415);

  const broken = await handleGscAiIngest(
    ingestRequest("{not json"),
    env,
    makeCtx(),
  );
  assert.equal(broken.status, 400);

  const invalidCases = [
    payload({ periodStart: "2026-13-01" }),
    payload({ kind: "weekly" }),
    payload({ days: [{ date: "2026-11-26", clicks: -1, impressions: 3 }] }),
    payload({ pages: [{ key: "x".repeat(501), clicks: 0, impressions: 1 }] }),
    payload({
      days: Array.from({ length: 501 }, () => ({
        date: "2026-11-26",
        clicks: 0,
        impressions: 0,
      })),
    }),
    payload({ days: [], pages: [], countries: [], devices: [] }),
  ];
  for (const body of invalidCases) {
    const res = await handleGscAiIngest(ingestRequest(body), env, makeCtx());
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { ok: false, error: "Invalid payload" });
  }

  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily"), 0);
  const reasons = sqlite
    .prepare("SELECT Status, Reason FROM GscAiIngestLog ORDER BY Id")
    .all();
  assert.equal(reasons.length, 1 + invalidCases.length);
  assert.ok(reasons.every((row) => row.Status === "failed"));
  assert.equal(reasons[0].Reason, "invalid_json");
  assert.equal(reasons[1].Reason, "invalid_payload:periodStart");
  assert.equal(reasons.at(-1).Reason, "invalid_payload:empty");
});

test("[invariant] 수신: 같은 표를 두 번 보내도 행이 늘지 않고 값만 바뀐다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB);

  const first = await ingest(env, payload({ reason: null }));
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, rows: 11 });

  const changed = payload();
  changed.days[2] = { date: "2026-11-28", clicks: 5, impressions: 40 };
  const second = await ingest(env, changed);
  assert.equal(second.status, 200);

  assert.equal(
    count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily WHERE Surface = 'ai'"),
    3,
  );
  assert.equal(
    count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily WHERE Surface = 'web'"),
    3,
  );
  assert.deepEqual(
    {
      ...sqlite
        .prepare(
          "SELECT Clicks, Impressions FROM GscDaily WHERE Day = '2026-11-28' AND Surface = 'ai'",
        )
        .get(),
    },
    { Clicks: 5, Impressions: 40 },
  );
  // AI 표 8행(페이지 4·국가 2·기기 2) + 웹검색 페이지 4행
  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscAiBreakdown"), 12);
  assert.equal(
    count(
      sqlite,
      "SELECT COUNT(*) AS n FROM GscAiBreakdown WHERE Dim = 'web_page'",
    ),
    4,
  );

  // 웹검색 전체는 같은 기간·dataState all 로 일별·페이지별 2번 조회한다
  const queries = fetchCalls
    .filter((call) => call.url.includes("/searchAnalytics/query"))
    .map((call) => JSON.parse(call.body));
  assert.equal(queries.length, 4);
  for (const q of queries) {
    assert.equal(q.startDate, "2026-11-26");
    assert.equal(q.endDate, "2026-11-28");
    assert.equal(q.dataState, "all");
  }
  assert.deepEqual(
    queries.slice(0, 2).map((q) => q.dimensions[0]).sort(),
    ["date", "page"],
  );

  const logs = sqlite
    .prepare("SELECT Status, Reason, Rows, Kind FROM GscAiIngestLog")
    .all();
  assert.equal(logs.length, 2);
  assert.ok(logs.every((row) => row.Status === "ok" && row.Reason === ""));
  assert.equal(logs[0].Rows, 11);
});

test("수신: rolling 은 이전 스냅샷을 지우고 monthly 는 그 달만 교체한다", async () => {
  const { sqlite, DB } = fixture();
  const env = makeEnv(DB, { GSC_REFRESH_TOKEN: "", GOOGLE_REFRESH_TOKEN: "" });

  await ingest(env, payload({ periodStart: "2026-09-01" }));
  await ingest(env, payload({ periodStart: "2026-09-02" }));
  const rollingStarts = sqlite
    .prepare(
      "SELECT DISTINCT PeriodStart FROM GscAiBreakdown WHERE Kind = 'rolling'",
    )
    .all()
    .map((row) => row.PeriodStart);
  assert.deepEqual(rollingStarts, ["2026-09-02"]);

  const monthly = (start, end, pages) =>
    payload({
      kind: "monthly",
      periodStart: start,
      periodEnd: end,
      days: [],
      pages,
    });
  await ingest(env, monthly("2026-10-01", "2026-10-31", payload().pages));
  await ingest(env, monthly("2026-11-01", "2026-11-30", payload().pages));
  await ingest(
    env,
    monthly("2026-11-01", "2026-11-30", payload().pages.slice(0, 1)),
  );

  const monthlyPages = sqlite
    .prepare(
      "SELECT PeriodStart, COUNT(*) AS n FROM GscAiBreakdown WHERE Kind = 'monthly' AND Dim = 'page' GROUP BY PeriodStart ORDER BY PeriodStart",
    )
    .all()
    .map((row) => ({ ...row }));
  assert.deepEqual(monthlyPages, [
    { PeriodStart: "2026-10-01", n: 4 },
    { PeriodStart: "2026-11-01", n: 1 },
  ]);

  // 웹검색 OAuth 가 없으면 조회 없이 이유만 기록한다
  assert.equal(fetchCalls.length, 0);
  const reasons = sqlite
    .prepare("SELECT DISTINCT Reason FROM GscAiIngestLog")
    .all()
    .map((row) => row.Reason);
  assert.deepEqual(reasons, ["web_not_configured"]);
});

test("수신: 서치콘솔 웹검색 조회가 실패해도 AI 수치는 저장하고 성공으로 둔다", async () => {
  const { sqlite, DB } = fixture();
  gscFails = true;
  const res = await ingest(makeEnv(DB), payload());
  assert.equal(res.status, 200);
  assert.equal(
    count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily WHERE Surface = 'ai'"),
    3,
  );
  assert.equal(
    count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily WHERE Surface = 'web'"),
    0,
  );
  const log = sqlite.prepare("SELECT Status, Reason FROM GscAiIngestLog").get();
  assert.equal(log.Status, "ok");
  assert.equal(log.Reason, "web_failed:gsc_query_403");
});

test("[invariant] 수신: failed 보고는 수신 기록에 남기고 네임태그를 붙여 텔레그램으로 알린다", async () => {
  const { sqlite, DB } = fixture();
  const res = await ingest(makeEnv(DB), {
    status: "failed",
    reason: "login_expired <script>",
    kind: "rolling",
    collectedAt: "2026-12-04T01:00:00.000Z",
    // 수집기 실패 보고 형식: rolling 은 기간이 null, totals null, 표 4개는 빈 배열
    periodStart: null,
    periodEnd: null,
    totals: null,
    days: [],
    pages: [],
    countries: [],
    devices: [],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, rows: 0 });

  const log = sqlite
    .prepare("SELECT Status, Reason, Kind, CollectedAt FROM GscAiIngestLog")
    .get();
  assert.equal(log.Status, "failed");
  assert.equal(log.Reason, "login_expired <script>");
  assert.equal(log.Kind, "rolling");
  assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM GscDaily"), 0);

  const telegram = fetchCalls.filter((call) =>
    call.url.startsWith("https://api.telegram.org/"),
  );
  assert.equal(telegram.length, 1);
  const text = JSON.parse(telegram[0].body).text;
  assert.match(text, /\[day1design\/gsc-ai\]/);
  assert.match(text, /login_expired &lt;script&gt;/);
});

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

  const res = await handleGscAiSummary(
    await summaryRequest("?days=3"),
    env,
    makeCtx(),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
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
  assert.deepEqual(body.breakdown.countries[0], {
    key: "South Korea",
    clicks: 11,
    impressions: 365,
  });
  assert.deepEqual(
    body.breakdown.devices.map((row) => row.key),
    ["Desktop", "Mobile"],
  );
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
      "INSERT INTO GscAiIngestLog(ReceivedAt, CollectedAt, Kind, Status, Reason, Rows) VALUES(?, ?, 'rolling', 'ok', '', 10)",
    )
    .run(twoDaysAgo, twoDaysAgo);
  sqlite
    .prepare(
      "INSERT INTO GscAiIngestLog(ReceivedAt, CollectedAt, Kind, Status, Reason, Rows) VALUES(?, '', 'rolling', 'failed', 'login_expired', 0)",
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

  const res = await handleGscAiSummary(
    await summaryRequest("?start=2026-11-15&end=2026-12-03"),
    makeEnv(DB),
    makeCtx(),
  );
  const body = await res.json();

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
    periodStart: null,
    periodEnd: null,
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
  changed.days[0] = { date: "2026-11-26", clicks: 9, impressions: 10 };
  await ingest(env, changed);
  const third = await read();
  assert.ok(sqlLog.some((sql) => sql.includes("julianday")));
  assert.equal(third.ai.clicks, 11);
});

test("[invariant] 라우팅: 수신 경로는 Origin 없이 핸들러까지 닿고 요약은 관리자 경로다", async () => {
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
