// 광고 통계 조회 무한 호출 방지 가드 (2026-11-30, 사용자 지시 "D1 저장 페이지네이션 인덱스 캐시 구조로 무제한 호출 발생하지 않게")
// 1) 마이그 0104 인덱스를 실제 스키마에 얹으면 Meta 분해 통계·동기화 이력 조회가 기간·조건 범위로만 읽는다.
// 2) 관리자 「픽셀 이벤트」는 조회를 D1 batch 한 번으로 보내고, 같은 기간은 캐시에서 꺼낸다.
// 3) 관리자 Meta 썸네일은 받아오지 못한 소재를 기억해 화면을 열 때마다 Graph 를 다시 부르지 않는다.
// 4) 유입 퍼널은 같은 기간을 다시 세지 않는다(브리프도 이 값을 읽는다).
// 5) GFA 저장 창구는 한 요청의 D1 batch 수가 무료 플랜 subrequest 한도(50) 안에 들도록 행 수를 자른다.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";

import { sign as signJwt } from "../src/lib/jwt.js";
import { handlePixelEventsAdmin } from "../src/routes/pixel-events.js";
import { handleMetaAds } from "../src/routes/meta-ads.js";
import { handleAnalytics } from "../src/routes/analytics.js";
import { validatePayload } from "../src/routes/naver-gfa.js";

const JWT_SECRET = "ad-stats-secret";
const MIGRATIONS = new URL("../migrations/", import.meta.url);

async function adminCookie() {
  const jwt = await signJwt({ sub: "admin" }, JWT_SECRET, 3600);
  return `day1_admin=${encodeURIComponent(jwt)}`;
}

let originalCaches;
let originalFetch;
beforeEach(() => {
  originalCaches = globalThis.caches;
  originalFetch = globalThis.fetch;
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
  globalThis.fetch = originalFetch;
});

// 대상 표의 CREATE TABLE·ALTER·CREATE INDEX 문장만 마이그레이션 순서대로 적용한다
function schemaUpTo(lastFile, tables) {
  const db = new DatabaseSync(":memory:");
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    if (file > lastFile) break;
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
        if (!/duplicate column|no such column/.test(e.message)) throw e;
      }
    }
  }
  return db;
}
const plan = (db, sql) =>
  db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((r) => r.detail)
    .join(" | ");

test("[가드] 0104 인덱스: Meta 분해 통계는 Dimension·기간 범위로, 동기화 이력은 조건 인덱스로 읽는다", () => {
  const db = schemaUpTo("0104_ad_stats_indexes.sql", ["MetaAdsBreakdown", "MetaSyncLog"]);
  const breakdown = plan(
    db,
    "SELECT DimensionValue, SUM(Spend) AS Spend FROM MetaAdsBreakdown WHERE Date BETWEEN '2026-10-31' AND '2026-11-29' AND Dimension = 'platform' GROUP BY DimensionValue ORDER BY Spend DESC LIMIT 20",
  );
  assert.match(breakdown, /idx_meta_breakdown_dim_date \(Dimension=\? AND Date>\? AND Date<\?\)/);
  const heatmap = plan(
    db,
    "SELECT strftime('%w', Date) AS Dow, DimensionValue AS Hour, SUM(Spend) FROM MetaAdsBreakdown WHERE Dimension = 'hour' AND Date BETWEEN '2026-10-31' AND '2026-11-29' GROUP BY Dow, Hour ORDER BY Dow, Hour LIMIT 200",
  );
  assert.match(heatmap, /idx_meta_breakdown_dim_date \(Dimension=\? AND Date>\? AND Date<\?\)/);

  const lastSync = plan(
    db,
    "SELECT CompletedAt FROM MetaSyncLog WHERE Status = 'success' ORDER BY CompletedAt DESC LIMIT 1",
  );
  assert.match(lastSync, /SEARCH MetaSyncLog USING COVERING INDEX idx_meta_sync_log_status_completed/);
  assert.doesNotMatch(lastSync, /TEMP B-TREE/);
  const backfillDone = plan(
    db,
    "SELECT DISTINCT DateRangeStart FROM MetaSyncLog WHERE SyncType = 'backfill-chunk' AND Status = 'success' LIMIT 200",
  );
  assert.match(backfillDone, /SEARCH MetaSyncLog USING INDEX idx_meta_sync_log_type_status_created \(SyncType=\? AND Status=\?\)/);
  db.close();
});

function pixelFixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of [
    "0001_init.sql",
    "0022_pixel_events.sql",
    "0040_conversion_attribution.sql",
    "0041_consult_booking.sql",
    "0042_contract_fields.sql",
  ]) {
    sqlite.exec(readFileSync(new URL(file, MIGRATIONS), "utf8"));
  }
  const insert = sqlite.prepare(
    `INSERT INTO pixel_events (id, created_at, event_name, channel, source, event_id)
     VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now', ?), ?, 'pixel', 'meta', ?)`,
  );
  insert.run("p1", "-1 days", "PageView", "");
  insert.run("p2", "-2 days", "PageView", "");
  insert.run("p3", "-2 days", "FormStart", "");
  insert.run("p4", "-1 days", "Lead", "ev1");
  insert.run("p5", "-1 days", "FormProgress", "");
  insert.run("p6", "-40 days", "PageView", "");
  const calls = { batch: 0, single: 0 };
  const DB = {
    prepare(sql) {
      return {
        sql,
        async all() {
          calls.single += 1;
          return { results: sqlite.prepare(sql).all() };
        },
      };
    },
    async batch(statements) {
      calls.batch += 1;
      return statements.map((s) => ({ results: sqlite.prepare(s.sql).all() }));
    },
  };
  return { sqlite, DB, calls };
}

