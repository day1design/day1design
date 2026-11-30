// 마케팅 브리프 naver 블록 가드 (2026-11-30, 아이맥 아침 보고 3장 「Naver 광고」)
// 1) naver=1 이면 최상위 naver 가 붙고, yesterday·last7 은 관리자 「네이버 광고」 요약과 같은 숫자다.
// 2) daily 7행: 방문은 DayKey 별 세션, 접수는 KST 날짜별('…Z' 와 '…+0000' 혼재), 작성중·오류·다른 테넌트는 뺀다.
// 3) gfaCollectedFor 는 GFA 수집 성공 범위(lastRange)의 끝 날짜, 형식이 틀리면 null.
// 4) naver 인자가 없으면 블록도 없고 Naver 표를 읽지 않는다. 블록 계산이 실패해도 브리프는 200, naver 만 빠진다.
// 5) 요약은 관리자 화면과 같은 캐시 칸을 쓰고, 캐시에 있으면 블록 전용 조회만 보낸다. 모두 D1 batch 한 번.
// 6) 블록 전용 조회가 실제 마이그레이션 스키마에서 인덱스를 탄다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";

import { handleBrief } from "../src/routes/brief.js";
import {
  briefExtraStatements,
  buildNaverBrief,
  buildSummary,
  collectedFor,
  summaryCacheKey,
} from "../src/routes/naver-ads.js";

const mig = (name) =>
  readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");

// Estimates 는 여러 마이그레이션에 걸쳐 만들어졌다(naver-ads-summary.test.mjs 와 같은 방식)
function estimatesDdl() {
  const files = [
    "0001_init.sql",
    "0011_estimates_first_touch.sql",
    "0040_conversion_attribution.sql",
    "0045_mobile_crm.sql",
    "0095_admin_kpi.sql",
    "0096_admin_kpi_jobs.sql",
  ];
  const keep = [
    /^CREATE TABLE IF NOT EXISTS Estimates\s*\(/i,
    /^ALTER TABLE Estimates ADD COLUMN\b/i,
    /^CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+\s+ON Estimates\s*\(/i,
  ];
  const out = [];
  for (const file of files) {
    for (const part of mig(file).replace(/--[^\n]*/g, "").split(";")) {
      const s = part.trim();
      if (keep.some((re) => re.test(s))) out.push(s);
    }
  }
  return out;
}

// failWhen(sqlList) 가 참이면 그 batch 를 실패시킨다(블록 계산 실패 시험용)
function fixture({ failWhen } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(mig("0101_naver_sa_stats.sql"));
  sqlite.exec(mig("0102_naver_gfa_stats.sql"));
  sqlite.exec(mig("0022_pixel_events.sql"));
  sqlite.exec(mig("0030_analytics_rollups.sql"));
  for (const s of estimatesDdl()) {
    try {
      sqlite.exec(s);
    } catch (e) {
      if (!(/^CREATE/i.test(s) && /no such column/.test(e.message))) throw e;
    }
  }
  const seen = [];
  const batches = [];
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind: (...values) => stmt(sql, values),
    async first() {
      seen.push(sql);
      return sqlite.prepare(sql).get(...args) || null;
    },
    async all() {
      seen.push(sql);
      return { success: true, results: sqlite.prepare(sql).all(...args) };
    },
    async run() {
      seen.push(sql);
      return sqlite.prepare(sql).run(...args);
    },
  });
  return {
    sqlite,
    seen,
    batches,
    prepare: (sql) => stmt(sql),
    async batch(list) {
      batches.push(list.map((s) => s.sql));
      if (failWhen?.(list.map((s) => s.sql))) throw new Error("D1_ERROR: simulated");
      return Promise.all(list.map((s) => s.all()));
    },
  };
}

const D = "2026-11-29";
const NOW = Date.parse("2026-11-30T01:00:00Z"); // KST 11/30 10:00

