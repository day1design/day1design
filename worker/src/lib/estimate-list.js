// 관리자 「상담신청」 목록을 페이지 단위로 내보내는 요약 색인 + 엑셀(CSV).
//
// 예전에는 화면을 열 때마다 접수 전체(건당 74항목, 약 1.8MB)를 받아 화면에서 걸렀다.
// 이제 워커가 목록·필터·통계에 필요한 항목만 뽑은 색인을 두고, 화면은 조건에 맞는
// 한 페이지·통계 숫자만 받는다. 엑셀은 워커가 CSV 를 만들어 보낸다.
//
// 🔴 무효화는 지우기가 아니라 버전이다. Estimates 의 INSERT·UPDATE·DELETE 마다 D1 트리거가
// DomainRevisions(day1design, 'estimates') 의 version 을 올린다(migrations/0107). 요청마다 그 한 행을
// 읽어 캐시 키·ETag 에 넣으므로, 쓰기는 버전만 올리고 다시 만드는 일은 다음 요청이 한 번만 한다.
// (예전 CrmDataRevisions 는 광고 통계·GA4·KPI 저장도 올려서 접수가 그대로여도 색인을 다시 만들었다.)
// caches.default.delete 는 콜로마다 따로라 다른 지역에 닿지 않지만 버전 키는 어디서나 바로 바뀐다.
//
// 필터·통계·배지·CSV 계산은 site/admin/estimates.js 가 전체 목록으로 하던 것과 같아야 한다.
// 채널 표는 관리자 화면 배지와 같은 표이고 tests/estimate-list.test.mjs 가 두 벌을 비교한다.
import { json, jsonError } from "./response.js";
import { edgeCacheGet, edgeCachePut } from "./edge-cache.js";
import {
  BUDGET_BANDS,
  budgetTextOf,
  estimateBudget,
} from "./estimate-budget.js";

const TENANT = "day1design";
// 응답·재료의 모양이 바뀌면 올린다(캐시 키·ETag·R2 재료에 들어가 옛 것을 쓰지 않게 한다)
// 2: 버전 출처를 DomainRevisions 로 바꿨다(옛 CrmDataRevisions 번호로 만든 캐시와 섞이지 않게).
// 3: slim 행에 FirstSource·MetaForm 을 더했다(옛 ETag 로 304 를 받아 예전 행을 계속 쓰지 않게).
const FORMAT = 3;
export const ESTIMATE_INDEX_TTL = 1800; // 버전 키라 오래 둬도 옛 값을 내지 않는다
export const ESTIMATE_INDEX_MAX = 5000;
export const EXPORT_MAX = 5000;
export const EXPORT_CSV_TTL = 60;
export const EXPORT_R2_KEY = "admin-cache/estimates-export.json";
export const PAGE_LIMIT_DEFAULT = 50;
export const PAGE_LIMIT_MAX = 100;

// 목록 한 줄을 그리는 데 쓰는 항목(estimateRowHtml · sourceBadges · rowBookingHtml)
const ROW_FIELDS = [
  "Name",
  "Phone",
  "Email",
  "Status",
  "SubmittedAt",
  "SpaceType",
  "SpaceSize",
  "Schedule",
  "Branch",
  "Source",
  "FirstSource",
  "FirstReferrer",
  "FirstInflowApp",
  "Referral",
  "Campaign",
  "ConsultAt",
  "ConsultCancelledAt",
  "ConsultBranch",
];
// 색인에 남기는 항목: 줄 항목 + 검색에만 쓰는 주소. 예산 계산에 쓴 Detail 원문은 남기지 않는다.
const INDEX_FIELDS = [...ROW_FIELDS, "Address"];
// 엑셀 재료: 엑셀 열 + 검색(Referral)·예산(EstimateAmount)에 쓰는 항목만. UserAgent·Fbc 같은 무거운 열은 읽지 않는다.
const EXPORT_FIELDS = [
  "SubmittedAt",
  "Source",
  "Name",
  "Phone",
  "Email",
  "Address",
  "AddressDetail",
  "SpaceSize",
  "Schedule",
  "Detail",
  "Branch",
  "Status",
  "Assignee",
  "Memo",
  "Campaign",
  "Referral",
  "EstimateAmount",
  "MetaLeadId",
  "MetaFieldData",
];
// 유입통계(analytics.js)가 접수 행에서 읽는 항목. FirstSource 는 접수관리 채널 집계와 같은 첫 유입 기준용이다.
const SLIM_FIELDS = [
  "SubmittedAt",
  "Status",
  "Source",
  "Campaign",
  "Branch",
  "FirstSource",
];
// meta-lead.js 가 Meta 잠재고객 폼 접수에 고정으로 심는 Referral 값. 홈페이지 폼 접수에는 이 값이 없다.
const META_FORM_REFERRAL = "Meta 광고";

