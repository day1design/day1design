import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runDailyExpertAnalysis } from "./bot.mjs";
import { NAVER_FIXTURE } from "./naver-card.fixture.mjs";

const day = {
  range: { startDate: "2026-09-08", endDate: "2026-09-08", days: 1 },
  ads: {
    summary: { spend: 220.87, impressions: 15930, clicks: 293, linkClicks: 238, leads: 7 },
    campaigns: [],
  },
  leads: { total: 9, bySource: [{ source: "meta", n: 7 }], daily: [], byCampaign: [] },
};

const week = {
  range: { startDate: "2026-09-02", endDate: "2026-09-08", days: 7 },
  ads: { summary: { spend: 1745.89, impressions: 109534, clicks: 2117, leads: 33 }, campaigns: [] },
  leads: { total: 44, bySource: [{ source: "meta", n: 33 }], daily: [], byCampaign: [] },
};

test("daily dry-run uses fixture agents and never persists or sends", async () => {
  const result = await runDailyExpertAnalysis({
    date: "2026-09-08",
    day,
    week,
    dayCompleteness: { status: "complete", reportDate: "2026-09-08", evidence: "fixture" },
    dryRun: true,
    persist: true,
    imageKey: "briefs/daily/2026-09-08.png",
    agentRunner: {
      interpret: () => { throw new Error("agent must not run in dry-run"); },
      audit: () => { throw new Error("agent must not run in dry-run"); },
      synthesize: () => { throw new Error("agent must not run in dry-run"); },
    },
  });
  assert.equal(result.payload.status, "success");
  assert.equal(result.payload.reportKind, "daily");
  assert.equal(result.persisted, false);
  assert.equal(result.payload.imageKey, "briefs/daily/2026-09-08.png");
  assert.equal(result.payload.snapshot.dryRun, true);
});

test("daily production path runs the three existing expert stages", async () => {
  const called = [];
  const result = await runDailyExpertAnalysis({
    date: "2026-09-08",
    day,
    week,
    dayCompleteness: { status: "complete", reportDate: "2026-09-08", evidence: "fixture" },
    dryRun: false,
    persist: false,
    agentRunner: {
      interpret: async () => { called.push("interpret"); return { ok: true, out: "draft" }; },
      audit: async () => { called.push("audit"); return { ok: true, out: "audit" }; },
      synthesize: async () => { called.push("synthesize"); return { ok: true, out: "final" }; },
    },
  });
  assert.deepEqual(called, ["interpret", "audit", "synthesize"]);
  assert.equal(result.report, "final");
  assert.equal(result.payload.snapshot.week.range.endDate, "2026-09-08");
});

test("missing daily ads data is explicit and cannot become a zero performance claim", async () => {
  let prompt = "";
  const result = await runDailyExpertAnalysis({
    date: "2026-09-09",
    day,
    week,
    dayCompleteness: { status: "not_collected", reportDate: "2026-09-09", lastSyncedAt: "2026-09-08T19:00:45+09:00" },
    persist: false,
    agentRunner: {
      interpret: async (p) => { prompt = p; return { ok: true, out: "미집계" }; },
      audit: async () => ({ ok: true, out: "미집계" }),
      synthesize: async () => ({ ok: true, out: "미집계" }),
    },
  });
  assert.equal(result.payload.snapshot.dayCompleteness.status, "not_collected");
  assert.match(prompt, /당일 광고 완결성=not_collected/);
  assert.match(prompt, /미집계이면 성과를 0으로 해석하지 말고/);
});