test("[가드] 픽셀 이벤트 관리자 집계는 batch 한 번이고 같은 기간은 캐시에서 꺼낸다", async () => {
  const { sqlite, DB, calls } = pixelFixture();
  const env = { DB, JWT_SECRET };
  const req = async () =>
    new Request("https://api.example.test/api/admin/pixel-events?days=30", {
      headers: { cookie: await adminCookie() },
    });

  const first = await (await handlePixelEventsAdmin(await req(), env)).json();
  assert.equal(calls.batch, 1);
  assert.equal(calls.single, 0, "이벤트별 합계를 따로 세지 않고 일별 행에서 더한다");
  // 30일 안의 PageView 2·FormStart 1·Lead 1, FormProgress 와 40일 전 행은 빠진다
  assert.equal(first.kpi.pageview, 2);
  assert.equal(first.kpi.formStart, 1);
  assert.equal(first.kpi.lead, 1);
  assert.equal(first.kpi.total, 4);
  assert.equal(first.kpi.dedupRate, 100);
  assert.equal(first.daily.reduce((n, d) => n + d.pageview, 0), 2);

  const second = await (await handlePixelEventsAdmin(await req(), env)).json();
  assert.equal(calls.batch, 1, "같은 기간 두 번째 요청은 D1 을 부르지 않는다");
  assert.deepEqual(second, first);
  sqlite.close();
});

test("[가드] 받아오지 못한 썸네일은 기억해 두고 다음 화면 열기에서 Graph 를 다시 부르지 않는다", async () => {
  let graphCalls = 0;
  globalThis.fetch = async () => {
    graphCalls += 1;
    return new Response(JSON.stringify({ error: { message: "gone" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  };
  const env = {
    JWT_SECRET,
    IMAGES: { async head() { return null; }, async put() {} },
    R2_PUBLIC_BASE: "https://pub-test.r2.dev",
    META_AD_ACCESS_TOKEN: "tok",
  };
  const call = async () =>
    (
      await handleMetaAds(
        new Request("https://api.example.test/api/meta-ads/thumbs?ids=gone1,gone2", {
          headers: { cookie: await adminCookie() },
        }),
        env,
        { waitUntil() {} },
      )
    ).json();

  const first = await call();
  assert.deepEqual(first.urls, { gone1: null, gone2: null });
  assert.equal(graphCalls, 2);
  const second = await call();
  assert.deepEqual(second.urls, { gone1: null, gone2: null });
  assert.equal(graphCalls, 2, "실패를 기억하는 동안 외부 호출이 늘지 않는다");
});

test("[가드] 유입 퍼널은 같은 기간을 다시 세지 않는다", async () => {
  let prepares = 0;
  let batches = 0;
  const DB = {
    prepare() {
      prepares += 1;
      const stmt = {
        bind: () => stmt,
        async all() {
          return { results: [{ rn: 1, Page: "/", Cnt: 3 }] };
        },
        async first() {
          return { Cnt: 3 };
        },
      };
      return stmt;
    },
    async batch(statements) {
      batches += 1;
      return [
        { results: [{ rn: 1, Page: "/", Cnt: 3 }, { rn: 2, Page: "/lp/all", Cnt: 2 }] },
        ...statements.slice(1).map(() => ({ results: [{ Cnt: 3 }] })),
      ];
    },
  };
  const call = async () =>
    (
      await handleAnalytics(
        new Request("https://api.example.test/api/analytics/funnel?range=30", {
          headers: { cookie: await adminCookie() },
        }),
        { DB, JWT_SECRET },
        { waitUntil() {} },
        {},
      )
    ).json();

  const first = await call();
  // 첫·두 번째 페이지를 한 쿼리로 세고, 세 조회를 batch 한 번으로 보낸다(예전 4쿼리·4왕복)
  assert.equal(prepares, 3);
  assert.equal(batches, 1);
  assert.equal(first.touches, 3);
  assert.deepEqual(first.firstPages.map((p) => p.page), ["/"]);
  assert.deepEqual(first.secondPages.map((p) => p.page), ["/lp/all"]);
  const second = await call();
  assert.equal(prepares, 3, "두 번째 요청은 D1 을 부르지 않는다");
  assert.equal(batches, 1);
  assert.deepEqual(second, first);
});

test("[가드] GFA 저장 창구는 한 요청이 D1 batch 41회를 넘지 않도록 행 수를 자른다", () => {
  const day = (i) => ({ date: "2026-11-01", level: "creative", id: String(1000 + i), impressions: 1, clicks: 0, cost: 0 });
  const ok = validatePayload({ entities: [], daily: Array.from({ length: 3500 }, (_, i) => day(i)) });
  assert.equal(ok.error, undefined);
  const tooMany = validatePayload({ entities: [], daily: Array.from({ length: 3501 }, (_, i) => day(i)) });
  assert.equal(tooMany.error, "행이 너무 많습니다");
  const tooManyEntities = validatePayload({
    entities: Array.from({ length: 501 }, (_, i) => ({ level: "creative", id: String(i + 1) })),
    daily: [],
  });
  assert.equal(tooManyEntities.error, "행이 너무 많습니다");
});
