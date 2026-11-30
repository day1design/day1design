// 관리자 「네이버 광고」 요약 가드 (2026-11-30)
// 1) 검색광고·GFA 합계와 캠페인·소재 표가 맞고, 쿼리는 batch 한 번으로 끝난다.
// 2) 기간 안에 실적이 없는 날은 0 으로 채운다.
// 3) KST 날짜 범위를 UTC 로 바꿔 자정 경계의 신청서·접수 행을 정확히 가른다('…Z' 와 '…+0000' 혼재).
// 4) 접수는 마지막 유입(Source)과 첫 유입(FirstSource)을 따로 센다. 작성중·오류 카드와 다른 테넌트는 뺀다.
// 5) 날짜 형식·순서·400일 상한을 어기면 400.
// 6) 관리자 경로로 분류되고, 인증 없이는 401, 관리자 출처가 아니면 403. 같은 기간은 10분 캐시에서 꺼낸다.
// 7) 실제 마이그레이션 스키마에서 모든 쿼리가 인덱스를 탄다(검색광고 캠페인 이름표만 작은 표라 예외).
// 8) 소재별 링크 꼬리표(utm_content)가 있는 소재는 방문·접수를 따로 세고, 없는 소재는 null(구분 불가)로 둔다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";

import worker from "../src/index.js";
import { classifyAccess } from "../src/lib/access.js";
import { sign as signJwt } from "../src/lib/jwt.js";
import {
  MAX_RANGE_DAYS,
  buildSummary,
  creativeCode,
  resolveRange,
  summaryStatements,
} from "../src/routes/naver-ads.js";

const mig = (name) =>
  readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");

// Estimates 는 여러 마이그레이션에 걸쳐 만들어졌다. 그중 Estimates 의 표·칼럼·인덱스 문장만 골라 실제 순서대로 적용한다.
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

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(mig("0101_naver_sa_stats.sql"));
  sqlite.exec(mig("0102_naver_gfa_stats.sql"));
  sqlite.exec(mig("0022_pixel_events.sql"));
  sqlite.exec(mig("0030_analytics_rollups.sql"));
  for (const s of estimatesDdl()) {
    try {
      sqlite.exec(s);
    } catch (e) {
      // 이 픽스처에 넣지 않은 칼럼(상담·계약 일정 등)을 쓰는 인덱스만 건너뛴다
      if (!(/^CREATE/i.test(s) && /no such column/.test(e.message))) throw e;
    }
  }
  let batches = 0;
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind: (...values) => stmt(sql, values),
    async first() {
      return sqlite.prepare(sql).get(...args) || null;
    },
    async all() {
      return { success: true, results: sqlite.prepare(sql).all(...args) };
    },
    async run() {
      return sqlite.prepare(sql).run(...args);
    },
  });
  return {
    sqlite,
    prepare: (sql) => stmt(sql),
    async batch(list) {
      batches++;
      return Promise.all(list.map((s) => s.all()));
    },
    get batches() {
      return batches;
    },
  };
}

const RANGE = { from: "2026-11-23", to: "2026-11-29", days: 7 };
const NOW = Date.parse("2026-11-30T01:00:00Z"); // KST 11/30 10:00

