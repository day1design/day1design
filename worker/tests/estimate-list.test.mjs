import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";

import { sign as signJwt } from "../src/lib/jwt.js";
import { handleEstimates } from "../src/routes/estimates.js";
import { handleHistory } from "../src/routes/memos.js";
import {
  EXPORT_R2_KEY,
  PAGE_LIMIT_MAX,
  buildEstimateIndex,
  buildExportCsv,
  buildExportMaterial,
  estimateListStats,
  estimateSlimRows,
  exportFromMaterial,
  findEstimateByPhone,
  historyFromIndex,
  isSlugLead,
  parseListParams,
  queryEstimatePage,
  sourceKey,
  sourceLabelDetailed,
} from "../src/lib/estimate-list.js";

// [가드] 상담신청 목록 페이지 단위 조회(lib/estimate-list.js).
// 관리자 화면이 전체 목록을 받아 하던 필터·통계·배지 계산을 워커가 같은 결과로 해야 한다.

const ENV_SECRET = "jwt-secret";
const params = (q = "") => parseListParams(new URLSearchParams(q));

// ── 손으로 만든 접수 8건(작성중 1건 포함). 시각은 UTC, 주석은 KST ──
const ROWS = [
  { id: "recAAAAAAAAAAAAA1", Name: "김하나", Phone: "010-1111-2222", Email: "", Source: "meta", Status: "접수대기", SubmittedAt: "2026-11-30T15:30:00.000Z", Detail: "가용예산: 7천만원_미만", Campaign: "가을캠페인", Referral: "Meta 광고", Branch: "강남점", Address: "" }, // 12-01 00:30
  { id: "recAAAAAAAAAAAAA2", Name: "이둘", Phone: "010-3333-4444", Source: "homepage", FirstSource: "naver", FirstReferrer: "blog.naver.com", Status: "전화상담 후 대기중", SubmittedAt: "2026-11-30T14:59:59.000Z", Detail: "가용예산: 1억 2천", Referral: "insta-bio", Campaign: "insta-bio", Branch: "", Address: "" }, // 11-30 23:59:59
  { id: "recAAAAAAAAAAAAA3", Name: "박셋", Phone: "01011112222", Email: "three@example.com", Source: "meta", Status: "보류", SubmittedAt: "2026-11-20T01:00:00.000Z", Detail: "가용예산: 상담_후_결정", Branch: "판교점", Address: "" },
  { id: "recAAAAAAAAAAAAA4", Name: "최넷", Phone: "010-5555-6666", Source: "manual", Status: "접수대기", SubmittedAt: "2026-11-20T01:00:00.000Z", Detail: "", EstimateAmount: 150000000, Address: "" },
  { id: "recAAAAAAAAAAAAA5", Name: "작성중고객", Phone: "010-9999-0000", Source: "homepage", Status: "작성중", SubmittedAt: "2026-11-29T01:00:00.000Z", Detail: "", Address: "" },
  { id: "recAAAAAAAAAAAAA6", Name: "정다섯", Phone: "", Email: "five@example.com", Source: "google", FirstSource: "google", Status: "접수대기", SubmittedAt: "2026-11-10T03:00:00.000Z", Detail: "가용예산: 5", SpaceSize: "30평", Address: "" },
  { id: "recAAAAAAAAAAAAA7", Name: "Kim Seven", Phone: "010-7777-8888", Source: "META", Status: "접수대기", SubmittedAt: "2026-11-05T03:00:00.000Z", Detail: "가용예산: 50", Address: "" },
  { id: "recAAAAAAAAAAAAA8", Name: "한여덟", Phone: "010-8888-1111", Source: "homepage", Status: "고객 부재중", SubmittedAt: "2026-11-01T03:00:00.000Z", Detail: "남기실 말씀", Address: "서울 강남구 테헤란로 1" },
];
const index = buildEstimateIndex(ROWS, { now: Date.parse("2026-12-01T00:00:00Z") });
const ids = (list) => list.map((r) => r.id.slice(-1)).join("");

test("[가드] 색인은 작성중을 빼고 접수 시각 내림차순(같으면 id 내림차순)으로 둔다", () => {
  assert.equal(index.entries.length, 7);
  assert.equal(ids(index.entries), "1243678");
  assert.equal(index.truncated, false);
  // 예산 계산에 쓴 Detail 원문은 색인에 남기지 않는다
  assert.ok(index.entries.every((e) => !("Detail" in e) && !("EstimateAmount" in e)));
});

test("[가드] 유입통계용 slim 행은 첫 유입과 Meta 잠재고객 폼 표지만 더 싣는다", () => {
  const slim = estimateSlimRows(index); // 순서 1243678
  assert.equal(slim[0].MetaForm, 1); // Referral 'Meta 광고' = 잠재고객 폼
  assert.equal(slim[1].FirstSource, "naver");
  assert.ok(!("MetaForm" in slim[3])); // Source meta 지만 홈페이지 폼
  assert.ok(slim.every((r) => !("Name" in r) && !("Phone" in r) && !("Referral" in r)));
});

