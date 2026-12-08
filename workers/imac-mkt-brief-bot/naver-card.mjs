// 아침 보고 3장 「Naver 광고」 카드 (2026-11-30 사용자 승인 「ㅇㅋ 브리핑 내용 승인」).
//
// 금액 단위는 원(₩)이다. 1·2장 Meta 카드는 달러($)라 서로 더하지 않는다.
// 수치는 브리프 API 의 naver 블록에서만 읽고 여기서 다시 집계하지 않는다. 그 블록은 관리자 「Naver 광고」
// 화면과 같은 정의(워커 routes/naver-ads.js 의 shapeSummary)라 카드와 관리자 화면 숫자가 같다.
//
// naver 블록 (브리프 GET /api/brief/marketing?range=custom&start=<어제>&end=<어제>&naver=1 의 최상위 naver)
//   version          1
//   date             'YYYY-MM-DD' 어제(브리프 range.endDate). 보고 날짜와 다르면 3장을 빼고 보낸다
//   yesterday        shapeSummary({from: date, to: date}) 그대로
//   last7            shapeSummary({from: date-6, to: date}) 그대로
//   daily[]          last7 구간 하루씩(오름차순) {date, gfaCost, saCost, gfaClicks, saClicks,
//                    impressions, clicks(GFA+검색), visits(GFA 링크 방문), leads, firstTouchLeads}
//   gfaCollectedFor  마지막으로 성공한 GFA 수집이 덮은 마지막 날짜. 어제보다 앞이거나 null 이면 어제 GFA 는 「미집계」
// naver 가 없으면(옛 워커) 3장 없이 지금처럼 두 장만 보낸다.

import { BASE_CSS, PAGE_CSS, esc, int, dowLabel, niceMax, bar, share } from "./report-kit.mjs";

export const NAVER_VERSION = 1;
const MAX_CREATIVES = 6; // 소재 표 줄 수 상한. 넘으면 「외 N개」로 접는다(카드가 텔레그램 두 조각 안에 들어가게)
const MAX_SA_LINES = 2; // 지출한 검색광고 캠페인 줄 수 상한
const DROP_MIN_BASE = 10; // 앞 단계가 이보다 적으면 '가장 크게 빠짐' 후보에서 뺀다(관리자 화면과 같은 값)
const CREATIVE_CODES_FROM = "2026-11-30"; // 소재별 방문·접수를 세기 시작한 날(관리자 화면과 같은 값)
const SA_TYPE = { WEB_SITE: "파워링크", POWER_CONTENTS: "파워컨텐츠", PLACE: "플레이스", SHOPPING: "쇼핑검색", BRAND_SEARCH: "브랜드검색" };
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/* ── 블록 고르기 ── */

// 어제 브리프(또는 7일 브리프)의 naver 블록. 쓸 수 없으면 naver=null 과 이유를 돌려준다(보고는 2장으로 나간다)
export function pickNaver(day, week, yday) {
  const n = day?.naver ?? week?.naver;
  if (n === undefined || n === null) return { naver: null, reason: "missing" };
  if (typeof n !== "object") return { naver: null, reason: "not_object" };
  if (n.date !== yday) return { naver: null, reason: `date_mismatch:${String(n.date).slice(0, 10)}` };
  if (!n.yesterday?.kpi || !n.last7?.kpi || !Array.isArray(n.daily)) return { naver: null, reason: "shape" };
  return { naver: n, reason: null };
}

// 어제 GFA 가 수집됐는가. GFA 는 데이원 쪽 수집기가 하루 한 번 넣어서 보고 시각에 아직 없을 수 있다
export function gfaCollected(naver, yday) {
  const d = naver?.gfaCollectedFor;
  return typeof d === "string" && YMD.test(d) && d >= yday;
}

// 소재별 방문·접수 칸. 숫자면 0 도 그대로, null(꼬리표 없는 소재)이면 「—」
export const countCell = (v) => (typeof v === "number" && Number.isFinite(v) ? int(v) : '<span class="dash">—</span>');

