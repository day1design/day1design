// 관리자 「유입·통계 → 바이럴 유입」 카드 가드 (2026-12-04 사용자 지시: "그리고 데이원디자인 관리자 통계쪽에서는 바이럴유입으로 해서
// / 신규블로그 / 신규인스타 / 신규클립 / 이 세곳의 유기록도 개별기록 및 저장출력 하게 하면좋겠는데").
// 1) 진입 행은 부분 색인(0108) 하나로만 찾고, 방문 기록은 키셋 순서 그대로 색인을 타 정렬용 임시 트리가 없다.
// 2) 요약은 어제(KST)까지만 세고, 같은 날 두 번째 요청은 D1 을 부르지 않는다(자정까지 엣지·브라우저 캐시).
// 3) 방문 기록은 한 방문이 한 줄(30분 공백으로 끊고, 진입 주소 새로 고침은 같은 방문), 접수는 그 방문 안에서만 붙는다.
// 4) 신규 블로그 글 안 링크(UTM 없음)는 집계 행에만 viral-blog 가 채워지고 원본 기록은 그대로다.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";

import {
  VIRAL_UTM_SQL,
  EXPORT_LIMIT,
  computeViralSummary,
  getViralSummary,
  listViralVisits,
  viralWindow,
  visitSpan,
} from "../src/routes/analytics-viral.js";
import {
  VIRAL_CARD_CHANNELS,
  viralUtmFromReferrer,
} from "../src/lib/viral-sources.js";
import { handleAnalytics } from "../src/routes/analytics.js";
import { handleHeatmap } from "../src/routes/heatmap.js";
import { sign as signJwt } from "../src/lib/jwt.js";

const MIGRATIONS = new URL("../migrations/", import.meta.url);
const JWT_SECRET = "viral-secret";

let originalCaches;
beforeEach(() => {
  originalCaches = globalThis.caches;
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(key) {
        const k = key?.url || String(key);
        return store.has(k) ? new Response(store.get(k)) : undefined;
      },
      async put(key, response) {
        store.set(key?.url || String(key), await response.text());
      },
      async delete(key) {
        return store.delete(key?.url || String(key));
      },
    },
  };
});
afterEach(() => {
  globalThis.caches = originalCaches;
});

// 대상 표의 CREATE TABLE·ALTER·CREATE INDEX 문장만 마이그레이션 순서대로 적용한다
function schema(tables) {
  const db = new DatabaseSync(":memory:");
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    const sql = readFileSync(new URL(file, MIGRATIONS), "utf8").replace(/--[^\n]*/g, "");
    for (const part of sql.split(";")) {
      const s = part.trim();
      const hit = tables.some((t) =>
        new RegExp(
          String.raw`^(CREATE TABLE IF NOT EXISTS ${t}\s*\(|ALTER TABLE ${t}\b|CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+\s+ON ${t}\s*\()`,
          "i",
        ).test(s),
      );
      if (!hit) continue;
      try {
        db.exec(s);
      } catch (e) {
        if (!/duplicate column|no such column|already exists/.test(e.message)) throw e;
      }
    }
  }
  return db;
}
const TABLES = ["AnalyticsPageViews", "AnalyticsSessionDays", "HeatmapEvents", "Estimates", "MarketingSlugs", "MarketingSlugDaily"];
const plan = (db, sql, args = []) =>
  db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...args)
    .map((r) => r.detail)
    .join(" | ");

function fakeD1(sqlite) {
  const calls = { single: 0, batch: 0 };
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind(...next) {
      return stmt(sql, next);
    },
    async all() {
      calls.single += 1;
      return { results: sqlite.prepare(sql).all(...args) };
    },
    async first() {
      calls.single += 1;
      return sqlite.prepare(sql).get(...args) || null;
    },
  });
  return {
    calls,
    DB: {
      prepare: (sql) => stmt(sql),
      async batch(list) {
        calls.batch += 1;
        return list.map((s) => ({ results: sqlite.prepare(s.sql).all(...s.args) }));
      },
    },
  };
}

// 2026-12-10 15:00 KST 기준으로 데이터를 깐다(오늘 = 12-10, 어제 = 12-09)
const NOW = new Date("2026-12-10T06:00:00.000Z");
const kst = (s) => new Date(`${s}+09:00`).toISOString();