test("[가드] 필터: 상태·유입 탭·KST 하루 경계·검색(연락처 숫자 포함)", () => {
  assert.equal(ids(queryEstimatePage(index, params("status=접수대기")).records), "1467");
  assert.equal(ids(queryEstimatePage(index, params("tab=meta")).records), "137"); // META 대문자도 Meta
  assert.equal(ids(queryEstimatePage(index, params("tab=homepage")).records), "2468");
  // 11-30 하루: 23:59:59 KST 접수는 들고, 12-01 00:30 KST 접수는 빠진다
  assert.equal(ids(queryEstimatePage(index, params("from=2026-11-30&to=2026-11-30")).records), "2");
  assert.equal(ids(queryEstimatePage(index, params("from=2026-12-01")).records), "1");
  assert.equal(ids(queryEstimatePage(index, params("q=강남")).records), "8"); // 주소
  assert.equal(ids(queryEstimatePage(index, params("q=INSTA-BIO")).records), "2"); // 캠페인·경로, 대소문자 무시
  assert.equal(ids(queryEstimatePage(index, params("q=five@")).records), "6");
  // 하이픈 없이 적은 번호도 걸린다(화면 검색 개선)
  assert.equal(ids(queryEstimatePage(index, params("q=01011112222")).records), "13");
  assert.equal(ids(queryEstimatePage(index, params("tab=meta&status=보류")).records), "3");
});

test("[가드] 통계: 첫 유입 채널(네이버는 서비스별)·슬러그·예산 구간·직접 입력", () => {
  const s = estimateListStats(index, params());
  assert.equal(s.total, 7);
  assert.deepEqual(
    s.channels.map((c) => [c.label, c.count]),
    [["Meta", 3], ["네이버블로그", 1], ["직접 등록", 1], ["Google", 1], ["홈페이지(직접)", 1]],
  );
  assert.equal(s.slug, 1);
  assert.deepEqual(s.budget, { b1: 2, b2: 0, b3: 1, b4: 1, b5: 0, bundecided: 1, bcheck: 1, bnone: 1 });
  assert.equal(s.budgetManual, 1);
  // 예산 막대 필터는 통계에 적용하지 않는다
  assert.deepEqual(estimateListStats(index, params("budget=b1")), s);
  assert.equal(estimateListStats(index, params("tab=meta")).total, 3);
});

test("[가드] 배지: 「N회접수」는 연락처 숫자가 같은 고객 안에서 오래된 순으로 센다", () => {
  const page = queryEstimatePage(index, params());
  const no = Object.fromEntries(page.records.map((r) => [r.id.slice(-1), r.SessionNo]));
  assert.deepEqual(no, { 1: 2, 2: 1, 3: 1, 4: 1, 6: 1, 7: 1, 8: 1 });
  const row = page.records.find((r) => r.id.endsWith("4"));
  assert.deepEqual(row.Budget, { band: 3, kind: "manual" });
  // 줄에는 목록 항목만 싣는다(빈 값·Detail·주소 없음)
  assert.equal("Detail" in row || "Address" in row || "Email" in row, false);
});

test("[가드] 예산 막대 필터: 고른 구간만, 이 조건에서 빈 구간이면 필터를 푼다", () => {
  const b1 = queryEstimatePage(index, params("budget=b1"));
  assert.equal(ids(b1.records), "16");
  assert.equal(b1.budget, "b1");
  assert.equal(b1.total, 2);
  const empty = queryEstimatePage(index, params("budget=b5"));
  assert.equal(empty.budget, "");
  assert.equal(empty.total, 7);
  const material = buildExportMaterial(ROWS, 1);
  const only = exportFromMaterial(material, params("budget=bcheck"));
  assert.equal(only.count, 1);
  assert.match(only.csv, /Kim Seven/);
});

test("[가드] 키셋 페이지: 이어 받은 페이지를 합치면 전체 순서와 같고 겹치거나 빠지지 않는다", () => {
  const big = buildEstimateIndex(syntheticRows(260));
  const all = queryEstimatePage(big, { ...params("tab=homepage"), limit: PAGE_LIMIT_MAX });
  let cursor = "";
  const got = [];
  let guard = 0;
  do {
    const page = queryEstimatePage(big, params(`tab=homepage&limit=7${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`));
    assert.ok(page.records.length <= 7);
    got.push(...page.records.map((r) => r.id));
    cursor = page.nextCursor;
    assert.equal(page.total, all.total);
  } while (cursor && ++guard < 100);
  const expected = big.entries.filter((e) => String(e.Source).toLowerCase() !== "meta").map((e) => e.id);
  assert.deepEqual(got, expected);
  assert.equal(new Set(got).size, got.length);
  // 날짜 묶음 「N건」: 페이지에 일부만 와도 그 날 전체 건수
  const first = queryEstimatePage(big, params("limit=1"));
  const day = Object.keys(first.days)[0];
  assert.equal(first.days[day], big.entries.filter((e) => kstDay(e.SubmittedAt) === day).length);
});