/* ── 표기 ── */

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const dash = '<span class="dash">—</span>';
const NA = '<em class="na">GFA 미집계</em>';
const won = (v) => `${int(Math.round(num(v)))}<u>원</u>`;
const wonT = (v) => `${int(Math.round(num(v)))}원`;
const ctr = (c, i) => (num(i) > 0 ? `${((num(c) / num(i)) * 100).toFixed(2)}%` : "—");
const per = (cost, n) => (num(n) > 0 ? won(num(cost) / num(n)) : "—");
const perT = (cost, n) => (num(n) > 0 ? wonT(num(cost) / num(n)) : "—");
const pctShort = (a, b) => {
  if (!(num(b) > 0)) return "—";
  const r = (num(a) / num(b)) * 100;
  return `${r > 0 && r < 1 ? r.toFixed(1) : Math.round(r)}%`;
};
const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const mdw = (d) => `${md(d)}(${dowLabel(d)})`;

function totals(block) {
  const sa = block?.kpi?.sa || {};
  const gfa = block?.kpi?.gfa || {};
  const f = block?.funnel || {};
  return {
    sa, gfa, f,
    cost: num(sa.cost) + num(gfa.cost),
    impressions: num(sa.impressions) + num(gfa.impressions),
    clicks: num(sa.clicks) + num(gfa.clicks),
  };
}

/* ── 성과 카드 10칸 (1장과 같은 5칸 두 줄) ── */

function tiles(block, gfaMissing) {
  const t = totals(block);
  const g = (x) => (gfaMissing ? NA : x);
  const cards = [
    ["광고비<i>GFA+검색</i>", g(won(t.cost))],
    ["GFA 광고비", g(won(t.gfa.cost))],
    ["검색 광고비", won(t.sa.cost)],
    ["노출", g(int(t.impressions))],
    ["클릭", g(int(t.clicks))],
    ["클릭률", g(ctr(t.clicks, t.impressions))],
    ["클릭당 비용", g(per(t.cost, t.clicks))],
    ["홈페이지 방문<i>GFA 링크</i>", int(t.f.visits)],
    ["방문당 비용<i>GFA</i>", g(per(t.gfa.cost, t.f.visits))],
  ];
  const zeroLead = num(t.f.leads) === 0 && num(t.gfa.cost) > 0;
  return `<div class="cards grid">${cards
    .map(([k, v]) => `<div class="card"><b>${k}</b><span>${v}</span></div>`)
    .join("")}<div class="card accent${zeroLead ? " bad" : ""}"><b>접수<i>마지막 유입</i></b><span>${int(t.f.leads)}<u>건</u></span><small>첫 유입 기준 ${int(t.f.firstTouchLeads)}건</small></div></div>`;
}

/* ── 일자별 차트 + 표 (1장과 같은 짜임, 최신 날짜가 위) ── */