function fixture() {
  const db = schema(TABLES);
  const pv = db.prepare(
    `INSERT INTO AnalyticsPageViews (id, SessionId, CreatedAt, DayKey, HourKey, Page, Device, Country, Region, City, Referrer, UtmSource, UtmMedium, UtmCampaign)
     VALUES (?, ?, ?, ?, '', ?, ?, 'KR', 'Seoul', 'Gangnam-gu', ?, ?, '', 'gn-mag')`,
  );
  const day = (iso) => new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 10);
  const add = (id, sid, at, page, utm = "", ref = "", device = "mobile") =>
    pv.run(id, sid, kst(at), day(kst(at)), page, device, ref, utm);
  // 신규 블로그 A: 12-08 진입 → 3쪽, 새로 고침 한 번(같은 방문), 40분 뒤 다른 방문
  add("a1", "sA", "2026-12-08T10:00:00", "/lp/mag", "viral-blog", "blog.naver.com");
  add("a2", "sA", "2026-12-08T10:00:20", "/lp/mag", "viral-blog", "blog.naver.com");
  add("a3", "sA", "2026-12-08T10:05:00", "/pages/portfolio");
  add("a4", "sA", "2026-12-08T10:20:00", "/pages/estimates");
  add("a5", "sA", "2026-12-08T11:30:00", "/pages/about");
  // 신규 인스타 B: 12-09 진입, 접수까지
  add("b1", "sB", "2026-12-09T21:00:00", "/lp/mag", "viral-insta", "l.instagram.com", "pc");
  add("b2", "sB", "2026-12-09T21:03:00", "/pages/estimates", "", "", "pc");
  // 신규 클립 C: 오늘 진입 — 요약(어제까지)에는 빠지고 방문 기록에는 나온다
  add("c1", "sC", "2026-12-10T09:00:00", "/lp/mag", "viral-clip");
  // 다른 출처는 세지 않는다
  add("x1", "sX", "2026-12-09T09:00:00", "/lp/mag", "viral-thread", "threads.com");
  add("x2", "sY", "2026-12-09T09:00:00", "/", "google", "www.google.com");
  const sd = db.prepare(
    "INSERT INTO AnalyticsSessionDays (DayKey, SessionId, Pageviews, EventCount) VALUES (?, ?, ?, ?)",
  );
  sd.run("2026-12-08", "sA", 5, 9);
  sd.run("2026-12-09", "sB", 2, 3);
  sd.run("2026-12-10", "sC", 1, 1);
  db.prepare(
    `INSERT INTO HeatmapEvents (id, Page, EventType, Device, SessionId, CreatedAt, RefPath, InflowApp)
     VALUES (?, '/lp/mag', 'page_view', 'mobile', ?, ?, ?, ?)`,
  ).run("a1", "sA", kst("2026-12-08T10:00:00"), "/PostView.naver?blogId=day1design_project1&logNo=224501653087", "naver-app");
  const est = db.prepare(
    "INSERT INTO Estimates (id, Name, SessionId, SubmittedAt, Status, Source, FirstSource) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  est.run("e1", "김민지", "sB", kst("2026-12-09T21:05:00"), "접수대기", "homepage", "viral_insta");
  est.run("e2", "오류건", "sA", kst("2026-12-08T10:21:00"), "오류", "viral_blog", "viral_blog");
  est.run("e3", "다른고객", "sY", kst("2026-12-09T09:10:00"), "접수대기", "google", "google");
  // 단축 주소 클릭: 인스타 11-30·12-08·12-09·오늘, 블로그 12-09, 다른 출처(스레드) 12-09
  const slug = db.prepare("INSERT INTO MarketingSlugs (Slug, UtmSource) VALUES (?, ?)");
  slug.run("vr-ig-mag", "viral-insta");
  slug.run("vr-bl-mag", "viral-blog");
  slug.run("vr-th-mag", "viral-thread");
  const click = db.prepare("INSERT INTO MarketingSlugDaily (Date, Slug, Clicks) VALUES (?, ?, ?)");
  click.run("2026-11-30", "vr-ig-mag", 4);
  click.run("2026-12-08", "vr-ig-mag", 2);
  click.run("2026-12-09", "vr-ig-mag", 3);
  click.run("2026-12-10", "vr-ig-mag", 5);
  click.run("2026-12-09", "vr-bl-mag", 1);
  click.run("2026-12-09", "vr-th-mag", 7);
  return db;
}

