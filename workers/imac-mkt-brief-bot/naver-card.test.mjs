// 아침 보고 3장 「Naver 광고」 회귀 검사. 네트워크·발송 없이 돈다(마지막 시험만 로컬 Chrome 으로 카드를 그린다).
// node --test naver-card.test.mjs   (PC 원본 폴더와 iMac 배포 폴더 어디서든)

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pickNaver, gfaCollected, naverCardHtml, countCell, funnelSteps } from "./naver-card.mjs";
import { renderPng, pngSize, TELEGRAM_PHOTO_MAX_SIDE } from "./report-kit.mjs";
import { NAVER_FIXTURE } from "./naver-card.fixture.mjs";

const YDAY = "2026-11-29";
const clone = () => structuredClone(NAVER_FIXTURE);

// 어제 GFA 가 아직 안 들어온 날: 수집기는 그 전날까지만 넣었고 어제 GFA 칸은 비어 있다
function notCollected() {
  const n = clone();
  n.gfaCollectedFor = "2026-11-28";
  n.yesterday.kpi.gfa = { cost: 0, impressions: 0, clicks: 0, results: 0 };
  n.yesterday.creatives = n.yesterday.creatives.map((c) => ({ ...c, impressions: 0, clicks: 0, cost: 0 }));
  const d = n.daily.find((r) => r.date === YDAY);
  Object.assign(d, { gfaCost: 0, gfaClicks: 0, impressions: 37, clicks: 0 });
  return n;
}

// 표에서 그 날짜 줄만 잘라 낸다
const rowOf = (html, label) => {
  const i = html.indexOf(`<td class="name">${label}</td>`);
  assert.ok(i >= 0, `${label} 줄이 있다`);
  return html.slice(i, html.indexOf("</tr>", i));
};
const tilesOf = (html, secTitle) => {
  const i = html.indexOf(secTitle);
  return html.slice(i, html.indexOf('<div class="sec">', i + 10));
};

test("naver 블록 고르기: 있으면 쓰고, 없거나 날짜·모양이 다르면 3장을 뺀다", () => {
  const n = clone();
  assert.equal(pickNaver({ naver: n }, {}, YDAY).naver, n);
  assert.equal(pickNaver({}, { naver: n }, YDAY).naver, n, "7일 브리프에만 있어도 쓴다");
  assert.deepEqual(pickNaver({}, {}, YDAY), { naver: null, reason: "missing" }, "옛 워커(naver 없음)");
  assert.deepEqual(pickNaver({ naver: null }, {}, YDAY), { naver: null, reason: "missing" });
  assert.equal(pickNaver({ naver: n }, {}, "2026-11-30").reason, "date_mismatch:2026-11-29");
  assert.equal(pickNaver({ naver: { ...n, daily: null } }, {}, YDAY).reason, "shape");
  assert.equal(pickNaver({ naver: { ...n, last7: {} } }, {}, YDAY).reason, "shape");
  assert.equal(pickNaver({ naver: "x" }, {}, YDAY).reason, "not_object");
});

test("어제 GFA 수집 판정: 수집 범위가 어제까지 와야 집계로 본다", () => {
  assert.equal(gfaCollected({ gfaCollectedFor: "2026-11-29" }, YDAY), true);
  assert.equal(gfaCollected({ gfaCollectedFor: "2026-11-30" }, YDAY), true);
  assert.equal(gfaCollected({ gfaCollectedFor: "2026-11-28" }, YDAY), false);
  assert.equal(gfaCollected({ gfaCollectedFor: null }, YDAY), false);
  assert.equal(gfaCollected({}, YDAY), false);
  assert.equal(gfaCollected({ gfaCollectedFor: "어제" }, YDAY), false);
});

test("수집된 날: 원화 표기·쪽 번호·관리자 화면과 같은 수치, 미집계 표시는 없다", () => {
  const { html, gfaCollected: ok } = naverCardHtml({ yday: YDAY, naver: clone(), page: "3/3" });
  assert.equal(ok, true);
  assert.match(html, /Naver 광고 <span class="pg">3\/3<\/span>/);
  assert.match(html, /단위 원\(₩\)/);
  assert.doesNotMatch(html, /GFA 미집계/);
  const y = tilesOf(html, "어제 Naver 광고");
  assert.match(y, /53,491<u>원<\/u>/, "어제 광고비");
  assert.match(y, /2,728/, "노출 = GFA + 검색");
  assert.match(y, /1\.65%/, "클릭률");
  assert.match(y, /1,189<u>원<\/u>/, "클릭당 비용");
  assert.match(y, /첫 유입 기준 0건/);
  const w = tilesOf(html, "최근 7일<em>");
  assert.match(w, /162,835<u>원<\/u>/);
  assert.match(w, /154,559<u>원<\/u>/);
  assert.match(w, /22,112/);
  assert.match(w, /0\.69%/);
  assert.match(html, /GFA 지출은 11\/27부터/);
  assert.match(html, /가장 크게 빠지는 곳은 신청서 79명 → 작성 시작 5명/);
  assert.match(html, /플레이스_판교점<\/b>\(플레이스\) 7일 8,276원/);
  assert.match(html, /지출 없는 캠페인 12개 · 파워링크 6 · 파워컨텐츠 2 · 플레이스 4/);
  // 이 장에는 달러 금액이 없다
  assert.doesNotMatch(html.replace(/달러\(\$\)/g, ""), /\$\d/);
});