test("[가드] limit 은 100 이 상한이고 형식이 틀린 인자는 거절한다", () => {
  assert.equal(params("limit=500").limit, 100);
  assert.equal(params("limit=0").limit, 1);
  assert.equal(params("").limit, 50);
  assert.equal(params("tab=etc").error, "Invalid tab");
  assert.equal(params("from=2026-1-1").error, "Invalid range");
  assert.equal(params("budget=zz").error, "Invalid budget");
  assert.equal(params("cursor=nobar").error, "Invalid cursor");
});

test("[가드] 수기 등록 중복 확인: 숫자만 비교해 가장 최근 접수 한 건", () => {
  assert.deepEqual(findEstimateByPhone(index, "010 1111 2222"), {
    id: "recAAAAAAAAAAAAA1",
    Name: "김하나",
    SubmittedAt: "2026-11-30T15:30:00.000Z",
  });
  assert.equal(findEstimateByPhone(index, "010-0000-0000"), null);
});

test("[가드] 상한을 넘으면 최근 건만 남기고 잘렸다고 표시한다", () => {
  const cut = buildEstimateIndex(syntheticRows(30), { max: 10 });
  assert.equal(cut.entries.length, 10);
  assert.equal(cut.truncated, true);
  assert.equal(estimateListStats(cut, params()).truncated, true);
});

test("[가드] 채널 표는 관리자 화면 배지와 같은 표다", () => {
  const client = clientChannelRules();
  assert.deepEqual(JSON.parse(JSON.stringify(client.SOURCE_LABEL_MAP)), {
    homepage: "홈페이지", manual: "직접 등록", instagram_official: "인스타 오피셜", instagram_mkt: "인스타 마케팅",
    viral_blog: "바이럴 블로그", viral_insta: "바이럴 인스타", viral_threads: "바이럴 스레드", viral_page: "바이럴 페이지", viral_clip: "바이럴 클립",
    meta: "Meta", google: "Google", naver: "Naver", naver_gfa: "네이버 GFA", youtube: "YouTube", kakao: "Kakao",
    referral: "Referral", other: "기타",
  });
  const sources = ["", "homepage", "META", "naver", "naver_gfa", "instagram_official", "viral_threads", "tiktok", null];
  const hosts = ["", "search.naver.com", "m.blog.naver.com", "blog.naverblogwidget.com", "place.naver.com", "cafe.naver.com", "shopping.naver.com", "naver.com"];
  for (const s of sources) {
    assert.equal(sourceKey(s), client.sourceKey(s), `sourceKey(${s})`);
    for (const h of hosts) {
      const k = sourceKey(s);
      assert.equal(sourceLabelDetailed(k, h), client.sourceLabelDetailed(k, h), `label(${k}, ${h})`);
    }
  }
  for (const r of [{ Referral: "a", Campaign: "a" }, { Referral: " a ", Campaign: "a" }, { Referral: "", Campaign: "" }, { Referral: "a", Campaign: "b" }]) {
    assert.equal(isSlugLead(r), client.isSlugLead(r));
  }
});