function daily(naver, yday, gfaMissing) {
  const rows = [...naver.daily].filter((r) => r && YMD.test(r.date)).sort((a, b) => (a.date < b.date ? 1 : -1));
  if (!rows.length) return '<p class="mini">일자별 데이터가 없습니다.</p>';
  const miss = (r) => gfaMissing && r.date === yday;
  const gfaCost = (r) => (miss(r) ? 0 : num(r.gfaCost));
  const costOf = (r) => gfaCost(r) + num(r.saCost);
  const gfaClicks = (r) => (miss(r) ? 0 : num(r.gfaClicks));
  const sMax = niceMax(Math.max(...rows.map(costOf)));
  const cMax = Math.max(2, Math.ceil(Math.max(...rows.map((r) => Math.max(gfaClicks(r), num(r.visits)))) / 2) * 2);
  const w = (v, max) => `${Math.max(0, Math.min(100, (v / max) * 100)).toFixed(1)}%`;
  const chart = rows
    .map((r, i) => {
      const latest = i === 0;
      const gc = gfaCost(r);
      const sc = num(r.saCost);
      const label = miss(r) ? `검색 ${wonT(sc)} · GFA 미집계` : wonT(costOf(r));
      return `<div class="dc-row${latest ? " latest" : ""}">
        <div class="dc-date">${mdw(r.date)}${latest ? "<em>최신</em>" : ""}</div>
        <div class="dc-cell">${gc ? `<span class="dc-bar gfa${sc ? " joined" : ""}" style="width:${w(gc, sMax)}"></span>` : ""}${sc ? `<span class="dc-bar sa" style="width:${w(sc, sMax)}"></span>` : ""}${latest ? `<b class="dc-val">${label}</b>` : ""}</div>
        <div class="dc-cell pair">
          <div class="dc-line"><span class="dc-bar s1" style="width:${w(gfaClicks(r), cMax)}"></span>${latest ? `<b class="dc-val">${miss(r) ? "미집계" : int(gfaClicks(r))}</b>` : ""}</div>
          <div class="dc-line"><span class="dc-bar s2" style="width:${w(num(r.visits), cMax)}"></span>${latest ? `<b class="dc-val">${int(r.visits)}</b>` : ""}</div>
        </div>
      </div>`;
    })
    .join("");
  const maxGfa = Math.max(1, ...rows.map(gfaCost));
  const body = rows
    .map((r) => {
      const imps = num(r.impressions);
      const clicks = r.clicks !== undefined ? num(r.clicks) : num(r.gfaClicks) + num(r.saClicks);
      const na = '<span class="na">미집계</span>';
      return `<tr>
        <td class="name">${mdw(r.date)}</td>
        <td class="num barcell">${miss(r) ? na : `${bar(share(gfaCost(r), maxGfa), "gfa")}${gfaCost(r) ? wonT(gfaCost(r)) : dash}`}</td>
        <td class="num">${num(r.saCost) ? wonT(r.saCost) : dash}</td>
        <td class="num">${miss(r) ? na : int(imps)}</td>
        <td class="num">${miss(r) ? na : int(clicks)}</td>
        <td class="num">${miss(r) ? na : ctr(clicks, imps)}</td>
        <td class="num">${num(r.visits) ? int(r.visits) : dash}</td>
        <td class="num strong">${int(r.leads)}</td>
      </tr>`;
    })
    .join("");
  return `<div class="dchart tight">
    <div class="dc-row dc-head">
      <div></div>
      <div class="dc-title">광고비 (원) <span class="lg"><i class="sw gfa"></i>GFA</span><span class="lg"><i class="sw sa"></i>검색</span></div>
      <div class="dc-title">건수 <span class="lg"><i class="sw s1"></i>GFA 클릭</span><span class="lg"><i class="sw s2"></i>GFA 방문</span></div>
    </div>
    ${chart}
    <div class="dc-row dc-axis">
      <div></div>
      <div class="dc-ticks"><span>0</span><span>${int(sMax / 2)}</span><span>${int(sMax)}</span></div>
      <div class="dc-ticks"><span>0</span><span>${int(cMax / 2)}</span><span>${int(cMax)}</span></div>
    </div>
  </div>
  <table class="tight">
    <thead><tr><th class="l">일자</th><th class="r">GFA 광고비</th><th class="r">검색 광고비</th><th class="r">노출</th>
      <th class="r">클릭</th><th class="r">클릭률</th><th class="r">GFA 방문</th><th class="r">접수</th></tr></thead>
    <tbody>${body}</tbody>
  </table>`;
}

/* ── GFA 흐름 (관리자 화면과 같은 규칙으로 가장 크게 빠진 칸을 짚는다) ── */

