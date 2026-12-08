// 매일 오전 10시, 전날 하루의 캠페인 집행 효율을 흰 바탕 이미지 한 장으로 만들어
// 마케팅효율봇 방에 올린다.
//
// 하루치만 보면 리드가 0인 캠페인이 대부분이라 판단이 어렵다. 그래서 어제를 주로
// 놓되 최근 7일을 나란히 실어 추세를 함께 본다.
//
// 사용법
//   node daily-report.mjs                 # 받아서 만들고 보낸다
//   node daily-report.mjs --no-send       # 이미지까지만 만든다
//   node daily-report.mjs --from-dir DIR  # DIR 의 brief_yday.json·brief_7d.json 을 쓴다
//   notes/<보고 나가는 날>.txt 가 있으면 보고 바로 아래에 특이사항 답글로 한 번 보낸다(--notes-dir 로 폴더 변경)
//   보낼 때마다 ~/pola-reports/outbox/day1/daily/<어제>/ 에 카드·숫자를 남긴다(outbox.mjs).
//   발송 생략 실행은 --write-outbox 를 줄 때만 status test 로 남긴다(--outbox-dir 로 폴더 변경)
//   주간·월간 보고는 period-report.mjs 가 맡는다(run_daily_report.sh 가 일간 뒤에 부른다)
//   3장 「Naver 광고」(원화)는 브리프의 naver 블록이 있을 때만 붙인다(naver-card.mjs). 없으면 지금처럼 두 장이다
//
// 관련: README.md, bot.mjs(물어보면 답하는 쪽), F:\2026_BAS 의 meta-report(원형)

import fs from "node:fs";
import path from "node:path";
import { cq, curlTelegram as requestTelegram } from "./telegram-transport.mjs";
import { runDailyExpertAnalysis } from "./bot.mjs";
import { fileURLToPath } from "node:url";
import {
  loadEnv, dowLabel, esc, usd, int, pct, dash, share, bar, niceMax,
  platformTable, ageTable, budgetSection, BASE_CSS, PAGE_CSS, renderPng, telegramPhotos,
} from "./report-kit.mjs";
import { writeDailyOutbox } from "./outbox.mjs";
import { pickNaver, naverCardHtml } from "./naver-card.mjs";
import { clientGate } from "./client-switch.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const optOf = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : "";
};

const NO_SEND = flag("--no-send") || flag("--dry-run");
const FIXTURE_AGENT = flag("--dry-run");
const FROM_DIR = optOf("--from-dir");
const OUT_DIR = optOf("--out") || path.join(HERE, "report");
const SAVE_REPORT = flag("--save-report") && NO_SEND && !FIXTURE_AGENT;
const NOTES_DIR = optOf("--notes-dir") || path.join(HERE, "notes");
// 보관함(~/pola-reports/outbox/day1/daily) 기록은 실제 발송 때 남긴다. 발송 생략 실행은 --write-outbox 를 줄 때만 status "test" 로 남긴다
const WRITE_OUTBOX = !NO_SEND || flag("--write-outbox");
const OUTBOX_DIR = optOf("--outbox-dir");

/* ────────────────────────── 환경 ────────────────────────── */

const envFile = process.env.DAY1_MKT_ENV_FILE || path.join(HERE, ".env");
const fileEnv = loadEnv(envFile);
const env = (k) => process.env[k] || fileEnv[k] || "";

/* ────────────────────────── 날짜 ────────────────────────── */