test("[가드] 엑셀 CSV: BOM·CRLF·열 순서·연락처 형식·한 줄 처리·따옴표·Meta 질문 열(관리자 화면과 같은 규칙)", () => {
  const csv = buildExportCsv([
    { SubmittedAt: "2026-11-30T15:30:00.000Z", Source: "meta", Name: "김하나", Phone: "01011112222", Email: "", Address: "서울", AddressDetail: "101호", SpaceSize: "30~40평", Schedule: "", Detail: "가용예산: 7천만원_미만\n공사 시기: 3개월", Branch: "", Status: "접수대기", Assignee: "", Memo: "", Campaign: "가을", MetaLeadId: "1", MetaFieldData: JSON.stringify([{ q: "성함", a: "김하나", f: "Name" }, { q: "공사_희망_시기(대략)", a: "3개월_이내" }]) },
    { SubmittedAt: "2026-11-30T03:00:00.000Z", Source: "manual", Name: "이둘", Phone: "+82 10-3333-4444", Email: "b@x.kr", Address: "", AddressDetail: "", SpaceSize: "", Schedule: "26년 3월", Detail: "가용예산: 1억\n주방, \"빠른\" 상담\n저녁 통화", Branch: "판교점", Status: "보류", Assignee: "홍길동", Memo: "부재", Campaign: "", MetaLeadId: "", MetaFieldData: "" },
    { SubmittedAt: "", Source: "naver_gfa", Name: "", Phone: "02-123-4567", Email: "", Address: "", AddressDetail: "", SpaceSize: "", Schedule: "", Detail: "", Branch: "강남점", Status: "", Assignee: "", Memo: "", Campaign: "", MetaLeadId: "", MetaFieldData: "" },
  ]);
  assert.ok(csv.startsWith("﻿접수일시,유입형태,이름,연락처,이메일,주소,평형,희망일정,가용예산,상담 희망 지점,남기실 말씀,상태,담당자,메모,캠페인,공사 희망 시기\r\n"));
  const lines = csv.slice(1).split("\r\n");
  assert.equal(lines.length, 4);
  assert.equal(lines[1], "2026-12-01 00:30,광고,김하나,010-1111-2222,,서울 101호,30~40평,,7천만원_미만,지점 무관,,접수대기,,,가을,3개월_이내");
  assert.equal(lines[2], '2026-11-30 12:00,직접 등록,이둘,010-3333-4444,b@x.kr,,,26년 3월,1억,판교점,"주방, ""빠른"" 상담 / 저녁 통화",보류,홍길동,부재,,');
  assert.equal(lines[3], "—,광고,,02-123-4567,,,,,,강남점,,,,,,");
});

// ── 라우트: 인증·버전 키·304·엑셀·상세 ──
// 운영과 같은 스키마(마이그레이션 전부)·트리거로 시험한다. 쓰기는 트리거가 CrmDataRevisions.version 을 올린다.
const MIGRATIONS = new URL("../migrations/", import.meta.url);
let store;
let previousCaches;
beforeEach(() => {
  previousCaches = globalThis.caches;
  store = new Map();
  globalThis.caches = {
    default: {
      async match(key) {
        const hit = store.get(key.url);
        return hit ? new Response(hit) : null;
      },
      async put(key, res) {
        store.set(key.url, await res.text());
      },
      async delete(key) {
        return store.delete(key.url);
      },
    },
  };
});
afterEach(() => {
  globalThis.caches = previousCaches;
});

function fixture(rows) {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(file, MIGRATIONS), "utf8"));
  }
  const columns = new Set(sqlite.prepare("PRAGMA table_info(Estimates)").all().map((c) => c.name));
  const insert = (r) => {
    const cols = Object.keys(r).filter((k) => columns.has(k));
    sqlite
      .prepare(`INSERT INTO Estimates(${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...cols.map((c) => (r[c] == null ? "" : typeof r[c] === "number" ? r[c] : String(r[c]))));
  };
  sqlite.exec("BEGIN");
  for (const r of rows) insert(r);
  sqlite.exec("COMMIT");
  const log = { queries: 0, sql: [] };
  const run = (sql, args, how) => {
    log.queries += 1;
    log.sql.push(sql);
    return sqlite.prepare(sql)[how](...args);
  };
  const db = {
    sqlite,
    log,
    insert,
    prepare(sql) {
      let args = [];
      const q = {
        bind(...v) {
          args = v;
          return q;
        },
        async first() {
          return run(sql, args, "get") || null;
        },
        async all() {
          return { success: true, results: run(sql, args, "all") };
        },
        async run() {
          return { success: true, meta: { changes: run(sql, args, "run").changes } };
        },
      };
      return q;
    },
    async batch(statements) {
      return Promise.all(statements.map((s) => s.all()));
    },
  };
  return db;
}

function fakeR2() {
  const objects = new Map();
  const ops = { get: 0, put: 0 };
  return {
    ops,
    objects,
    async get(key) {
      ops.get += 1;
      const o = objects.get(key);
      if (!o) return null;
      return { customMetadata: o.customMetadata, size: o.body.length, body: { cancel() {} }, json: async () => JSON.parse(o.body), text: async () => o.body };
    },
    async put(key, body, opts = {}) {
      ops.put += 1;
      objects.set(key, { body, customMetadata: opts.customMetadata || {} });
    },
  };
}

async function call(env, path, { auth = true, headers = {} } = {}) {
  const jwt = await signJwt({ sub: "admin" }, ENV_SECRET, 3600);
  const tasks = [];
  const before = env.DB.log.queries;
  const res = await handleEstimates(
    new Request(`https://api.example.test${path}`, {
      headers: { ...(auth ? { cookie: `day1_admin=${encodeURIComponent(jwt)}` } : {}), ...headers },
    }),
    { JWT_SECRET: ENV_SECRET, ...env },
    { waitUntil: (t) => tasks.push(t) },
  );
  await Promise.all(tasks);
  // Response.text() 는 앞의 BOM 을 떼므로 바이트 그대로 읽는다
  const text = Buffer.from(await res.arrayBuffer()).toString("utf8");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  return { res, text, data, queries: env.DB.log.queries - before, etag: res.headers.get("etag") };
}