test("[가드] 진입 조건 문구는 부분 색인·채널 표와 글자까지 같다", () => {
  const mig = readFileSync(new URL("0108_viral_pageviews_index.sql", MIGRATIONS), "utf8");
  assert.ok(mig.includes(`WHERE ${VIRAL_UTM_SQL};`), "0108 색인 조건 = VIRAL_UTM_SQL");
  const listed = [...VIRAL_UTM_SQL.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(listed, VIRAL_CARD_CHANNELS.map((c) => c.utm));
  assert.deepEqual(VIRAL_CARD_CHANNELS.map((c) => c.key), ["viral_blog", "viral_insta", "viral_clip"]);
});

test("[가드] 바이럴 카드 조회는 전부 색인 범위로 읽고 정렬용 임시 트리가 없다", () => {
  const db = schema(TABLES);
  const a = "2026-11-01T00:00:00Z";
  const b = "2026-12-01T00:00:00Z";
  const summary = plan(
    db,
    `SELECT DayKey, SessionId, UtmSource FROM AnalyticsPageViews WHERE ${VIRAL_UTM_SQL} AND CreatedAt >= ? AND CreatedAt < ? LIMIT 20000`,
    [a, b],
  );
  assert.match(summary, /SEARCH AnalyticsPageViews USING INDEX idx_analytics_pageviews_viral \(CreatedAt>\? AND CreatedAt<\?\)/);
  for (const extra of ["", " AND UtmSource = ?", " AND UtmSource = ? AND (CreatedAt < ? OR (CreatedAt = ? AND id < ?))"]) {
    const args = [a, b, ...(extra ? ["viral-blog"] : []), ...(extra.includes("id <") ? [b, b, "z"] : [])];
    const list = plan(
      db,
      `SELECT id FROM AnalyticsPageViews WHERE ${VIRAL_UTM_SQL} AND CreatedAt >= ? AND CreatedAt < ?${extra} ORDER BY CreatedAt DESC, id DESC LIMIT 31`,
      args,
    );
    assert.match(list, /idx_analytics_pageviews_viral/);
    assert.doesNotMatch(list, /TEMP B-TREE|SCAN AnalyticsPageViews/);
  }
  const clicks = plan(
    db,
    "SELECT s.UtmSource AS UtmSource, SUM(d.Clicks) AS Clicks FROM MarketingSlugDaily d JOIN MarketingSlugs s ON s.Slug = d.Slug WHERE d.Date >= ? AND d.Date <= ? AND s.UtmSource IN (?, ?, ?) GROUP BY s.UtmSource LIMIT 20",
    ["2026-11-21", "2026-12-09", "viral-blog", "viral-insta", "viral-clip"],
  );
  assert.match(clicks, /SEARCH d USING INDEX/);
  assert.doesNotMatch(clicks, /SCAN d/);
  const visit = plan(
    db,
    "SELECT id, CreatedAt, Page, UtmSource FROM AnalyticsPageViews WHERE SessionId = ? AND CreatedAt >= ? AND CreatedAt < ? ORDER BY CreatedAt, id LIMIT 200",
    ["s", a, b],
  );
  assert.match(visit, /idx_analytics_pageviews_session_time \(SessionId=\? AND CreatedAt>\? AND CreatedAt<\?\)/);
  assert.doesNotMatch(visit, /TEMP B-TREE/);
  const pairs = plan(
    db,
    "SELECT DayKey, SessionId, Pageviews FROM AnalyticsSessionDays WHERE (DayKey, SessionId) IN (VALUES (?, ?), (?, ?)) LIMIT 45",
    ["2026-12-01", "s", "2026-12-02", "s"],
  );
  assert.match(pairs, /SEARCH AnalyticsSessionDays USING INDEX sqlite_autoindex_AnalyticsSessionDays_1 \(DayKey=\? AND SessionId=\?\)/);
  const raw = plan(db, "SELECT id, RefPath, InflowApp FROM HeatmapEvents WHERE id IN (?, ?) LIMIT 90", ["a", "b"]);
  assert.match(raw, /SEARCH HeatmapEvents USING INDEX sqlite_autoindex_HeatmapEvents_1 \(id=\?\)/);
  const leads = plan(
    db,
    "SELECT Source, FirstSource FROM Estimates WHERE SubmittedAt >= ? AND SubmittedAt < ? AND Status <> '오류' AND (Source IN (?, ?, ?) OR FirstSource IN (?, ?, ?)) LIMIT 5000",
    [a, b, "viral_blog", "viral_insta", "viral_clip", "viral_blog", "viral_insta", "viral_clip"],
  );
  assert.match(leads, /SEARCH Estimates USING INDEX/);
  assert.doesNotMatch(leads, /SCAN Estimates/);
  const visitLeads = plan(
    db,
    "SELECT id, Name, SessionId, SubmittedAt FROM Estimates WHERE SubmittedAt >= ? AND SubmittedAt < ? AND Status <> '오류' AND SessionId IN (?, ?) LIMIT 500",
    [a, b, "s1", "s2"],
  );
  assert.match(visitLeads, /SEARCH Estimates USING INDEX/);
  db.close();
});

test("요약은 어제(KST)까지, 채널별 방문자·페이지뷰·접수·일별 30일을 센다", async () => {
  const db = fixture();
  const { DB } = fakeD1(db);
  const win = viralWindow("7", NOW);
  assert.equal(win.statsFrom, "2026-12-03");
  assert.equal(win.statsTo, "2026-12-09");
  const body = await computeViralSummary({ DB }, "7", win);
  const by = Object.fromEntries(body.channels.map((c) => [c.ch, c]));
  assert.deepEqual(
    [by.blog.visitors, by.blog.pageviews, by.blog.leads],
    [1, 5, 0],
    "오류 카드는 접수로 세지 않는다",
  );
  assert.deepEqual([by.insta.visitors, by.insta.pageviews, by.insta.leads], [1, 2, 1], "첫 유입이 바이럴이면 접수로 센다");
  assert.equal(by.insta.conversionRate, 1);
  assert.deepEqual([by.clip.visitors, by.clip.leads], [0, 0], "오늘 방문은 요약에 넣지 않는다");
  assert.deepEqual(
    [by.blog.clicks, by.insta.clicks, by.clip.clicks],
    [1, 5, 0],
    "링크 클릭은 기간 안(어제까지) 단축 주소 클릭만, 다른 출처 단축 주소는 넣지 않는다",
  );
  const all = await computeViralSummary({ DB }, "all", viralWindow("all", NOW));
  assert.equal(all.channels.find((c) => c.ch === "insta").clicks, 9, "전체 = 11-21부터 어제까지");
  assert.equal(body.dailyDays.length, 30);
  assert.equal(body.dailyDays.at(-1), "2026-12-09");
  assert.equal(by.blog.daily.at(-2), 1);
  assert.equal(by.insta.daily.at(-1), 1);
  // 「어제」는 어제 하루만
  const y = await computeViralSummary({ DB }, "1", viralWindow("1", NOW));
  assert.equal(y.channels.find((c) => c.ch === "blog").visitors, 0);
  assert.equal(y.channels.find((c) => c.ch === "insta").visitors, 1);
  // 「전체」는 바이럴 시작일(11-21)부터
  assert.equal(viralWindow("all", NOW).statsFrom, "2026-11-21");
  db.close();
});

test("[가드] 같은 날 두 번째 요약 요청은 D1 을 부르지 않고 자정까지 브라우저 캐시를 준다", async () => {
  const db = fixture();
  const { DB, calls } = fakeD1(db);
  const req = new Request("https://api.test/api/analytics/viral?period=30");
  const first = await getViralSummary(req, { DB }, {}, NOW);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "private, max-age=32400", "15시 → 자정까지 9시간");
  const used = calls.single + calls.batch;
  assert.ok(used >= 2);
  const again = await getViralSummary(req, { DB }, {}, NOW);
  assert.equal((await again.json()).cache, "edge");
  assert.equal(calls.single + calls.batch, used, "두 번째는 D1 0회");
  const bad = await getViralSummary(new Request("https://api.test/api/analytics/viral?period=90"), { DB }, {}, NOW);
  assert.equal(bad.status, 400);
  db.close();
});