function seed(sqlite) {
  const ins = (sql, rows) => {
    const p = sqlite.prepare(sql);
    for (const r of rows) p.run(...r);
  };
  ins(
    `INSERT INTO NaverGfaEntities (Level, EntityId, CampaignId, AdSetId, Name, Status, Objective, DailyBudget, Detail, UpdatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [
      ["campaign", "1712747", "1712747", "", "261126_네이버_웹사이트전환", "RUNNABLE", "CONVERSION", 0, "{}", "t"],
      ["adset", "4791336", "1712747", "4791336", "261126_네이버_웹사이트전환", "LEARNING", "CONVERSION", 50000, "{}", "t"],
      ["creative", "40707747", "1712747", "4791336", "261126_네이버_웹사이트전환_F2 2_스퀘어형", "ACCEPT", "", 0, "{}", "t"],
    ],
  );
  const gfa = (date, level, id, imp, clk, cost) => [date, level, id, "1712747", level === "campaign" ? "" : "4791336", imp, clk, cost, 0, "{}", "t"];
  ins(
    `INSERT INTO NaverGfaDaily (Date, Level, EntityId, CampaignId, AdSetId, Impressions, Clicks, Cost, Results, ConvRaw, FetchedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [
      gfa("2026-11-22", "campaign", "1712747", 999, 9, 9999), // 7일 밖
      gfa("2026-11-27", "campaign", "1712747", 10000, 50, 49000),
      gfa("2026-11-29", "campaign", "1712747", 2691, 45, 53491),
      gfa("2026-11-29", "adset", "4791336", 2691, 45, 53491),
      gfa("2026-11-29", "creative", "40707747", 786, 22, 27074),
    ],
  );
  ins(`INSERT INTO NaverGfaSyncState (Key, Value, UpdatedAt) VALUES (?,?,?)`, [
    ["lastSuccessAt", "2026-11-30T00:41:00.000Z", "2026-11-30T00:41:00.000Z"],
    ["lastRange", "2026-10-26~2026-11-29", "2026-11-30T00:41:00.000Z"],
  ]);
  ins(
    `INSERT INTO NaverSaEntities (EntityId, Level, CampaignId, Name, Type, Locked, DailyBudget, UpdatedAt) VALUES (?,?,?,?,?,?,?,?)`,
    [["cmp-a", "campaign", "cmp-a", "플레이스_판교점", "PLACE", 0, 20000, "t"]],
  );
  const sa = (date, imp, clk, cost) => [date, "cmp-a", "campaign", "cmp-a", imp, clk, cost, 0, 0, 5, "2026-11-30T00:00:00.000Z"];
  ins(
    `INSERT INTO NaverSaDaily (Date, EntityId, Level, CampaignId, Impressions, Clicks, Cost, Conversions, ConvAmount, AvgRank, FetchedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [sa("2026-11-24", 29, 1, 2919), sa("2026-11-29", 37, 0, 0)],
  );
  // 방문: s1 은 11/27·11/28 이틀(날짜별로는 하루 1세션씩, 7일 합계로는 1세션)
  ins(
    `INSERT INTO AnalyticsPageViews (id, SessionId, CreatedAt, DayKey, Page, UtmSource) VALUES (?,?,?,?,?,?)`,
    [
      ["pv1", "s1", "2026-11-27T01:00:00Z", "2026-11-27", "/lp/all", "naver-gfa"],
      ["pv2", "s1", "2026-11-27T01:01:00Z", "2026-11-27", "/lp/all", "naver-gfa"],
      ["pv3", "s1", "2026-11-28T01:00:00Z", "2026-11-28", "/lp/all", "naver-gfa"],
      ["pv4", "s2", "2026-11-29T02:00:00Z", "2026-11-29", "/lp/all", "naver-gfa"],
      ["pv5", "s3", "2026-11-29T03:00:00Z", "2026-11-29", "/lp/all", "viral-blog"],
      ["pv6", "s4", "2026-11-30T03:00:00Z", "2026-11-30", "/lp/all", "naver-gfa"],
      ["pv7", "", "2026-11-29T04:00:00Z", "2026-11-29", "/lp/all", "naver-gfa"],
    ],
  );
  ins(
    `INSERT INTO Estimates (id, Source, FirstSource, SubmittedAt, Status, CrmTenantId) VALUES (?,?,?,?,?,?)`,
    [
      ["e1", "naver_gfa", "naver_gfa", "2026-11-28T14:59:59+0000", "접수대기", "day1design"], // 11/28 23:59:59 KST
      ["e2", "naver_gfa", "meta", "2026-11-28T15:00:00.000Z", "접수대기", "day1design"], // 11/29 00:00 KST
      ["e3", "meta", "naver_gfa", "2026-11-25T03:00:00Z", "상담중", "day1design"], // 첫 유입만 GFA
      ["e4", "naver_gfa", "naver_gfa", "2026-11-22T14:59:59.999Z", "접수대기", "day1design"], // 11/22 KST, 7일 밖
      ["e5", "naver_gfa", "naver_gfa", "2026-11-29T15:00:00+0000", "접수대기", "day1design"], // 11/30 KST, 밖
      ["e6", "naver_gfa", "naver_gfa", "2026-11-26T03:00:00.000Z", "오류", "day1design"],
      ["e7", "naver_gfa", "naver_gfa", "2026-11-26T03:00:00.000Z", "작성중", "day1design"],
      ["e8", "naver_gfa", "naver_gfa", "2026-11-26T03:00:00.000Z", "접수대기", "other-tenant"],
    ],
  );
}

function seeded(opts) {
  const db = fixture(opts);
  seed(db.sqlite);
  return db;
}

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

const SECRET = "brief-secret";
const ctx = () => ({ waitUntil() {} });
const brief = (query, db) =>
  handleBrief(
    new Request(`https://api.day1design.co.kr/api/brief/marketing?${query}`, { headers: { "x-brief-secret": SECRET } }),
    { BRIEF_SECRET: SECRET, DB: db },
    ctx(),
    {},
  );
const Q = `range=custom&start=${D}&end=${D}`;

const EXPECTED_DAILY = [
  { date: "2026-11-23", gfaCost: 0, saCost: 0, gfaClicks: 0, saClicks: 0, impressions: 0, clicks: 0, visits: 0, leads: 0, firstTouchLeads: 0 },
  { date: "2026-11-24", gfaCost: 0, saCost: 2919, gfaClicks: 0, saClicks: 1, impressions: 29, clicks: 1, visits: 0, leads: 0, firstTouchLeads: 0 },
  { date: "2026-11-25", gfaCost: 0, saCost: 0, gfaClicks: 0, saClicks: 0, impressions: 0, clicks: 0, visits: 0, leads: 0, firstTouchLeads: 1 },
  { date: "2026-11-26", gfaCost: 0, saCost: 0, gfaClicks: 0, saClicks: 0, impressions: 0, clicks: 0, visits: 0, leads: 0, firstTouchLeads: 0 },
  { date: "2026-11-27", gfaCost: 49000, saCost: 0, gfaClicks: 50, saClicks: 0, impressions: 10000, clicks: 50, visits: 1, leads: 0, firstTouchLeads: 0 },
  { date: "2026-11-28", gfaCost: 0, saCost: 0, gfaClicks: 0, saClicks: 0, impressions: 0, clicks: 0, visits: 1, leads: 1, firstTouchLeads: 1 },
  { date: "2026-11-29", gfaCost: 53491, saCost: 0, gfaClicks: 45, saClicks: 0, impressions: 2728, clicks: 45, visits: 1, leads: 1, firstTouchLeads: 0 },
];

const strip = ({ generatedAt, ...rest }) => rest;

test("naver=1: 최상위 naver 블록이 붙고 요약 숫자는 관리자 화면과 같다", async () => {
  const db = seeded();
  try {
    const res = await brief(`${Q}&naver=1`, db);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    const n = body.naver;
    assert.ok(n, "naver 블록");
    assert.equal(n.version, 1);
    assert.equal(n.date, D, "기준일 = 브리프 구간 끝날");
    assert.deepEqual(n.yesterday.range, { from: D, to: D, days: 1 });
    assert.deepEqual(n.last7.range, { from: "2026-11-23", to: D, days: 7 });
    // 같은 기간을 관리자 요약으로 직접 계산한 값과 같다
    const adminY = await buildSummary({ DB: fixtureFor(db) }, { from: D, to: D, days: 1 }, NOW);
    const adminW = await buildSummary({ DB: fixtureFor(db) }, { from: "2026-11-23", to: D, days: 7 }, NOW);
    for (const k of ["kpi", "funnel", "creatives", "gfaAdsets", "saCampaigns", "saZeroSpendCount", "daily"]) {
      assert.deepEqual(n.yesterday[k], adminY[k], `yesterday.${k}`);
      assert.deepEqual(n.last7[k], adminW[k], `last7.${k}`);
    }
    assert.deepEqual(n.yesterday.funnel, { impressions: 2691, clicks: 45, visits: 1, formReached: 0, formStarted: 0, leads: 1, firstTouchLeads: 0 });
    assert.equal(n.last7.funnel.visits, 2, "7일 방문은 세션 단위(s1 이틀 = 1)");
    assert.equal(n.last7.funnel.leads, 2);
    assert.equal(n.last7.funnel.firstTouchLeads, 2);
    assert.deepEqual(n.daily, EXPECTED_DAILY);
    assert.equal(n.gfaCollectedFor, D);
    // 모든 Naver 조회는 batch 한 번으로 나간다
    const naverBatches = db.batches.filter((list) => list.some((sql) => /Naver(Gfa|Sa)/.test(sql)));
    assert.equal(naverBatches.length, 1);
  } finally {
    db.sqlite.close();
  }
});

// 같은 sqlite 를 쓰는 깨끗한 래퍼(기록 없이 관리자 요약을 따로 계산할 때)
function fixtureFor(db) {
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind: (...v) => stmt(sql, v),
    async all() {
      return { success: true, results: db.sqlite.prepare(sql).all(...args) };
    },
  });
  return { prepare: (sql) => stmt(sql), batch: (list) => Promise.all(list.map((s) => s.all())) };
}