test("[가드] 새 조회는 모두 관리자 인증 아래에 있다", async () => {
  const env = { DB: fixture(ROWS) };
  for (const view of ["page", "stats", "export", "slim", "dup"]) {
    const { res } = await call(env, `/api/estimates?view=${view}`, { auth: false });
    assert.equal(res.status, 401, view);
  }
  assert.equal((await call(env, "/api/estimates/recAAAAAAAAAAAAA1", { auth: false })).res.status, 401);
  assert.equal(env.DB.log.queries, 0);
  assert.equal((await call(env, "/api/estimates?view=everything")).res.status, 400);
  assert.equal((await call(env, "/api/estimates?view=page&from=yesterday")).res.status, 400);
});

test("[가드] 처음 열기는 요청 1회(통계 포함)·D1 2쿼리, 다음 조회는 버전 1건만 읽고 캐시 색인을 쓴다", async () => {
  const env = { DB: fixture(syntheticRows(240)) };
  const first = await call(env, "/api/estimates?view=page&limit=50&with=stats");
  assert.equal(first.res.status, 200);
  assert.equal(first.data.records.length, 50);
  assert.equal(first.data.stats.total, first.data.total);
  assert.equal(first.queries, 2); // 버전 1건 + 색인 1회
  const more = await call(env, `/api/estimates?view=page&limit=500&cursor=${encodeURIComponent(first.data.nextCursor)}`);
  assert.equal(more.data.records.length, 100); // limit 상한
  assert.equal(more.queries, 1);
  assert.equal((await call(env, "/api/estimates?view=slim")).queries, 1);
  assert.equal((await call(env, "/api/estimates?view=stats&tab=meta&q=a")).queries, 1);
  // 색인 쿼리는 LIMIT 이 있고 인덱스를 따라 읽어 정렬용 임시 트리가 없다. SELECT * 가 아니다
  const sql = env.DB.log.sql.find((s) => s.includes("FROM Estimates"));
  assert.match(sql, /LIMIT \?/);
  assert.doesNotMatch(sql, /SELECT \*|UserAgent|MetaFieldData/);
  const plan = env.DB.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(5001).map((r) => r.detail).join(" | ");
  assert.match(plan, /SEARCH Estimates USING INDEX/);
  assert.doesNotMatch(plan, /TEMP B-TREE|SCAN Estimates/);
});

test("[가드] 같은 버전·같은 조건이면 304(본문 없음), 쓰기는 버전만 올리고 다음 요청이 한 번 다시 짓는다", async () => {
  const env = { DB: fixture(ROWS) };
  const a = await call(env, "/api/estimates?view=page&with=stats");
  assert.ok(a.etag);
  assert.equal(a.res.headers.get("cache-control"), "private, no-cache");
  const same = await call(env, "/api/estimates?view=page&with=stats", { headers: { "if-none-match": a.etag } });
  assert.equal(same.res.status, 304);
  assert.equal(same.text, "");
  assert.equal(same.queries, 1); // 버전 한 건만
  // 다른 조건은 다른 ETag
  const other = await call(env, "/api/estimates?view=page&with=stats&tab=meta", { headers: { "if-none-match": a.etag } });
  assert.equal(other.res.status, 200);
  // 쓰기: 트리거가 버전을 올린다(캐시를 지우지 않는다)
  env.DB.sqlite.prepare("UPDATE Estimates SET Status='보류' WHERE id='recAAAAAAAAAAAAA1'").run();
  const after = await call(env, "/api/estimates?view=page&with=stats", { headers: { "if-none-match": a.etag } });
  assert.equal(after.res.status, 200);
  assert.notEqual(after.etag, a.etag);
  assert.equal(after.queries, 2); // 새 버전 색인을 한 번 짓는다
  assert.equal(after.data.records.find((r) => r.id === "recAAAAAAAAAAAAA1").Status, "보류");
  assert.equal((await call(env, "/api/estimates?view=stats")).queries, 1);
  // 새 접수도 버전을 올려 바로 보인다
  env.DB.insert({ id: "recNEWNEWNEWNEW01", Name: "새고객", Phone: "010-1212-3434", Source: "meta", Status: "접수대기", SubmittedAt: "2026-12-01T01:00:00.000Z" });
  const fresh = await call(env, "/api/estimates?view=page");
  assert.equal(fresh.data.records[0].id, "recNEWNEWNEWNEW01");
});