function seed(sqlite) {
  const ins = (sql, rows) => {
    const p = sqlite.prepare(sql);
    for (const r of rows) p.run(...r);
  };
  // GFA 이름표
  ins(
    `INSERT INTO NaverGfaEntities (Level, EntityId, CampaignId, AdSetId, Name, Status, Objective, DailyBudget, Detail, UpdatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [
      ["campaign", "1712747", "1712747", "", "261126_네이버_웹사이트전환", "RUNNABLE", "CONVERSION", 0, "{}", "t"],
      ["adset", "4791336", "1712747", "4791336", "261126_네이버_웹사이트전환", "LEARNING", "CONVERSION", 50000, "{}", "t"],
      ["creative", "40707747", "1712747", "4791336", "261126_네이버_웹사이트전환_F2 2_스퀘어형", "ACCEPT", "", 0,
        JSON.stringify({ creativeType: "SINGLE_IMAGE", template: "FEED_SINGLE_IMAGE_SQUARE", thumb: "https://naverpa-phinf.pstatic.net/a.jpg" }), "t"],
      ["creative", "40707859", "1712747", "4791336", "261126_네이버_웹사이트전환_B1", "ACCEPT", "", 0,
        JSON.stringify({ creativeType: "IMAGE_BANNER", template: "BANNER_1250X560", thumb: "http://insecure.example/b.jpg" }), "t"],
      ["creative", "40707743", "1712747", "4791336", "261126_네이버_웹사이트전환_F2 1_피드형", "ACCEPT", "", 0, "not-json", "t"],
    ],
  );
  // GFA 일별 (11/22·11/30 은 기간 밖)
  const gfa = (date, level, id, imp, clk, cost, res = 0) => [date, level, id, "1712747", level === "campaign" ? "" : "4791336", imp, clk, cost, res, "{}", "t"];
  ins(
    `INSERT INTO NaverGfaDaily (Date, Level, EntityId, CampaignId, AdSetId, Impressions, Clicks, Cost, Results, ConvRaw, FetchedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [
      gfa("2026-11-22", "campaign", "1712747", 999, 9, 9999),
      gfa("2026-11-27", "campaign", "1712747", 10000, 50, 49000),
      gfa("2026-11-28", "campaign", "1712747", 8000, 54, 51000),
      gfa("2026-11-30", "campaign", "1712747", 777, 7, 7777),
      gfa("2026-11-27", "adset", "4791336", 10000, 50, 49000),
      gfa("2026-11-28", "adset", "4791336", 8000, 54, 51000),
      gfa("2026-11-27", "creative", "40707747", 1000, 30, 30000),
      gfa("2026-11-28", "creative", "40707747", 1500, 29, 28000),
      gfa("2026-11-27", "creative", "40707859", 9000, 20, 19000),
      gfa("2026-11-28", "creative", "40707859", 6500, 25, 23000),
      gfa("2026-11-28", "creative", "40799999", 0, 0, 0), // 이름표에 없는 소재
    ],
  );
  ins(`INSERT INTO NaverGfaSyncState (Key, Value, UpdatedAt) VALUES (?,?,?)`, [
    ["lastSuccessAt", "2026-11-30T00:41:00.000Z", "2026-11-30T00:41:00.000Z"],
  ]);
  // 검색광고
  ins(
    `INSERT INTO NaverSaEntities (EntityId, Level, CampaignId, Name, Type, Locked, DailyBudget, UpdatedAt) VALUES (?,?,?,?,?,?,?,?)`,
    [
      ["cmp-a", "campaign", "cmp-a", "플레이스_판교점", "PLACE", 0, 20000, "t"],
      ["cmp-b", "campaign", "cmp-b", "데이원_파워링크", "WEB_SITE", 1, 35000, "t"],
      ["grp-1", "adgroup", "cmp-a", "판교 그룹", "PLACE", 0, 0, "t"],
    ],
  );
  const sa = (date, id, level, imp, clk, cost, conv, rank, fetched = "2026-11-28T00:00:00.000Z") => [date, id, level, "cmp-a", imp, clk, cost, conv, 0, rank, fetched];
  ins(
    `INSERT INTO NaverSaDaily (Date, EntityId, Level, CampaignId, Impressions, Clicks, Cost, Conversions, ConvAmount, AvgRank, FetchedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [
      sa("2026-11-22", "cmp-a", "campaign", 50, 5, 5000, 0, 3),
      sa("2026-11-24", "cmp-a", "campaign", 100, 1, 2919, 0, 5),
      sa("2026-11-25", "cmp-a", "campaign", 156, 3, 5357, 1, 6, "2026-11-30T01:00:05.000Z"),
      sa("2026-11-24", "grp-1", "adgroup", 100, 1, 2919, 0, 5), // 광고그룹 행은 캠페인 합계에 더하지 않는다
      sa("2026-11-25", "grp-1", "adgroup", 156, 3, 5357, 1, 6),
    ],
  );
  ins(`INSERT INTO NaverSaSyncState (Key, Value, UpdatedAt) VALUES (?,?,?)`, [
    ["backfill_cursor", "2025-02-26", "2026-11-30T00:00:14.000Z"],
  ]);
  // 홈페이지 방문 (s1 은 이틀 들어와도 한 세션)
  ins(
    `INSERT INTO AnalyticsPageViews (id, SessionId, CreatedAt, DayKey, Page, UtmSource) VALUES (?,?,?,?,?,?)`,
    [
      ["pv1", "s1", "2026-11-27T01:00:00Z", "2026-11-27", "/lp/all", "naver-gfa"],
      ["pv2", "s1", "2026-11-27T01:01:00Z", "2026-11-27", "/lp/all", "naver-gfa"],
      ["pv3", "s1", "2026-11-28T01:00:00Z", "2026-11-28", "/lp/all", "naver-gfa"],
      ["pv4", "s2", "2026-11-28T02:00:00Z", "2026-11-28", "/lp/all", "naver-gfa"],
      ["pv5", "s3", "2026-11-28T03:00:00Z", "2026-11-28", "/lp/all", "viral-blog"],
      ["pv6", "s4", "2026-11-30T03:00:00Z", "2026-11-30", "/lp/all", "naver-gfa"],
      ["pv7", "", "2026-11-28T04:00:00Z", "2026-11-28", "/lp/all", "naver-gfa"],
    ],
  );
  // 신청서 진행 (KST 자정 경계)
  ins(
    `INSERT INTO pixel_events (id, created_at, event_name, ga4_name, channel, source, session_id, campaign) VALUES (?,?,?,?,?,?,?,?)`,
    [
      ["px0", "2026-11-22T14:59:59.999Z", "FormProgress", "form_progress", "pixel", "naver_gfa", "p0", "gfa-conv"], // 11/22 23:59 KST
      ["px1", "2026-11-22T15:00:00.000Z", "FormProgress", "form_progress", "pixel", "naver_gfa", "p1", "gfa-conv"], // 11/23 00:00 KST
      ["px1b", "2026-11-23T02:00:00.000Z", "FormProgress", "form_progress", "pixel", "naver_gfa", "p1", "gfa-conv"],
      ["px1s", "2026-11-23T02:00:01.000Z", "FormStart", "form_start", "pixel", "naver_gfa", "p1", "gfa-conv"],
      ["px2", "2026-11-29T14:59:59.000Z", "FormProgress", "form_progress", "pixel", "naver_gfa", "p2", "gfa-conv"], // 11/29 23:59:59 KST
      ["px3", "2026-11-29T15:00:00.000Z", "FormProgress", "form_progress", "pixel", "naver_gfa", "p3", "gfa-conv"], // 11/30 00:00 KST
      ["px3s", "2026-11-29T15:00:00.000Z", "FormStart", "form_start", "pixel", "naver_gfa", "p3", "gfa-conv"],
      ["px9", "2026-11-25T02:00:00.000Z", "FormProgress", "form_progress", "pixel", "meta", "p9", ""],
      ["pxv", "2026-11-25T02:00:00.000Z", "PageView", "page_view", "pixel", "naver_gfa", "p8", "gfa-conv"],
    ],
  );
  // 소재 꼬리표가 붙은 방문 (utm_content → pixel_events.adset)
  ins(
    `INSERT INTO pixel_events (id, created_at, event_name, ga4_name, channel, source, session_id, campaign, adset) VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      ["c1", "2026-11-27T02:00:00.000Z", "PageView", "page_view", "pixel", "naver_gfa", "v1", "gfa-conv", "f2-sq"],
      ["c1b", "2026-11-27T02:01:00.000Z", "PageView", "page_view", "pixel", "naver_gfa", "v1", "gfa-conv", "f2-sq"],
      ["c2", "2026-11-28T02:00:00.000Z", "PageView", "page_view", "pixel", "naver_gfa", "v2", "gfa-conv", " F2-SQ "],
      ["c3", "2026-11-28T02:00:00.000Z", "PageView", "page_view", "pixel", "naver_gfa", "v3", "gfa-conv", "b1"],
      ["c4", "2026-11-29T15:00:00.000Z", "PageView", "page_view", "pixel", "naver_gfa", "v4", "gfa-conv", "b1"], // 11/30 KST
      ["c5", "2026-11-28T02:00:00.000Z", "PageView", "page_view", "pixel", "meta", "v5", "", "f2-sq"],
      ["c6", "2026-11-28T02:00:00.000Z", "FormStart", "form_start", "pixel", "naver_gfa", "v6", "gfa-conv", "f2-sq"],
    ],
  );
  // 접수
  ins(
    `INSERT INTO Estimates (id, Source, FirstSource, SubmittedAt, Status, CrmTenantId) VALUES (?,?,?,?,?,?)`,
    [
      ["e1", "naver_gfa", "naver_gfa", "2026-11-22T15:00:00.000Z", "접수대기", "day1design"], // 11/23 00:00 KST
      ["e2", "naver_gfa", "meta", "2026-11-29T14:59:59+0000", "접수대기", "day1design"], // 11/29 23:59:59 KST
      ["e3", "meta", "naver_gfa", "2026-11-25T03:00:00.000Z", "상담중", "day1design"], // 첫 유입만 GFA
      ["e4", "naver_gfa", "naver_gfa", "2026-11-22T14:59:59.999Z", "접수대기", "day1design"], // 11/22 KST
      ["e5", "naver_gfa", "naver_gfa", "2026-11-29T15:00:00+0000", "접수대기", "day1design"], // 11/30 KST
      ["e6", "naver_gfa", "naver_gfa", "2026-11-26T03:00:00.000Z", "오류", "day1design"],
      ["e7", "naver_gfa", "naver_gfa", "2026-11-26T03:00:00.000Z", "작성중", "day1design"],
      ["e8", "naver_gfa", "naver_gfa", "2026-11-26T03:00:00.000Z", "접수대기", "other-tenant"],
    ],
  );
  // e1 은 F2 스퀘어형 꼬리표로 접수. e6(오류)은 같은 꼬리표여도 세지 않는다
  sqlite.prepare("UPDATE Estimates SET MetaAdset = ? WHERE id IN ('e1', 'e6')").run("F2-sq");
}

