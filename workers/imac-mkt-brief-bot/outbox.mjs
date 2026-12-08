// 보고를 보내거나 소급 생성할 때마다 카드와 숫자를 PC 보관함이 읽는 자리에 남긴다.
//   ~/pola-reports/outbox/day1/<kind>/<periodKey>/card-N.png · data.json · raw.json
// 임시 폴더에 다 쓴 뒤 이름 바꾸기로 한 번에 놓는다. 읽는 쪽이 반쯤 쓴 폴더를 보지 않게 하려는 것이다.
// 텔레그램 chat id·토큰은 어디에도 넣지 않는다.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dailyPeriod, isYmd } from "./period.mjs";

export const BRAND = "day1";

// 네 고객사 공통: POLA_REPORTS_ROOT(기본 ~/pola-reports) 아래 outbox·notes·clients.json
export const reportsRoot = () => process.env.POLA_REPORTS_ROOT || path.join(os.homedir(), "pola-reports");
export const outboxRoot = () => path.join(reportsRoot(), "outbox", BRAND);
export const notesRoot = () => path.join(reportsRoot(), "notes", BRAND);

const num = (v) => Number(v) || 0;
const round = (v, d) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

// 광고 접수 = D1 접수 가운데 Source 가 meta 인 것(Meta 입력양식·랜딩).
// 일간 2장 「그중 Meta 광고」(워커 byBudget.meta)와 같은 기준이다. instagram_mkt(오가닉)는 넣지 않는다
export const isAdLeadSource = (source) => String(source || "").toLowerCase() === "meta";

export function adLeadsOf(brief) {
  return (brief?.leads?.bySource || [])
    .filter((r) => isAdLeadSource(r.source))
    .reduce((a, r) => a + num(r.n), 0);
}

// 지출은 일간 카드와 같은 ads.summary(트래픽 캠페인 포함)다. ads.daily 는 잠재고객 캠페인만이라 쓰지 않는다
export function totalsOf(brief) {
  if (!brief) return null;
  const ads = brief.ads || {};
  const s = ads.available === false ? null : ads.summary || {};
  const leadsOk = Boolean(brief.leads) && !brief.leads.error;
  const spend = s ? round(num(s.spend), 2) : null;
  const impressions = s ? num(s.impressions) : null;
  const linkClicks = s ? num(s.linkClicks) : null;
  const adLeads = leadsOk ? adLeadsOf(brief) : null;
  return {
    spend,
    metaLeads: s ? num(s.leads) : null,
    adLeads,
    allLeads: leadsOk ? num(brief.leads.total) : null,
    cpl: spend !== null && adLeads > 0 ? round(spend / adLeads, 2) : null,
    impressions,
    linkClicks,
    // 클릭률은 링크 클릭 ÷ 노출, 0~1 비율이다(0.0344 = 3.44%, 네 고객사 공통 확정 2026-11-20)
    ctr: impressions > 0 ? round(linkClicks / impressions, 4) : null,
    cpm: impressions > 0 ? round((spend / impressions) * 1000, 2) : null,
  };
}

// 캠페인별. D1 접수에는 Meta 캠페인 이름이 일정하게 남지 않아 캠페인 단위 광고 접수는 알 수 없다(null).
// 그래서 캠페인 단가는 Meta 리드 기준이고 cplBasis 로 밝힌다
export function segmentsOf(cur, cmp) {
  const list = (b) => (Array.isArray(b?.ads?.campaigns) ? b.ads.campaigns : []);
  const key = (c) => String(c.id || c.name || "");
  const prev = new Map(list(cmp).map((c) => [key(c), c]));
  const row = (c, p) => {
    const spend = round(num(c?.spend), 2);
    const metaLeads = num(c?.leads);
    const cSpend = p ? round(num(p.spend), 2) : null;
    const cLeads = p ? num(p.leads) : null;
    return {
      name: String(c?.name || p?.name || ""),
      objective: String(c?.objective || p?.objective || ""),
      spend,
      adLeads: null,
      metaLeads,
      cpl: metaLeads > 0 ? round(spend / metaLeads, 2) : null,
      compareSpend: cSpend,
      compareMetaLeads: cLeads,
      compareCpl: cLeads > 0 ? round(cSpend / cLeads, 2) : null,
      cplBasis: "metaLeads",
    };
  };
  const seen = new Set();
  const out = [...list(cur)]
    .sort((a, b) => num(b.spend) - num(a.spend))
    .map((c) => {
      seen.add(key(c));
      return row(c, prev.get(key(c)));
    });
  for (const p of list(cmp)) if (!seen.has(key(p)) && num(p.spend) > 0) out.push(row(null, p));
  return out;
}

/* ────────────────────────── 환율 ────────────────────────── */

