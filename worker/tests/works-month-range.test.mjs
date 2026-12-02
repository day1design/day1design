// 2026-12-02 진단: 업무관리 월별 목록이 광고주의 전 기간 기록을 읽은 뒤 한 달만 걸렀다.
// 이제 그 달만 색인(idx_works_client_date)으로 읽는다. 결과(대상·순서·모양)는 예전과 같아야 한다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { handleWorks } from "../src/routes/works.js";
import { sign as signJwt } from "../src/lib/jwt.js";

const SECRET = "works-secret";
const get = async (DB, path) =>
  handleWorks(
    new Request(`https://api.example.test${path}`, {
      headers: { cookie: `day1_admin=${encodeURIComponent(await signJwt({ sub: "admin" }, SECRET, 3600))}` },
    }),
    { DB, JWT_SECRET: SECRET },
    { waitUntil() {} },
    {},
  );

function db() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0025_works.sql", import.meta.url), "utf8"));
  const log = [];
  const stmt = (sql, args = []) => ({
    bind: (...next) => stmt(sql, next),
    async all() {
      log.push(sql);
      return { results: sqlite.prepare(sql).all(...args) };
    },
    async first() {
      log.push(sql);
      return sqlite.prepare(sql).get(...args) ?? null;
    },
  });
  return { sqlite, log, prepare: (sql) => stmt(sql) };
}

test("monthly works list reads only that month for that client, oldest first", async () => {
  const DB = db();
  const add = DB.sqlite.prepare("INSERT INTO Works(id, ClientId, Date, Title, CreatedAt) VALUES (?,?,?,?,?)");
  add.run("w1", "c1", "2026-11-30", "11월", "2026-11-30T01:00:00Z");
  add.run("w2", "c1", "2026-12-15", "12월 둘째", "2026-12-15T02:00:00Z");
  add.run("w3", "c1", "2026-12-15", "12월 첫째", "2026-12-15T01:00:00Z");
  add.run("w4", "c1", "2026-12-01", "12월 1일", "2026-12-01T09:00:00Z");
  add.run("w5", "c1", "2027-01-01", "1월", "2027-01-01T00:00:00Z");
  add.run("w6", "c2", "2026-12-10", "다른 광고주", "2026-12-10T00:00:00Z");
  const res = await get(DB, "/api/works?client=c1&month=2026-12");
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(body.items.map((w) => w.id), ["w4", "w3", "w2"]);
  assert.equal(body.items[0].client_id, "c1");
  assert.equal(body.items[0].completed_at, null);
  const sql = DB.log.find((s) => s.includes("FROM Works"));
  const plan = DB.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("c1", "2026-12-01", "2027-01-01").map((r) => r.detail).join(" | ");
  assert.match(plan, /SEARCH Works USING INDEX idx_works_client_date \(ClientId=\? AND Date>\? AND Date<\?\)/);

  const dec = await get(DB, "/api/works?client=c1&month=2027-01");
  assert.deepEqual((await dec.json()).items.map((w) => w.id), ["w5"]);
});