function seeded() {
  const db = fixture();
  seed(db.sqlite);
  return db;
}

test("합계·표: 검색광고와 GFA 를 batch 한 번으로 모은다", async () => {
  const db = seeded();
  try {
    const s = await buildSummary({ DB: db }, RANGE, NOW);
    assert.equal(db.batches, 1);
    assert.deepEqual(s.kpi.gfa, { cost: 100000, impressions: 18000, clicks: 104, results: 0 });
    assert.deepEqual(s.kpi.sa, { cost: 8276, impressions: 256, clicks: 4, conversions: 1 });

    // 검색광고 캠페인: 지출 순, 노출 가중 평균 순위, 지출 없는 캠페인 수
    assert.deepEqual(
      s.saCampaigns.map((c) => [c.id, c.name, c.type, c.cost, c.avgRank, c.locked]),
      [
        ["cmp-a", "플레이스_판교점", "PLACE", 8276, 5.6, false],
        ["cmp-b", "데이원_파워링크", "WEB_SITE", 0, null, true],
      ],
    );
    assert.equal(s.saZeroSpendCount, 1);

    // GFA 소재: 이름표의 소재는 실적이 없어도 0 행으로, 이름표에 없는 소재도 빠뜨리지 않는다
    const byId = Object.fromEntries(s.creatives.map((c) => [c.id, c]));
    assert.deepEqual(Object.keys(byId).sort(), ["40707743", "40707747", "40707859", "40799999"]);
    assert.deepEqual(
      [byId["40707747"].impressions, byId["40707747"].clicks, byId["40707747"].cost],
      [2500, 59, 58000],
    );
    assert.equal(byId["40707747"].thumb, "https://naverpa-phinf.pstatic.net/a.jpg");
    assert.equal(byId["40707747"].template, "FEED_SINGLE_IMAGE_SQUARE");
    assert.equal(byId["40707747"].campaignName, "261126_네이버_웹사이트전환");
    assert.equal(byId["40707859"].thumb, "", "https 가 아닌 썸네일 주소는 내보내지 않는다");
    assert.deepEqual([byId["40707743"].impressions, byId["40707743"].cost, byId["40707743"].thumb], [0, 0, ""]);
    assert.deepEqual([byId["40799999"].code, byId["40799999"].visits, byId["40799999"].leads], ["", null, null]);

    assert.deepEqual(
      s.gfaAdsets.map((a) => [a.id, a.dailyBudget, a.cost, a.campaignName]),
      [["4791336", 50000, 100000, "261126_네이버_웹사이트전환"]],
    );
    assert.deepEqual(s.lastUpdated, {
      gfa: "2026-11-30T00:41:00.000Z",
      sa: "2026-11-30T01:00:05.000Z",
    });
  } finally {
    db.sqlite.close();
  }
});