export function funnelSteps(f) {
  const steps = [
    { key: "impressions", label: "노출", v: num(f.impressions), sub: "" },
    { key: "clicks", label: "클릭", v: num(f.clicks), sub: `클릭률 ${ctr(f.clicks, f.impressions)}` },
    { key: "visits", label: "홈페이지 방문", v: num(f.visits), sub: "" },
    { key: "formReached", label: "신청서까지 내려옴", short: "신청서", v: num(f.formReached), sub: `방문의 ${pctShort(f.formReached, f.visits)}` },
    { key: "formStarted", label: "작성 시작", v: num(f.formStarted), sub: `신청서의 ${pctShort(f.formStarted, f.formReached)}` },
    { key: "leads", label: "접수", v: num(f.leads), sub: num(f.formStarted) > 0 ? `작성 시작의 ${pctShort(f.leads, f.formStarted)}` : "" },
  ];
  // 방문 이후 단계 중 앞 단계 대비 남는 비율이 가장 낮은 칸
  let drop = -1;
  let worst = 1;
  for (let i = 2; i < steps.length; i++) {
    const prev = steps[i - 1].v;
    if (prev < DROP_MIN_BASE) continue;
    const ratio = steps[i].v / prev;
    if (ratio < worst) {
      worst = ratio;
      drop = i;
    }
  }
  return { steps, drop };
}

function funnel(naver, gfaMissing) {
  const { steps, drop } = funnelSteps(naver.last7.funnel || {});
  const y = naver.yesterday.funnel || {};
  const cells = steps
    .map((st, i) => {
      const yv = i < 2 && gfaMissing ? "미집계" : int(y[st.key]);
      return `<div class="fs${i === drop ? " drop" : ""}${st.key === "leads" && !st.v ? " zero" : ""}${i < 2 ? " ad" : ""}">
      <b>${st.label}</b><span>${int(st.v)}</span>
      <em>${st.sub || "&nbsp;"}</em>
      ${i === drop ? '<strong class="flag">가장 크게 빠짐</strong>' : ""}
      <small>어제 ${yv}</small>
    </div>`;
    })
    .join("");
  return `<div class="fgroups"><span class="g-ad">네이버 집계</span><span class="g-site">홈페이지 자체 측정 · GFA 링크로 들어온 방문</span></div>
  <div class="funnel">${cells}</div>`;
}

/* ── GFA 소재별 (클릭률 높은 순) ── */

const shortName = (c) => {
  let n = String(c.name || c.id || "");
  if (c.campaignName && n.startsWith(`${c.campaignName}_`)) n = n.slice(c.campaignName.length + 1);
  return n.replace(/_/g, " · ");
};