test("접수 날짜는 KST 로 끊는다: '+0000' 23:59:59 는 그날, 'Z' 15:00 은 다음 날, 작성중·오류·다른 테넌트는 뺀다", async () => {
  const db = seeded();
  try {
    const n = await buildNaverBrief({ DB: db }, D, { now: NOW });
    const day = (d) => n.daily.find((r) => r.date === d);
    assert.deepEqual([day("2026-11-28").leads, day("2026-11-28").firstTouchLeads], [1, 1], "e1 '2026-11-28T14:59:59+0000' = 11/28 KST");
    assert.deepEqual([day("2026-11-29").leads, day("2026-11-29").firstTouchLeads], [1, 0], "e2 '2026-11-28T15:00:00.000Z' = 11/29 KST, 첫 유입은 meta");
    assert.deepEqual([day("2026-11-25").leads, day("2026-11-25").firstTouchLeads], [0, 1], "e3 첫 유입만 GFA");
    assert.deepEqual([day("2026-11-26").leads, day("2026-11-26").firstTouchLeads], [0, 0], "오류·작성중·다른 테넌트");
    assert.equal(n.daily.length, 7);
    assert.equal(n.daily.reduce((a, r) => a + r.leads, 0), n.last7.funnel.leads, "일자별 합 = 7일 합계(e4·e5 는 밖)");
    assert.equal(n.daily.reduce((a, r) => a + r.firstTouchLeads, 0), n.last7.funnel.firstTouchLeads);
  } finally {
    db.sqlite.close();
  }
});