// ── 채널 표: site/admin/estimates.js 의 같은 이름 표와 같다 ──
const SOURCE_LABEL_MAP = {
  homepage: "홈페이지",
  manual: "직접 등록",
  instagram_official: "인스타 오피셜",
  instagram_mkt: "인스타 마케팅",
  viral_blog: "바이럴 블로그",
  viral_insta: "바이럴 인스타",
  viral_threads: "바이럴 스레드",
  viral_page: "바이럴 페이지",
  viral_clip: "바이럴 클립",
  meta: "Meta",
  google: "Google",
  naver: "Naver",
  naver_gfa: "네이버 GFA",
  youtube: "YouTube",
  kakao: "Kakao",
  referral: "Referral",
  other: "기타",
};
const NAVER_SERVICE_LABELS = [
  [/(^|\.)search\.naver\.com$/, "네이버검색"],
  [/(^|\.)blog\.naver\.com$/, "네이버블로그"],
  [/(^|\.)blog\.naverblogwidget\.com$/, "네이버블로그"],
  [/(^|\.)place\.naver\.com$/, "네이버플레이스"],
  [/(^|\.)cafe\.naver\.com$/, "네이버카페"],
  [/(^|\.)shopping\.naver\.com$/, "네이버쇼핑"],
];

export function sourceKey(src) {
  const s = String(src || "homepage").toLowerCase();
  return SOURCE_LABEL_MAP[s] ? s : "other";
}

export function sourceLabelDetailed(key, referrerHost) {
  if (key !== "naver") return SOURCE_LABEL_MAP[key];
  const host = String(referrerHost || "")
    .trim()
    .toLowerCase();
  for (const [re, label] of NAVER_SERVICE_LABELS) {
    if (re.test(host)) return label;
  }
  return SOURCE_LABEL_MAP[key];
}

// 채널 집계는 첫 유입(FirstSource) 기준, 없으면 끝(Source). 네이버는 첫 진입 호스트로 가른다.
export function channelEntry(r) {
  const raw =
    String(r?.FirstSource || "").trim() ||
    String(r?.Source || "homepage").trim();
  const key = sourceKey(raw);
  if (key === "naver") {
    return { key, label: sourceLabelDetailed(key, r?.FirstReferrer) };
  }
  if (key === "homepage") return { key, label: "홈페이지(직접)" };
  return { key, label: SOURCE_LABEL_MAP[key] };
}

// 마케팅 슬러그(/go/) 경유: 리다이렉트가 utm_campaign 을 라벨과 같은 값으로 심는다
export function isSlugLead(r) {
  const referral = String(r?.Referral || "").trim();
  const campaign = String(r?.Campaign || "").trim();
  return Boolean(referral) && referral === campaign;
}

// ── 예산 통계 키: 관리자 화면 예산 막대와 같다 ──
export const BUDGET_KEYS = [
  ...BUDGET_BANDS.map((b) => b.key),
  "bundecided",
  "bcheck",
  "bnone",
];

function budgetBucketKey(b) {
  if (b.band >= 0) return BUDGET_BANDS[b.band].key;
  if (b.kind === "undecided") return "bundecided";
  return b.kind === "unclear" ? "bcheck" : "bnone";
}