function creatives(naver) {
  const yById = new Map((naver.yesterday.creatives || []).map((c) => [c.id, c]));
  const rate = (c) => (num(c.impressions) > 0 ? num(c.clicks) / num(c.impressions) : -1);
  const list = [...(naver.last7.creatives || [])].sort((a, b) => rate(b) - rate(a) || num(b.cost) - num(a.cost));
  if (!list.length) return '<p class="mini">등록된 GFA 소재가 없습니다.</p>';
  const imps = list.reduce((a, c) => a + num(c.impressions), 0);
  const clicks = list.reduce((a, c) => a + num(c.clicks), 0);
  const avg = imps > 0 ? clicks / imps : 0;
  const maxRate = Math.max(0, ...list.map(rate));
  const body = list
    .slice(0, MAX_CREATIVES)
    .map((c) => {
      const yc = yById.get(c.id) || {};
      const best = num(c.impressions) > 0 && rate(c) >= avg && num(c.clicks) > 0;
      return `<tr>
        <td class="name">${esc(shortName(c))}</td>
        <td class="num">${int(c.impressions)}</td>
        <td class="num">${int(c.clicks)}</td>
        <td class="num barcell${best ? " best" : ""}">${bar(maxRate > 0 ? share(Math.max(0, rate(c)), maxRate) : 0, "gfa")}${ctr(c.clicks, c.impressions)}</td>
        <td class="num">${perT(c.cost, c.clicks)}</td>
        <td class="num">${wonT(c.cost)}</td>
        <td class="num mute">${countCell(c.visits)}</td>
        <td class="num mute">${countCell(c.leads)}</td>
        <td class="num mute">${ctr(yc.clicks, yc.impressions)}</td>
      </tr>`;
    })
    .join("");
  // 관리자 화면과 같은 안내
  const notes = [`초록 글씨는 소재 평균 클릭률 ${(avg * 100).toFixed(2)}% 이상입니다.`];
  if (list.length > MAX_CREATIVES) notes.push(`클릭률이 낮은 소재 ${list.length - MAX_CREATIVES}개는 표에서 뺐고 관리자 화면에 있습니다.`);
  if (list.some((c) => typeof c.visits !== "number")) notes.push("방문·접수가 —인 소재는 다른 소재와 같은 링크를 써서 따로 셀 수 없습니다.");
  if (list.some((c) => typeof c.visits === "number") && String(naver.last7.range?.from || "") < CREATIVE_CODES_FROM) {
    notes.push("소재별 방문·접수는 11월 30일부터 셉니다.");
  }
  return `<table class="tight">
    <thead><tr><th class="l">소재</th><th class="r">노출</th><th class="r">클릭</th><th class="r">클릭률</th><th class="r">클릭당 비용</th>
      <th class="r">비용</th><th class="r">방문</th><th class="r">접수</th><th class="r">어제 클릭률</th></tr></thead>
    <tbody>${body}</tbody>
  </table>
  <p class="mini">${notes.join(" ")}</p>`;
}

/* ── 검색광고 한 줄 ── */

function searchLine(naver) {
  const all = naver.last7.saCampaigns || [];
  const yById = new Map((naver.yesterday.saCampaigns || []).map((c) => [c.id, c]));
  const spent = all.filter((c) => num(c.cost) > 0);
  const zero = all.filter((c) => !(num(c.cost) > 0));
  const zeroCount = Number.isFinite(naver.last7.saZeroSpendCount) ? naver.last7.saZeroSpendCount : zero.length;
  const byType = new Map();
  zero.forEach((c) => {
    const t = SA_TYPE[c.type] || c.type || "기타";
    byType.set(t, (byType.get(t) || 0) + 1);
  });
  const more = spent.length > MAX_SA_LINES ? `<br />지출한 캠페인 ${spent.length - MAX_SA_LINES}개 더 있음` : "";
  const spentText = spent.length
    ? spent
        .slice(0, MAX_SA_LINES)
        .map((c) => {
          const rank = c.avgRank === null || c.avgRank === undefined ? "" : ` · 평균 ${Number(c.avgRank).toFixed(1)}위`;
          return `<b>${esc(c.name)}</b>(${esc(SA_TYPE[c.type] || c.type || "—")}) 7일 ${wonT(c.cost)} · 노출 ${int(c.impressions)} · 클릭 ${int(c.clicks)}${rank} · 어제 ${wonT(yById.get(c.id)?.cost)}`;
        })
        .join("<br />") + more
    : "최근 7일 지출한 검색광고 캠페인이 없습니다";
  const kinds = [...byType].map(([t, k]) => `${esc(t)} ${k}`).join(" · ");
  return `<div class="todo saline">${spentText}${zeroCount ? `<span class="z">지출 없는 캠페인 ${int(zeroCount)}개${kinds ? ` · ${kinds}` : ""}</span>` : ""}</div>`;
}

/* ── 카드 ── */