test("방문 기록은 한 방문이 한 줄이고 새로 고침은 같은 방문, 접수는 그 방문 안에서만 붙는다", async () => {
  const db = fixture();
  const { DB, calls } = fakeD1(db);
  const win = viralWindow("30", NOW);
  const all = await listViralVisits({ DB }, { win, ch: "all", cursor: null, limit: 30 });
  assert.deepEqual(all.visits.map((v) => v.id), ["c1", "b1", "a1"], "최신순, a2(새로 고침)는 a1 방문에 합쳐진다");
  const a = all.visits.find((v) => v.id === "a1");
  assert.equal(a.pages, 4, "a1·a2·a3·a4 — 40분 공백 뒤 a5 는 다른 방문");
  assert.equal(a.channel, "신규 블로그");
  assert.equal(a.refPath, "/PostView.naver?blogId=day1design_project1&logNo=224501653087");
  assert.equal(a.app, "naver-app");
  assert.equal(a.lead, null, "오류 카드는 붙이지 않는다");
  const b = all.visits.find((v) => v.id === "b1");
  assert.deepEqual(b.lead, { id: "e1", name: "김민지", at: kst("2026-12-09T21:05:00") });
  assert.equal(b.pages, 2);
  assert.equal(all.nextCursor, "");
  assert.equal(calls.batch, 1, "진입 1회 + 상세 batch 1회");

  // 키셋 페이지: 한 건씩 넘겨도 빠짐·겹침이 없다
  const seen = [];
  let cursor = null;
  for (let i = 0; i < 6; i += 1) {
    const page = await listViralVisits({ DB }, { win, ch: "all", cursor, limit: 1 });
    seen.push(...page.visits.map((v) => v.id));
    if (!page.nextCursor) break;
    const [at, id] = page.nextCursor.split("|");
    cursor = { at, id };
  }
  assert.deepEqual(seen, ["c1", "b1", "a1"]);

  const clip = await listViralVisits({ DB }, { win, ch: "clip", cursor: null, limit: 30 });
  assert.deepEqual(clip.visits.map((v) => v.id), ["c1"]);
  const yesterday = await listViralVisits({ DB }, { win: viralWindow("1", NOW), ch: "all", cursor: null, limit: 30 });
  assert.deepEqual(yesterday.visits.map((v) => v.id), ["b1"]);
  db.close();
});