// 2026-12-02 진단 P1: 광고 통계 한 행·GA4 스냅샷·KPI 배치가 CrmDataRevisions 를 올려서
// 접수가 그대로여도 목록 색인(최대 5,000행)을 다시 읽었다. 이제 접수 목록은 Estimates 쓰기만 따른다.
test("[가드] 광고 통계·GA4·KPI 저장은 접수 목록 캐시를 깨지 않는다(Estimates 쓰기만 버전을 올린다)", async () => {
  const env = { DB: fixture(syntheticRows(120)) };
  const a = await call(env, "/api/estimates?view=page&with=stats");
  assert.equal(a.queries, 2);
  const crmBefore = env.DB.sqlite.prepare("SELECT version FROM CrmDataRevisions WHERE tenant_id='day1design'").get().version;
  env.DB.sqlite.exec("BEGIN");
  for (let i = 0; i < 100; i++) {
    env.DB.sqlite
      .prepare("INSERT INTO MetaAdsDaily(id, CrmTenantId, Date, Level, EntityId) VALUES (?, 'day1design', '2026-12-01', 'ad', ?)")
      .run(`d-${i}`, `ad-${i}`);
  }
  env.DB.sqlite.exec("COMMIT");
  env.DB.sqlite.prepare("UPDATE CrmDataRevisions SET version = version + 1 WHERE tenant_id = 'day1design'").run(); // KPI 배치 완료
  assert.ok(env.DB.sqlite.prepare("SELECT version FROM CrmDataRevisions WHERE tenant_id='day1design'").get().version > crmBefore);
  const same = await call(env, "/api/estimates?view=page&with=stats", { headers: { "if-none-match": a.etag } });
  assert.equal(same.res.status, 304);
  assert.equal(same.queries, 1); // 버전 한 건만, 색인을 다시 읽지 않는다
  assert.equal((await call(env, "/api/estimates?view=stats&tab=meta")).queries, 1);
  // 접수 쓰기는 여전히 바로 보인다
  env.DB.sqlite.prepare("UPDATE Estimates SET Status='보류' WHERE id = (SELECT id FROM Estimates ORDER BY id LIMIT 1)").run();
  const after = await call(env, "/api/estimates?view=page&with=stats", { headers: { "if-none-match": a.etag } });
  assert.equal(after.res.status, 200);
  assert.equal(after.queries, 2);
});

test("[가드] 0107 전 DB 에서도 목록이 열리고, 옛 번호는 새 번호와 다른 캐시 키를 쓴다", async () => {
  const env = { DB: fixture(syntheticRows(30)) };
  env.DB.sqlite.exec("DROP TABLE DomainRevisions");
  const res = await call(env, "/api/estimates?view=page");
  assert.equal(res.res.status, 200);
  assert.match(String(res.data.version), /^c\d+$/);
});