// 「N회접수」: 같은 고객(연락처 숫자 → 이메일 → 이름) 안에서 몇 번째 접수인가
function customerKey(r) {
  const phone = String(r.Phone || "").replace(/\D/g, "");
  if (phone) return `p:${phone}`;
  const email = String(r.Email || "")
    .trim()
    .toLowerCase();
  if (email) return `e:${email}`;
  return `n:${String(r.Name || "")
    .trim()
    .toLowerCase()}`;
}

// 목록 순서: 접수 시각 문자열 내림차순, 같으면 id 내림차순(키셋 커서의 기준)
function listOrder(a, b) {
  const sa = String(a.SubmittedAt ?? "");
  const sb = String(b.SubmittedAt ?? "");
  if (sa !== sb) return sa < sb ? 1 : -1;
  const ia = String(a.id ?? "");
  const ib = String(b.id ?? "");
  return ia === ib ? 0 : ia < ib ? 1 : -1;
}

function kstDay(iso) {
  if (!iso) return "날짜 없음";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "날짜 없음";
  return new Date(t + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function sortedListed(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.id && r.Status !== "작성중")
    .sort(listOrder);
}

/**
 * 접수 행(id + 컬럼, 기존 GET /api/estimates 의 records 와 같은 모양) → 요약 색인.
 * 작성중은 빼고, 목록 순서로 정렬하고, 상한을 넘으면 최근 max 건만 남긴다.
 */
export function buildEstimateIndex(
  rows,
  { max = ESTIMATE_INDEX_MAX, now = Date.now() } = {},
) {
  const sorted = sortedListed(rows);
  const truncated = sorted.length > max;
  const kept = truncated ? sorted.slice(0, max) : sorted;
  // 관리자 화면 buildSessionMap 과 같은 계산(같은 비교식·같은 입력 순서)
  const sessionNo = new Map();
  const counts = new Map();
  [...kept]
    .sort((a, b) => new Date(a.SubmittedAt || 0) - new Date(b.SubmittedAt || 0))
    .forEach((r) => {
      const key = customerKey(r);
      const n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      sessionNo.set(r.id, n);
    });
  const entries = kept.map((r) => {
    const entry = { id: r.id };
    for (const f of INDEX_FIELDS) entry[f] = r[f] ?? null;
    const budget = estimateBudget(r);
    const channel = channelEntry(r);
    entry.Budget = { band: budget.band, kind: budget.kind };
    entry.SessionNo = sessionNo.get(r.id) || 1;
    entry._b = budgetBucketKey(budget);
    entry._m = budget.kind === "manual" ? 1 : 0;
    entry._ck = channel.key;
    entry._cl = channel.label;
    entry._sl = isSlugLead(r) ? 1 : 0;
    entry._pd = String(r.Phone || "").replace(/\D/g, "");
    return entry;
  });
  return {
    format: FORMAT,
    builtAt: new Date(now).toISOString(),
    truncated,
    entries,
  };
}

/** 요청 인자 → 조회 조건. 형식이 틀린 값은 error 로 돌려 400 으로 끊는다. */
export function parseListParams(searchParams) {
  const get = (k) => String(searchParams.get(k) || "");
  const out = {
    status: get("status").slice(0, 80),
    tab: get("tab"),
    from: get("from"),
    to: get("to"),
    q: get("q").trim().slice(0, 100).toLowerCase(),
    budget: get("budget"),
    limit: PAGE_LIMIT_DEFAULT,
    cursor: get("cursor"),
  };
  if (out.tab && out.tab !== "meta" && out.tab !== "homepage")
    return { error: "Invalid tab" };
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  if ((out.from && !ymd.test(out.from)) || (out.to && !ymd.test(out.to)))
    return { error: "Invalid range" };
  if (out.budget && !BUDGET_KEYS.includes(out.budget))
    return { error: "Invalid budget" };
  if (out.cursor && (out.cursor.length > 120 || !out.cursor.includes("|")))
    return { error: "Invalid cursor" };
  const limit = Number.parseInt(get("limit"), 10);
  if (Number.isFinite(limit))
    out.limit = Math.min(PAGE_LIMIT_MAX, Math.max(1, limit));
  return out;
}

// 관리자 화면 filtered() 와 같은 조건. 날짜는 KST 하루 경계(화면이 현지 시각 KST 로 계산하던 값)다.
// 행에는 _pd(연락처 숫자)가 있어야 한다(색인·엑셀 재료 모두 미리 계산해 둔다).
function matchRows(rows, p) {
  const fromTs = p.from ? Date.parse(`${p.from}T00:00:00+09:00`) : null;
  const toTs = p.to ? Date.parse(`${p.to}T23:59:59+09:00`) : null;
  const q = p.q || "";
  // 숫자로만 찾으면 하이픈 없이 적어도 연락처가 걸리게 한다(010-1234-5678 ← 01012345678)
  const qDigits = /^[\d\s.\-]+$/.test(q) ? q.replace(/\D/g, "") : "";
  return rows.filter((r) => {
    if (p.status && r.Status !== p.status) return false;
    const isMeta = String(r.Source || "").toLowerCase() === "meta";
    if (p.tab === "meta" && !isMeta) return false;
    if (p.tab === "homepage" && isMeta) return false;
    if (fromTs || toTs) {
      const t = Date.parse(r.SubmittedAt || "");
      if (Number.isNaN(t)) return false;
      if (fromTs && t < fromTs) return false;
      if (toTs && t > toTs) return false;
    }
    if (q) {
      const hay =
        `${r.Name} ${r.Phone} ${r.Address} ${r.Email} ${r.Campaign || ""} ${r.Referral || ""}`.toLowerCase();
      if (!hay.includes(q) && !(qDigits.length >= 3 && r._pd.includes(qDigits)))
        return false;
    }
    return true;
  });
}

// 고른 예산 구간이 지금 조건에서 비면 필터를 푼다(화면 renderBudgetStats 와 같은 규칙)
function budgetFilteredList(base, budget) {
  const effective = budget && base.some((e) => e._b === budget) ? budget : "";
  return {
    budget: effective,
    list: effective ? base.filter((e) => e._b === effective) : base,
  };
}

function pageRow(e) {
  const row = { id: e.id };
  for (const f of ROW_FIELDS) {
    const v = e[f];
    if (v !== null && v !== undefined && v !== "") row[f] = v;
  }
  row.Budget = e.Budget;
  row.SessionNo = e.SessionNo;
  return row;
}

/** 목록 한 페이지: 키셋 커서(SubmittedAt|id) 다음부터 limit 건. */
export function queryEstimatePage(index, params) {
  const { budget, list } = budgetFilteredList(
    matchRows(index.entries, params),
    params.budget,
  );
  let start = 0;
  if (params.cursor) {
    const cut = params.cursor.lastIndexOf("|");
    const at = {
      SubmittedAt: params.cursor.slice(0, cut),
      id: params.cursor.slice(cut + 1),
    };
    start = list.findIndex((e) => listOrder(e, at) > 0);
    if (start < 0) start = list.length;
  }
  const limit = Math.min(
    PAGE_LIMIT_MAX,
    Math.max(1, params.limit || PAGE_LIMIT_DEFAULT),
  );
  const slice = list.slice(start, start + limit);
  const last = slice[slice.length - 1];
  // 날짜 묶음 머리의 「N건」은 그 날 조건에 맞는 전체 건수다(페이지에 일부만 와도 같은 숫자)
  const wanted = new Set(slice.map((e) => kstDay(e.SubmittedAt)));
  const days = {};
  for (const e of list) {
    const d = kstDay(e.SubmittedAt);
    if (wanted.has(d)) days[d] = (days[d] || 0) + 1;
  }
  return {
    records: slice.map(pageRow),
    total: list.length,
    nextCursor:
      start + slice.length < list.length
        ? `${String(last.SubmittedAt ?? "")}|${last.id}`
        : "",
    budget,
    days,
    truncated: index.truncated,
  };
}

/** 「어디서 왔나」·「얼마를 생각하나」 막대와 「현재 조건 N건」 숫자. 예산 필터는 적용하지 않는다. */
export function estimateListStats(index, params) {
  const base = matchRows(index.entries, params);
  const channels = new Map();
  const budget = Object.fromEntries(BUDGET_KEYS.map((k) => [k, 0]));
  let slug = 0;
  let manual = 0;
  for (const e of base) {
    const item = channels.get(e._cl) || { key: e._ck, label: e._cl, count: 0 };
    item.count += 1;
    channels.set(e._cl, item);
    if (e._sl) slug += 1;
    budget[e._b] += 1;
    if (e._m) manual += 1;
  }
  return {
    total: base.length,
    channels: [...channels.values()].sort((a, b) => b.count - a.count),
    slug,
    budget,
    budgetManual: manual,
    truncated: index.truncated,
  };
}

/** 유입통계용 가벼운 행: 그 화면이 읽는 항목과 Meta 잠재고객 폼 표지만(빈 값은 뺀다) */
export function estimateSlimRows(index) {
  return index.entries.map((e) => {
    const row = {};
    for (const f of SLIM_FIELDS) {
      const v = e[f];
      if (v !== null && v !== undefined && v !== "") row[f] = v;
    }
    // 잠재고객 폼은 홈페이지를 거치지 않아 방문자 대비 전환율에서 빠져야 한다
    if (e.Referral === META_FORM_REFERRAL) row.MetaForm = 1;
    return row;
  });
}

/** 수기 등록 전 같은 연락처(숫자만 비교) 확인. 가장 최근 접수 한 건. */
export function findEstimateByPhone(index, phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  const e = index.entries.find((x) => x._pd === digits);
  return e ? { id: e.id, Name: e.Name, SubmittedAt: e.SubmittedAt } : null;
}

// 상세 「N회 접수」(GET /api/estimates/:id/history): 연락처 숫자가 같거나 이메일이 같은 접수를 오래된 순으로 센다.
// 예전 memos.js 가 접수 전체에서 하던 비교식·응답 모양 그대로다. current 는 색인에 없는 접수를 열었을 때의 Phone·Email.
function historyOrder(a, b) {
  const sa = String(a.SubmittedAt ?? "");
  const sb = String(b.SubmittedAt ?? "");
  if (sa !== sb) return sa < sb ? -1 : 1;
  const ia = String(a.id ?? "");
  const ib = String(b.id ?? "");
  return ia === ib ? 0 : ia < ib ? -1 : 1;
}

export function historyFromIndex(index, estimateId, current = null) {
  const me = current || index.entries.find((e) => e.id === estimateId) || {};
  const phone = String(me.Phone || "").replace(/\D/g, "");
  const email = String(me.Email || "")
    .trim()
    .toLowerCase();
  if (!phone && !email) return { sessionNo: 1, previous: [] };

  const matched = index.entries
    .filter((e) => {
      if (phone && e._pd === phone) return true;
      const em = String(e.Email || "")
        .trim()
        .toLowerCase();
      return Boolean(email && em && em === email);
    })
    .sort(historyOrder);
  const sessionNo =
    matched.findIndex((e) => e.id === estimateId) + 1 || matched.length;
  const previous = matched
    .filter((e) => e.id !== estimateId)
    .map((e) => ({
      id: e.id,
      submittedAt: e.SubmittedAt || "",
      source: e.Source || "homepage",
      status: e.Status || "",
      branch: e.Branch || "",
      spaceType: e.SpaceType || "",
      spaceSize: e.SpaceSize || "",
    }))
    .sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1)); // 최신이 위
  return {
    sessionNo,
    total: matched.length,
    previous,
    previousLatest: previous[0] || null,
  };
}

