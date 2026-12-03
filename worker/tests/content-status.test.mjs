// 콘텐츠 배포현황 저장·조회 창구 가드 (2026-12-04)
// 1) 시크릿이 없거나 틀리면 아무것도 쓰지 않는다(500/403). 형식이 틀리면 통째로 거절한다.
// 2) 정상 저장은 비공개 버킷(CRM_CACHE) latest + 날짜 사본 두 번만 쓴다. 일부 실패는 인프라봇에 한 번 알린다.
// 3) 표지는 공개 버킷(IMAGES)에 내용 해시 이름의 JPEG 만 받는다.
// 4) 조회는 관리자만, 같은 저장본이면 304(본문 없음). 화면 데이터는 공개 버킷에 쓰지 않는다.
// 5) 묵은 저장본 알림은 KST 14시 회차에서만, 수집기 설치 전에는 알리지 않는다.
// 6) 접근 가드: 수집기 경로는 Origin 없는 서버-서버로, 조회는 관리자 출처로 분류된다.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { classifyAccess } from "../src/lib/access.js";
import { sign as signJwt } from "../src/lib/jwt.js";
import {
  LATEST_KEY,
  checkContentStatusStale,
  handleContentStatusCover,
  handleContentStatusGet,
  handleContentStatusIngest,
} from "../src/routes/content-status.js";

const SECRET = "content-secret-0123456789";
const JWT_SECRET = "content-jwt-secret";
const URL_BASE = "https://api.day1design.co.kr/api/content-status";

function bucket() {
  const store = new Map();
  let n = 0;
  return {
    store,
    puts: [],
    async put(key, value, opts = {}) {
      const body = typeof value === "string" ? value : new Uint8Array(value);
      const etag = `e${++n}`;
      store.set(key, { body, etag, customMetadata: opts.customMetadata || {}, httpMetadata: opts.httpMetadata || {}, uploaded: new Date() });
      this.puts.push(key);
    },
    async get(key, opts) {
      const o = store.get(key);
      if (!o) return null;
      const meta = { httpEtag: `"${o.etag}"`, etag: o.etag, customMetadata: o.customMetadata, uploaded: o.uploaded };
      if (opts?.onlyIf?.etagDoesNotMatch === o.etag) return meta; // 조건 불일치 = 본문 없는 객체
      return { ...meta, body: new Blob([o.body]).stream() };
    },
    async head(key) {
      const o = store.get(key);
      return o ? { customMetadata: o.customMetadata, uploaded: o.uploaded } : null;
    },
  };
}

const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  sent.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
};
afterEach(() => {
  sent.length = 0;
});
process.on("exit", () => {
  globalThis.fetch = realFetch;
});

const envOf = () => ({
  CONTENT_STATUS_INGEST_SECRET: SECRET,
  JWT_SECRET,
  CRM_CACHE: bucket(),
  IMAGES: bucket(),
  INFRA_BOT_TOKEN: "t",
  INFRA_CHAT_ID: "c",
});

const payload = (over = {}) => ({
  status: "ok",
  v: 1,
  date: "2026-12-04",
  generatedAt: "2026-12-04T12:31:00+09:00",
  items: [{ d: 1, date: "2026-12-02" }],
  problems: [],
  ...over,
});