// 광고 집계는 KST 로 끊는다. 서버 시간대가 무엇이든 같은 날을 가리켜야 한다.
function kstDate(daysAgo = 0) {
  const now = new Date(Date.now() - daysAgo * 86400000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function requestedDate() {
  const value = optOf("--date");
  if (!value) return kstDate(1);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("--date 는 YYYY-MM-DD 이어야 한다");
  const d = new Date(`${value}T00:00:00Z`);
  if (d.toISOString().slice(0, 10) !== value) throw new Error("--date 는 유효한 날짜여야 한다");
  return value;
}

function adsCompleteness(day, date) {
  const ads = day?.ads || {};
  const rows = Array.isArray(ads.daily) ? ads.daily : [];
  const matched = rows.some((row) => String(row?.date || row?.day || "") === date);
  return {
    status: matched ? "complete" : "not_collected",
    reportDate: date,
    lastSyncedAt: String(ads.lastSyncedAt || ""),
    evidence: matched ? "ads.daily" : "ads.daily row missing",
  };
}

/* ────────────────────────── 데이터 ────────────────────────── */

async function fetchBrief(query) {
  const base = env("BRIEF_API");
  const secret = env("BRIEF_SECRET");
  if (!base) throw new Error("BRIEF_API 가 없다");
  if (!secret) throw new Error("BRIEF_SECRET 이 없다");
  // day1design.co.kr/api/brief 는 Vercel 이 404 를 낸다. 워커가 받는 API 호스트로만 부른다
  const url = `${base.replace(/\/$/, "")}/api/brief/marketing?${query}`;
  const res = await fetch(url, { headers: { "X-Brief-Secret": secret } });
  if (!res.ok) throw new Error(`brief ${query} 응답 ${res.status}`);
  return res.json();
}

async function loadData(yday) {
  if (FROM_DIR) {
    const read = (f) =>
      JSON.parse(fs.readFileSync(path.join(FROM_DIR, f), "utf8"));
    return { day: read("brief_yday.json"), week: read("brief_7d.json") };
  }
  const [day, week] = await Promise.all([
    // naver=1: 어제 기준 Naver 광고 블록(3장)도 받는다. 옛 워커는 모르는 인자를 무시하고 두 장만 나간다
    fetchBrief(`range=custom&start=${yday}&end=${yday}&naver=1`),
    fetchBrief("range=7"),
  ]);
  return { day, week };
}

// 보관함 기록이 실패해도 아침 보고 결과는 바꾸지 않는다. 비교는 카드의 「최근 7일」(week)이다
async function recordOutbox({ yday, day, week, pngs, messageId, sendError }) {
  try {
    const status = NO_SEND ? "test" : sendError ? "failed" : "sent";
    const r = await writeDailyOutbox({
      yday, day, week, pngs, status,
      messageIds: messageId,
      error: sendError ? String(sendError.message).slice(0, 200) : null,
      root: OUTBOX_DIR || undefined,
    });
    return { status, written: r.written, dir: r.dir, reason: r.reason || null };
  } catch (e) {
    console.error(JSON.stringify({ ok: false, stage: "outbox", error: String(e.message).slice(0, 200) }));
    return { written: false, error: String(e.message).slice(0, 200) };
  }
}

/* ────────────────────────── 표기 ────────────────────────── */
// 금액·건수 표기와 카드 서식은 report-kit.mjs 에 있다(주간·월간 보고와 함께 쓴다)

// 리드를 목표로 하지 않는 캠페인은 리드단가로 줄 세우면 안 된다
const isLeadGoal = (c) =>
  String(c.objective || "").toUpperCase() === "OUTCOME_LEADS";

// 캠페인마다 다음 손을 정해 준다. 목표 안에 들어오면 더 태우고, 목표를 크게
// 벗어나면 예산을 더 붓는 대신 소재를 새로 만든다.
//
// 판정을 7일로 하는 이유 — 하루치는 리드가 한두 건이라 단가가 두 배씩 튄다.
// 그 숫자로 증액·교체를 정하면 어제 운이 좋았던 캠페인에 돈을 더 넣게 된다.
// 리드가 3건도 안 쌓인 캠페인은 아직 판단하지 않는다.
function advise(c, target, mult) {
  const leads = Number(c.leads || 0);
  const spend = Number(c.spend || 0);
  const cpl = leads > 0 ? spend / leads : 0;

  if (leads === 0) {
    // 목표의 갑절을 쓰고도 한 건이 없으면 예산 문제가 아니라 소재 문제다
    if (spend > target * mult) {
      return { label: "신규 소재 권장", tone: "bad", why: `${usd(spend)} 쓰고 리드 0` };
    }
    return { label: "판단 보류", tone: "mute", why: "아직 표본이 적음" };
  }
  if (cpl > target * mult) {
    return {
      label: "신규 소재 권장",
      tone: "bad",
      why: `목표의 ${(cpl / target).toFixed(1)}배`,
    };
  }
  if (cpl <= target) {
    if (leads < 3) {
      return { label: "관찰", tone: "mute", why: "리드 3건 미만" };
    }
    return { label: "증액 권장", tone: "good", why: `목표 ${usd(target)} 이내` };
  }
  return {
    label: "유지·관찰",
    tone: "mute",
    why: `목표의 ${(cpl / target).toFixed(1)}배`,
  };
}

/* ────────────────────────── 복합 브리핑 조각 ────────────────────────── */
// 2026-11-04 사용자 지시: "매일아침 광고효율분석 이제 복합 브리핑 데이터로 개선한다. 최근 7일 통계 /
// 어제 광고집행 통계 / 접수고객 금액별 분석 / 노출플랫폼, 노출연령대, 조회, 노출, 클릭 수, 접수 리드 등"
// 1장 = 어제·최근 7일 성과(카드·일자별·캠페인), 2장 = 노출 플랫폼·연령대·접수 금액별.
// 한 장에 다 넣으면 텔레그램이 긴 변을 줄여 글씨가 작아져서 두 장으로 나눈다.

// 성과 카드 10칸. 실제 접수(D1)는 광고 수집과 무관하게 센다
function metricCards(s, leadsTotal, { target, notCollected }) {
  const v = (x) => (notCollected ? "미집계" : x);
  const leads = Number(s.leads || 0);
  const cpl = leads > 0 ? s.spend / leads : 0;
  const cpm = s.impressions > 0 ? (s.spend / s.impressions) * 1000 : 0;
  const cards = [
    ["지출", v(usd(s.spend))],
    ["노출", v(int(s.impressions))],
    ["도달", v(int(s.reach))],
    ["영상 조회<i>ThruPlay</i>", v(int(s.thruPlay))],
    ["클릭", v(int(s.clicks))],
    ["CPM<i>노출 1천 회</i>", v(s.impressions > 0 ? usd(cpm) : "—")],
    ["링크 클릭", v(int(s.linkClicks))],
    ["Meta 리드", v(int(leads))],
    ["실제 접수<i>전체 경로</i>", int(leadsTotal)],
  ];
  return `<div class="cards grid">${cards
    .map(([k, val]) => `<div class="card"><b>${k}</b><span>${val}</span></div>`)
    .join("")}<div class="card accent${!notCollected && leads > 0 && cpl > target ? " bad" : ""}"><b>리드단가<i>목표 ${usd(target)}</i></b><span>${
    notCollected ? "미집계" : leads > 0 ? usd(cpl) : "—"
  }</span></div></div>`;
}

// 일자별 차트. 지출($)과 건수는 단위가 달라 한 축에 겹치지 않고 날짜 줄을 공유하는 두 칸으로 나눈다.
// 날짜는 표와 같은 순서(최신이 위). 값 글자는 최신 날짜 줄에만 붙이고 정확한 값은 아래 표가 맡는다
function dailyChart(days, ads, leadByDay) {
  if (!days.length) return "";
  const spendOf = (d) => Number(ads.find((r) => r.date === d)?.spend || 0);
  const metaOf = (d) => Number(ads.find((r) => r.date === d)?.leads || 0);
  const realOf = (d) => Number(leadByDay.get(d) || 0);
  const sMax = niceMax(Math.max(...days.map(spendOf)));
  const cMax = Math.max(2, Math.ceil(Math.max(...days.map((d) => Math.max(metaOf(d), realOf(d)))) / 2) * 2);
  const w = (v, max) => `${Math.max(0, Math.min(100, (v / max) * 100)).toFixed(1)}%`;
  const rows = days
    .map((d, i) => {
      const latest = i === 0;
      const s = spendOf(d);
      const m = metaOf(d);
      const r = realOf(d);
      return `<div class="dc-row${latest ? " latest" : ""}">
        <div class="dc-date">${esc(d.slice(5).replace("-", "/"))}(${dowLabel(d)})${latest ? '<em>최신</em>' : ""}</div>
        <div class="dc-cell"><span class="dc-bar spend" style="width:${w(s, sMax)}"></span>${latest ? `<b class="dc-val">${usd(s)}</b>` : ""}</div>
        <div class="dc-cell pair">
          <div class="dc-line"><span class="dc-bar s1" style="width:${w(m, cMax)}"></span>${latest ? `<b class="dc-val">${int(m)}</b>` : ""}</div>
          <div class="dc-line"><span class="dc-bar s2" style="width:${w(r, cMax)}"></span>${latest ? `<b class="dc-val">${int(r)}</b>` : ""}</div>
        </div>
      </div>`;
    })
    .join("");
  return `<div class="dchart">
    <div class="dc-row dc-head">
      <div></div>
      <div class="dc-title">지출 (USD)</div>
      <div class="dc-title">건수 <span class="lg"><i class="sw s1"></i>Meta 리드</span><span class="lg"><i class="sw s2"></i>실제 접수</span></div>
    </div>
    ${rows}
    <div class="dc-row dc-axis">
      <div></div>
      <div class="dc-ticks"><span>$0</span><span>$${int(sMax / 2)}</span><span>$${int(sMax)}</span></div>
      <div class="dc-ticks"><span>0</span><span>${int(cMax / 2)}</span><span>${int(cMax)}</span></div>
    </div>
  </div>`;
}

// 최근 7일 일자별. 광고(Meta 집계)와 실제 접수(D1)를 같은 날로 맞춘다
function dailyTable(week) {
  const ads = week.ads?.daily || [];
  const leadRows = week.leads?.daily || [];
  const unknownDay = leadRows.filter((r) => !r.day).reduce((a, r) => a + Number(r.n || 0), 0);
  const leadByDay = new Map(leadRows.filter((r) => r.day).map((r) => [r.day, Number(r.n || 0)]));
  // 최신 날짜가 맨 위(사용자 지시 2026-11-04 "최신 날짜가 가장 나오는 정렬구조로")
  const days = [...new Set([...ads.map((r) => r.date), ...leadByDay.keys()])].filter(Boolean).sort().reverse();
  const maxSpend = Math.max(1, ...ads.map((r) => Number(r.spend || 0)));
  const chart = dailyChart(days, ads, leadByDay);
  const rows = days
    .map((d) => {
      const a = ads.find((r) => r.date === d) || {};
      const cpm = a.impressions > 0 ? (a.spend / a.impressions) * 1000 : 0;
      return `<tr>
        <td class="name">${esc(d.slice(5).replace("-", "/"))}(${dowLabel(d)})</td>
        <td class="num barcell">${a.spend !== undefined ? `${bar(share(a.spend, maxSpend))}${usd(a.spend)}` : dash}</td>
        <td class="num">${a.impressions !== undefined ? int(a.impressions) : dash}</td>
        <td class="num">${a.clicks !== undefined ? int(a.clicks) : dash}</td>
        <td class="num">${a.impressions > 0 ? usd(cpm) : dash}</td>
        <td class="num">${a.leads !== undefined ? int(a.leads) : dash}</td>
        <td class="num strong">${int(leadByDay.get(d) || 0)}</td>
      </tr>`;
    })
    .join("");
  return `${chart}<table>
    <thead><tr><th class="l">일자</th><th class="r">지출</th><th class="r">노출</th><th class="r">클릭</th>
      <th class="r">CPM</th><th class="r">Meta 리드</th><th class="r">실제 접수</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7" class="dash" style="padding:20px 6px">일자별 데이터가 없습니다</td></tr>'}</tbody>
  </table>${unknownDay ? `<p class="mini">날짜를 읽지 못한 접수 ${int(unknownDay)}건은 일자별에서 빠져 있습니다(합계에는 포함).</p>` : ""}`;
}

/* ────────────────────────── HTML ────────────────────────── */

function buildHtml({ yday, day, week, dayCompleteness, pg = "1/2" }) {
  const dayAds = day.ads || {};
  const weekAds = week.ads || {};
  const dayCamps = [...(dayAds.campaigns || [])].sort(
    (a, b) => (b.spend || 0) - (a.spend || 0),
  );
  const weekCamps = [...(weekAds.campaigns || [])].sort(
    (a, b) => (b.spend || 0) - (a.spend || 0),
  );
  const s = dayAds.summary || {};
  const dayNotCollected = dayCompleteness?.status === "not_collected";

  // 붉게 칠하는 기준은 목표 단가다. 최근 7일 평균은 목표에서 얼마나 벌어져
  // 있는지 보여 주는 참고값으로만 아래에 적는다
  const target = Number(env("DAY1_TARGET_CPL") || 30);
  // 목표의 몇 배부터 소재를 갈아야 하는가
  const mult = Number(env("DAY1_CPL_ALERT_MULT") || 2);
  const leadCamps = weekCamps.filter(isLeadGoal);
  const wSpend = leadCamps.reduce((a, c) => a + (c.spend || 0), 0);
  const wLeads = leadCamps.reduce((a, c) => a + (c.leads || 0), 0);
  const weekAvg = wLeads > 0 ? wSpend / wLeads : 0;

  const leadRows = day.leads || {};
  const bySource = (leadRows.bySource || [])
    .map((r) => `${sourceLabel(r.source)} ${r.n}`)
    .join(" · ");

  const dayRows = dayNotCollected
    ? `<tr><td colspan="7" class="dash" style="padding:20px 6px">${esc(yday)} Meta 광고 데이터 미집계 · 마지막 동기화 ${esc(dayCompleteness.lastSyncedAt || "확인 불가")}</td></tr>`
    : dayCamps
    .map((c) => {
      const goal = isLeadGoal(c);
      const over = goal && c.leads > 0 && c.cpl > target;
      return `<tr class="${goal ? "" : "traffic"}">
        <td class="name">${esc(c.name)}${goal ? "" : '<span class="tag">트래픽</span>'}</td>
        <td class="num">${usd(c.spend)}</td>
        <td class="num">${int(c.impressions)}</td>
        <td class="num">${int(c.clicks)}</td>
        <td class="num">${pct(c.ctr)}</td>
        <td class="num">${goal ? int(c.leads) : '<span class="dash">—</span>'}</td>
        <td class="num cpl${over ? " over" : ""}">${
          goal && c.leads > 0
            ? usd(c.cpl) + (over ? '<span class="x">✕</span>' : "")
            : '<span class="dash">—</span>'
        }</td>
      </tr>`;
    })
    .join("");

  const weekLead = weekCamps.filter(isLeadGoal);
  const advices = weekLead.map((c) => advise(c, target, mult));
  const weekRows = weekLead
    .map((c, i) => {
      const over = c.leads > 0 && c.cpl > target;
      const a = advices[i];
      return `<tr>
        <td class="name">${esc(c.name)}</td>
        <td class="num">${usd(c.spend)}</td>
        <td class="num">${int(c.leads)}</td>
        <td class="num cpl${over ? " over" : ""}">${
          c.leads > 0
            ? usd(c.cpl) + (over ? '<span class="x">✕</span>' : "")
            : '<span class="dash">—</span>'
        }</td>
        <td class="act"><span class="pill ${a.tone}">${a.label}</span><em>${esc(a.why)}</em></td>
      </tr>`;
    })
    .join("");

  const boost = advices.filter((a) => a.tone === "good").length;
  const renew = advices.filter((a) => a.tone === "bad").length;
  const todo =
    boost || renew
      ? [
          boost ? `<b class="good">증액 대상 ${boost}건</b>` : "",
          renew ? `<b class="bad">신규 소재 필요 ${renew}건</b>` : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : "지금 손댈 캠페인은 없습니다";
  const todoText = dayNotCollected
    ? `Meta ${yday} 광고 데이터 미집계 · 데이터 수집 완료 후 판단합니다`
    : todo;

  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>
${BASE_CSS}${PAGE_CSS}
</style></head><body>
  <div class="title">데이원디자인 · 광고 효율 브리핑 <span class="pg">${pg}</span></div>
  <div class="sub">어제 ${yday}(${dowLabel(yday)}) · 최근 7일 ${esc(week.range?.startDate || "")} ~ ${esc(week.range?.endDate || "")} · 단위 USD($) · 리드는 Meta 집계, 실제 접수는 D1 기준 · 오전 10시 발송</div>

  <div class="todo">오늘 할 일 &nbsp;${todoText}</div>

  <div class="sec">어제 광고 집행<em>${yday}(${dowLabel(yday)}) 하루</em></div>
  ${metricCards(s, leadRows.total, { target, notCollected: dayNotCollected })}

  <div class="sec">최근 7일<em>${esc(week.range?.startDate || "")} ~ ${esc(week.range?.endDate || "")}</em></div>
  ${metricCards(weekAds.summary || {}, week.leads?.total, { target, notCollected: false })}
  <h2>일자별<em>Meta 리드는 광고가 센 신청, 실제 접수는 D1 에 들어온 전체 접수</em></h2>
  ${dailyTable(week)}

  <h2>어제 캠페인별<em>지출 순</em></h2>
  <table>
    <thead><tr>
      <th class="l">캠페인</th><th class="r">지출</th><th class="r">노출</th>
      <th class="r">클릭</th><th class="r">CTR</th><th class="r">리드</th><th class="r">리드단가</th>
    </tr></thead>
    <tbody>${dayRows || '<tr><td colspan="7" class="dash" style="padding:20px 6px">집행된 캠페인이 없습니다</td></tr>'}</tbody>
  </table>

  <h2>최근 7일 잠재고객 캠페인<em>${week.range?.startDate || ""} ~ ${week.range?.endDate || ""} · 하루치는 흔들리므로 함께 본다</em></h2>
  <table>
    <thead><tr>
      <th class="l">캠페인</th><th class="r">지출</th><th class="r">리드</th>
      <th class="r">리드단가</th><th class="l act-h">다음 손</th>
    </tr></thead>
    <tbody>${weekRows || '<tr><td colspan="5" class="dash" style="padding:20px 6px">리드 캠페인이 없습니다</td></tr>'}</tbody>
  </table>

  <div class="foot">
    <span class="legend"><i class="sq"></i>목표 리드단가 ${usd(target)} 보다 비싼 칸</span>
    <br />
    어제 전체 접수 <b>${int(leadRows.total)}건</b>${bySource ? ` (${esc(bySource)})` : ""} —
    Meta 집계 리드와 D1 에 저장된 접수는 수가 다를 수 있습니다.<br />
    트래픽 캠페인은 리드를 목표로 하지 않아 리드단가 비교에서 뺐습니다.<br />
    <b>다음 손</b>은 7일 실적으로 정합니다 — 목표 ${usd(target)} 이내이고 리드가 3건 이상이면 <b>증액</b>,
    목표의 ${mult}배(${usd(target * mult)})를 넘으면 예산 대신 <b>새 소재</b>를 권합니다.
    리드가 3건에 못 미치면 아직 판단하지 않습니다.<br />
    최근 7일 잠재고객 캠페인 평균은 <b>${weekAvg > 0 ? usd(weekAvg) : "—"}</b>(${usd(wSpend)} ÷ ${int(wLeads)}건)로,
    목표 ${usd(target)} 대비 ${weekAvg > 0 ? `${(weekAvg / target).toFixed(1)}배` : "—"} 입니다.
  </div>
</body></html>`;
}

// 2장: 누구에게 노출됐고 어떤 금액대 고객이 접수했나(최근 7일 중심, 어제는 참고 칸)
function buildDetailHtml({ yday, day, week, pg = "2/2" }) {
  const wb = week.ads?.breakdown || {};
  const db = day.ads?.breakdown || {};
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>
${BASE_CSS}${PAGE_CSS}
</style></head><body>
  <div class="title">데이원디자인 · 노출 대상과 접수 고객 <span class="pg">${pg}</span></div>
  <div class="sub">최근 7일 ${esc(week.range?.startDate || "")} ~ ${esc(week.range?.endDate || "")} 기준 · 어제 ${yday}(${dowLabel(yday)}) 칸은 참고 · 단위 USD($)</div>

  <div class="sec">노출 플랫폼<em>어디에서 광고가 보였나</em></div>
  ${platformTable(wb.platform || [], db.platform || [])}

  <div class="sec">노출 연령대<em>누구에게 광고가 보였나 · 여성 비중은 노출 기준</em></div>
  ${ageTable(wb.ageGender || [])}

  <div class="sec">접수 고객 금액별<em>가용 예산 · 전체 경로 접수(D1)</em></div>
  ${budgetSection(day.leads?.byBudget, week.leads?.byBudget)}

  <div class="foot">
    <b>영상 조회</b>는 Meta ThruPlay(15초 이상 또는 끝까지 본 횟수)입니다. 플랫폼·연령대의 노출·클릭·리드는 Meta 집계입니다.<br />
    <b>금액 구간</b>은 관리자 KPI 와 같은 규칙으로 나눕니다. 직원이 고객카드에 금액을 직접 넣었으면 그 값이 먼저입니다.<br />
    「그중 Meta 광고」는 입력양식과 랜딩으로 들어온 접수 수입니다. 작성 중(이탈 팝업)·문구가 없는 접수는 「미기재·분류 불가」에 셉니다.
  </div>
</body></html>`;
}

function sourceLabel(key) {
  const map = {
    meta: "Meta",
    homepage: "홈페이지",
    instagram_mkt: "인스타",
    naver: "네이버",
    google: "구글",
  };
  return map[key] || key;
}

/* ────────────────────────── 전송 ────────────────────────── */

// 이 맥에서는 node 의 fetch 가 텔레그램 주소로 못 나간다 — IPv4 는 ETIMEDOUT,
// IPv6 는 EHOSTUNREACH 로 둘 다 막힌다(2026-09-03 실측). 같은 순간에도 curl 은
// 붙으므로 전송은 curl 에 맡긴다.
//
// 토큰을 명령행 인자에 두면 ps 에 그대로 뜬다. --config - 로 표준입력에 넘겨
// 인자에는 남기지 않는다.
// curl config 는 값을 큰따옴표로 감싸므로 역슬래시와 큰따옴표를 막아 준다
function curlTelegram(method, lines) {
  return requestTelegram({
    token: env("DAY1_MKT_BOT_TOKEN"),
    chatId: env("DAY1_MKT_CHAT_ID"),
    method,
    lines,
  });
}

async function sendPhoto(pngPath, caption) {
  const res = await curlTelegram("sendPhoto", [
    `caption=${cq(caption.slice(0, 1000))}`,
    `photo=@${pngPath};type=image/png`,
  ]);
  if (!res.ok) throw new Error(`sendPhoto 실패: ${res.description || "알 수 없음"}`);
  return res.result?.message_id;
}

// 사진 여러 장(카드를 자른 조각, 카드 순서 그대로)을 한 묶음으로 올린다. 설명은 첫 장에만 붙인다
async function sendAlbum(pngPaths, caption) {
  const media = pngPaths.map((_, i) => ({
    type: "photo",
    media: `attach://p${i + 1}`,
    ...(i === 0 ? { caption: caption.slice(0, 1000) } : {}),
  }));
  const res = await curlTelegram("sendMediaGroup", [
    `media=${cq(JSON.stringify(media))}`,
    ...pngPaths.map((p, i) => `p${i + 1}=@${p};type=image/png`),
  ]);
  if (!res.ok) throw new Error(`sendMediaGroup 실패: ${res.description || "알 수 없음"}`);
  return (res.result || []).map((m) => m.message_id);
}

/* ────────────────────────── 특이사항 메모 ────────────────────────── */

// 사람이 남긴 메모를 그날 아침 보고 바로 아래에 답글로 한 번 붙인다
// (2026-11-04 사용자 지시 "내일보고 나갈때 지금 특이사항을 같이 전달").
// 파일 이름은 보고가 나가는 날이다: notes/2026-11-05.txt 는 11/5 아침(11/4 집계) 보고에 붙는다.
// 보낸 뒤 .sent.txt 로 이름을 바꿔 다시 실행해도 두 번 가지 않는다.
function nextDay(ymd) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function readNotes(yday) {
  const sendDate = nextDay(yday);
  const file = path.join(NOTES_DIR, `${sendDate}.txt`);
  let body = "";
  try {
    body = fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
  if (!body) return null;
  // curl -F 는 값 속 ';' 뒤를 속성(type= 등)으로 읽을 수 있어 쉼표로 바꾼다.
  // 머리말을 앞에 붙이므로 값이 '@'·'<'(파일 읽기)로 시작하는 일도 없다
  const text = `📌 특이사항 (${sendDate} 보고 메모)\n\n${body.replace(/;/g, ",")}`.slice(0, 4000);
  return { file, sendDate, text };
}

async function sendNotes(notes, replyTo) {
  const reply = replyTo ? { message_id: replyTo, allow_sending_without_reply: true } : null;
  const res = await curlTelegram("sendMessage", [
    `text=${cq(notes.text)}`,
    ...(reply ? [`reply_parameters=${cq(JSON.stringify(reply))}`] : []),
  ]);
  return res.result?.message_id;
}

/* ────────────────────────── 실행 ────────────────────────── */

let stage = "generate";

async function main() {
  // 대행 종료 스위치(client-switch.mjs). 끝난 고객사에는 보고도 특이사항 메모도 보내지 않는다
  const gate = await clientGate({ notify: !NO_SEND });
  if (!gate.send) {
    console.log(JSON.stringify({ ok: true, skipped: "client-switch", reason: gate.reason, endDate: gate.endDate ?? null, today: gate.today, alerted: gate.alerted ?? false }));
    return;
  }
  const yday = requestedDate();
  const { day, week } = await loadData(yday);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = yday.replace(/-/g, "");
  const htmlPath = path.join(OUT_DIR, `daily-${stamp}.html`);
  const pngPath = path.join(OUT_DIR, `daily-${stamp}.png`);

  const html2Path = path.join(OUT_DIR, `daily-${stamp}-2.html`);
  const png2Path = path.join(OUT_DIR, `daily-${stamp}-2.png`);

  const dayCompleteness = adsCompleteness(day, yday);
  // 3장(Naver 광고)은 브리프에 naver 블록이 있고 날짜가 어제와 맞을 때만 붙인다.
  // 먼저 그려 보고 성공했을 때만 쪽 번호를 1/3·2/3·3/3 으로 둔다. 실패해도 1·2장 보고는 지금처럼(1/2·2/2) 나간다
  const picked = pickNaver(day, week, yday);
  const naverResult = { card: false, reason: picked.reason, gfaCollected: null };
  let card3 = null;
  if (picked.naver) {
    try {
      const html3Path = path.join(OUT_DIR, `daily-${stamp}-3.html`);
      const png3 = path.join(OUT_DIR, `daily-${stamp}-3.png`);
      const built = naverCardHtml({ yday, naver: picked.naver, page: "3/3" });
      fs.writeFileSync(html3Path, built.html, "utf8");
      card3 = { png: png3, ...(await renderPng(html3Path, png3)) };
      Object.assign(naverResult, { card: true, reason: null, gfaCollected: built.gfaCollected });
    } catch (e) {
      naverResult.reason = `render_failed: ${String(e.message).slice(0, 160)}`;
      console.error(JSON.stringify({ warn: true, stage: "naver-card", error: naverResult.reason }));
    }
  }
  const pages = card3 ? 3 : 2;
  fs.writeFileSync(htmlPath, buildHtml({ yday, day, week, dayCompleteness, pg: `1/${pages}` }), "utf8");
  const r1 = await renderPng(htmlPath, pngPath);
  fs.writeFileSync(html2Path, buildDetailHtml({ yday, day, week, pg: `2/${pages}` }), "utf8");
  const r2 = await renderPng(html2Path, png2Path);
  // 텔레그램에는 세로 2560px 이하 조각을 보낸다(report-kit.mjs). 카드 전체 PNG 는 보관함·전문가 분석용으로 그대로 쓴다.
  // 3장 조각은 1·2장 조각 뒤에 붙는다(한 묶음 10장 한도는 telegramPhotos 가 지킨다)
  const rendered = [{ png: pngPath, ...r1 }, { png: png2Path, ...r2 }, ...(card3 ? [card3] : [])];
  const png3Path = card3?.png || null;
  const cardPngs = rendered.map((r) => r.png);
  for (const r of rendered) {
    if (r.sliceError) console.error(JSON.stringify({ warn: true, stage: "telegram-split", png: path.basename(r.png), error: r.sliceError }));
  }
  const tg = telegramPhotos(rendered);
  if (tg.fallback) {
    console.error(JSON.stringify({ warn: true, stage: "telegram-split", error: `조각 ${tg.pieceCount}장이 묶음 한도 10장을 넘어 카드 전체 사진을 보낸다` }));
  }

  const imageKey = `briefs/daily/${yday}.png`;
  const imageBase64 = (NO_SEND && !SAVE_REPORT) || FIXTURE_AGENT ? "" : fs.readFileSync(pngPath).toString("base64");
  // 전문가 분석에는 Meta(달러) 수치만 넘긴다. 원화 naver 블록이 섞이면 단위를 헷갈릴 수 있다
  const { naver: _dayNaver, ...dayMeta } = day;
  const { naver: _weekNaver, ...weekMeta } = week;
  const expert = await runDailyExpertAnalysis({
    date: yday,
    day: dayMeta,
    week: weekMeta,
    dryRun: FIXTURE_AGENT,
    persist: SAVE_REPORT || (!NO_SEND && !FIXTURE_AGENT),
    imageKey,
    imageBase64,
    dayCompleteness,
  });
  const expertPath = path.join(OUT_DIR, `expert-daily-${stamp}.md`);
  fs.writeFileSync(
    expertPath,
    `${expert.report}\n\n<!-- report_date=${yday}; mode=${FIXTURE_AGENT ? "fixture" : "agent"}; persisted=${expert.persisted} -->\n`,
    "utf8",
  );

  const s = day.ads?.summary || {};
  const caption =
    `${yday}(${dowLabel(yday)}) 광고 효율 — ` +
    `지출 ${usd(s.spend)} · 노출 ${int(s.impressions)} · Meta 리드 ${int(s.leads)}` +
    (s.leads > 0
      ? ` · 리드단가 ${usd(s.spend / s.leads)}` +
        (s.spend / s.leads > Number(env("DAY1_TARGET_CPL") || 30)
          ? ` (목표 ${usd(Number(env("DAY1_TARGET_CPL") || 30))} 초과)`
          : " (목표 이내)")
      : "");

  const notes = readNotes(yday);
  const notesResult = notes ? { file: path.basename(notes.file), chars: notes.text.length, sent: false } : null;
  if (notes) fs.writeFileSync(path.join(OUT_DIR, `notes-${stamp}.txt`), notes.text, "utf8");

  let messageId = null;
  let sendError = null;
  if (!NO_SEND) {
    stage = "send";
    try {
      try {
        messageId = await sendAlbum(tg.photos, caption);
      } catch (e) {
        // 텔레그램이 묶음을 거절했을 때만 예전처럼 1장을 보낸다(아침 보고가 통째로 빠지지 않게).
        // curl 시간 초과·응답 끊김은 이미 올라갔을 수 있어 다시 보내지 않는다(중복 보고 방지)
        if (!String(e.message).startsWith("sendMediaGroup 실패")) throw e;
        console.error(JSON.stringify({ ok: false, stage: "send-album", error: e.message }));
        messageId = await sendPhoto(pngPath, caption);
      }
    } catch (e) {
      // 실패도 보관함에 남긴 뒤 아래에서 다시 던진다(종료 코드·로그는 예전과 같다)
      sendError = e;
    }
    // 메모가 실패해도 보고는 이미 나갔으므로 성공으로 둔다. 파일은 남겨 원인을 보고 다시 보낼 수 있게 한다
    if (notes && !sendError) {
      try {
        notesResult.messageId = await sendNotes(notes, Array.isArray(messageId) ? messageId[0] : messageId);
        notesResult.sent = true;
        fs.renameSync(notes.file, notes.file.replace(/\.txt$/, ".sent.txt"));
      } catch (e) {
        notesResult.error = String(e.message).slice(0, 200);
        console.error(JSON.stringify({ ok: false, stage: "send-notes", error: notesResult.error }));
      }
    }
  }

  const outbox = WRITE_OUTBOX
    ? await recordOutbox({ yday, day, week, pngs: cardPngs, messageId, sendError })
    : null;
  if (sendError) throw sendError;

  console.log(
    JSON.stringify({
      ok: true,
      date: yday,
      png: pngPath,
      png2: png2Path,
      png3: png3Path,
      naver: naverResult,
      telegram: {
        photos: tg.photos.map((p) => path.basename(p)),
        sliced: tg.sliced,
        fallback: tg.fallback,
        pieces: rendered.map((r) => r.pieces.length),
      },
      campaigns: (day.ads?.campaigns || []).length,
      spend: s.spend,
      leads: s.leads,
      sent: !NO_SEND,
      messageId,
      notes: notesResult,
      outbox,
      dryRun: FIXTURE_AGENT,
      noSend: NO_SEND,
      saveReport: SAVE_REPORT,
      expertPath,
      expert: {
        status: expert.payload.status,
        persisted: expert.persisted,
        reportKind: expert.payload.reportKind,
        imageKey,
      },
    }),
  );
}

main().catch((e) => {
  console.error(JSON.stringify({ ok: false, stage, error: e.message }));
  process.exit(1);
});