test("[가드] 방문 기록 API 는 기간·채널·커서를 검사하고 한 쪽 상한을 지킨다", async () => {
  const db = fixture();
  const { DB } = fakeD1(db);
  const jwt = await signJwt({ sub: "admin" }, JWT_SECRET, 3600);
  const env = { DB, JWT_SECRET };
  const get = (q, auth = true) =>
    handleAnalytics(
      new Request(`https://api.test/api/analytics/viral/visits${q}`, {
        headers: auth ? { cookie: `day1_admin=${encodeURIComponent(jwt)}` } : {},
      }),
      env,
      {},
    );
  assert.equal((await get("?period=30", false)).status, 401);
  assert.equal((await get("?period=x")).status, 400);
  assert.equal((await get("?period=30&ch=threads")).status, 400);
  assert.equal((await get("?period=30&cursor=drop")).status, 400);
  const ok = await get("?period=30&limit=9999");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "private, max-age=60");
  const src = readFileSync(new URL("../src/routes/analytics-viral.js", import.meta.url), "utf8");
  assert.match(src, /const PAGE_LIMIT_MAX = 100;/);
  assert.ok(EXPORT_LIMIT <= 500);
  const summary = await handleAnalytics(
    new Request("https://api.test/api/analytics/viral?period=7", {
      headers: { cookie: `day1_admin=${encodeURIComponent(jwt)}` },
    }),
    env,
    {},
  );
  assert.equal(summary.status, 200);
  assert.equal((await summary.json()).channels.length, 3);
  db.close();
});

