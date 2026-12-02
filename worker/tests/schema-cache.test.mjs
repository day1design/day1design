// 2026-12-02 진단: CRM 분석·유입 요약·광고 카드가 요청마다 PRAGMA 를 수십 번 보냈다.
// lib/schema-cache.js 는 같은 DB 연결에서 표 구조를 기억하고, DB 마다 따로 기억하며, 실패는 기억하지 않는다.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { cachedHasLeadingIndex, cachedTableColumns } from "../src/lib/schema-cache.js";

function d1(sql) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(sql);
  const log = [];
  return {
    log,
    fail: false,
    prepare(text) {
      log.push(text);
      const self = this;
      return {
        async all() {
          if (self.fail) throw new Error("d1_unavailable");
          return { results: sqlite.prepare(text).all() };
        },
      };
    },
  };
}

test("schema checks run PRAGMA once per database and never cache a failure", async () => {
  const schema = `
    CREATE TABLE HeatmapEvents (id TEXT, CrmTenantId TEXT, CreatedAt TEXT, SessionId TEXT);
    CREATE INDEX a ON HeatmapEvents(SessionId);
    CREATE INDEX b ON HeatmapEvents(CrmTenantId, CreatedAt);
  `;
  const db = d1(schema);
  for (let i = 0; i < 5; i++) {
    assert.ok((await cachedTableColumns(db, "HeatmapEvents")).has("CrmTenantId"));
    assert.equal(await cachedHasLeadingIndex(db, "HeatmapEvents", "CrmTenantId", "CreatedAt"), true);
    assert.equal(await cachedHasLeadingIndex(db, "HeatmapEvents", "SessionId", "CreatedAt"), false);
  }
  // table_info 1 + index_list 1 + index_info 2 = 4 (예전에는 요청마다 이만큼씩)
  assert.equal(db.log.length, 4);

  const other = d1("CREATE TABLE HeatmapEvents (id TEXT)");
  assert.equal((await cachedTableColumns(other, "HeatmapEvents")).has("CrmTenantId"), false);

  const flaky = d1(schema);
  flaky.fail = true;
  await assert.rejects(cachedTableColumns(flaky, "HeatmapEvents"));
  flaky.fail = false;
  assert.ok((await cachedTableColumns(flaky, "HeatmapEvents")).has("CreatedAt"));
});