test("[가드] 엑셀: 재료는 비공개 R2 한 파일(버전 같으면 D1 0회), 바뀌면 D1 1회로 다시 만들고, 같은 조건은 304", async () => {
  const r2 = fakeR2();
  const env = { DB: fixture(syntheticRows(240)), CRM_CACHE: r2 };
  const first = await call(env, "/api/estimates?view=export&tab=homepage");
  assert.equal(first.res.status, 200);
  assert.equal(first.res.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.match(first.res.headers.get("content-disposition"), /attachment; filename="dayone-estimates_all_to_all\.csv"/);
  assert.ok(first.text.startsWith("﻿접수일시,"));
  const page = await call(env, "/api/estimates?view=page&tab=homepage");
  assert.equal(Number(first.res.headers.get("x-export-count")), page.data.total);
  assert.equal(first.queries, 2); // 버전 + 재료 1회
  assert.deepEqual(r2.ops, { get: 1, put: 1 });
  assert.equal(r2.objects.get(EXPORT_R2_KEY).customMetadata.version, String(env.DB.sqlite.prepare("SELECT version FROM DomainRevisions WHERE tenant_id='day1design' AND domain='estimates'").get().version));
  const materialSql = env.DB.log.sql.find((s) => s.includes("MetaFieldData"));
  assert.doesNotMatch(materialSql, /SELECT \*|UserAgent|Fbc|Fbp/);
  const plan = env.DB.sqlite.prepare(`EXPLAIN QUERY PLAN ${materialSql}`).all(5001).map((r) => r.detail).join(" | ");
  assert.doesNotMatch(plan, /TEMP B-TREE|SCAN Estimates/);
  // 다른 조건: R2 재료를 읽고 D1 은 버전만
  const meta = await call(env, "/api/estimates?view=export&tab=meta");
  assert.equal(meta.queries, 1);
  assert.deepEqual(r2.ops, { get: 2, put: 1 });
  // 같은 조건을 다시: 브라우저가 가진 ETag 면 304(R2 도 안 읽는다)
  const again = await call(env, "/api/estimates?view=export&tab=homepage", { headers: { "if-none-match": first.etag } });
  assert.equal(again.res.status, 304);
  assert.equal(again.text, "");
  assert.deepEqual(r2.ops, { get: 2, put: 1 });
  // 쓰기 뒤: 버전이 바뀌어 재료를 D1 한 번으로 다시 만든다
  env.DB.sqlite.prepare("UPDATE Estimates SET Memo='메모' WHERE id=(SELECT id FROM Estimates LIMIT 1)").run();
  const after = await call(env, "/api/estimates?view=export&tab=homepage", { headers: { "if-none-match": first.etag } });
  assert.equal(after.res.status, 200);
  assert.equal(after.queries, 2);
  assert.deepEqual(r2.ops, { get: 3, put: 2 });
});

test("[가드] 상세는 한 건만 읽고 목록과 같은 모양으로 돌려준다, 전체 목록 경로는 그대로다", async () => {
  const env = {
    DB: fixture([{ ...ROWS[0], ConceptFiles: '["https://assets.example.test/a.webp"]', FloorPlans: "[]", UserAgent: "Mozilla/5.0 Instagram 300.0" }]),
  };
  const { res, data } = await call(env, "/api/estimates/recAAAAAAAAAAAAA1");
  assert.equal(res.status, 200);
  assert.equal(data.estimate.id, "recAAAAAAAAAAAAA1");
  assert.deepEqual(data.estimate.ConceptFiles, ["https://assets.example.test/a.webp"]);
  assert.equal(data.estimate.AdSource.channel, "견적문의 폼");
  assert.equal((await call(env, "/api/estimates/recNOTFOUND000000")).res.status, 404);
  assert.equal((await call(env, "/api/estimates/bad-id")).res.status, 400);
  const legacy = await call(env, "/api/estimates");
  assert.equal(legacy.data.records.length, 1);
  assert.equal(legacy.data.records[0].Detail, "가용예산: 7천만원_미만");
});

// ── 도우미 ──
function kstDay(iso) {
  return new Date(Date.parse(iso) + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function syntheticRows(n) {
  const sources = ["meta", "homepage", "homepage", "manual", "naver", "google"];
  const budgets = ["가용예산: 7천만원_미만", "가용예산: 1억~1억5천", "가용예산: 상담_후_결정", "", "가용예산: 3~5천"];
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push({
      id: `recSYN${String(i).padStart(11, "0")}`,
      Name: `고객${i}`,
      Phone: `010-${String(1000 + (i % 37)).padStart(4, "0")}-${String(2000 + i).slice(-4)}`,
      Source: sources[i % sources.length],
      Status: i % 41 === 0 ? "작성중" : i % 3 ? "접수대기" : "보류",
      // 7건마다 같은 시각(키셋 동률), 하루에 5건 남짓
      SubmittedAt: new Date(Date.parse("2026-11-30T12:00:00Z") - Math.floor(i / 7) * 7 * 3600 * 1000 - (i % 7 === 3 ? 0 : (i % 7) * 60000)).toISOString(),
      Detail: budgets[i % budgets.length],
      Referral: i % 9 === 0 ? "slug-a" : "",
      Campaign: i % 9 === 0 ? "slug-a" : "",
      MetaFieldData: i % 6 === 0 ? JSON.stringify([{ q: "가용_예산", a: "7천만원_미만" }]) : "",
    });
  }
  return out;
}

// 관리자 화면(site/admin/estimates.js)의 채널 표·함수를 그대로 떼어 와 돌린다
function clientChannelRules() {
  const src = readFileSync(new URL("../../site/admin/estimates.js", import.meta.url), "utf8");
  const grab = (head) => {
    const start = src.indexOf(head);
    assert.ok(start >= 0, `estimates.js 에 ${head} 가 없다`);
    const open = src.indexOf(head.endsWith("[") ? "[" : "{", start + head.length - 1);
    const [o, c] = src[open] === "[" ? ["[", "]"] : ["{", "}"];
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
      if (src[i] === o) depth += 1;
      else if (src[i] === c && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error(`unbalanced ${head}`);
  };
  const code = [
    grab("const SOURCE_LABEL_MAP = {"),
    grab("const NAVER_SERVICE_LABELS = ["),
    grab("function sourceKey(src) {"),
    grab("function sourceLabelDetailed(key, referrerHost) {"),
    grab("function isSlugLead(record) {"),
  ].join(";\n");
  return vm.runInNewContext(`${code};\n({ SOURCE_LABEL_MAP, sourceKey, sourceLabelDetailed, isSlugLead })`);
}

// ── 상세 「N회 접수」(GET /api/estimates/:id/history) ──
// 예전에는 상세를 열 때마다 접수 전체를 모든 항목째 읽었다. 이제 목록 색인에서 같은 비교식으로 찾는다.
// 작성중은 색인에 없으므로 회차에 넣지 않는다(사용자 결정 2026-12-01).
const HISTORY_ROWS = [
  ...ROWS,
  // 김하나(1)·박셋(3)과 연락처 숫자가 같은 작성중 → 회차에 넣지 않는다
  { id: "recAAAAAAAAAAAAA9", Name: "김하나", Phone: "010 1111 2222", Source: "homepage", Status: "작성중", SubmittedAt: "2026-11-25T01:00:00.000Z", Detail: "", Address: "" },
  // 정다섯(6)과 이메일만 같은 접수(대소문자·공백 무시)
  { id: "recAAAAAAAAAAAAAB", Name: "정다섯", Phone: "010-4444-0000", Email: " FIVE@example.com ", Source: "meta", Status: "접수대기", SubmittedAt: "2026-11-12T03:00:00.000Z", Detail: "", Branch: "판교점", SpaceType: "아파트", SpaceSize: "34평", Address: "" },
  // 연락처·이메일 모두 없음
  { id: "recAAAAAAAAAAAAAC", Name: "무연락", Phone: "", Email: "", Source: "manual", Status: "접수대기", SubmittedAt: "2026-11-02T03:00:00.000Z", Detail: "", Address: "" },
];

test("[가드] 회차: 연락처 숫자 또는 이메일이 같은 접수를 오래된 순으로 세고, 작성중은 넣지 않는다", () => {
  const idx = buildEstimateIndex(HISTORY_ROWS, { now: Date.parse("2026-12-01T00:00:00Z") });
  const one = historyFromIndex(idx, "recAAAAAAAAAAAAA1");
  assert.equal(one.sessionNo, 2);
  assert.equal(one.total, 2);
  assert.deepEqual(one.previous.map((p) => p.id), ["recAAAAAAAAAAAAA3"]);
  assert.equal(one.previousLatest.id, "recAAAAAAAAAAAAA3");
  assert.deepEqual(Object.keys(one.previous[0]).sort(), ["branch", "id", "source", "spaceSize", "spaceType", "status", "submittedAt"]);
  assert.equal(historyFromIndex(idx, "recAAAAAAAAAAAAA3").sessionNo, 1);

  const byEmail = historyFromIndex(idx, "recAAAAAAAAAAAAAB");
  assert.equal(byEmail.sessionNo, 2);
  assert.deepEqual(byEmail.previous.map((p) => p.id), ["recAAAAAAAAAAAAA6"]);

  assert.deepEqual(historyFromIndex(idx, "recAAAAAAAAAAAAAC"), { sessionNo: 1, previous: [] });
  // 색인에 없는 작성중을 열면 그 건의 연락처로 찾고, 자기 회차는 예전처럼 같은 고객 접수 수다
  const draft = historyFromIndex(idx, "recAAAAAAAAAAAAA9", { Phone: "010 1111 2222", Email: "" });
  assert.equal(draft.total, 2);
  assert.equal(draft.sessionNo, 2);
});

test("[가드] 회차 조회는 관리자 인증 아래이고, 색인이 있으면 D1 은 버전 한 행만 읽는다", async () => {
  const env = { DB: fixture(HISTORY_ROWS), JWT_SECRET: ENV_SECRET };
  const jwt = await signJwt({ sub: "admin" }, ENV_SECRET, 3600);
  const history = async (id, auth = true) => {
    const tasks = [];
    const before = env.DB.log.queries;
    const res = await handleHistory(
      new Request(`https://api.example.test/api/estimates/${id}/history`, {
        headers: auth ? { cookie: `day1_admin=${encodeURIComponent(jwt)}` } : {},
      }),
      env,
      { waitUntil: (t) => tasks.push(t) },
      id,
    );
    await Promise.all(tasks);
    return { status: res.status, data: await res.json().catch(() => null), queries: env.DB.log.queries - before };
  };
  const denied = await history("recAAAAAAAAAAAAA1", false);
  assert.equal(denied.status, 401);
  assert.equal(denied.queries, 0);

  const first = await history("recAAAAAAAAAAAAA1");
  assert.equal(first.status, 200);
  assert.equal(first.data.sessionNo, 2);
  assert.equal(first.queries, 2); // 버전 1건 + 색인 1회
  const again = await history("recAAAAAAAAAAAAA3");
  assert.equal(again.data.sessionNo, 1);
  assert.equal(again.queries, 1); // 버전 1건만(색인은 캐시)
  // 접수 전체를 모든 항목째 읽는 쿼리가 없다
  assert.ok(!env.DB.log.sql.some((s) => /SELECT \* FROM Estimates(?! WHERE)/.test(s)));

  const draft = await history("recAAAAAAAAAAAAA9");
  assert.equal(draft.status, 200);
  assert.equal(draft.data.total, 2);
  assert.equal(draft.queries, 2); // 버전 1건 + 그 한 건
  assert.equal((await history("recZZZZZZZZZZZZZZ")).status, 404);
});