test("CLI dry-run never enters the Telegram send branch", () => {
  const root = mkdtempSync(path.join(tmpdir(), "day1-daily-dry-run-"));
  const out = path.join(root, "out");
  mkdirSync(out);
  writeFileSync(path.join(root, "brief_yday.json"), JSON.stringify(day));
  writeFileSync(path.join(root, "brief_7d.json"), JSON.stringify(week));
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(process.cwd(), "workers/imac-mkt-brief-bot/daily-report.mjs"), "--dry-run", "--date", "2026-09-08", "--from-dir", root, "--out", out],
      { encoding: "utf8", timeout: 120000, env: { ...process.env, DAY1_MKT_BOT_TOKEN: "must-not-be-used" } },
    );
    assert.equal(result.status, 0, result.stderr);
    const line = result.stdout.trim().split(/\r?\n/).at(-1);
    const summary = JSON.parse(line);
    assert.equal(summary.date, "2026-09-08");
    assert.equal(summary.sent, false);
    assert.equal(summary.noSend, true);
    assert.equal(summary.dryRun, true);
    assert.ok(readdirSync(out).some((name) => /^daily-\d{8}\.png$/.test(name)));
    const expert = readdirSync(out).find((name) => /^expert-daily-\d{8}\.md$/.test(name));
    assert.ok(expert);
    assert.match(readFileSync(path.join(out, expert), "utf8"), /드라이런 전문가 분석/);
    const html = readdirSync(out).find((name) => /^daily-\d{8}\.html$/.test(name));
    assert.ok(html);
    assert.match(readFileSync(path.join(out, html), "utf8"), /Meta 광고 데이터 미집계/);
    assert.ok(readdirSync(out).some((name) => /^daily-\d{8}-2\.png$/.test(name)), "2장(노출 대상·접수 금액별)도 만든다");
    // 옛 워커(naver 블록 없음): 3장 없이 지금처럼 두 장, 쪽 번호도 1/2·2/2
    assert.deepEqual(summary.naver, { card: false, reason: "missing", gfaCollected: null });
    assert.equal(summary.png3, null);
    assert.equal(summary.telegram.pieces.length, 2);
    assert.ok(!readdirSync(out).some((name) => /-3\.png$/.test(name)));
    assert.match(readFileSync(path.join(out, html), "utf8"), /<span class="pg">1\/2<\/span>/);
    assert.match(readFileSync(path.join(out, "daily-20260908-2.html"), "utf8"), /<span class="pg">2\/2<\/span>/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("특이사항 메모는 보고 나가는 날 파일만 읽고, dry-run 에서는 보내지도 이름을 바꾸지도 않는다", () => {
  const root = mkdtempSync(path.join(tmpdir(), "day1-daily-notes-"));
  const out = path.join(root, "out");
  const notesDir = path.join(root, "notes");
  mkdirSync(out);
  mkdirSync(notesDir);
  writeFileSync(path.join(root, "brief_yday.json"), JSON.stringify(day));
  writeFileSync(path.join(root, "brief_7d.json"), JSON.stringify(week));
  // 2026-09-08 집계 보고는 09-09 아침에 나간다. 09-08 파일(다른 날 메모)은 읽지 않는다
  writeFileSync(path.join(notesDir, "2026-09-09.txt"), "타겟 변경; 학습 재시작\n");
  writeFileSync(path.join(notesDir, "2026-09-08.txt"), "다른 날 메모");
  const run = () =>
    spawnSync(
      process.execPath,
      [path.join(process.cwd(), "workers/imac-mkt-brief-bot/daily-report.mjs"), "--dry-run", "--date", "2026-09-08", "--from-dir", root, "--out", out, "--notes-dir", notesDir],
      { encoding: "utf8", timeout: 120000, env: { ...process.env, DAY1_MKT_BOT_TOKEN: "must-not-be-used" } },
    );
  try {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(summary.sent, false);
    assert.equal(summary.notes.file, "2026-09-09.txt");
    assert.equal(summary.notes.sent, false);
    const preview = readFileSync(path.join(out, "notes-20260908.txt"), "utf8");
    assert.match(preview, /^📌 특이사항 \(2026-09-09 보고 메모\)/);
    assert.match(preview, /타겟 변경, 학습 재시작/, "curl 속성 구분자 ';' 는 쉼표로 바꾼다");
    assert.doesNotMatch(preview, /다른 날 메모/);
    assert.deepEqual(readdirSync(notesDir).sort(), ["2026-09-08.txt", "2026-09-09.txt"], "dry-run 은 .sent 로 바꾸지 않는다");

    rmSync(path.join(notesDir, "2026-09-09.txt"));
    const none = JSON.parse(run().stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(none.notes, null, "메모 파일이 없으면 아무것도 붙이지 않는다");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("복합 브리핑 2장은 플랫폼·연령대·접수 금액별을 그리고 빈 줄은 뺀다", () => {
  const root = mkdtempSync(path.join(tmpdir(), "day1-daily-detail-"));
  const out = path.join(root, "out");
  mkdirSync(out);
  const breakdown = {
    platform: [
      { value: "instagram", impressions: 900, clicks: 20, ctr: 0.022, spend: 90, leads: 3 },
      { value: "whatsapp", impressions: 8, clicks: 0, ctr: 0, spend: 0.02, leads: 0 },
      { value: "unknown", impressions: 0, clicks: 0, ctr: 0, spend: 0, leads: 0 },
    ],
    ageGender: [
      { value: "35-44_female", impressions: 600, clicks: 12, spend: 50, leads: 2 },
      { value: "35-44_male", impressions: 200, clicks: 4, spend: 20, leads: 0 },
      { value: "Unknown_unknown", impressions: 1, clicks: 0, spend: 0, leads: 0 },
    ],
  };
  const byBudget = {
    total: 3,
    truncated: false,
    bands: [
      { key: "b4", label: "7천~1억", n: 1, meta: 1 },
      { key: "b6", label: "1억5천 이상", n: 1, meta: 1 },
      { key: "none", label: "미기재·분류 불가", n: 1, meta: 0 },
    ],
    highBudget: { label: "1억원 이상", n: 1, shareOfClassified: 0.5 },
  };
  const w = {
    ...week,
    ads: {
      ...week.ads,
      breakdown,
      daily: [
        { date: "2026-09-07", impressions: 800, clicks: 18, spend: 80, leads: 2 },
        { date: "2026-09-08", impressions: 900, clicks: 20, spend: 90, leads: 3 },
      ],
    },
    leads: { ...week.leads, byBudget, daily: [{ day: "2026-09-07", n: 2 }, { day: "2026-09-08", n: 3 }] },
  };
  const d = { ...day, ads: { ...day.ads, daily: [{ date: "2026-09-08" }], breakdown }, leads: { ...day.leads, byBudget } };
  writeFileSync(path.join(root, "brief_yday.json"), JSON.stringify(d));
  writeFileSync(path.join(root, "brief_7d.json"), JSON.stringify(w));
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(process.cwd(), "workers/imac-mkt-brief-bot/daily-report.mjs"), "--dry-run", "--date", "2026-09-08", "--from-dir", root, "--out", out],
      { encoding: "utf8", timeout: 120000, env: { ...process.env, DAY1_MKT_BOT_TOKEN: "must-not-be-used" } },
    );
    assert.equal(result.status, 0, result.stderr);
    const page1 = readFileSync(path.join(out, "daily-20260908.html"), "utf8");
    assert.match(page1, /어제 광고 집행/);
    assert.match(page1, /최근 7일/);
    assert.match(page1, /영상 조회/);
    assert.match(page1, /09\/08\(화\)/, "일자별 표");
    assert.match(page1, /class="dchart"/, "일자별 차트");
    assert.ok(page1.indexOf("09/08(화)") < page1.indexOf("09/07(월)"), "최신 날짜가 먼저");
    const table = page1.slice(page1.indexOf("<th class=\"l\">일자</th>"));
    assert.ok(table.indexOf("09/08(화)") < table.indexOf("09/07(월)"), "표도 최신 날짜가 먼저");
    const page2 = readFileSync(path.join(out, "daily-20260908-2.html"), "utf8");
    assert.match(page2, />WhatsApp</);
    assert.doesNotMatch(page2, />기타</, "노출 0인 플랫폼은 뺀다");
    assert.match(page2, />35-44세</);
    assert.match(page2, />알 수 없음</);
    assert.match(page2, /1억원 이상 1건\(50\.0%\)/);
    assert.match(page2, /class="hi"[\s\S]*1억5천 이상/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 3장 「Naver 광고」: 어제 브리프에 naver 블록이 오면 1·2장 뒤에 붙고 쪽 번호가 1/3·2/3·3/3 이 된다
function runWithNaver(naver, date = "2026-11-29") {
  const root = mkdtempSync(path.join(tmpdir(), "day1-daily-naver-"));
  const out = path.join(root, "out");
  mkdirSync(out);
  const d = { ...day, range: { startDate: date, endDate: date, days: 1 }, naver };
  const w = { ...week, range: { startDate: "2026-11-23", endDate: date, days: 7 } };
  writeFileSync(path.join(root, "brief_yday.json"), JSON.stringify(d));
  writeFileSync(path.join(root, "brief_7d.json"), JSON.stringify(w));
  const result = spawnSync(
    process.execPath,
    [path.join(process.cwd(), "workers/imac-mkt-brief-bot/daily-report.mjs"), "--dry-run", "--date", date, "--from-dir", root, "--out", out],
    { encoding: "utf8", timeout: 180000, env: { ...process.env, DAY1_MKT_BOT_TOKEN: "must-not-be-used" } },
  );
  const summary = result.status === 0 ? JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)) : null;
  return { root, out, result, summary };
}

test("naver 블록이 있으면 3장을 1·2장 조각 뒤에 붙이고 쪽 번호를 1/3·2/3·3/3 으로 바꾼다", () => {
  const { root, out, result, summary } = runWithNaver(NAVER_FIXTURE);
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(summary.sent, false);
    assert.deepEqual(summary.naver, { card: true, reason: null, gfaCollected: true });
    assert.match(summary.png3, /daily-20261129-3\.png$/);
    assert.equal(summary.telegram.pieces.length, 3);
    assert.ok(summary.telegram.pieces[2] <= 2, `3장 조각 ${summary.telegram.pieces[2]}장`);
    const photos = summary.telegram.photos;
    const first3 = photos.findIndex((p) => p.startsWith("daily-20261129-3"));
    assert.ok(first3 > 0, "3장 조각이 묶음에 들어간다");
    assert.ok(photos.slice(first3).every((p) => p.startsWith("daily-20261129-3")), "3장 조각은 1·2장 조각 뒤");
    assert.ok(photos.length <= 10);
    assert.match(readFileSync(path.join(out, "daily-20261129.html"), "utf8"), /<span class="pg">1\/3<\/span>/);
    assert.match(readFileSync(path.join(out, "daily-20261129-2.html"), "utf8"), /<span class="pg">2\/3<\/span>/);
    const page3 = readFileSync(path.join(out, "daily-20261129-3.html"), "utf8");
    assert.match(page3, /Naver 광고 <span class="pg">3\/3<\/span>/);
    assert.match(page3, /단위 원\(₩\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("naver 블록 날짜가 보고 날짜와 다르면 두 장만, 어제 GFA 가 미집계면 3장에 「GFA 미집계」", () => {
  const mismatch = runWithNaver(NAVER_FIXTURE, "2026-11-30");
  try {
    assert.equal(mismatch.result.status, 0, mismatch.result.stderr);
    assert.deepEqual(mismatch.summary.naver, { card: false, reason: "date_mismatch:2026-11-29", gfaCollected: null });
    assert.equal(mismatch.summary.telegram.pieces.length, 2);
  } finally {
    rmSync(mismatch.root, { recursive: true, force: true });
  }
  const late = runWithNaver({ ...NAVER_FIXTURE, gfaCollectedFor: "2026-11-28" });
  try {
    assert.equal(late.result.status, 0, late.result.stderr);
    assert.deepEqual(late.summary.naver, { card: true, reason: null, gfaCollected: false });
    assert.match(readFileSync(path.join(late.out, "daily-20261129-3.html"), "utf8"), /GFA 미집계/);
  } finally {
    rmSync(late.root, { recursive: true, force: true });
  }
  // 3장을 그리다 실패해도 1·2장 보고는 그대로 나간다(쪽 번호도 1/2·2/2)
  const broken = runWithNaver({ ...NAVER_FIXTURE, daily: [null] });
  try {
    assert.equal(broken.result.status, 0, broken.result.stderr);
    assert.equal(broken.summary.naver.card, false);
    assert.match(broken.summary.naver.reason, /^render_failed/);
    assert.match(broken.result.stderr, /"stage":"naver-card"/);
    assert.equal(broken.summary.telegram.pieces.length, 2);
    assert.match(readFileSync(path.join(broken.out, "daily-20261129.html"), "utf8"), /<span class="pg">1\/2<\/span>/);
  } finally {
    rmSync(broken.root, { recursive: true, force: true });
  }
});