test("gfaCollectedFor: 수집 성공 범위의 끝 날짜, 형식이 틀리면 null", async () => {
  assert.equal(collectedFor("2026-10-26~2026-11-29"), "2026-11-29");
  assert.equal(collectedFor(" 2026-11-01 ~ 2026-11-28 "), "2026-11-28");
  assert.equal(collectedFor(""), null, "수집기가 범위를 안 보냈을 때");
  assert.equal(collectedFor(null), null);
  assert.equal(collectedFor(undefined), null);
  assert.equal(collectedFor("2026-11-29"), null);
  assert.equal(collectedFor("2026-10-26~2026-13-40"), null, "없는 날짜");
  assert.equal(collectedFor("2026-11-29~2026-11-01"), null, "순서가 거꾸로");

  // 수집 기록이 없으면 null
  const db = seeded();
  try {
    db.sqlite.prepare("DELETE FROM NaverGfaSyncState WHERE Key = 'lastRange'").run();
    assert.equal((await buildNaverBrief({ DB: db }, D, { now: NOW })).gfaCollectedFor, null);
    db.sqlite.prepare("INSERT INTO NaverGfaSyncState (Key, Value, UpdatedAt) VALUES ('lastRange', '2026-10-25~2026-11-28', 't')").run();
    store.clear();
    assert.equal((await buildNaverBrief({ DB: db }, D, { now: NOW })).gfaCollectedFor, "2026-11-28");
  } finally {
    db.sqlite.close();
  }
});