const CARD_CSS = `
.card span u{text-decoration:none;font-size:16px;font-weight:700;color:#6b7280;margin-left:2px}
.card small{display:block;font-size:12.5px;font-weight:700;color:#6b7280;margin-top:4px}
.card.accent.bad small{color:#b91c1c}
.na{font-style:normal;color:#9ca3af}
.card span .na{font-size:20px}
.cur{display:inline-block;font-size:14px;font-weight:800;color:#047857;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:6px;padding:2px 9px;margin-left:6px;vertical-align:1px}
.todo b.bad{color:#dc2626}
.todo .warn{display:block;margin-top:4px;color:#c2410c;font-weight:700}
.sw.gfa,.dc-bar.gfa,.bar.gfa i{background:#047857}
.sw.sa,.dc-bar.sa{background:#03c75a}
.dc-cell .dc-bar.gfa.joined{border-radius:0}
.dchart.tight{padding:12px 20px 10px}
.dchart.tight .dc-cell{height:22px}
.dchart.tight .dc-row + .dc-row{margin-top:3px}
.dchart.tight .dc-cell.pair .dc-bar,.dchart.tight .dc-line{height:8px}
.dchart.tight .dc-date{font-size:14px}
table.tight{margin-top:10px}
table.tight thead th{padding-bottom:9px}
table.tight tbody td{padding:8px 6px;font-size:16px}
td.best{color:#047857}
.fgroups{display:grid;grid-template-columns:2fr 4fr;gap:14px;margin-top:14px;font-size:13px;font-weight:700;color:#6b7280}
.fgroups span{border-bottom:2px solid #e5e7eb;padding-bottom:6px}
.fgroups .g-ad{border-color:#cbd5e1}
.fgroups .g-site{border-color:#047857;color:#047857}
.funnel{display:grid;grid-template-columns:repeat(6,1fr);gap:14px;margin-top:10px}
.fs{position:relative;border:1px solid #e5e7eb;border-radius:12px;padding:12px 14px 10px}
.fs + .fs::before{content:"›";position:absolute;left:-12px;top:30px;font-size:22px;font-weight:800;color:#cbd1da}
.fs.ad{background:#fafafa}
.fs b{display:block;font-size:13px;color:#9ca3af;font-weight:700}
.fs span{display:block;font-size:26px;font-weight:800;color:#111827;margin-top:2px;font-variant-numeric:tabular-nums;letter-spacing:-.5px}
.fs em{display:block;font-style:normal;font-size:13px;font-weight:700;color:#6b7280;white-space:nowrap}
.fs small{display:block;font-size:12.5px;font-weight:600;color:#9ca3af;margin-top:6px;padding-top:6px;border-top:1px dashed #e5e7eb}
.fs.drop{background:#fff7ed;border-color:#fdba74;box-shadow:inset 0 0 0 1px #fdba74}
.fs.drop em{color:#c2410c}
.fs .flag{display:inline-block;font-size:12px;font-weight:800;color:#fff;background:#c2410c;border-radius:5px;padding:1px 7px;margin-top:4px}
.fs.zero span{color:#dc2626}
.saline{margin-top:12px;line-height:1.7;font-weight:600}
.saline b{font-weight:800}
.saline .z{display:block;font-size:14.5px;color:#6b7280;font-weight:600}
.foot{margin-top:22px;padding-top:14px;line-height:1.7}
`;