// 원화 환산 공통 기준: Frankfurter(ECB, 키 없음)의 기간 마지막 날 환율. 휴일이면 직전 영업일 값이 온다.
// 못 받으면 null 로 두고 고정 환율을 넣지 않는다. 데이원 카드는 일간과 같이 USD 만 쓰고 보관함에만 남긴다
const fxMemo = new Map();
export async function fetchFx(date) {
  if (process.env.POLA_FX_OFFLINE === "1" || !isYmd(date)) return null;
  if (fxMemo.has(date)) return fxMemo.get(date);
  let fx = null;
  try {
    const r = await fetch(`https://api.frankfurter.dev/v1/${date}?from=USD&to=KRW`, { signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const j = await r.json();
      const rate = Number(j?.rates?.KRW);
      if (rate > 500 && rate < 3000 && isYmd(j?.date)) fx = { usdKrw: round(rate, 2), date: j.date, source: "frankfurter-ecb" };
    }
  } catch {
    fx = null;
  }
  fxMemo.set(date, fx);
  return fx;
}

/* ────────────────────────── 원천 데이터 정리 ────────────────────────── */

// 브리프는 건수만 담지만, 나중에 필드가 늘어도 개인정보가 보관함으로 새지 않게 한 번 더 거른다
const PII_KEY = /(phone|mobile|^tel|email|address|customer|contact|이름|연락처|전화|주소)/i;
const PHONE = /01[016789][-\s.]?\d{3,4}[-\s.]?\d{4}/g;

export function sanitizeRaw(v) {
  if (Array.isArray(v)) return v.map(sanitizeRaw);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (!PII_KEY.test(k)) out[k] = sanitizeRaw(x);
    return out;
  }
  return typeof v === "string" ? v.replace(PHONE, "[전화번호]") : v;
}

/* ────────────────────────── 쓰기 ────────────────────────── */

// sent 는 무엇도 덮지 못하고, failed 는 소급·시험이, 소급 기록은 시험이 덮지 못한다(네 고객사 공통)
const RANK = { test: 0, backfill: 1, failed: 2, sent: 3 };

function existingStatus(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "data.json"), "utf8")).status || null;
  } catch {
    return null;
  }
}

export function writeOutbox({ kind, periodKey, pngs = [], data, raw, root = outboxRoot() }) {
  if (!/^(daily|weekly|monthly)$/.test(kind)) throw new Error(`알 수 없는 kind: ${kind}`);
  if (!/^\d{4}-\d{2}(-\d{2})?$/.test(periodKey)) throw new Error(`잘못된 periodKey: ${periodKey}`);
  if (!(data?.status in RANK)) throw new Error(`잘못된 status: ${data?.status}`);
  const parent = path.join(root, kind);
  const dir = path.join(parent, periodKey);
  const before = existingStatus(dir);
  if (before && RANK[before] > RANK[data.status]) return { written: false, dir, reason: `기존 ${before} 기록 유지` };

  fs.mkdirSync(parent, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const tmp = path.join(parent, `.tmp-${periodKey}-${stamp}`);
  fs.mkdirSync(tmp);
  try {
    pngs.forEach((p, i) => fs.copyFileSync(p, path.join(tmp, `card-${i + 1}.png`)));
    fs.writeFileSync(path.join(tmp, "data.json"), `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.writeFileSync(path.join(tmp, "raw.json"), JSON.stringify(sanitizeRaw(raw ?? null)), "utf8");
    if (fs.existsSync(dir)) {
      // 폴더는 다른 폴더 위로 이름을 바꿀 수 없어 옛 것을 비켜 둔 뒤 바꾼다
      const old = path.join(parent, `.old-${periodKey}-${stamp}`);
      fs.renameSync(dir, old);
      fs.renameSync(tmp, dir);
      fs.rmSync(old, { recursive: true, force: true });
    } else {
      fs.renameSync(tmp, dir);
    }
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  return { written: true, dir };
}

// 보관함 data.json 한 장(공통 형식 schema 1). 모르는 값은 null 로 둔다
export function buildData({ p, status, sentAt = null, cards, cardTitles, cur, cmp, segments, messageIds = [], error = null, notesUsed, fx = null, extra = {} }) {
  return {
    schema: 1,
    brand: BRAND,
    kind: p.kind,
    periodKey: p.periodKey,
    period: { start: p.start, end: p.end },
    compare: { ...p.compare },
    status,
    sentAt,
    generatedAt: isoKst(),
    cards,
    cardTitles,
    currency: "USD",
    totals: totalsOf(cur),
    compareTotals: totalsOf(cmp),
    segments: segments ?? segmentsOf(cur, cmp),
    messageIds,
    error,
    notesUsed: notesUsed || { plan: false, changes: 0 },
    fx,
    adLeadsBasis: "D1 접수 중 Source=meta, Meta 입력양식·랜딩. 일간 2장 「그중 Meta 광고」와 같은 기준",
    ...extra,
  };
}

// 2026-11-23T10:03:12+09:00 형식
export function isoKst(ms = Date.now()) {
  return `${new Date(ms + 9 * 3600000).toISOString().slice(0, 19)}+09:00`;
}

// 일간 보고 기록. 비교는 카드의 「최근 7일」(어제 포함)이고 compareTotals 는 그 7일 합계다
export async function writeDailyOutbox({ yday, day, week, pngs, status, messageIds, error, root }) {
  const base = dailyPeriod(yday);
  const r = week?.range || {};
  const p = isYmd(r.startDate) && isYmd(r.endDate) ? { ...base, compare: { start: r.startDate, end: r.endDate, label: base.compare.label } } : base;
  const data = buildData({
    p,
    status,
    sentAt: status === "sent" ? isoKst() : null,
    cards: pngs.length,
    cardTitles: ["광고 효율 브리핑", "노출 대상과 접수 고객", "Naver 광고"].slice(0, pngs.length),
    cur: day,
    cmp: week,
    messageIds: Array.isArray(messageIds) ? messageIds : messageIds ? [messageIds] : [],
    error,
    fx: await fetchFx(yday),
  });
  return writeOutbox({ kind: "daily", periodKey: yday, pngs, data, raw: { day, week }, root });
}