test("naver 인자가 없으면 블록이 없고 Naver 표를 읽지 않는다", async () => {
  const db = seeded();
  try {
    for (const q of [Q, `${Q}&naver=0`, `${Q}&naver=true`]) {
      const res = await brief(q, db);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal("naver" in body, false, q);
    }
    // 방문 표는 브리프의 유입 집계도 읽으므로 Naver 표만 본다
    assert.equal(db.seen.some((sql) => /Naver(Gfa|Sa)/.test(sql)), false);
  } finally {
    db.sqlite.close();
  }
});

test("블록 계산이 실패해도 브리프는 200 이고 naver 만 빠진다", async () => {
  const db = seeded({ failWhen: (list) => list.some((sql) => sql.includes("NaverGfaSyncState")) });
  const errors = [];
  const original = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    const res = await brief(`${Q}&naver=1`, db);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal("naver" in body, false);
    assert.ok(body.leads, "나머지 브리프는 그대로");
    assert.ok(errors.some((e) => e.startsWith("[brief/naver]") && e.includes("simulated")));
  } finally {
    console.error = original;
    db.sqlite.close();
  }
});

test("캐시: 관리자 요약과 같은 칸을 쓰고, 둘 다 있으면 블록 전용 조회 5개만 보낸다", async () => {
  const db = seeded();
  try {
    // 캐시 쓰기는 waitUntil 로 넘어가므로 끝날 때까지 기다린다
    const pending = [];
    const first = await buildNaverBrief({ DB: db }, D, { now: NOW, ctx: { waitUntil: (p) => pending.push(p) } });
    await Promise.all(pending);
    assert.equal(pending.length, 2, "요약 두 개를 캐시에 넣는다");
    assert.equal(db.batches.length, 1);
    assert.equal(db.batches[0].length, 12 + 12 + 5, "요약 두 개 + 블록 전용 조회");
    for (const r of [{ from: D, to: D }, { from: "2026-11-23", to: D }]) {
      assert.ok([...store.keys()].some((k) => k.includes(encodeURIComponent(summaryCacheKey(r)))), summaryCacheKey(r));
    }
    assert.equal(summaryCacheKey({ from: D, to: D }), `naver-ads-summary:v1:${D}:${D}`, "관리자 요약 캐시 칸과 같은 이름");

    const second = await buildNaverBrief({ DB: db }, D, { now: NOW, ctx: ctx() });
    assert.equal(db.batches.length, 2);
    assert.equal(db.batches[1].length, 5, "캐시에 있으면 블록 전용 조회만");
    assert.deepEqual(strip(second.last7), strip(first.last7));
    assert.deepEqual(second.daily, first.daily);
  } finally {
    db.sqlite.close();
  }
});

test("인덱스: 블록 전용 조회가 실제 마이그레이션 스키마에서 인덱스를 탄다", () => {
  const db = seeded();
  try {
    const plans = briefExtraStatements(db, { from: "2026-11-23", to: D }).map((s) =>
      db.sqlite.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).all(...s.args).map((r) => r.detail),
    );
    const scans = plans.flat().filter((d) => /^SCAN (?!CONSTANT ROW)/.test(d));
    assert.deepEqual(scans, [], plans.flat().join(" | "));
    assert.ok(plans[0].some((d) => d.includes("idx_naver_gfa_daily_level_date")));
    assert.ok(plans[1].some((d) => d.includes("idx_naver_sa_daily_level_date")));
    assert.ok(plans[2].some((d) => d.includes("idx_analytics_pageviews_day_source_session")));
    assert.ok(
      plans[3].some((d) =>
        /USING (COVERING )?INDEX idx_(admin_kpi_estimate_intake|estimates_kpi_source_date|estimates_kpi_first_source_date|estimates_crm_tenant_date)/.test(d),
      ),
      plans[3].join(" | "),
    );
    assert.ok(plans[4].some((d) => /PRIMARY KEY|sqlite_autoindex/.test(d)), plans[4].join(" | "));
    // 모든 조회에 LIMIT
    for (const s of briefExtraStatements(db, { from: "2026-11-23", to: D })) assert.match(s.sql, /LIMIT \?|LIMIT \d/);
  } finally {
    db.sqlite.close();
  }
});