function ingest(body, { secret = SECRET, type = "application/json" } = {}) {
  return new Request(`${URL_BASE}/ingest`, {
    method: "POST",
    headers: { "content-type": type, ...(secret ? { "x-content-status-secret": secret } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("시크릿이 없거나 틀리면 쓰지 않는다", async () => {
  const env = envOf();
  delete env.CONTENT_STATUS_INGEST_SECRET;
  assert.equal((await handleContentStatusIngest(ingest(payload()), env)).status, 500);
  const env2 = envOf();
  assert.equal((await handleContentStatusIngest(ingest(payload(), { secret: "wrong" }), env2)).status, 403);
  assert.equal((await handleContentStatusIngest(ingest(payload(), { secret: "" }), env2)).status, 403);
  assert.equal(env2.CRM_CACHE.puts.length, 0);
});

test("형식이 틀리면 통째로 거절한다", async () => {
  const env = envOf();
  assert.equal((await handleContentStatusIngest(ingest(payload(), { type: "text/plain" }), env)).status, 415);
  assert.equal((await handleContentStatusIngest(ingest("{"), env)).status, 400);
  assert.equal((await handleContentStatusIngest(ingest(payload({ v: 2 })), env)).status, 400);
  assert.equal((await handleContentStatusIngest(ingest(payload({ date: "12/04" })), env)).status, 400);
  assert.equal((await handleContentStatusIngest(ingest(payload({ items: "x" })), env)).status, 400);
  assert.equal((await handleContentStatusIngest(ingest(payload({ items: Array(401).fill({}) })), env)).status, 400);
  assert.equal((await handleContentStatusIngest(ingest({ status: "maybe" }), env)).status, 400);
  assert.equal(env.CRM_CACHE.puts.length, 0);
  assert.equal(sent.length, 0);
});

test("정상 저장은 비공개 버킷 두 번만 쓰고, 일부 실패만 알린다", async () => {
  const env = envOf();
  const res = await handleContentStatusIngest(ingest(payload()), env);
  assert.equal(res.status, 200);
  assert.deepEqual(env.CRM_CACHE.puts, [LATEST_KEY, "content-status/daily/2026-12-04.json"]);
  assert.equal(env.IMAGES.puts.length, 0, "화면 데이터는 공개 버킷에 두지 않는다");
  assert.equal(sent.length, 0);

  await handleContentStatusIngest(ingest(payload({ problems: ["클립 세션 끊김"] })), env);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /^\[day1design\/content-status\]/);
  assert.match(sent[0].body.text, /클립 세션 끊김/);
});

test("수집 실패 보고는 알림만 하고 저장본을 건드리지 않는다", async () => {
  const env = envOf();
  const res = await handleContentStatusIngest(ingest({ status: "error", phase: "plan", message: "state 없음" }), env);
  assert.equal(res.status, 200);
  assert.equal(env.CRM_CACHE.puts.length, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /^\[day1design\/content-status\].*\(plan\)/);
});

test("표지는 내용 해시 이름의 JPEG 만 공개 버킷에 받는다", async () => {
  const env = envOf();
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const put = (name, body = jpeg, type = "image/jpeg", secret = SECRET) =>
    handleContentStatusCover(
      new Request(`${URL_BASE}/cover?name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: { "content-type": type, "x-content-status-secret": secret },
        body,
      }),
      env,
    );
  assert.equal((await put("0123456789abcdef-t.jpg", jpeg, "image/jpeg", "wrong")).status, 403);
  assert.equal((await put("../latest.json")).status, 400);
  assert.equal((await put("0123456789abcdef-x.jpg")).status, 400);
  assert.equal((await put("0123456789abcdef-t.jpg", jpeg, "image/png")).status, 415);
  assert.equal((await put("0123456789abcdef-t.jpg", new Uint8Array([1, 2, 3, 4]))).status, 415);
  assert.equal(env.IMAGES.puts.length, 0);
  assert.equal((await put("0123456789abcdef-l.jpg")).status, 200);
  assert.deepEqual(env.IMAGES.puts, ["content-status/covers/0123456789abcdef-l.jpg"]);
  assert.match(env.IMAGES.store.get("content-status/covers/0123456789abcdef-l.jpg").httpMetadata.cacheControl, /immutable/);
});

test("조회는 관리자만, 같은 저장본이면 304", async () => {
  const env = envOf();
  const get = async (headers = {}) => handleContentStatusGet(new Request(URL_BASE, { headers }), env);
  assert.equal((await get()).status, 401);
  const cookie = `day1_admin=${encodeURIComponent(await signJwt({ sub: "admin" }, JWT_SECRET, 3600))}`;
  assert.equal((await get({ cookie })).status, 404, "저장본이 없으면 404");

  await handleContentStatusIngest(ingest(payload()), env);
  const first = await get({ cookie });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "private, no-cache");
  const etag = first.headers.get("etag");
  assert.ok(etag);
  assert.equal((await first.json()).date, "2026-12-04");

  const again = await get({ cookie, "if-none-match": etag });
  assert.equal(again.status, 304);
  assert.equal(await again.text(), "");

  await handleContentStatusIngest(ingest(payload({ date: "2026-12-05" })), env);
  const fresh = await get({ cookie, "if-none-match": etag });
  assert.equal(fresh.status, 200, "새 저장본이 오면 다시 받는다");
});

test("묵은 저장본 알림은 KST 14시 회차에서만", async () => {
  const env = envOf();
  const at14 = Date.parse("2026-12-05T05:10:00Z"); // KST 14:10
  assert.deepEqual(await checkContentStatusStale(env, at14), { skipped: "never" });
  await handleContentStatusIngest(ingest(payload({ generatedAt: "2026-12-04T12:31:00+09:00" })), env);
  assert.equal((await checkContentStatusStale(env, at14)).ok, true); // 25시간
  const later = Date.parse("2026-12-06T05:10:00Z"); // 49시간
  assert.deepEqual(await checkContentStatusStale(env, later - 3600e3), { skipped: "hour" });
  const r = await checkContentStatusStale(env, later);
  assert.equal(r.alerted, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /^\[day1design\/content-status\].*49시간/);
});

test("접근 가드: 수집기는 서버-서버, 조회는 관리자", () => {
  const r = (path, method) => classifyAccess(new Request(`https://api.day1design.co.kr${path}`, { method }));
  assert.equal(r("/api/content-status/ingest", "POST").role, "integration");
  assert.equal(r("/api/content-status/cover", "POST").role, "integration");
  assert.equal(r("/api/content-status", "GET").role, "admin");
  assert.notEqual(r("/api/content-status/other", "POST").role, "integration");
});