// ── 엑셀(CSV): 관리자 화면 exportFilteredCsv 를 그대로 옮겼다(열·순서·형식이 바이트까지 같아야 한다) ──
const EXPORT_AD_SOURCES = new Set([
  "meta",
  "instagram_ad",
  "facebook_ad",
  "naver_gfa",
]);
const KST_MINUTE = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Seoul",
  dateStyle: "short",
  timeStyle: "short",
});

function fmtDateTime(iso) {
  if (!iso) return "—";
  try {
    return KST_MINUTE.format(new Date(iso));
  } catch {
    return iso;
  }
}

// Meta 폼 질문 key → 사람이 읽는 라벨: `가용_예산(안내문)` → `가용 예산`
function formLabel(question) {
  const cleaned = String(question || "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/_+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || String(question || "");
}

// 표준 필드로 흡수되지 않은 폼 응답만 { 질문: 답변 }
function metaAnswerMap(r) {
  let parsed = [];
  try {
    parsed = JSON.parse(r.MetaFieldData || "[]");
  } catch {
    return {};
  }
  if (!Array.isArray(parsed)) return {};
  const map = {};
  for (const p of parsed) {
    if (p && p.q && p.a && !p.f) map[String(p.q)] = String(p.a);
  }
  return map;
}

// 긴 요청 내용도 엑셀에서 행이 길어지지 않게 줄바꿈은 « / »로 이어 한 줄로 넣는다
function csvEscape(v) {
  const s = (v == null ? "" : String(v))
    .replace(/\s*[\r\n]+\s*/g, " / ")
    .trim();
  if (/[",]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

// 연락처는 접수 경로마다 하이픈 유무가 달라 엑셀이 숫자로 바꿔 버린다 → 000-0000-0000
function exportPhone(value) {
  let d = String(value || "").replace(/\D/g, "");
  if (d.startsWith("82") && d.length >= 11) d = `0${d.slice(2)}`;
  if (!d.startsWith("0")) return String(value || "");
  if (d.length === 11) return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
  if (d.length === 10 && d.startsWith("02"))
    return `${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6)}`;
  if (d.length === 10) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 9 && d.startsWith("02"))
    return `${d.slice(0, 2)}-${d.slice(2, 5)}-${d.slice(5)}`;
  return String(value || "");
}

// 남기실 말씀: '가용예산:' 줄은 빼고, Meta 입력양식 접수는 비운다(매핑 안 된 질문은 뒤쪽 열로)
function exportMessage(r) {
  if (r.MetaLeadId || r.MetaFieldData) return "";
  return String(r.Detail || "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*가용\s*예산\s*[:：]/.test(line))
    .join("\n")
    .trim();
}

/** 접수 행 목록 → 엑셀용 CSV 문자열(BOM·CRLF 포함). 열은 데이원 구글 시트 순서. */
export function buildExportCsv(list) {
  const answerMaps = list.map(metaAnswerMap);
  const formCols = [];
  for (const map of answerMaps) {
    for (const question of Object.keys(map)) {
      if (!formCols.includes(question)) formCols.push(question);
    }
  }
  const headers = [
    "접수일시",
    "유입형태",
    "이름",
    "연락처",
    "이메일",
    "주소",
    "평형",
    "희망일정",
    "가용예산",
    "상담 희망 지점",
    "남기실 말씀",
    "상태",
    "담당자",
    "메모",
    "캠페인",
    ...formCols.map(formLabel),
  ];
  const rows = list.map((r, i) => {
    const srcKey = (r.Source || "homepage").toLowerCase();
    const inflow = EXPORT_AD_SOURCES.has(srcKey)
      ? "광고"
      : srcKey === "manual"
        ? "직접 등록"
        : "자연";
    return [
      fmtDateTime(r.SubmittedAt) || "",
      inflow,
      r.Name || "",
      exportPhone(r.Phone),
      r.Email || "",
      [r.Address, r.AddressDetail].filter(Boolean).join(" "),
      r.SpaceSize || "",
      r.Schedule || "",
      budgetTextOf(r),
      r.Branch || "지점 무관",
      exportMessage(r),
      r.Status || "",
      r.Assignee || "",
      r.Memo || "",
      r.Campaign || "",
      ...formCols.map((question) => answerMaps[i][question] || ""),
    ];
  });
  return `﻿${[headers, ...rows].map((row) => row.map(csvEscape).join(",")).join("\r\n")}`;
}

/** D1 행 → 엑셀 재료(열 이름 한 번 + 값 배열). 예산 구간 키·연락처 숫자는 미리 계산해 둔다. */
export function buildExportMaterial(
  rows,
  version,
  { max = EXPORT_MAX, now = Date.now() } = {},
) {
  const sorted = sortedListed(rows);
  const truncated = sorted.length > max;
  const kept = truncated ? sorted.slice(0, max) : sorted;
  const cols = ["id", ...EXPORT_FIELDS, "_b", "_pd"];
  return {
    format: FORMAT,
    version,
    builtAt: new Date(now).toISOString(),
    truncated,
    cols,
    rows: kept.map((r) => {
      const extra = {
        _b: budgetBucketKey(estimateBudget(r)),
        _pd: String(r.Phone || "").replace(/\D/g, ""),
      };
      return cols.map((c) => (c in extra ? extra[c] : (r[c] ?? null)));
    }),
  };
}

/** 엑셀 재료 + 조건 → { csv, count, truncated } */
export function exportFromMaterial(material, params) {
  const rows = material.rows.map((values) =>
    Object.fromEntries(material.cols.map((c, i) => [c, values[i]])),
  );
  const { list } = budgetFilteredList(matchRows(rows, params), params.budget);
  return {
    csv: buildExportCsv(list),
    count: list.length,
    truncated: material.truncated,
  };
}

// ── D1 읽기: 모두 idx_admin_kpi_estimate_intake(CrmTenantId, SubmittedAt, id)를 거꾸로 따라 읽는다(정렬용 임시 트리 없음) ──
export async function readListVersion(db) {
  try {
    const row = await db
      .prepare(
        "SELECT version FROM DomainRevisions WHERE tenant_id = ? AND domain = 'estimates'",
      )
      .bind(TENANT)
      .first();
    return Number(row?.version) || 0;
  } catch {
    // 0107 을 적용하기 전 DB. 번호 체계가 달라 같은 캐시 키를 쓰지 않도록 앞에 c 를 붙인다.
    const row = await db
      .prepare("SELECT version FROM CrmDataRevisions WHERE tenant_id = ?")
      .bind(TENANT)
      .first();
    return `c${Number(row?.version) || 0}`;
  }
}

async function readListedRows(db, fields, max) {
  const res = await db
    .prepare(
      `SELECT ${["id", ...fields].join(", ")} FROM Estimates
       WHERE CrmTenantId = '${TENANT}' AND COALESCE(Status, '') <> '작성중'
       ORDER BY SubmittedAt DESC, id DESC
       LIMIT ?`,
    )
    .bind(max + 1)
    .all();
  return res.results || [];
}

export const readIndexRows = (db, max = ESTIMATE_INDEX_MAX) =>
  readListedRows(db, [...INDEX_FIELDS, "Detail", "EstimateAmount"], max);
export const readExportRows = (db, max = EXPORT_MAX) =>
  readListedRows(db, EXPORT_FIELDS, max);

// ── 캐시 ──
// 같은 isolate 에 동시에 들어온 요청(같은 버전)은 D1 을 한 번만 읽는다
const building = new Map();
function once(key, make) {
  if (!building.has(key))
    building.set(
      key,
      make().finally(() => building.delete(key)),
    );
  return building.get(key);
}

/** 목록 색인: 엣지 캐시(버전 키) → 없으면 D1 한 번 */
export async function loadEstimateIndex(env, ctx, version) {
  const ns = `estimates:index:f${FORMAT}:v${version}`;
  const cached = await edgeCacheGet(ns);
  if (cached && Array.isArray(cached.entries)) return cached;
  return once(ns, async () => {
    const index = buildEstimateIndex(await readIndexRows(env.DB));
    await edgeCachePut(ns, index, ESTIMATE_INDEX_TTL, ctx);
    return index;
  });
}

/** 엑셀 재료: 비공개 R2(CRM_CACHE) 고정 key 하나. 버전이 같으면 R2 에서, 다르면 D1 한 번으로 다시 만들어 덮어쓴다. */
export async function loadExportMaterial(env, ctx, version) {
  const bucket = env.CRM_CACHE;
  if (bucket) {
    const object = await bucket.get(EXPORT_R2_KEY);
    if (object) {
      const meta = object.customMetadata || {};
      if (meta.version === String(version) && meta.format === String(FORMAT))
        return object.json();
      await object.body?.cancel?.(); // 옛 버전은 본문을 내려받지 않는다
    }
  }
  return once(`export:${version}`, async () => {
    const material = buildExportMaterial(await readExportRows(env.DB), version);
    if (bucket) {
      const task = bucket.put(EXPORT_R2_KEY, JSON.stringify(material), {
        httpMetadata: { contentType: "application/json" },
        customMetadata: {
          version: String(version),
          format: String(FORMAT),
          rows: String(material.rows.length),
        },
      });
      if (ctx?.waitUntil) ctx.waitUntil(task.catch(() => null));
      else await task.catch(() => null);
    }
    return material;
  });
}

// ── 응답: 버전 + 요청 인자로 ETag 를 만들고, 같으면 본문 없이 304 ──
function hashText(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function requestKey(url) {
  const p = new URLSearchParams(url.searchParams);
  p.sort();
  return hashText(p.toString());
}

function isNotModified(request, etag) {
  return String(request.headers.get("if-none-match") || "")
    .split(",")
    .some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

export const ESTIMATE_LIST_VIEWS = ["page", "stats", "export", "slim", "dup"];

/** GET /api/estimates?view=... (관리자 인증을 통과한 뒤에만 부른다) */
export async function handleEstimateListView(request, url, env, ctx) {
  const view = url.searchParams.get("view");
  if (!ESTIMATE_LIST_VIEWS.includes(view))
    return jsonError(400, "Invalid view");
  const params = parseListParams(url.searchParams);
  if (params.error) return jsonError(400, params.error);
  if (!env.DB) return jsonError(503, "Database unavailable");
  try {
    const version = await readListVersion(env.DB);
    const key = requestKey(url);
    const etag = `"f${FORMAT}-v${version}-${key}"`;
    // 브라우저가 받은 응답을 저장해 두었다가 다음에는 If-None-Match 로 묻는다(같으면 본문 없이 304)
    const headers = { etag, "cache-control": "private, no-cache" };
    if (isNotModified(request, etag))
      return new Response(null, { status: 304, headers });
    if (view === "export") {
      const ns = `estimates:csv:f${FORMAT}:v${version}:${key}`;
      let out = await edgeCacheGet(ns);
      if (!out || typeof out.csv !== "string") {
        out = exportFromMaterial(
          await loadExportMaterial(env, ctx, version),
          params,
        );
        await edgeCachePut(ns, out, EXPORT_CSV_TTL, ctx);
      }
      return new Response(out.csv, {
        headers: {
          ...headers,
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="dayone-estimates_${params.from || "all"}_to_${params.to || "all"}.csv"`,
          "x-export-count": String(out.count),
          "x-export-truncated": out.truncated ? "1" : "0",
          "access-control-expose-headers": "x-export-count, x-export-truncated",
        },
      });
    }
    const index = await loadEstimateIndex(env, ctx, version);
    let body;
    if (view === "page") {
      body = queryEstimatePage(index, params);
      // 처음 열 때·필터를 바꿀 때는 통계를 같은 응답에 싣는다(요청 한 번)
      if (url.searchParams.get("with") === "stats")
        body.stats = estimateListStats(index, params);
    } else if (view === "stats") body = estimateListStats(index, params);
    else if (view === "slim")
      body = { records: estimateSlimRows(index), truncated: index.truncated };
    else
      body = {
        match: findEstimateByPhone(index, url.searchParams.get("phone")),
      };
    return json({ ok: true, version, ...body }, { headers });
  } catch {
    return jsonError(500, "Lookup failed");
  }
}