test("visitSpan: 30분 공백에서 끊고, 바로 앞 30분 안의 같은 진입은 이어진 방문이다", () => {
  const r = (id, at, utm = "") => ({ id, CreatedAt: at, UtmSource: utm });
  const rows = [
    r("p0", "2026-12-08T00:00:00.000Z", "viral-blog"),
    r("p1", "2026-12-08T00:10:00.000Z", "viral-blog"),
    r("p2", "2026-12-08T00:35:00.000Z"),
    r("p3", "2026-12-08T01:10:00.000Z"),
  ];
  assert.equal(visitSpan(rows, rows[1]).continuation, true);
  assert.deepEqual(visitSpan(rows, rows[0]), {
    pages: 3,
    endMs: Date.parse("2026-12-08T00:35:00.000Z"),
    continuation: false,
  });
  assert.equal(visitSpan([], rows[0]).pages, 1);
});

test("신규 블로그 글 안 링크는 리퍼러 경로의 블로그 아이디로만 알아본다", () => {
  assert.equal(viralUtmFromReferrer("blog.naver.com", "/PostView.naver?blogId=day1design_project1&logNo=224501653087"), "viral-blog");
  assert.equal(viralUtmFromReferrer("m.blog.naver.com", "/day1design_project1/224501653087"), "viral-blog");
  assert.equal(viralUtmFromReferrer("m.blog.naver.com", "/day1design_project1"), "viral-blog");
  assert.equal(viralUtmFromReferrer("blog.naver.com", "/PostView.naver?blogId=day1_design&logNo=1"), "", "기존 블로그는 아니다");
  assert.equal(viralUtmFromReferrer("m.blog.naver.com", "/day1design_project10/1"), "");
  assert.equal(viralUtmFromReferrer("m.blog.naver.com", "/"), "", "경로가 지워진 리퍼러는 알 수 없다");
  assert.equal(viralUtmFromReferrer("cafe.naver.com", "/day1design_project1"), "");
});

test("[가드] 신규 블로그 리퍼러는 집계 행에만 viral-blog 가 채워지고 원본 기록은 그대로다", async () => {
  const statements = [];
  const db = {
    prepare(sql) {
      return { bind: (...args) => ({ sql, args }) };
    },
    async batch(batch) {
      statements.push(...batch);
      return batch.map(() => ({ meta: { changes: 1 } }));
    },
  };
  const send = async (event) => {
    statements.length = 0;
    const request = new Request("https://api.example.test/api/heatmap/track", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.51", "user-agent": "Mozilla/5.0" },
      body: JSON.stringify({ events: [{ type: "page_view", page: "/lp/mag", device: "mobile", session_id: "s-viral", ...event }] }),
    });
    Object.defineProperty(request, "cf", { value: { country: "KR", region: "Seoul", city: "Seoul" } });
    const res = await handleHeatmap(request, { DB: db }, {}, {});
    assert.equal(res.status, 200);
    return {
      raw: statements.find((s) => /INSERT INTO HeatmapEvents/.test(s.sql)).args,
      rollup: statements.find((s) => /INTO AnalyticsPageViews/.test(s.sql)).args,
    };
  };
  const blog = await send({
    referrer: "https://m.blog.naver.com/day1design_project1/224501653087",
    referrer_path: "/day1design_project1/224501653087",
  });
  assert.ok(blog.rollup.includes("viral-blog"));
  assert.ok(blog.rollup.includes("referral"));
  assert.ok(!blog.raw.includes("viral-blog"), "원본 HeatmapEvents 의 UtmSource 는 비어 있다");
  const other = await send({
    referrer: "https://m.blog.naver.com/day1_design/1",
    referrer_path: "/day1_design/1",
  });
  assert.ok(!other.rollup.includes("viral-blog"));
  const tagged = await send({
    referrer: "https://m.blog.naver.com/day1design_project1/1",
    referrer_path: "/day1design_project1/1",
    utm: { source: "naver-gfa", medium: "paid", campaign: "gfa-conv" },
  });
  assert.ok(tagged.rollup.includes("naver-gfa"), "링크에 UTM 이 있으면 그 값을 그대로 둔다");
  assert.ok(!tagged.rollup.includes("viral-blog"));
});