test("날짜 채우기: 실적 없는 날은 0, 기간 밖 날짜는 넣지 않는다", async () => {
  const db = seeded();
  try {
    const s = await buildSummary({ DB: db }, RANGE, NOW);
    assert.deepEqual(
      s.daily.map((d) => d.date),
      ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"],
    );
    assert.deepEqual(s.daily[0], { date: "2026-11-23", saCost: 0, saClicks: 0, gfaCost: 0, gfaClicks: 0 });
    assert.deepEqual(s.daily[1], { date: "2026-11-24", saCost: 2919, saClicks: 1, gfaCost: 0, gfaClicks: 0 });
    assert.deepEqual(s.daily[5], { date: "2026-11-28", saCost: 0, saClicks: 0, gfaCost: 51000, gfaClicks: 54 });
    assert.equal(s.range.days, 7);

    // 데이터가 하나도 없어도 날짜 칸은 다 있다
    const empty = fixture();
    const e = await buildSummary({ DB: empty }, { from: "2026-02-27", to: "2026-03-02", days: 4 }, NOW);
    assert.deepEqual(e.daily.map((d) => d.date), ["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
    assert.deepEqual(e.funnel, { impressions: 0, clicks: 0, visits: 0, formReached: 0, formStarted: 0, leads: 0, firstTouchLeads: 0 });
    assert.deepEqual(e.lastUpdated, { gfa: null, sa: null });
    empty.sqlite.close();
  } finally {
    db.sqlite.close();
  }
});

test("KST→UTC 경계: 자정 직전·직후의 신청서·접수 행을 정확히 가른다", async () => {
  const db = seeded();
  try {
    const s = await buildSummary({ DB: db }, RANGE, NOW);
    // 방문: s1(이틀)·s2 = 2, 다른 출처·기간 밖·빈 세션 제외
    assert.equal(s.funnel.visits, 2);
    // 신청서 도달: p1(11/23 00:00 KST)·p2(11/29 23:59:59 KST). p0(11/22)·p3(11/30)·meta 출처 제외
    assert.equal(s.funnel.formReached, 2);
    // 작성 시작: p1·v6 (p3 는 11/30 00:00 KST)
    assert.equal(s.funnel.formStarted, 2);
    assert.equal(s.funnel.impressions, 18000);
    assert.equal(s.funnel.clicks, 104);
  } finally {
    db.sqlite.close();
  }
});

test("접수: 마지막 유입과 첫 유입을 따로 세고, 작성중·오류·다른 테넌트는 뺀다", async () => {
  const db = seeded();
  try {
    const s = await buildSummary({ DB: db }, RANGE, NOW);
    // 마지막 유입 GFA: e1(경계 시작, …Z)·e2(경계 끝 직전, …+0000)
    assert.equal(s.funnel.leads, 2);
    // 첫 유입 GFA: e1·e3 (e2 는 첫 유입이 meta)
    assert.equal(s.funnel.firstTouchLeads, 2);
  } finally {
    db.sqlite.close();
  }
});

test("기간 검증: 기본값은 어제까지 7일, 형식·순서·400일 상한을 어기면 오류", () => {
  const p = (q) => new URLSearchParams(q);
  assert.deepEqual(resolveRange(p(""), NOW), { from: "2026-11-23", to: "2026-11-29", days: 7 });
  // UTC 로는 11/29 이지만 KST 로는 11/30 00:30 → 어제 = 11/29
  assert.deepEqual(resolveRange(p(""), Date.parse("2026-11-29T15:30:00Z")), { from: "2026-11-23", to: "2026-11-29", days: 7 });
  assert.deepEqual(resolveRange(p("from=2026-11-01&to=2026-11-30"), NOW), { from: "2026-11-01", to: "2026-11-30", days: 30 });
  assert.equal(resolveRange(p("from=2026-11-29&to=2026-11-29"), NOW).days, 1);
  assert.ok(resolveRange(p("from=2026-11-1&to=2026-11-30"), NOW).error);
  assert.ok(resolveRange(p("from=2026-02-30&to=2026-03-02"), NOW).error, "없는 날짜");
  assert.ok(resolveRange(p("from=2026-11-30&to=2026-11-01"), NOW).error, "시작일 > 종료일");
  assert.ok(resolveRange(p("from=2026-11-01"), NOW).error, "한쪽만");
  assert.ok(resolveRange(p("from=x&to=y"), NOW).error);
  // 정확히 400일은 허용, 401일은 거절
  assert.equal(resolveRange(p("from=2025-10-27&to=2026-11-30"), NOW).days, MAX_RANGE_DAYS);
  assert.ok(resolveRange(p("from=2025-10-26&to=2026-11-30"), NOW).error);
});

// ── 접근 가드 + 캐시: worker.fetch 를 그대로 거친다 ──
const JWT_SECRET = "jwt-secret";
const ADMIN = "https://admin.day1design.co.kr";
const baseEnv = {
  ALLOWED_ORIGINS: "https://day1design.co.kr,https://www.day1design.co.kr,https://admin.day1design.co.kr",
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
const call = (path, { origin, token, method = "GET", env } = {}) => {
  const headers = {};
  if (origin) headers.origin = origin;
  if (token) headers.authorization = `Bearer ${token}`;
  return worker.fetch(new Request(`https://api.day1design.co.kr${path}`, { method, headers }), env, ctx());
};

test("접근: 관리자 경로로 분류되고, 인증·출처가 맞아야 열린다. 같은 기간은 캐시에서 꺼낸다", async () => {
  assert.equal(classifyAccess(new Request("https://api.day1design.co.kr/api/naver-ads/summary")).role, "admin");
  assert.equal(classifyAccess(new Request("https://api.day1design.co.kr/api/naver-ads/other")).role, "admin");
  // GFA 수집 창구(서버-서버)와 섞이지 않는다
  assert.equal(classifyAccess(new Request("https://api.day1design.co.kr/api/naver-gfa/ingest", { method: "POST" })).role, "integration");

  const db = seeded();
  const env = { ...baseEnv, DB: db };
  try {
    const q = "/api/naver-ads/summary?from=2026-11-23&to=2026-11-29";
    assert.equal((await call(q, { env })).status, 403, "Origin 없음");
    const main = await call(q, { env, origin: "https://day1design.co.kr" });
    assert.equal(main.status, 403);
    assert.equal((await main.json()).code, "admin_origin_required");
    assert.equal((await call(q, { env, origin: ADMIN })).status, 401, "토큰 없음");
    assert.equal((await call(q, { env, origin: ADMIN, token: "bad.token.value" })).status, 401);

    const token = await signJwt({ sub: "admin" }, JWT_SECRET, 3600);
    assert.equal((await call(q, { env, origin: ADMIN, token, method: "POST" })).status, 405);
    assert.equal((await call("/api/naver-ads/summary?from=2026-11-30&to=2026-11-01", { env, origin: ADMIN, token })).status, 400);
    assert.equal((await call("/api/naver-ads/summary?from=2025-01-01&to=2026-11-30", { env, origin: ADMIN, token })).status, 400);
    assert.equal(db.batches, 0, "거절된 요청은 DB 를 읽지 않는다");

    const first = await call(q, { env, origin: ADMIN, token });
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(body.ok, true);
    assert.equal(body.funnel.leads, 2);
    assert.equal(db.batches, 1);
    assert.ok([...store.keys()].some((k) => k.includes(encodeURIComponent("naver-ads-summary:v1:2026-11-23:2026-11-29"))));

    const second = await call(q, { env, origin: ADMIN, token });
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), body);
    assert.equal(db.batches, 1, "같은 기간은 캐시에서 꺼낸다");

    await call("/api/naver-ads/summary?from=2026-11-01&to=2026-11-29", { env, origin: ADMIN, token });
    assert.equal(db.batches, 2, "기간이 다르면 따로 계산한다");
  } finally {
    db.sqlite.close();
  }
});

test("소재별: 링크 꼬리표가 있는 소재만 방문·접수를 나눠 센다", async () => {
  assert.equal(creativeCode("261126_네이버_웹사이트전환_F1 2_스퀘어형"), "f1-sq");
  assert.equal(creativeCode("261126_네이버_웹사이트전환_F1 1_피드형"), "f1-wide");
  assert.equal(creativeCode("261126_네이버_웹사이트전환_F2 2_스퀘어형"), "f2-sq");
  assert.equal(creativeCode("261126_네이버_웹사이트전환_F2 1_피드형"), "f2-wide");
  assert.equal(creativeCode("261126_네이버_웹사이트전환_B1"), "b1");
  assert.equal(creativeCode("B1"), "b1");
  assert.equal(creativeCode("261126_네이버_웹사이트전환_XB1"), "", "끝부분이 정확히 맞아야 한다");
  assert.equal(creativeCode("새 소재"), "");

  const db = seeded();
  try {
    const s = await buildSummary({ DB: db }, RANGE, NOW);
    const byId = Object.fromEntries(s.creatives.map((c) => [c.id, c]));
    // F2 스퀘어형: v1(두 번 봐도 한 세션)·v2(대소문자·공백 정리) = 2. meta 출처·작성 시작 이벤트는 방문으로 안 센다. 접수 e1 = 1
    assert.deepEqual([byId["40707747"].code, byId["40707747"].visits, byId["40707747"].leads], ["f2-sq", 2, 1]);
    // B1: v3 만 (v4 는 11/30 KST)
    assert.deepEqual([byId["40707859"].code, byId["40707859"].visits, byId["40707859"].leads], ["b1", 1, 0]);
    // 꼬리표는 있지만 방문이 없는 소재는 0
    assert.deepEqual([byId["40707743"].code, byId["40707743"].visits, byId["40707743"].leads], ["f2-wide", 0, 0]);
  } finally {
    db.sqlite.close();
  }
});

test("인덱스: 실제 마이그레이션 스키마에서 전체 스캔이 없다", () => {
  const db = seeded();
  try {
    const plans = summaryStatements(db, RANGE, NOW).map((s) =>
      db.sqlite.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).all(...s.args).map((r) => r.detail),
    );
    const flat = plans.flat();
    const scans = flat.filter((d) => /^SCAN (?!CONSTANT ROW)/.test(d));
    // 검색광고 캠페인 이름표(수십 행, Level 인덱스 없음)만 예외
    assert.deepEqual(scans, ["SCAN NaverSaEntities"]);
    assert.ok(plans[0].some((d) => d.includes("idx_naver_gfa_daily_level_date")));
    assert.ok(plans[1].some((d) => d.includes("idx_naver_sa_daily_level_date")));
    assert.ok(plans[6].some((d) => d.includes("idx_analytics_pageviews_day_source_session")));
    assert.ok(plans[7].some((d) => d.includes("idx_pixel_events_name")));
    const estimateIdx =
      /USING (COVERING )?INDEX idx_(admin_kpi_estimate_intake|estimates_kpi_source_date|estimates_kpi_first_source_date|estimates_crm_tenant_date)/;
    assert.ok(plans[8].some((d) => estimateIdx.test(d)));
    assert.ok(plans[10].some((d) => d.includes("idx_pixel_events_name")));
    assert.ok(plans[11].some((d) => estimateIdx.test(d)));
  } finally {
    db.sqlite.close();
  }
});