// page: 「3/3」. 반환값 html 은 renderPng 로 그린다
export function naverCardHtml({ yday, naver, page = "3/3" }) {
  const missing = !gfaCollected(naver, yday);
  const W = naver.last7;
  const range = W.range || {};
  const t7 = totals(W);
  const { steps, drop } = funnelSteps(W.funnel || {});
  const prev = drop >= 1 ? steps[drop - 1] : null;
  const firstGfa = [...naver.daily].sort((a, b) => (a.date < b.date ? -1 : 1)).find((r) => num(r.gfaCost) > 0);
  const weekNotes = [`${range.from || ""} ~ ${range.to || ""}`, "원"];
  if (missing) weekNotes.push(`어제 GFA 미집계라 GFA는 ${range.from ? md(range.from) : ""}~${md(shiftDay(yday, -1))}만`);
  else if (firstGfa && range.from && firstGfa.date > range.from) weekNotes.push(`GFA 지출은 ${md(firstGfa.date)}부터`);
  const collectedFor = YMD.test(String(naver.gfaCollectedFor || "")) ? `${md(naver.gfaCollectedFor)}까지` : "기록 없음";
  const noConv = num(W.kpi?.gfa?.results) === 0 && num(W.kpi?.sa?.conversions) === 0;

  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>
${BASE_CSS}${PAGE_CSS}${CARD_CSS}
</style></head><body>
  <div class="title">데이원디자인 · Naver 광고 <span class="pg">${esc(page)}</span></div>
  <div class="sub">어제 ${yday}(${dowLabel(yday)}) · 최근 7일 ${esc(range.from || "")} ~ ${esc(range.to || "")} · <span class="cur">단위 원(₩)</span> 1·2장 Meta 금액은 달러($)라 서로 더하지 않습니다</div>

  <div class="todo">한눈에 &nbsp;7일 광고비 <b>${wonT(t7.cost)}</b> · GFA 홈페이지 방문 <b>${int(t7.f.visits)}</b> · 접수 <b class="${num(t7.f.leads) ? "" : "bad"}">${int(t7.f.leads)}건</b>${
    prev ? ` · 가장 크게 빠지는 곳은 ${prev.short || prev.label} ${int(prev.v)}명 → ${steps[drop].label} ${int(steps[drop].v)}명` : ""
  }${missing ? `<span class="warn">어제 ${mdw(yday)} GFA 수치가 아직 들어오지 않았습니다 · 마지막 수집 ${collectedFor}</span>` : ""}</div>

  <div class="sec">어제 Naver 광고<em>${yday}(${dowLabel(yday)}) 하루 · 원</em></div>
  ${tiles(naver.yesterday, missing)}

  <div class="sec">최근 7일<em>${esc(weekNotes.join(" · "))}</em></div>
  ${tiles(W, false)}
  <h2>일자별<em>광고비·노출·클릭은 네이버 집계, 방문·접수는 홈페이지 자체 측정</em></h2>
  ${daily(naver, yday, missing)}

  <div class="sec">GFA 흐름<em>최근 7일 · 광고를 본 사람이 어디까지 왔나</em></div>
  ${funnel(naver, missing)}

  <div class="sec">GFA 소재별<em>최근 7일 · 클릭률 높은 순${adsetNote(W)}</em></div>
  ${creatives(naver)}

  <h2>검색광고<em>최근 7일 · 지출한 캠페인</em></h2>
  ${searchLine(naver)}

  <div class="foot">
    <b>단위는 원(₩)</b>입니다. 1·2장 Meta 금액(달러)과 더하거나 비교하지 않습니다.<br />
    <b>광고비·노출·클릭</b>은 네이버 집계, <b>방문·신청서·접수</b>는 홈페이지가 직접 센 GFA 링크 방문이라 클릭 수와 맞지 않을 수 있습니다.<br />
    <b>접수</b>는 마지막으로 GFA 광고를 타고 들어와 남긴 접수(작성 중·오류 제외), <b>첫 유입 기준</b>은 처음 들어온 경로가 GFA인 접수입니다.<br />
    검색광고는 방문·접수를 따로 가려내지 못합니다.${noConv ? " 네이버 자체 전환 집계는 전환 추적 설치 전이라 0입니다." : ""}
  </div>
</body></html>`;
  return { html, gfaCollected: !missing };
}

function adsetNote(W) {
  const sets = (W.gfaAdsets || []).filter((a) => num(a.cost) > 0);
  if (sets.length === 1 && num(sets[0].dailyBudget) > 0) return ` · 광고그룹 하루 ${wonT(sets[0].dailyBudget)}`;
  if (sets.length > 1) return ` · 광고그룹 ${sets.length}개`;
  return "";
}

function shiftDay(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