test("어제 GFA 미집계: 어제 GFA 칸은 0 대신 「GFA 미집계」, 검색·방문·접수는 그대로", () => {
  const { html, gfaCollected: ok } = naverCardHtml({ yday: YDAY, naver: notCollected() });
  assert.equal(ok, false);
  const y = tilesOf(html, "어제 Naver 광고");
  assert.equal((y.match(/GFA 미집계/g) || []).length, 7, "광고비·GFA 광고비·노출·클릭·클릭률·클릭당·방문당");
  assert.match(y, /<b>검색 광고비<\/b><span>0<u>원<\/u>/);
  assert.match(y, /<b>홈페이지 방문<i>GFA 링크<\/i><\/b><span>48</);
  assert.match(html, /어제 11\/29\(일\) GFA 수치가 아직 들어오지 않았습니다 · 마지막 수집 11\/28까지/);
  assert.match(html, /어제 GFA 미집계라 GFA는 11\/23~11\/28만/);
  const row = rowOf(html.slice(html.indexOf("<th class=\"l\">일자</th>")), "11/29(일)");
  assert.equal((row.match(/미집계/g) || []).length, 4, "GFA 광고비·노출·클릭·클릭률");
  assert.match(row, /<td class="num">48<\/td>/, "방문은 자체 측정이라 그대로");
  assert.match(html, /<small>어제 미집계<\/small>/, "흐름의 노출·클릭 어제 칸");
  const w = tilesOf(html, "최근 7일<em>");
  const grid = w.slice(w.indexOf('<div class="cards grid">'), w.indexOf("<h2>"));
  assert.match(grid, /162,835<u>원<\/u>/);
  assert.doesNotMatch(grid, /미집계/, "7일 칸은 숫자로 둔다");

  const none = naverCardHtml({ yday: YDAY, naver: { ...notCollected(), gfaCollectedFor: null } }).html;
  assert.match(none, /마지막 수집 기록 없음/);
});

test("일자별 접수는 그날 접수(daily[].leads)를 쓴다", () => {
  const n = clone();
  n.daily.find((r) => r.date === "2026-11-27").leads = 2;
  n.daily.find((r) => r.date === "2026-11-28").leads = 1;
  const table = naverCardHtml({ yday: YDAY, naver: n }).html;
  const t = table.slice(table.indexOf("<th class=\"l\">일자</th>"));
  assert.match(rowOf(t, "11/27(금)"), /<td class="num strong">2<\/td>/);
  assert.match(rowOf(t, "11/28(토)"), /<td class="num strong">1<\/td>/);
  assert.match(rowOf(t, "11/29(일)"), /<td class="num strong">0<\/td>/);
  // 최신 날짜가 위
  assert.ok(t.indexOf("11/29(일)") < t.indexOf("11/23(월)"));
});

test("소재별 방문·접수: 숫자면 0 도 숫자로, null 이면 「—」", () => {
  assert.equal(countCell(0), "0");
  assert.equal(countCell(12), "12");
  assert.match(countCell(null), /—/);
  assert.match(countCell(undefined), /—/);
  const n = clone();
  const byName = (s) => n.last7.creatives.find((c) => c.name.endsWith(s));
  const [a, b] = [byName("F2 2_스퀘어형"), byName("F1 2_스퀘어형")]; // 클릭률 순 1·2위
  Object.assign(a, { visits: null, leads: null });
  Object.assign(b, { visits: 0, leads: 3 });
  const html = naverCardHtml({ yday: YDAY, naver: n }).html;
  const ra = rowOf(html, "F2 2 · 스퀘어형");
  const rb = rowOf(html, "F1 2 · 스퀘어형");
  assert.equal((ra.match(/<td class="num mute"><span class="dash">—<\/span><\/td>/g) || []).length, 2, "null 은 —");
  assert.match(rb, /<td class="num mute">0<\/td>\s*<td class="num mute">3<\/td>/, "0 과 3 은 숫자");
  assert.match(html, /방문·접수가 —인 소재는 다른 소재와 같은 링크를 써서 따로 셀 수 없습니다/);
  assert.match(html, /소재별 방문·접수는 11월 30일부터 셉니다/, "7일 구간이 11/30 이전에 시작");
  assert.ok(html.indexOf("F2 2 · 스퀘어형") < html.indexOf("F2 1 · 피드형"), "클릭률 높은 순");
});

test("흐름: 관리자 화면과 같은 규칙으로 가장 크게 빠진 칸을 짚는다(앞 단계 10 미만은 후보에서 뺀다)", () => {
  const { steps, drop } = funnelSteps(NAVER_FIXTURE.last7.funnel);
  assert.equal(steps[drop].label, "작성 시작");
  assert.equal(funnelSteps({ impressions: 100, clicks: 5, visits: 5, formReached: 2, formStarted: 0, leads: 0 }).drop, -1);
});

// Chrome 이 없는 기기에서는 건너뛴다
const chromeBin = process.env.CHROME_BIN || (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "C:/Program Files/Google/Chrome/Application/chrome.exe");
const noChrome = !fs.existsSync(chromeBin) && "Chrome 없음";

test("실제 렌더: 수집된 날과 미집계 날 모두 텔레그램 조각 2장 이하", { skip: noChrome }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "day1-naver-card-"));
  try {
    for (const [tag, naver] of [["ok", clone()], ["miss", notCollected()]]) {
      const htmlPath = path.join(dir, `${tag}.html`);
      fs.writeFileSync(htmlPath, naverCardHtml({ yday: YDAY, naver }).html, "utf8");
      const r = await renderPng(htmlPath, path.join(dir, `${tag}.png`));
      assert.equal(r.sliceError, null, r.sliceError);
      assert.ok(r.pieces.length <= 2, `${tag}: 조각 ${r.pieces.length}장`);
      for (const p of r.pieces) {
        const s = pngSize(p);
        assert.ok(Math.max(s.width, s.height) <= TELEGRAM_PHOTO_MAX_SIDE, `${tag} ${path.basename(p)} ${s.width}×${s.height}`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
