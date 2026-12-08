// ========== 상담신청 관리 ==========
// 목록은 페이지 단위로 받는다(워커 lib/estimate-list.js). rows 는 지금까지 받은 줄,
// detailCache 는 열어 본 접수의 전체 항목(GET /api/estimates/:id)이다.
let rows = [];
let listState = { total: 0, nextCursor: "", days: {}, truncated: false };
let lastStats = null;
let detailCache = {};
let selectedId = null;
let memoCache = {}; // { estimateId: [memos] }
let historyCache = {}; // { estimateId: history }
let budgetFilterKey = ""; // 예산 막대를 누르면 그 구간 접수만 카드로 본다

const body = document.getElementById("estBody");
const detail = document.getElementById("estDetail");

// 날짜·시각 칸은 오른쪽 끝 달력 아이콘을 정확히 겨눠야 달력이 열린다. 연·월·일
// 어디를 눌러도 열리게 받아 준다. 위임으로 달아 두면 계약 일시처럼 나중에
// 생기는 칸에도 그대로 걸린다.
detail?.addEventListener("click", (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || el.type !== "datetime-local") return;
  try {
    el.showPicker();
  } catch {
    /* 달력을 직접 못 여는 브라우저는 기본 동작에 맡긴다 */
  }
});
const detailModal = document.getElementById("estDetailModal");
const customerModal = document.getElementById("estCustomerModal");
const customerForm = document.getElementById("estCustomerForm");
const modalTitle = document.getElementById("estModalTitle");
const btnOpenCustomerEdit = document.getElementById("btnOpenCustomerEdit");
const btnSendSms = document.getElementById("btnSendSms");
const smsModal = document.getElementById("estSmsModal");
const smsForm = document.getElementById("estSmsForm");
const smsTo = document.getElementById("smsTo");
const smsTemplate = document.getElementById("smsTemplate");
const smsSubject = document.getElementById("smsSubject");
const smsContent = document.getElementById("smsContent");
const smsSubjectLen = document.getElementById("smsSubjectLen");
const smsContentLen = document.getElementById("smsContentLen");
const smsContentBytes = document.getElementById("smsContentBytes");
const smsHint = document.getElementById("smsHint");
let smsTemplatesCache = null;
const filterStatus = document.getElementById("filterStatus");
const sourceTabs = document.getElementById("sourceTabs");
let sourceTabKey = ""; // "" | "meta" | "homepage"
const filterSearch = document.getElementById("filterSearch");
const filterFrom = document.getElementById("filterFrom");
const filterTo = document.getElementById("filterTo");
const btnExportCsv = document.getElementById("btnExportCsv");
const periodSeg = document.getElementById("estPeriodSeg");
const rangePicker = document.getElementById("estRangePicker");

function syncModalLock() {
  const hasOpenModal =
    (detailModal && !detailModal.hidden) ||
    (customerModal && !customerModal.hidden) ||
    (smsModal && !smsModal.hidden);
  document.body.style.overflow = hasOpenModal ? "hidden" : "";
}

function openModal(el) {
  if (!el) return;
  el.hidden = false;
  syncModalLock();
}

function closeModal(el) {
  if (!el) return;
  el.hidden = true;
  syncModalLock();
}

function closeDetailModal() {
  closeModal(detailModal);
}

function closeCustomerModal() {
  closeModal(customerModal);
  if (customerForm) customerForm.innerHTML = "";
}

function closeSmsModal() {
  closeModal(smsModal);
}

detailModal
  ?.querySelectorAll("[data-est-close]")
  .forEach((el) => el.addEventListener("click", closeDetailModal));
customerModal
  ?.querySelectorAll("[data-customer-close]")
  .forEach((el) => el.addEventListener("click", closeCustomerModal));
smsModal
  ?.querySelectorAll("[data-sms-close]")
  .forEach((el) => el.addEventListener("click", closeSmsModal));
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (smsModal && !smsModal.hidden) {
    closeSmsModal();
    return;
  }
  if (customerModal && !customerModal.hidden) {
    closeCustomerModal();
    return;
  }
  if (detailModal && !detailModal.hidden) closeDetailModal();
});

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// 지점 배지 — 색은 상담 캘린더의 지점색과 같게 맞춘다(강남 파랑·판교 초록·
// 현장 주황). 목록을 훑을 때 어느 지점 건인지 글자를 읽지 않고 색으로 가른다.
const BRANCH_BADGE = {
  강남점: "badge branch-gangnam",
  판교점: "badge branch-pangyo",
  "고객 현장": "badge branch-onsite",
};
function branchBadge(b) {
  const label = String(b || "").trim();
  if (!label) return "";
  const cls = BRANCH_BADGE[label] || "badge branch-etc";
  return `<span class="${cls}">${escapeHtml(label)}</span>`;
}

function statusBadge(s) {
  const map = {
    접수대기: "badge status-pending",
    상담중: "badge status-contact",
    견적완료: "badge status-estimate",
    계약완료: "badge status-done",
    취소: "badge status-cancel",
    "고객 부재중": "badge status-pending",
    "진행불가 (예산/범위/지역/일정등)": "badge status-cancel",
    "전화상담 후 미진행": "badge status-muted",
    "전화상담 후 미팅예약": "badge status-done",
    "전화상담 후 대기중": "badge status-contact",
    보류: "badge status-muted",
    에디트팀: "badge status-handoff",
  };
  return `<span class="${map[s] || "badge"}">${escapeHtml(s || "—")}</span>`;
}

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
function sourceKey(src) {
  const s = String(src || "homepage").toLowerCase();
  return SOURCE_LABEL_MAP[s] ? s : "other";
}

// 네이버는 서비스별로 갈라서 보여준다 — "첫 Naver"만으로는 블로그를 보고 온 건지
// 통합검색으로 찾아온 건지 알 수 없어 어느 채널이 리드를 만드는지 판단이 안 된다.
// 판별 근거는 FirstReferrer 호스트(=꼬리표 앞부분)이며 이미 저장돼 있던 값이다.
const NAVER_SERVICE_LABELS = [
  [/(^|\.)search\.naver\.com$/, "네이버검색"],
  [/(^|\.)blog\.naver\.com$/, "네이버블로그"],
  [/(^|\.)blog\.naverblogwidget\.com$/, "네이버블로그"],
  [/(^|\.)place\.naver\.com$/, "네이버플레이스"],
  [/(^|\.)cafe\.naver\.com$/, "네이버카페"],
  [/(^|\.)shopping\.naver\.com$/, "네이버쇼핑"],
];
function sourceLabelDetailed(key, referrerHost) {
  if (key !== "naver") return SOURCE_LABEL_MAP[key];
  const host = String(referrerHost || "")
    .trim()
    .toLowerCase();
  for (const [re, label] of NAVER_SERVICE_LABELS) {
    if (re.test(host)) return label;
  }
  return SOURCE_LABEL_MAP[key];
}

// 첫 진입 출처 — Worker가 자체 트래커 SessionId 의 최초 page_view 에서 추출
function firstSourceBadge(src, referrerHost) {
  const key = sourceKey(src);
  const label = sourceLabelDetailed(key, referrerHost);
  const detail = referrerHost ? ` · ${referrerHost}` : "";
  return `<span class="src-badge src-actual src-first src-${key}" title="첫 진입 출처 (자체 트래커 SessionId 기준)${escapeHtml(detail)}">첫 ${escapeHtml(label)}</span>`;
}

// 마지막 진입 출처 — 폼 제출 시점의 utm/슬러그 쿠키 기반 (광고→폼 직접 이동 등)
function lastSourceBadge(src) {
  const key = sourceKey(src);
  return `<span class="src-badge src-actual src-last src-${key}" title="마지막 진입 출처 (폼 제출 직전 utm/쿠키 기준)">끝 ${escapeHtml(SOURCE_LABEL_MAP[key])}</span>`;
}

// 마케팅 슬러그 경유 유입 (/go/{slug} 단축링크). 슬러그는 리다이렉트 때
// utm_campaign 을 SourceLabel 과 같은 값으로 심으므로 Referral === Campaign 이면
// 슬러그 유입이다. Meta 리드는 Referral="Meta 광고" · Campaign=광고캠페인명이라 갈린다.
// (옛 폼의 고객 직접입력 값은 Campaign 이 비어 있어 역시 구분된다)
function isSlugLead(record) {
  const referral = String(record?.Referral || "").trim();
  const campaign = String(record?.Campaign || "").trim();
  return Boolean(referral) && referral === campaign;
}
// 검색어는 유입 주소 뒷부분(query)에 실려 온다. 네이버 query / 구글 q 등
// 검색엔진마다 파라미터 이름이 달라 후보를 순서대로 본다. 값이 없으면 빈 문자열
// — 검색엔진이 검색어를 안 실어 보내는 경우가 있어 "없음"이 정상 결과일 수 있다.
const SEARCH_QUERY_KEYS = ["query", "q", "search_query", "keyword", "wd"];
function extractSearchKeyword(refPath) {
  const raw = String(refPath || "");
  const qs = raw.indexOf("?");
  if (qs < 0) return "";
  try {
    const params = new URLSearchParams(raw.slice(qs + 1));
    for (const key of SEARCH_QUERY_KEYS) {
      const value = (params.get(key) || "").trim();
      if (value) return value;
    }
  } catch {}
  return "";
}

// 카드 목록에도 검색어를 노출한다 — 상세를 열지 않고 어떤 말로 찾아온 고객인지
// 훑을 수 있어야 검색 채널 판단이 된다. 검색어가 없으면 줄 자체를 안 그린다.
function cardKeywordHtml(r) {
  const keyword = extractSearchKeyword(r?.FirstRefPath);
  if (!keyword) return "";
  return `
        <span>
          <b>검색어</b>
          <em class="est-card-keyword">${escapeHtml(keyword)}</em>
        </span>`;
}

// 상세 모달의 유입 정보 — 첫 진입 주소 전체(호스트+뒷부분)와 검색어.
// 블로그 유입이면 "어느 글에서 왔는지"가 이 링크로 바로 열린다.
// RefPath 는 2026-08-11 부터 쌓이므로 그 이전 접수건은 호스트까지만 나온다.

// Meta 인스턴트폼 응답 원문(질문·답변 그대로). Meta 쪽 입력폼 질문이 바뀌어도
// 이 목록이 새 질문을 그대로 보여주므로 상담카드를 손볼 필요가 없다.
// 표준 8필드로 매핑된 항목(이름·연락처·공간 등)은 위쪽에 이미 나오므로 여기서는 생략한다.
// Meta 폼 질문 key 를 사람이 읽는 라벨로 정리한다.
// Meta 는 공백을 `_` 로 바꾸고 안내문을 괄호로 붙여 보낸다:
//   `가용_예산(프로젝트_방향성_설정을_위해_대략적으로_기입해주세요)` → `가용 예산`
function formLabel(question) {
  const cleaned = String(question || "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/_+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || String(question || "");
}

// 표준 요약 필드로 흡수되지 않은 폼 응답을 접수 정보 dl 의 **정식 항목**으로 편입한다.
// 질문 문구가 그대로 항목 라벨이 되므로, 폼을 조정하면 상담카드의 항목 구성도 같이 바뀐다.
// (D1 컬럼을 새로 만들지는 않는다 — 질문이 사라져도 죽은 컬럼이 남고, 통계·필터가 쓰는
//  기존 컬럼과 섞이면 접수 집계가 오염된다. 원본은 MetaFieldData JSON 한 곳에 있다.)
function metaFormRows(r) {
  let pairs = [];
  try {
    const parsed = JSON.parse(r.MetaFieldData || "[]");
    if (Array.isArray(parsed)) pairs = parsed;
  } catch {
    return "";
  }
  return pairs
    .filter((p) => p && p.q && p.a && !p.f)
    .map((p) => {
      const label = formLabel(p.q);
      const short = label.length > 24 ? `${label.slice(0, 24)}…` : label;
      return (
        `<dt class="form-dt" title="${escapeHtml(label)}">${escapeHtml(short)}</dt>` +
        `<dd>${escapeHtml(String(p.a))}</dd>`
      );
    })
    .join("");
}

function inflowDetailRows(r) {
  const host = String(r.FirstReferrer || "").trim();
  if (!host) return "";
  const path = String(r.FirstRefPath || "").trim();
  const keyword = extractSearchKeyword(path);
  const url = `https://${host}${path}`;
  const linkCell = path
    ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url.length > 90 ? url.slice(0, 90) + "…" : url)}</a>`
    : `${escapeHtml(host)} <span class="muted">(상세 주소는 2026-08-11 이전 접수라 미수집)</span>`;
  return `
          <dt>유입 링크</dt><dd class="est-inflow-link">${linkCell}</dd>
          ${keyword ? `<dt>검색어</dt><dd><b>${escapeHtml(keyword)}</b></dd>` : ""}`;
}

// 리퍼러가 지워져 출처가 미상인 접수에만 단서를 붙인다 — 이미 출처가 잡힌 건에는
// 뱃지를 늘리지 않는다. 네이버·카카오·인스타 인앱 브라우저는 리퍼러를 지우고 보내지만
// User-Agent 에는 앱 이름이 남아서, 그것만으로도 어디서 눌렀는지가 좁혀진다.
// legacy-link 는 아임웹 시절 게시판 주소로 들어온 경우다.
const INFLOW_APP_LABELS = {
  "naver-app": "네이버앱",
  kakaotalk: "카카오톡",
  "instagram-app": "인스타앱",
  "facebook-app": "페북앱",
  "legacy-link": "옛 링크",
};

function inflowAppBadge(record) {
  const label = INFLOW_APP_LABELS[String(record?.FirstInflowApp || "").trim()];
  if (!label) return "";
  const first = String(record?.FirstSource || "").trim();
  if (first && sourceKey(first) !== "homepage") return "";
  return `<span class="src-badge src-inflow-app" title="리퍼러가 없어 출처가 미상인 접수입니다. 접속 환경과 주소로 좁힌 단서입니다">${escapeHtml(label)}</span>`;
}

function slugBadge(record) {
  if (!isSlugLead(record)) return "";
  const label = String(record.Referral || "").trim();
  return `<span class="src-badge src-slug" title="마케팅 슬러그(/go/) 경유 유입 · utm_campaign=${escapeHtml(label)}">슬러그 ${escapeHtml(label)}</span>`;
}

// 카드용 출처 뱃지 — [슬러그] [첫] [끝] inline
// 예전의 "입력 ○○" 뱃지는 뺐다. 접수 폼에 고객이 유입경로를 고르는 항목이
// 없어졌는데도(간소화) Referral 에 마케팅 슬러그 라벨이 들어오면서
// "고객이 직접 선택"이라는 설명이 사실과 달라졌기 때문이다.
// First*가 없으면(예: 마이그 전 기존 데이터) Source(끝)만 표시
function sourceBadges(record) {
  const slug = `${slugBadge(record)} ${inflowAppBadge(record)}`.trim();
  const firstRaw = String(record.FirstSource || "").trim();
  const lastRaw = String(record.Source || "homepage").trim();
  const refHost = String(record.FirstReferrer || "").trim();
  if (firstRaw) {
    const firstLabel = sourceLabelDetailed(sourceKey(firstRaw), refHost);
    const lastLabel = SOURCE_LABEL_MAP[sourceKey(lastRaw)];
    // 세부 라벨까지 같을 때만 생략한다. 첫=끝=naver 라도 "첫 네이버블로그"는
    // "끝 Naver"가 담지 못하는 정보라 남긴다
    if (firstLabel !== lastLabel) {
      return `${slug} ${firstSourceBadge(firstRaw, refHost)} ${lastSourceBadge(lastRaw)}`.trim();
    }
  }
  // 첫=끝 또는 첫 없음 → 끝 하나만 (라벨은 "실제")
  return `${slug} ${lastSourceBadge(lastRaw)}`.trim();
}

// ===== KST 변환 헬퍼 (D1 SubmittedAt = UTC ISO, 표시는 KST) =====
// KST(UTC+9) 날짜 키 (YYYY-MM-DD)
function kstDateKey(iso) {
  if (!iso) return "날짜 없음";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "날짜 없음";
  const d = new Date(t);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" }).format(d);
  } catch {
    return iso;
  }
}

// 상담 예약은 요일까지 읽혀야 한다 — "9/12 14:30" 만으로는 무슨 요일인지 몰라
// 일정을 잡을 때 달력을 다시 열어 보게 된다.
function fmtConsultAt(iso) {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const parts = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
    const get = (type) => parts.find((part) => part.type === type)?.value || "";
    return `${get("year")}-${get("month")}-${get("day")}(${get("weekday")}) ${get("hour")}:${get("minute")}`;
  } catch {
    return iso;
  }
}

// datetime-local 입력칸에 넣을 값(YYYY-MM-DDTHH:mm).
// 🔴 UTC ISO 문자열을 그대로 넣으면 안 된다. 이 입력칸은 값을 "로컬 시간"으로
// 읽으므로 KST 담당자에게 9시간 이른 시각이 보이고(10:00 예약이 01:00 으로),
// 그 상태로 저장하면 new Date(...).toISOString() 이 다시 9시간을 빼서
// 예약이 실제로 앞당겨진다. 화면 표기(fmtConsultAt)와도 어긋난다.
function toLocalInputValue(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

function kstLocalToIso(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!match) return "";
  return new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:00+09:00`).toISOString();
}

// 카드 아래에 붙는 예약 메모. 예약이 잡힌 건만 나오고, 그 날짜의 캘린더로
// 바로 넘어가는 링크를 함께 단다. 예약이 없으면 줄 자체를 그리지 않는다.
function bookingNoteHtml(r) {
  if (!r.ConsultAt) return "";
  const cancelled = !!r.ConsultCancelledAt;
  const when = escapeHtml(fmtConsultAt(r.ConsultAt));
  const branch = r.ConsultBranch ? ` · ${escapeHtml(r.ConsultBranch)}` : "";
  const date = consultDateParam(r.ConsultAt);
  return `
      <span class="est-card-booking${cancelled ? " is-cancelled" : ""}">
        <em>📅 ${when}${branch} ${cancelled ? "예약 취소됨" : "상담 예약"}</em>
        ${date ? `<a class="est-card-cal" href="calendar?date=${date}">일정 보기</a>` : ""}
      </span>`;
}

// 상담 캘린더로 넘길 날짜(YYYY-MM-DD). 화면 표기(fmtConsultAt)와 같은 기준을
// 써야 카드에 보이는 날짜와 캘린더가 여는 날짜가 어긋나지 않는다.
function consultDateParam(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtInt(n) {
  return Number(n || 0).toLocaleString("ko-KR");
}

function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

// 기간 세그먼트 — N일이면 오늘 포함 최근 N일(당일=0 → 오늘 하루).
// 이 화면의 기간 컨트롤은 이것 하나뿐이다. 별도 상태를 두지 않고 기간 입력
// (filterFrom/To)을 직접 세팅하므로 접수채널·목록·CSV 가 한 경로로 따라온다.
// '선택기간' 만 날짜 입력을 노출하고 값은 사용자가 정한다.
function ymdLocal(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function applyPeriod(period) {
  if (!filterFrom || !filterTo) return;
  // 선택기간은 날짜 입력을 열어줄 뿐, 값은 건드리지 않는다
  if (period === "custom") return;
  if (period === "all") {
    filterFrom.value = "";
    filterTo.value = "";
    return;
  }
  const days = Number(period);
  if (!Number.isFinite(days)) return;
  const today = startOfDay(new Date());
  const from = new Date(today);
  if (days > 0) from.setDate(from.getDate() - (days - 1));
  filterFrom.value = ymdLocal(from);
  filterTo.value = ymdLocal(today);
}

function setActivePeriod(period) {
  if (!periodSeg) return;
  periodSeg.querySelectorAll("[data-period]").forEach((b) => {
    const on = b.dataset.period === period;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
  });
}

// 날짜 입력은 '선택기간' 일 때만 보인다 — 나머지 버튼은 기간을 스스로 계산하므로
// 입력칸이 떠 있으면 어느 쪽이 진짜인지 헷갈린다.
function togglePeriodPicker(period) {
  if (rangePicker) rangePicker.hidden = period !== "custom";
}

// 접수채널 집계 — Source 컬럼 기준. 현재 필터(기간·상태·검색·유입탭)가
// 그대로 반영된 목록을 센다. 필터를 바꾸면 같이 움직인다.
function fmtShare(count, total) {
  if (!total) return "—";
  const pct = (count / total) * 100;
  if (pct > 0 && pct < 10) return `${pct.toFixed(1).replace(/\.0$/, "")}%`;
  return `${Math.round(pct)}%`;
}

// BUDGET-RULES:BEGIN
// 가용예산 해석 — 금액은 전부 만원 단위다.
//
// 예산은 따로 저장되지 않는다. 워커가 `가용예산: 5000만원\n(상세)` 처럼 Detail
// 한 칸에 이어 붙이므로 여기서 다시 읽는다. 폼이 자유 입력이라 '3~5천'·
// '1억3천'·'평당 300'·'1.5'·'미정' 이 다 들어온다. 원칙: 금액을 적었으면 그
// 금액을 통계에 넣고, 금액 표시가 전혀 없는 것만 미기재로 센다. 직원이
// 고객카드에 직접 넣은 금액(EstimateAmount, 원 단위)이 있으면 그 값이 먼저다.
//
// 🔴 worker/src/lib/estimate-budget.js 와 같은 규칙이다(이 페이지는 번들러가 없어
// import 할 수 없다). 한쪽을 고치면 다른 쪽도 고친다 — worker 의
// tests/estimate-budget.test.mjs 가 이 BEGIN~END 구간을 읽어 두 벌을 같은
// 문구표로 돌리고, 어긋나면 실패한다.
const BUDGET_BANDS = [
  { max: 7000, label: "7천만원 미만", key: "b1" },
  { max: 10000, label: "7천만원~1억", key: "b2" },
  { max: 15000, label: "1억~1억5천", key: "b3" },
  { max: 20000, label: "1억5천~2억", key: "b4" },
  { max: Infinity, label: "2억 이상", key: "b5" },
];
const BUDGET_HANGUL = {
  일: 1,
  이: 2,
  삼: 3,
  사: 4,
  오: 5,
  육: 6,
  칠: 7,
  팔: 8,
  구: 9,
  십: 10,
};
const BUDGET_PER_PYEONG = /평당|(^|[^0-9])1평|한평/;
const BUDGET_UNIT_AMOUNT =
  /(\d+(?:\.\d+)?)억(?:(\d+(?:\.\d+)?)(천|백|만)?(?![\d.]*억))?|(\d+(?:\.\d+)?)천(?:(\d+)백)?|(\d+(?:\.\d+)?)백|(\d+(?:\.\d+)?)만/;
// 금액 뒤 '미만·이하·안에서·내' 또는 앞 '최대·맥스' 는 상한이다. '내외·안팎' 은
// '그 정도'라는 뜻이라 상한으로 보지 않는다.
const BUDGET_UPPER_BOUND = /^(미만|이하|이내|까지|안(?!팎)|내(?!외)|아래|밑)/;
const BUDGET_UPPER_PREFIX = /(최대|맥스|max)[^0-9]{0,8}$/i;
// 숫자만 적은 답('1.5'·'5')의 단위를 고를 때 기준으로 삼는 평당 금액(만원).
// 2026-09-30 라이브 접수 693건의 평당 금액 중앙값이다(p25 100 · p75 233).
const BUDGET_TYPICAL_PER_PYEONG = 150;
const BUDGET_DEFAULT_AREA = 30;

function budgetTextOf(r) {
  // 값이 비어 있으면 다음 줄로 넘어가 읽지 않는다(다른 항목을 예산으로 오인).
  const m = /가용\s*예산[^\S\r\n]*[:：][^\S\r\n]*([^\n\r]*)/.exec(
    String(r?.Detail || ""),
  );
  return m ? m[1].trim() : "";
}

// '20~30평'·'50평 이상'·'60평_이상' → 앞 숫자(평)
function spaceSizePyeong(value) {
  const m = String(value || "").match(/\d+(?:\.\d+)?/);
  const n = m ? Number(m[0]) : NaN;
  return n >= 5 && n <= 500 ? n : null;
}

function budgetAreaPyeong(r) {
  const fromSize = spaceSizePyeong(r?.SpaceSize);
  if (fromSize) return fromSize;
  const m = /면적[^\S\r\n]*[:：][^\S\r\n]*([^\n\r]*)/.exec(
    String(r?.Detail || ""),
  );
  return m ? spaceSizePyeong(m[1]) : null;
}

function budgetNormalize(raw) {
  let t = String(raw || "")
    .normalize("NFC")
    .replace(/[,\s_]/g, "") // Meta 입력양식 답은 띄어쓰기 대신 밑줄('7천만원_미만')
    .replace(/[∼〜～]/g, "~");
  for (const [k, v] of Object.entries(BUDGET_HANGUL)) {
    for (const unit of ["억", "천", "백"]) t = t.split(k + unit).join(v + unit);
  }
  // '2.~3억'·'1.억' 처럼 단위 앞에 남은 점, '천만원'·'억대' 처럼 앞 숫자가 빠진 단위.
  // 단위 글자가 단어 속에 있을 때('천장'·'백색')는 금액으로 읽지 않는다.
  return t
    .replace(/\.(?=[억천백만~\-])/g, "")
    .replace(
      /(^|[^0-9.])억(?=$|[0-9]|원|대|만|천|이상|이하|미만|정도|내외|~|-)/g,
      "$11억",
    )
    .replace(
      /(^|[^0-9.])천(?=$|[0-9]|만|원|대|이상|이하|미만|정도|내외|~|-)/g,
      "$11천",
    )
    .replace(/(^|[^0-9.])백(?=만|원)/g, "$11백");
}

function budgetIsUpper(t, index, length) {
  const rest = t.slice(index + length).replace(/^만?원?/, "");
  return (
    BUDGET_UPPER_BOUND.test(rest) || BUDGET_UPPER_PREFIX.test(t.slice(0, index))
  );
}

function budgetAmountOf(t) {
  const m = BUDGET_UNIT_AMOUNT.exec(t);
  if (m) {
    let value;
    if (m[1]) {
      value = Number(m[1]) * 10000;
      if (m[2]) {
        const n = Number(m[2]);
        // '1억5' 는 1억5천이다. 단위 없이 네 자리면 만원('1억5000').
        value +=
          m[3] === "천"
            ? n * 1000
            : m[3] === "백"
              ? n * 100
              : m[3] === "만" || n >= 10
                ? n
                : n * 1000;
      }
    } else if (m[4]) {
      value = Number(m[4]) * 1000 + (m[5] ? Number(m[5]) * 100 : 0);
      // '4000천만원' 은 4000만원을 적다 '천'이 더 붙은 것이다.
      if (Number(m[4]) >= 100 && t[m.index + m[0].length] === "만") {
        value = Number(m[4]);
      }
    } else if (m[6]) {
      value = Number(m[6]) * 100;
    } else {
      value = Number(m[7]);
    }
    value = Math.round(value);
    if (!(value > 0 && value <= 200000)) return null;
    return { value, upper: budgetIsUpper(t, m.index, m[0].length) };
  }
  const bare = t.match(/\d{3,}/);
  if (!bare) return null;
  let n = Number(bare[0]);
  if (n >= 1000000) n = Math.floor(n / 10000); // 원 단위로 적은 것
  if (!(n >= 100 && n <= 200000)) return null;
  return { value: n, upper: budgetIsUpper(t, bare.index, bare[0].length) };
}

// 범위는 앞 값을 쓴다. 앞쪽 단위를 생략한 '3~5천'·'1~2억' 은 뒤 단위를 빌리고,
// '6-7000' 처럼 앞이 짧으면 뒤 자릿수에 맞춘다. '9000~1억' 은 앞 값 그대로다.
function budgetRangeFront(t) {
  const parts = t.split(/[~\-–—]/).filter(Boolean);
  if (parts.length < 2) return parts[0] || "";
  const [front, back] = parts;
  const fa = front.match(/\d+(?:\.\d+)?/);
  const fb = back.match(/\d+(?:\.\d+)?/);
  if (!fa || !fb || /[억천백만]/.test(front)) return front;
  const unit =
    back.slice(fb.index + fb[0].length).match(/^[억천백만]/)?.[0] || "";
  if (unit && unit !== "만")
    return Number(fa[0]) <= Number(fb[0]) ? fa[0] + unit : front;
  if (
    !fa[0].includes(".") &&
    !fb[0].includes(".") &&
    fa[0].length < fb[0].length
  ) {
    return (
      fa[0] +
      "0".repeat(fb[0].length - fa[0].length) +
      back.slice(fb.index + fb[0].length)
    );
  }
  if (unit === "만" && Number(fa[0]) <= Number(fb[0])) return `${fa[0]}만`;
  return front;
}

function budgetReadAmount(t) {
  const upperOpen = /^~/.test(t) && !/~$/.test(t);
  const front = budgetRangeFront(t);
  const found =
    budgetAmountOf(front) || (front !== t ? budgetAmountOf(t) : null);
  if (!found) return null;
  return { value: found.value, upper: found.upper || upperOpen };
}

// 숫자만 적은 답. 소수('1.5'·'0.8')는 억으로 적는 것이 보통이라 억으로 읽는다
// (1,500만원이면 '1500'·'천오백'으로 적는다). 정수('5')는 억과 천만원 중 평당 금액이
// 보통 수준에 가까운 쪽을 고른다: 20평에 '5' → 5천만원, 30평에 '1' → 1억.
function budgetInferBareUnit(n, area, decimal) {
  if (decimal) return Math.round(n * 10000);
  const a = area || BUDGET_DEFAULT_AREA;
  const distance = (value) =>
    Math.abs(Math.log(value / a / BUDGET_TYPICAL_PER_PYEONG));
  const eok = n * 10000;
  const cheon = n * 1000;
  return distance(eok) < distance(cheon) ? eok : cheon;
}

function budgetPerPyeong(t, area) {
  const textArea = t.match(/(\d+(?:\.\d+)?)평(?!당)/);
  const areaInText =
    textArea && Number(textArea[1]) >= 5 ? Number(textArea[1]) : null;
  const priceText = t
    .replace(/(\d+(?:\.\d+)?)평(?!당)/g, "")
    .replace(/한평당|1평당|평당|한평|1평/g, "");
  let price = budgetReadAmount(priceText)?.value ?? null;
  if (price === null) {
    const m = priceText.match(/\d+(?:\.\d+)?/);
    const n = m ? Number(m[0]) : NaN;
    price = n >= 10 && n <= 2000 ? n : null;
  }
  if (price !== null && price > 2000) price = null; // 평당 2천만원 넘는 값은 총액을 잘못 넣은 것
  const useArea = areaInText || area;
  if (price === null || !useArea)
    return { amount: null, kind: "unclear", upper: false };
  return { amount: Math.round(price * useArea), kind: "pyeong", upper: false };
}

// kind: amount(적은 금액) · pyeong(평당×면적) · inferred(숫자만 적어 단위 추정)
//       · unclear(금액은 적었으나 읽지 못함) · undecided('상담 후 결정') · none(금액 표시 없음)
function readBudget(raw, { area = null } = {}) {
  const t = budgetNormalize(raw);
  const none = { amount: null, kind: "none", upper: false };
  // 신청서 선택지 '상담 후 결정'은 따로 센다. '미정'·빈칸은 미기재다.
  if (!/\d/.test(t))
    return /상담후결정/.test(t) ? { amount: null, kind: "undecided", upper: false } : none;
  // 인코딩이 깨진 답('5õ����')은 금액을 적었을 수 있으니 미기재로 버리지 않는다.
  if (/�/.test(t)) return { amount: null, kind: "unclear", upper: false };
  if (/^01\d{8,9}$/.test(t.replace(/[-.]/g, ""))) return none; // 연락처를 잘못 넣은 것
  if (BUDGET_PER_PYEONG.test(t)) return budgetPerPyeong(t, area);
  const bare = t.match(/^~?(\d+(?:\.\d+)?)(원)?~?$/);
  if (bare && Number(bare[1]) < 100) {
    const n = Number(bare[1]);
    if (n <= 0) return none;
    if (n < 10)
      return {
        amount: budgetInferBareUnit(n, area, bare[1].includes(".")),
        kind: "inferred",
        upper: false,
      };
    return { amount: null, kind: "unclear", upper: false };
  }
  const found = budgetReadAmount(t);
  if (found) return { amount: found.value, kind: "amount", upper: found.upper };
  // 숫자는 있어도 금액 단위·자릿수가 없으면(면적·날짜·문의 문장) 금액 표시가 없는 것이다.
  return /\d(억|천|백|만|원)|\d{3,}/.test(t.replace(/\d+평/g, ""))
    ? { amount: null, kind: "unclear", upper: false }
    : none;
}

// '3천만원 미만'·'5천 이하' 처럼 상한으로 적은 금액은 그 값을 넘지 않는 구간에 넣는다.
function budgetBandIndex(amount, upper = false) {
  if (
    amount === null ||
    amount === undefined ||
    !Number.isFinite(Number(amount))
  )
    return -1;
  return BUDGET_BANDS.findIndex((band) =>
    upper ? amount <= band.max : amount < band.max,
  );
}

// 접수 한 건의 예산. 직원이 직접 넣은 금액 → 고객 문구 순서로 본다.
function estimateBudget(r = {}) {
  const raw = budgetTextOf(r);
  const manual = Number(r?.EstimateAmount);
  if (Number.isFinite(manual) && manual > 0) {
    // 구간 경계에서 어긋나지 않게 반올림하지 않는다(2,999만9,999원은 3천만원 미만).
    const amount = manual / 10000;
    return {
      raw,
      amount,
      kind: "manual",
      upper: false,
      band: budgetBandIndex(amount),
    };
  }
  const read = readBudget(raw, { area: budgetAreaPyeong(r) });
  return { raw, ...read, band: budgetBandIndex(read.amount, read.upper) };
}
// BUDGET-RULES:END

// 통계 막대·카드·상세·엑셀이 같은 이름을 쓴다
const BUDGET_CHECK = { key: "bcheck", label: "금액 확인 필요" };
const BUDGET_NONE = { key: "bnone", label: "금액 미기재" };
const BUDGET_UNDECIDED = { key: "bundecided", label: "상담 후 결정" };

function fmtManwon(amount) {
  const v = Math.round(Number(amount) || 0);
  if (v >= 10000) {
    const rest = v % 10000;
    return `${Math.floor(v / 10000)}억${rest ? ` ${fmtInt(rest)}만원` : "원"}`;
  }
  return `${fmtInt(v)}만원`;
}

// 접수카드 한 칸: 구간과 그 구간을 어떻게 정했는지
function budgetCardHtml(r) {
  const b = r.Budget || estimateBudget(r); // 목록 줄은 워커가 계산한 구간을 싣고 온다
  if (b.band >= 0) {
    const note = { manual: "직접입력", pyeong: "평당환산", inferred: "추정" }[b.kind];
    return `${escapeHtml(BUDGET_BANDS[b.band].label)}${note ? ` <small class="est-budget-note">${note}</small>` : ""}`;
  }
  if (b.kind === "undecided") return '<span class="est-budget-none">상담 후 결정</span>';
  return b.kind === "unclear"
    ? '<span class="est-budget-check">확인 필요</span>'
    : '<span class="est-budget-none">미기재</span>';
}

// 상세 고객 정보 칸: 고객이 접수한 답을 굵게 앞에 두고, 아래 작은 글씨로 통계에 넣은 구간 이름만 적는다
// (2026-12-02 데이원 담당자 "통계 반영 7천만원 미만 이렇게 적용되어야 할 것 같습니다",
// "7천만원~1억 이렇게만 반영되는게 맞을 것 같습니다"). 읽어 낸 금액·환산 방식은 적지 않는다:
// 범위 답의 앞 값('7,000만원')과 상한 표기('이하')가 고객 답과 달라 보였다. 직접 입력 버튼은 그대로.
function budgetDetailHtml(r) {
  const b = estimateBudget(r);
  const answer = b.raw
    ? `<span>${escapeHtml(b.raw.replace(/_/g, " "))}</span>`
    : '<span class="empty">고객이 적은 예산 없음</span>';
  const counted =
    b.band >= 0
      ? escapeHtml(BUDGET_BANDS[b.band].label)
      : b.kind === "unclear"
        ? `<span class="est-budget-check">${BUDGET_CHECK.label}</span>`
        : b.kind === "undecided"
          ? BUDGET_UNDECIDED.label
          : BUDGET_NONE.label;
  return `${answer}<em class="nd-budget-said">통계 반영 ${counted}</em>
                <button type="button" class="nd-budget-edit" data-budget-edit>${b.kind === "manual" ? "직접 입력 수정" : "가용 예산 직접 입력"}</button>`;
}

// 고객정보 수정 창의 직접 입력 칸. 빈칸이면 직접 입력을 지우고 고객 답으로 센다.
function budgetInputValue(r) {
  const won = Number(r?.EstimateAmount) || 0;
  return won > 0 ? `${fmtInt(Math.round(won / 10000))}만원` : "";
}

function budgetInputHint(r, text) {
  const area = budgetAreaPyeong(r);
  const t = String(text || "").trim();
  if (!t) {
    const read = readBudget(budgetTextOf(r), { area });
    const index = budgetBandIndex(read.amount, read.upper);
    const tail =
      index >= 0
        ? `${fmtManwon(read.amount)} · ${escapeHtml(BUDGET_BANDS[index].label)}`
        : read.kind === "unclear"
          ? "금액 확인 필요"
          : read.kind === "undecided"
            ? "상담 후 결정"
            : "미기재";
    return { ok: true, amount: 0, html: `비워 두면 고객이 적은 답으로 셉니다 → ${tail}` };
  }
  const read = readBudget(t, { area });
  if (read.amount === null) {
    return {
      ok: false,
      amount: 0,
      html: "금액을 읽지 못했습니다. «5천만원»·«1억 2천»처럼 단위를 붙여 적어 주세요",
    };
  }
  const index = budgetBandIndex(read.amount);
  return {
    ok: true,
    amount: Math.round(read.amount * 10000),
    html: `${fmtManwon(read.amount)} · ${escapeHtml(BUDGET_BANDS[index].label)} 구간으로 셉니다`,
  };
}

// 막대 한 줄. 채널·예산이 같은 모양을 쓰므로 함께 쓴다
function statBarRow(key, labelHtml, count, total, extraClass, titleAttr) {
  return `
      <div class="est-channel-item ${extraClass || ""}"${titleAttr || ""}>
        <span class="est-channel-name">${labelHtml}</span>
        <span class="est-channel-track">
          <i class="est-channel-fill bar-${key}" style="width:${((count / total) * 100).toFixed(2)}%"></i>
        </span>
        <span class="est-channel-val"
          ><strong>${fmtInt(count)}</strong><em>${fmtShare(count, total)}</em></span
        >
      </div>`;
}

function renderBudgetStats(stats) {
  const wrap = document.getElementById("estBudgetList");
  const sub = document.getElementById("estBudgetSub");
  if (!wrap) return;
  const total = stats.total;
  if (!total) {
    budgetFilterKey = "";
    wrap.innerHTML =
      '<div class="est-channel-empty">해당 조건의 접수가 없습니다</div>';
    if (sub) sub.textContent = "가용 예산";
    return;
  }
  // 구간별 건수는 워커가 지금 조건(예산 막대 제외)으로 센 값이다
  const counts = new Map(
    [...BUDGET_BANDS, BUDGET_UNDECIDED, BUDGET_CHECK, BUDGET_NONE].map((b) => [
      b.key,
      Number(stats.budget?.[b.key]) || 0,
    ]),
  );
  const manual = Number(stats.budgetManual) || 0;
  // 기간·상태를 바꿔 고른 구간이 비면 필터를 푼다(빈 목록만 남지 않게)
  if (budgetFilterKey && !counts.get(budgetFilterKey)) budgetFilterKey = "";
  const row = (key, label, extraClass, title) =>
    statBarRow(
      key,
      escapeHtml(label),
      counts.get(key),
      total,
      `is-filter${extraClass}${budgetFilterKey === key ? " is-active" : ""}`,
      ` data-budget-key="${key}" role="button" tabindex="0" aria-pressed="${budgetFilterKey === key}" title="${escapeHtml(title)}"`,
    );
  const rows = BUDGET_BANDS.filter((b) => counts.get(b.key) > 0)
    .sort((a, b) => counts.get(b.key) - counts.get(a.key))
    .map((b) =>
      row(
        b.key,
        b.label,
        "",
        `${b.label} ${fmtInt(counts.get(b.key))}건 · ${fmtShare(counts.get(b.key), total)} — 누르면 이 구간 접수만 봅니다`,
      ),
    )
    .join("");
  const checkRow = counts.get(BUDGET_CHECK.key)
    ? row(
        BUDGET_CHECK.key,
        BUDGET_CHECK.label,
        " is-check",
        "금액은 적었지만 단위를 읽을 수 없는 건 — 누르면 해당 접수만 보고, 상세의 «가용 예산 직접 입력»으로 금액을 넣을 수 있습니다",
      )
    : "";
  const undecidedRow = counts.get(BUDGET_UNDECIDED.key)
    ? row(
        BUDGET_UNDECIDED.key,
        BUDGET_UNDECIDED.label,
        " is-none",
        "신청서에서 «상담 후 결정»을 고른 건 — 누르면 해당 접수만 봅니다",
      )
    : "";
  const noneRow = counts.get(BUDGET_NONE.key)
    ? row(
        BUDGET_NONE.key,
        BUDGET_NONE.label,
        " is-none",
        "금액을 적지 않았거나 «미정»처럼 금액 없이 답한 건",
      )
    : "";
  wrap.innerHTML =
    rows || undecidedRow || checkRow || noneRow
      ? rows + undecidedRow + checkRow + noneRow
      : '<div class="est-channel-empty">예산을 적은 접수가 없습니다</div>';
  if (sub) {
    const active = [...BUDGET_BANDS, BUDGET_UNDECIDED, BUDGET_CHECK, BUDGET_NONE].find(
      (b) => b.key === budgetFilterKey,
    );
    const read =
      total -
      counts.get(BUDGET_UNDECIDED.key) -
      counts.get(BUDGET_CHECK.key) -
      counts.get(BUDGET_NONE.key);
    sub.textContent = active
      ? `«${active.label}» 접수만 보는 중 · 다시 누르면 해제`
      : `가용 예산 · ${fmtInt(read)}건 반영${manual ? ` (직접 입력 ${fmtInt(manual)})` : ""}`;
  }
  wrap.querySelectorAll("[data-budget-key]").forEach((el) => {
    const toggle = () => {
      budgetFilterKey = budgetFilterKey === el.dataset.budgetKey ? "" : el.dataset.budgetKey;
      renderBudgetStats(stats);
      reloadList({ pageOnly: true });
    };
    el.addEventListener("click", toggle);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });
  });
}

function renderChannelStats(stats) {
  const wrap = document.getElementById("estChannelList");
  const sub = document.getElementById("estChannelSub");
  if (!wrap) return;
  const total = stats.total;
  if (!total) {
    wrap.innerHTML =
      '<div class="est-channel-empty">해당 조건의 접수가 없습니다</div>';
    if (sub) sub.textContent = "—";
    return;
  }
  // 채널은 첫 유입(FirstSource) 기준이고 네이버는 첫 진입 호스트로 갈라 센다. 마케팅 슬러그
  // 경유분은 매체 분류와 별개로 한 줄 더 센다. 세는 일은 워커가 한다(lib/estimate-list.js).
  const items = stats.channels || [];
  const slugCount = Number(stats.slug) || 0;
  // 막대 길이 = 전체 대비 비중. 비중이 1% 미만이어도 막대가 사라지지 않도록
  // 최소 길이를 준다(CSS min-width).
  const barRow = (key, labelHtml, count, extraClass, titleAttr) =>
    statBarRow(key, labelHtml, count, total, extraClass, titleAttr);
  const slugItem = slugCount
    ? barRow(
        "slug",
        '<span class="src-badge src-slug">슬러그 경유</span>',
        slugCount,
        "est-channel-slug",
        ' title="마케팅 슬러그(/go/) 경유 · 위 매체 집계와 중복 집계됩니다"',
      )
    : "";
  wrap.innerHTML =
    items
      .map((item) =>
        barRow(
          item.key,
          escapeHtml(item.label),
          item.count,
          "",
          ` title="${escapeHtml(item.label)} ${fmtInt(item.count)}건 · ${fmtShare(item.count, total)}"`,
        ),
      )
      .join("") + slugItem;
  if (sub) {
    const slugNote = slugCount ? ` · 슬러그 경유 ${fmtInt(slugCount)}건` : "";
    const cut = stats.truncated ? " · 최근 5,000건 기준" : "";
    sub.textContent = `현재 조건 ${fmtInt(total)}건 · ${items.length}개 채널${slugNote}${cut}`;
  }
}

// 지금 필터(상태·유입 탭·기간·검색)를 조회 인자로 만든다. 거르는 일은 워커가 한다
// (lib/estimate-list.js matchEntries). 날짜는 고른 날 그대로 보내고 워커가 KST 하루 경계로 읽는다.
function listParams(extra = {}) {
  const p = new URLSearchParams();
  const put = (k, v) => {
    if (v) p.set(k, v);
  };
  put("status", filterStatus.value);
  put("tab", sourceTabKey); // "" | "meta" | "homepage"
  put("from", filterFrom?.value);
  put("to", filterTo?.value);
  put("q", filterSearch.value.trim());
  for (const [k, v] of Object.entries(extra)) put(k, v);
  return p;
}

// 조회 주소: view + 지금 조건 + 덧붙일 인자(빈 값은 넣지 않는다)
function listUrl(view, extra = {}) {
  const q = listParams(extra).toString();
  return `/api/estimates?view=${view}${q ? `&${q}` : ""}`;
}

// 상담을 실제로 진행하는 지점. 고객이 접수 때 고른 희망 지점(Branch)과 다를 수
// 있어 따로 고른다. 지점이 늘면 여기에 추가하면 되고, 목록에 없는 값이 이미
// 저장돼 있으면 그 값도 선택지에 남겨 덮어쓰지 않는다.
const CONSULT_BRANCHES = ["강남점", "판교점", "고객 현장"];
let meetingSettingsCache = null;
const DEFAULT_MEETING_TYPES = [
  { id: "initial", name: "이니셜미팅", durationMinutes: 120, bufferMinutes: 60, colorKey: "blue", active: 1 },
  { id: "design", name: "디자인미팅", durationMinutes: 180, bufferMinutes: 60, colorKey: "green", active: 1 },
];

async function loadMeetingSettings() {
  if (meetingSettingsCache) return meetingSettingsCache;
  try {
    const data = await adminUtil.api("/api/meeting-settings");
    meetingSettingsCache = data?.types?.length ? data : { types: DEFAULT_MEETING_TYPES };
  } catch {
    meetingSettingsCache = { types: DEFAULT_MEETING_TYPES };
  }
  return meetingSettingsCache;
}

function meetingTypeOptions(selected) {
  const types = meetingSettingsCache?.types?.length ? meetingSettingsCache.types : DEFAULT_MEETING_TYPES;
  return types.filter((type) => type.active !== 0).map((type) =>
    `<option value="${escapeHtml(type.id)}"${String(selected || "initial") === String(type.id) ? " selected" : ""}>${escapeHtml(type.name)} · ${Math.round(Number(type.durationMinutes || 0) / 60 * 10) / 10}시간</option>`,
  ).join("");
}

// 상태 드롭다운. '계약완료' 는 여기 없다 — 계약은 일시·담당자·금액을 같이
// 받아야 하므로 아래 계약 패널의 버튼으로만 처리한다. 드롭다운에 두면 금액을
// 안 넣은 계약완료가 생긴다.
const EST_STATUSES = [
  "접수대기",
  "고객 부재중",
  "진행불가 (예산/범위/지역/일정등)",
  "전화상담 후 미진행",
  "전화상담 후 미팅예약",
  "전화상담 후 대기중",
  "보류",
  "에디트팀",
];

const CONTRACT_STATUS = "계약완료";

// 계약 패널 — 계약이 아닌 건에는 버튼 하나만 두고 입력칸을 감춘다. 쓰지도 않을
// 칸이 늘 펼쳐져 있으면 상담 관리 화면이 계약서처럼 보인다.
// 계약된 건은 값을 바로 펼쳐 두어 수정할 수 있게 한다.
function contractPanelHtml(r) {
  const done = r.Status === CONTRACT_STATUS;
  const amount = Number(r.ContractAmount || 0);
  return `
    <div class="est-contract ${done ? "is-done" : ""}" id="contractPanel" data-open="0">
      <div class="est-contract-head">
        <span class="est-contract-title">계약금액 변경 이력</span>
        ${
          done
            ? `<span class="est-contract-chip">계약완료 · 현재 ${fmtInt(amount)}원</span>`
            : `<span class="est-contract-chip">현재 ${fmtInt(amount)}원</span>`
        }
        <button type="button" class="btn btn-sm btn-primary" id="btnContractAdd">금액 변경 기록</button>
      </div>
      <div class="est-contract-body" hidden>
        <div class="est-manage-grid">
          <div class="field">
            <label>기록 일시 (KST)</label>
            <input type="datetime-local" id="editContractAt" value="${toLocalInputValue(r.ContractAt)}" />
          </div>
          <div class="field">
            <label>계약 담당자</label>
            <input type="text" id="editContractOwner" value="${escapeHtml(r.ContractOwner || r.Assignee || "")}" />
          </div>
          <div class="field">
            <label>변경 후 총 계약금액 (원)</label>
            <input type="number" id="editContractAmount" min="0" placeholder="최종 총액을 입력하세요" value="" />
          </div>
        </div>
        <div class="est-contract-entry-grid">
          <label class="field"><span>변경 구분</span><input id="editContractStage" maxlength="80" placeholder="협의 / 최종확정 / 정정" /></label>
          <label class="field"><span>사유</span><input id="editContractReason" maxlength="500" placeholder="변경 사유를 입력하세요" /></label>
          <label class="field"><span>지역</span><input id="editContractRegion" maxlength="120" value="${escapeHtml(r.ContractRegion || "")}" placeholder="주소에서 자동 입력" /></label>
        </div>
        <div class="est-contract-address-grid">
          <label class="field"><span>우편번호</span><input id="editContractPostcode" value="${escapeHtml(r.Postcode || "")}" readonly /></label>
          <label class="field address"><span>주소</span><input id="editContractAddress" value="${escapeHtml(r.Address || "")}" readonly /></label>
          <label class="field"><span>상세주소</span><input id="editContractAddressDetail" value="${escapeHtml(r.AddressDetail || "")}" placeholder="상세주소" /></label>
          <button type="button" class="btn btn-ghost btn-sm" id="btnContractAddressSearch">다음 주소 검색</button>
        </div>
        <p class="est-contract-current">현재 총 계약금액 <b>${fmtInt(amount)}원</b> · 저장 시각은 한국 표준시(KST)로 기록됩니다.</p>
        <div class="est-contract-history" id="contractHistory"><span class="muted">계약금 이력을 불러오는 중...</span></div>
        <button type="button" class="btn btn-primary btn-sm" id="btnSaveContract">계약금액 변경 저장</button>
        ${
          done
            ? `<button type="button" class="btn btn-ghost btn-sm" id="btnContractCancel">계약완료 해제</button>`
            : `<p class="est-contract-note">저장하면 상태가 '계약완료' 로 바뀝니다.</p>`
        }
      </div>
    </div>`;
}

// 목록에 없는 값이 이미 저장돼 있으면(계약완료, 옛 상태값) 선택지로 덧붙인다.
// 안 그러면 그 카드를 열어 저장하는 순간 첫 항목으로 덮어써진다.
function statusOptions(current) {
  const list = EST_STATUSES.includes(current)
    ? EST_STATUSES
    : current
      ? [...EST_STATUSES, current]
      : EST_STATUSES;
  return list
    .map(
      (s) =>
        `<option value="${escapeHtml(s)}"${current === s ? " selected" : ""}>${escapeHtml(s)}</option>`,
    )
    .join("");
}

// ===== 엑셀 다운로드 =====
// CSV 는 워커가 지금 조건(예산 막대 포함)으로 만들어 보낸다(UTF-8 BOM, 엑셀 호환. lib/estimate-list.js
// buildExportCsv). 같은 조건·같은 데이터로 다시 누르면 브라우저가 저장해 둔 파일을 다시 쓰고
// 워커는 본문 없이 304 로만 답한다. 내려받는 동안 버튼을 잠가 두 번 받지 않는다.
async function exportFilteredCsv() {
  if (!btnExportCsv || btnExportCsv.disabled) return;
  btnExportCsv.disabled = true;
  try {
    const tok = adminUtil.getToken();
    const base = (window.ADMIN_API_BASE || "").replace(/\/$/, "");
    const res = await fetch(`${base}${listUrl("export", { budget: budgetFilterKey })}`, {
      credentials: "include",
      headers: tok ? { authorization: `Bearer ${tok}` } : {},
    });
    if (res.status === 401) {
      adminUtil.clearToken();
      location.href = "login?next=" + encodeURIComponent(location.pathname + location.search);
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const count = Number(res.headers.get("x-export-count") || 0);
    if (!count) {
      adminUtil.toast?.("내보낼 접수 데이터가 없습니다", "error");
      return;
    }
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = `dayone-estimates_${filterFrom?.value || "all"}_to_${filterTo?.value || "all"}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 500);
    adminUtil.toast?.(`${count}건 다운로드`, "success");
    if (res.headers.get("x-export-truncated") === "1") {
      adminUtil.toast?.("최근 5,000건까지만 담았습니다. 기간을 좁혀 다시 받아 주세요", "warn");
    }
  } catch (e) {
    adminUtil.toast?.("엑셀을 만들지 못했습니다: " + e.message, "error");
  } finally {
    btnExportCsv.disabled = false;
  }
}

function sessionBadgeHtml(sessionNo) {
  const n = Number(sessionNo) || 1;
  const label = n > 1 ? `${n}회접수` : "신규";
  return `<span class="session-pill ${n > 1 ? "is-repeat" : "is-new"}">${label}</span>`;
}

function briefText(r, fallback = "접수내용 없음") {
  const typeSize = [r.SpaceType, r.SpaceSize].filter(Boolean).join(" / ");
  return r.Detail || typeSize || r.Address || r.Campaign || fallback;
}

// 접수 목록은 한 건 = 한 줄이다(2026-10-17 회의 피드백 10번). 큰 카드(약 300px)로는
// 한 화면에 3건 남짓이라 훑어볼 수 없었다. 줄에는 고객 · 상태 · 공간/일정/예산 ·
// 지점 · 유입만 둔다. 줄을 누르면 예전 카드처럼 접수 상세가 열리고, 접수내용 ·
// 연락처 · 예약 메모는 접수 상세에서 본다 (2026-10-17 사용자: 카드가 줄로 바뀌는 것뿐).
const ESTIMATE_ROWS_HEAD = `
    <div class="est-rows-head" aria-hidden="true">
      <span class="est-rows-cols">
        <span>고객</span>
        <span>상태</span>
        <span>공간 · 일정 · 예산</span>
        <span>지점</span>
        <span>유입</span>
      </span>
    </div>`;

// 줄에는 예약 날짜만 짧게 단다. 오늘 누구를 만나는지는 펼치지 않고도 보여야 한다.
// 전체 문구와 캘린더 링크는 접수 상세의 예약 띠에 있다.
function rowBookingHtml(r) {
  if (!r.ConsultAt) return "";
  const cancelled = !!r.ConsultCancelledAt;
  const full = fmtConsultAt(r.ConsultAt);
  const label = `${full}${r.ConsultBranch ? ` · ${r.ConsultBranch}` : ""} ${cancelled ? "예약 취소됨" : "상담 예약"}`;
  const [day, time = ""] = full.replace(/^\d{4}-/, "").split(" ");
  return `<span class="est-row-booking${cancelled ? " is-cancelled" : ""}" title="${escapeHtml(label)}">📅 ${escapeHtml(day)}${time ? `<span class="est-row-booking-time"> ${escapeHtml(time)}</span>` : ""}</span>`;
}

function estimateRowHtml(r, sessionNo) {
  const id = escapeHtml(r.id);
  const contact = r.Phone || r.Email || "연락처 없음";
  const typeSize =
    [r.SpaceType, r.SpaceSize].filter(Boolean).join(" / ") || "공간 미입력";
  const schedule = r.Schedule || "일정 미입력";
  const budget = budgetCardHtml(r);
  const planTitle = `${escapeHtml(typeSize)} · ${escapeHtml(schedule)} · ${budget
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim()}`;
  const sources = `${sourceBadges(r)} ${sessionBadgeHtml(sessionNo)}`;
  const cls = ["est-row"];
  if (r.id === selectedId) cls.push("is-selected");
  if (r.ConsultAt && !r.ConsultCancelledAt) cls.push("has-booking");
  return `
        <div class="${cls.join(" ")}" data-id="${id}">
          <div class="est-row-line">
            <button type="button" class="est-row-toggle" data-est-open title="누르면 접수 상세">
              <span class="est-row-who">
                <strong>${escapeHtml(r.Name || "이름 없음")}</strong>
                <small>${escapeHtml(contact)}</small>
              </span>
              <span class="est-row-status">${statusBadge(r.Status)}${rowBookingHtml(r)}</span>
              <span class="est-row-plan" title="${planTitle}">${escapeHtml(typeSize)} · ${escapeHtml(schedule)} · ${budget}</span>
              <span class="est-row-branch">${branchBadge(r.Branch || "지점 무관")}</span>
              <span class="est-row-src">${sources}</span>
            </button>
            <button type="button" class="est-row-detail" data-est-open>상세</button>
          </div>
        </div>`;
}

// 목록 끝: 남은 건이 있으면 다음 페이지를 이어 받는 버튼
function moreButtonHtml() {
  const left = listState.total - rows.length;
  if (!listState.nextCursor || left <= 0) return "";
  return `
    <div class="est-more">
      <button type="button" class="btn btn-ghost" id="btnEstMore">더 보기</button>
      <span>남은 ${fmtInt(left)}건</span>
    </div>`;
}

// 지금까지 받은 줄을 날짜별로 묶어 그린다. 「N회접수」·예산 구간은 워커가 줄에 실어 보낸다.
function render() {
  const list = rows;
  if (!list.length) {
    body.innerHTML = '<div class="empty-state">접수 내역이 없습니다.</div>';
    return;
  }
  const groups = [];
  for (const r of list) {
    const submittedDate = kstDateKey(r.SubmittedAt);
    let group = groups[groups.length - 1];
    if (!group || group.date !== submittedDate) {
      group = { date: submittedDate, cards: [] };
      groups.push(group);
    }
    group.cards.push(r);
  }
  body.innerHTML =
    ESTIMATE_ROWS_HEAD +
    groups
      .map(
        (group) => `
    <section class="est-date-group">
      <div class="est-date-head">
        <strong>${escapeHtml(group.date)}</strong>
        <span>${listState.days[group.date] ?? group.cards.length}건</span>
      </div>
      <div class="est-date-rows">${group.cards
        .map((r) => estimateRowHtml(r, r.SessionNo || 1))
        .join("")}</div>
    </section>`,
      )
      .join("") +
    moreButtonHtml();
  body.querySelector("#btnEstMore")?.addEventListener("click", loadMore);
  // 줄 어디를 눌러도(줄 끝 '상세' 포함) 예전 카드처럼 접수 상세가 열린다
  body.querySelectorAll(".est-row").forEach((row) => {
    const id = row.dataset.id;
    row.querySelectorAll("[data-est-open]").forEach((btn) => {
      btn.addEventListener("click", () => openDetail(id));
    });
  });
}

// 예약이 며칠 뒤인지 — 날짜만 비교한다(시각까지 보면 오늘이 어제로 밀린다)
function ddayText(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const a = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const b = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((a - b) / 86400000);
  if (diff === 0) return "오늘";
  if (diff === 1) return "내일";
  if (diff === -1) return "어제";
  return diff > 0 ? `${diff}일 뒤` : `${-diff}일 지남`;
}

// 예약 띠 — 저장 뒤에도 이 함수로 다시 그린다
function consultBandHtml(r) {
  if (!r.ConsultAt) {
    return `<div class="nd-book none"><span>📅 상담 예약 미정</span></div>`;
  }
  const dday = ddayText(r.ConsultAt);
  const date = consultDateParam(r.ConsultAt);
  const cancelled = !!r.ConsultCancelledAt;
  return `<div class="nd-book${cancelled ? " cancelled" : ""}">
      <span>📅 ${escapeHtml(fmtConsultAt(r.ConsultAt))} · ${escapeHtml(r.ConsultBranch || "지점 미정")}</span>
      ${cancelled ? `<span class="dday">취소됨</span>` : dday ? `<span class="dday">${escapeHtml(dday)}</span>` : ""}
      ${date ? `<a class="nd-book-link" href="calendar?date=${date}">일정 확인</a>` : ""}
    </div>`;
}

// 첨부 조각에 붙일 이름 — 확장자를 보고 앞에 표시를 하나 단다
function fileLabel(u) {
  let name = String(u).split("/").pop() || "파일";
  try {
    name = decodeURIComponent(name);
  } catch {
    /* 인코딩이 깨진 이름은 원문 그대로 쓴다 */
  }
  const ext = name.split(".").pop().toLowerCase();
  const mark = ["jpg", "jpeg", "png", "webp", "gif", "svg"].includes(ext)
    ? "🖼"
    : "📄";
  return `${mark} ${name}`;
}

function filesList(raw) {
  if (!Array.isArray(raw) || !raw.length) return "<em>없음</em>";
  return raw
    .map(
      (u) =>
        `<a href="${escapeHtml(u)}" target="_blank" rel="noopener" class="file-chip">${escapeHtml(u.split("/").pop())}</a>`,
    )
    .join("");
}

function historyHtml(history) {
  if (!history)
    return `<div class="history-box">이전 접수 내역 조회 중...</div>`;
  const total = history.total || 1;
  const sessionNo = history.sessionNo || 1;
  const prev = history.previousLatest;
  const sessionLine =
    sessionNo > 1
      ? `<span class="session-pill">${sessionNo}회차</span> <span style="font-size:12px;color:var(--c-text-sub);">(총 ${total}회)</span>`
      : `<span class="session-pill" style="background:#d1fae5;color:#065f46;">신규 고객</span>`;

  let html = `<div class="history-box"><h4>상담 회차</h4><div style="margin-bottom:8px;">${sessionLine}</div>`;
  if (prev) {
    html += `<div style="font-size:12px;color:var(--c-text-sub);margin-bottom:4px;">직전 접수</div>`;
    const items = (history.previous || []).slice(0, 5);
    html += items
      .map((p) => {
        const src = (p.source || "homepage").toLowerCase();
        const srcLabel = src === "meta" ? "Meta" : "홈페이지";
        return `<div class="history-item">
          <span class="h-date">${escapeHtml(fmtDateTime(p.submittedAt))}</span>
          <span class="h-meta">· ${escapeHtml(srcLabel)} · ${escapeHtml(p.status || "—")}${p.branch ? " · " + escapeHtml(p.branch) : ""}</span>
        </div>`;
      })
      .join("");
    if ((history.previous || []).length > 5) {
      html += `<div style="font-size:11px;color:var(--c-text-sub);margin-top:4px;">외 ${history.previous.length - 5}건</div>`;
    }
  }
  html += "</div>";
  return html;
}

function memoItemHtml(memo) {
  const updated = memo.updatedAt && memo.updatedAt !== memo.createdAt;
  return `
    <div class="memo-item" data-memo-id="${memo.id}">
      <div class="memo-head">
        <span><strong>${escapeHtml(memo.author || "관리자")}</strong> · ${escapeHtml(fmtDateTime(memo.createdAt))}${updated ? " <span style='color:#94a3b8;'>(수정됨)</span>" : ""}</span>
        <span class="memo-actions">
          <button type="button" data-act="edit">수정</button>
          <button type="button" data-act="del">삭제</button>
        </span>
      </div>
      <div class="memo-body">${escapeHtml(memo.body)}</div>
    </div>
  `;
}

function memoThreadHtml(memos) {
  if (!memos || !memos.length) {
    return `<div class="memo-empty">아직 작성된 메모가 없습니다. 아래에서 새 메모를 추가하세요.</div>`;
  }
  return memos.map(memoItemHtml).join("");
}

// 수기 등록 때만 붙는 칸 — 폼을 거치지 않은 고객이 어디로 연락해 왔는지, 언제 받았는지
const MANUAL_ROUTES = ["전화 문의", "매장 방문", "지인 소개", "기타"];
function manualIntakeFieldsHtml() {
  return `
    <div class="field-row-2">
      <div class="field">
        <label for="cRoute">접수 경로</label>
        <select id="cRoute">${MANUAL_ROUTES.map((x) => `<option value="${x}">${x}</option>`).join("")}</select>
      </div>
      <div class="field">
        <label for="cSubmittedAt">접수 일시</label>
        <input type="datetime-local" id="cSubmittedAt" value="${toLocalInputValue(new Date().toISOString())}" />
      </div>
    </div>`;
}

function customerEditFormHtml(r, opts = {}) {
  return `
    <div class="field-row-2">
      <div class="field">
        <label>이름</label>
        <input type="text" id="cName" value="${escapeHtml(r.Name || "")}" />
      </div>
      <div class="field">
        <label>연락처</label>
        <input type="tel" id="cPhone" value="${escapeHtml(r.Phone || "")}" />
      </div>
    </div>
    <div class="field">
      <label>이메일</label>
      <input type="email" id="cEmail" value="${escapeHtml(r.Email || "")}" />
    </div>
    ${opts.create ? manualIntakeFieldsHtml() : ""}
    <div class="field-row-2">
      <div class="field">
        <label>공간 유형</label>
        <select id="cSpaceType">
          ${["", "아파트", "빌라", "주택", "상가", "기타"]
            .map(
              (s) =>
                `<option value="${s}" ${r.SpaceType === s ? "selected" : ""}>${s || "— 선택 —"}</option>`,
            )
            .join("")}
        </select>
      </div>
      <div class="field">
        <label>공간 면적</label>
        <select id="cSpaceSize">
          ${["", "20~30평", "30~40평", "40~50평", "50평 이상", "기타"]
            .map(
              (s) =>
                `<option value="${s}" ${r.SpaceSize === s ? "selected" : ""}>${s || "— 선택 —"}</option>`,
            )
            .join("")}
        </select>
      </div>
    </div>
    <div class="field-row-3">
      <div class="field" style="flex:0 0 110px">
        <label>우편번호</label>
        <input type="text" id="cPostcode" value="${escapeHtml(r.Postcode || "")}" />
      </div>
      <div class="field" style="flex:1">
        <label>주소</label>
        <input type="text" id="cAddress" value="${escapeHtml(r.Address || "")}" />
      </div>
    </div>
    <div class="field">
      <label>상세주소</label>
      <input type="text" id="cAddressDetail" value="${escapeHtml(r.AddressDetail || "")}" />
    </div>
    <div class="field-row-2">
      <div class="field">
        <label>공사 희망 일정</label>
        <input type="text" id="cSchedule" value="${escapeHtml(r.Schedule || "")}" placeholder="예: 00년 00월" />
      </div>
      <div class="field">
        <label>지점</label>
        <input type="text" id="cBranch" value="${escapeHtml(r.Branch || "")}" />
      </div>
    </div>
    <div class="field">
      <label for="cBudget">가용 예산 (직접 입력)</label>
      <input type="text" id="cBudget" value="${escapeHtml(budgetInputValue(r))}" data-initial="${escapeHtml(budgetInputValue(r))}" placeholder="예: 5천만원, 1억 2천, 7000" autocomplete="off" />
      <p class="field-hint" id="cBudgetHint"></p>
    </div>
    ${
      opts.create
        ? ""
        : `<div class="field">
      <label>유입 경로</label>
      <input type="text" id="cReferral" value="${escapeHtml(r.Referral || "")}" />
    </div>`
    }
    <div class="field">
      <label>상세 내용</label>
      <textarea id="cDetail" rows="5">${escapeHtml(r.Detail || "")}</textarea>
    </div>
    <div class="form-actions">
      <button class="btn btn-ghost" data-customer-close-form type="button">취소</button>
      <button class="btn btn-primary" id="btnSaveCustomer" type="submit">${opts.create ? "고객 등록" : "고객 정보 저장"}</button>
    </div>
  `;
}

function openCustomerEdit(id) {
  const r = detailCache[id];
  if (!r || !customerForm) return;
  const title = document.getElementById("customerModalTitle");
  if (title) title.textContent = `${r.Name || "이름 없음"} 고객정보 수정`;
  customerForm.innerHTML = customerEditFormHtml(r);
  customerForm.onsubmit = (e) => {
    e.preventDefault();
    doSaveCustomer(id);
  };
  customerForm
    .querySelector("[data-customer-close-form]")
    ?.addEventListener("click", closeCustomerModal);
  const budgetInput = customerForm.querySelector("#cBudget");
  const budgetHint = customerForm.querySelector("#cBudgetHint");
  const showBudgetHint = () => {
    if (!budgetInput || !budgetHint) return;
    const hint = budgetInputHint(r, budgetInput.value);
    budgetHint.innerHTML = hint.html;
    budgetHint.classList.toggle("is-error", !hint.ok);
  };
  budgetInput?.addEventListener("input", showBudgetHint);
  showBudgetHint();
  openModal(customerModal);
  customerForm.querySelector("#cName")?.focus();
}

// 폼을 거치지 않은 고객(전화·방문·소개)을 관리자가 직접 카드로 만든다.
// 고객정보 수정 창을 그대로 쓰고 접수 경로·접수 일시만 더한다.
function openCustomerCreate() {
  if (!customerForm) return;
  const title = document.getElementById("customerModalTitle");
  if (title) title.textContent = "고객 직접 등록";
  customerForm.innerHTML = customerEditFormHtml({}, { create: true });
  customerForm.onsubmit = (e) => {
    e.preventDefault();
    doCreateCustomer();
  };
  customerForm
    .querySelector("[data-customer-close-form]")
    ?.addEventListener("click", closeCustomerModal);
  const budgetInput = customerForm.querySelector("#cBudget");
  const budgetHint = customerForm.querySelector("#cBudgetHint");
  const showBudgetHint = () => {
    if (!budgetInput || !budgetHint) return;
    const text = budgetInput.value.trim();
    const hint = text
      ? budgetInputHint({ SpaceSize: customerForm.querySelector("#cSpaceSize")?.value }, text)
      : { ok: true, html: "비워 두면 금액 미기재로 셉니다" };
    budgetHint.innerHTML = hint.html;
    budgetHint.classList.toggle("is-error", !hint.ok);
  };
  budgetInput?.addEventListener("input", showBudgetHint);
  customerForm.querySelector("#cSpaceSize")?.addEventListener("change", showBudgetHint);
  showBudgetHint();
  openModal(customerModal);
  customerForm.querySelector("#cName")?.focus();
}

async function doCreateCustomer() {
  const btn = customerForm?.querySelector("#btnSaveCustomer");
  if (!customerForm || !btn) return;
  const val = (sel) => customerForm.querySelector(sel)?.value?.trim() ?? "";
  const name = val("#cName");
  const phone = val("#cPhone");
  if (!name || !phone) {
    adminUtil.toast("이름·연락처는 필수입니다", "error");
    return;
  }
  let estimateAmount = 0;
  const budgetText = val("#cBudget");
  if (budgetText) {
    const hint = budgetInputHint({ SpaceSize: val("#cSpaceSize") }, budgetText);
    if (!hint.ok) {
      adminUtil.toast("가용 예산 금액을 읽지 못했습니다. 단위를 붙여 적어 주세요", "error");
      customerForm.querySelector("#cBudget")?.focus();
      return;
    }
    estimateAmount = hint.amount;
  }
  // 같은 연락처로 이미 카드가 있으면 한 번 확인한다(같은 고객 카드가 둘로 갈라지지 않게).
  // 목록 전체를 들고 있지 않으므로 워커에 그 번호 한 건만 묻는다.
  btn.disabled = true;
  const digits = phone.replace(/\D/g, "");
  let dup = null;
  try {
    dup = (await adminUtil.api(`/api/estimates?view=dup&phone=${encodeURIComponent(digits)}`))?.match || null;
  } catch {
    /* 확인하지 못해도 등록은 막지 않는다 */
  }
  if (
    dup &&
    !confirm(
      `같은 연락처로 접수된 고객이 있습니다.\n${dup.Name || "이름 없음"} · ${fmtDateTime(dup.SubmittedAt)}\n\n그래도 새 카드를 만들까요?`,
    )
  ) {
    btn.disabled = false;
    return;
  }
  const at = val("#cSubmittedAt");
  try {
    const d = await adminUtil.api("/api/estimates/manual", {
      method: "POST",
      json: {
        name,
        phone,
        email: val("#cEmail"),
        route: val("#cRoute"),
        submittedAt: at ? kstLocalToIso(at) : "",
        spaceType: val("#cSpaceType"),
        spaceSize: val("#cSpaceSize"),
        postcode: val("#cPostcode"),
        address: val("#cAddress"),
        addressDetail: val("#cAddressDetail"),
        schedule: val("#cSchedule"),
        branch: val("#cBranch"),
        detail: customerForm.querySelector("#cDetail")?.value ?? "",
        estimateAmount,
      },
    });
    adminUtil.cacheInvalidate("/api/estimates");
    detailCache[d.id] = { ...d.record, ConceptFiles: [], FloorPlans: [] };
    listMemo.clear();
    closeCustomerModal();
    await reloadList();
    openDetail(d.id);
    adminUtil.toast("고객 카드를 등록했습니다");
  } catch (e) {
    adminUtil.toast("등록 실패: " + e.message, "error");
  } finally {
    if (btn.isConnected) btn.disabled = false;
  }
}

// 접수할 때 워커가 남긴 방문 정보(2026-11-02 이후 접수). 방문 횟수는 접수 시점 기준
// 최근 30일 방문 수(접수한 방문 포함, 자체 트래커 방문자 ID 기준)이고, 기기는 User-Agent
// 로 읽은 요약이다. 값이 없는 옛 접수·Meta 입력양식 리드는 줄을 그리지 않는다.
function visitorMetaHtml(r) {
  const count = Number(r?.VisitCount || 0);
  const device = String(r?.DeviceInfo || "").trim();
  if (!count && !device) return "";
  const parts = [];
  if (count > 0) {
    const revisit = Number(r.IsRevisit || 0) === 1 || count >= 2;
    let first = "";
    const t = Date.parse(r.FirstVisitAt || "");
    if (revisit && Number.isFinite(t)) {
      const d = new Date(t + 9 * 3600 * 1000);
      first = `, 첫 방문 ${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
    }
    parts.push(
      `<span class="nd-visit-item" style="display:inline-block;margin-right:12px" title="접수 시점 기준 최근 30일 방문 횟수(접수한 방문 포함)"><b>방문</b> ${count}회 (${revisit ? `재방문${first}` : "첫 방문"})</span>`,
    );
  }
  if (device) parts.push(`<span class="nd-visit-item" style="display:inline-block"><b>기기</b> ${escapeHtml(device)}</span>`);
  return `<div class="nd-meta nd-visitor" style="margin-top:3px">${parts.join("")}</div>`;
}

// Meta 광고 접수의 출처 — 플랫폼(Instagram·Facebook·Threads)·캠페인·소재. 워커 목록 API 가
// 텔레그램 광고정보 블록과 같은 계산으로 AdSource 를 싣는다(랜딩 플랫폼은 접수 때 UA 로 읽는다).
// Meta 접수가 아니면 AdSource 가 null 이라 줄을 그리지 않는다.
function adSourceHtml(r) {
  const ad = r?.AdSource;
  if (!ad) return "";
  const item = (label, value, title = "") =>
    `<span class="nd-visit-item" style="display:inline-block;margin-right:12px"${title ? ` title="${escapeHtml(title)}"` : ""}><b>${label}</b> ${escapeHtml(value)}</span>`;
  const platform = ad.platform || "Meta (플랫폼 확인 불가)";
  const parts = [
    item(
      "광고",
      ad.channel && ad.channel !== "랜딩" ? `${platform} · ${ad.channel}` : platform,
      ad.platform ? "" : "인스타그램·페이스북 앱 밖의 브라우저로 접수해 플랫폼을 알 수 없습니다",
    ),
  ];
  if (ad.campaign) parts.push(item("캠페인", ad.campaign));
  if (ad.creative) parts.push(item("소재", ad.creative, "고객이 보고 들어온 광고 소재"));
  return `<div class="nd-meta nd-adsource" style="margin-top:3px">${parts.join("")}</div>`;
}

async function openDetail(id, { quiet = false } = {}) {
  selectedId = id;
  render();
  // 상세는 줄을 열 때 그 한 건만 받는다. 받은 건은 저장할 때 같이 고쳐 두고 다시 쓴다.
  let r = detailCache[id];
  if (!r) {
    try {
      r = (await adminUtil.api(`/api/estimates/${encodeURIComponent(id)}`))?.estimate;
    } catch (e) {
      if (!quiet) adminUtil.toast("접수 상세를 불러오지 못했습니다: " + e.message, "error");
      return;
    }
    // 이탈 팝업만 거친 작성중 건은 목록에 없는 건이라 열지 않는다
    if (!r || r.Status === "작성중") return;
    detailCache[id] = r;
  }
  if (selectedId !== id) return; // 받는 사이 다른 줄을 눌렀다
  const history = historyCache[id];
  const sessionNo = history?.sessionNo || rows.find((x) => x.id === id)?.SessionNo || 1;
  if (modalTitle) modalTitle.textContent = `${r.Name || "이름 없음"} 접수 상세`;
  if (btnOpenCustomerEdit) {
    btnOpenCustomerEdit.onclick = () => openCustomerEdit(id);
  }
  if (btnSendSms) {
    btnSendSms.onclick = () => openSmsModal(id);
  }

  const attachments = [
    ...(Array.isArray(r.ConceptFiles) ? r.ConceptFiles : []),
    ...(Array.isArray(r.FloorPlans) ? r.FloorPlans : []),
  ];
  const keyword = extractSearchKeyword(r?.FirstRefPath);
  const formRows = metaFormRows(r);
  const isMeta = (r.Source || "").toLowerCase() === "meta";
  const inflowRows =
    (r.Referral
      ? `<dt>${isSlugLead(r) ? "마케팅 슬러그" : "경로"}</dt><dd>${escapeHtml(r.Referral)}</dd>`
      : "") +
    inflowDetailRows(r) +
    (isMeta
      ? `<dt>Meta 플랫폼</dt><dd>${escapeHtml(r.AdSource?.platform || r.Platform || "—")}</dd>` +
        `<dt>Meta 캠페인</dt><dd>${escapeHtml(r.AdSource?.campaign || r.Campaign || "—")}</dd>` +
        (r.AdSource?.creative
          ? `<dt>Meta 소재</dt><dd>${escapeHtml(r.AdSource.creative)}</dd>`
          : "")
      : "");
  const inflowCount = (inflowRows.match(/<dt/g) || []).length;
  const spaceText = [r.SpaceType, r.SpaceSize].filter(Boolean).join(" · ");
  const addressText = [r.Postcode, r.Address, r.AddressDetail]
    .filter(Boolean)
    .join(" ");

  detail.innerHTML = `
    <div class="nd-top">
      <div class="nd-row1">
        <span class="nd-name">${escapeHtml(r.Name || "이름 없음")}</span>
        <span id="detailSessionSlot">${sessionBadgeHtml(sessionNo)}</span>
        ${sourceBadges(r)}
        ${keyword ? `<span class="nd-kw">🔍 ${escapeHtml(keyword)}</span>` : ""}
        <span class="nd-sp"></span>
        ${statusBadge(r.Status)}
      </div>
      <div class="nd-row2">
        ${r.Phone ? `<a class="nd-act" href="tel:${escapeHtml(String(r.Phone).replace(/[^0-9+]/g, ""))}">📞 ${escapeHtml(r.Phone)}</a>` : ""}
        ${r.Email ? `<a class="nd-act" href="mailto:${escapeHtml(r.Email)}">✉ ${escapeHtml(r.Email)}</a>` : ""}
        ${r.Phone || r.Email ? `<button class="nd-act ghost" type="button" id="btnCopyContact">복사</button>` : ""}
      </div>
      <div class="nd-meta">
        ${fmtDateTime(r.SubmittedAt)} 접수 · IP ${escapeHtml(r.IP || "—")} · 희망 지점 ${escapeHtml((r.Branch || "지점 무관").replace(/^지점\s*/, ""))}
      </div>
      ${visitorMetaHtml(r)}
      ${adSourceHtml(r)}
    </div>

    ${consultBandHtml(r)}

    <input class="pt" type="radio" name="ndTab" id="ndTab1" checked />
    <input class="pt" type="radio" name="ndTab" id="ndTab2" />
    <div class="nd-tabbar">
      <div class="nd-seg">
        <label class="lb1" for="ndTab1">접수 정보</label>
        <label class="lb2" for="ndTab2">상담 처리 <i class="dot-unsaved"></i></label>
      </div>
    </div>

    <div class="nd-body">
      <div class="nd-cols">
        <div class="nd-col">
          <div class="nd-colhead">고객 정보 <em>· 요청·현장·기록</em></div>

          <div class="nd-card">
            <div class="nd-card-h">
              <b>요청 내용</b><span class="tail">${sourceKey(r.Source) === "manual" ? "직접 등록할 때 적은 내용" : "고객이 직접 쓴 문장"}</span>
            </div>
            <div class="nd-quote">${r.Detail ? escapeHtml(r.Detail) : '<span style="color:#cbd2da">접수내용 없음</span>'}</div>
          </div>

           <div class="nd-card">
             <div class="nd-card-h"><b>고객 정보</b><button type="button" class="btn btn-ghost btn-sm nd-inline-edit" id="btnOpenCustomerEditInline">고객정보 수정</button></div>
            <div class="nd-grid">
              <div class="nd-f">
                <b>공간</b><span${spaceText ? "" : ' class="empty"'}>${escapeHtml(spaceText || "미입력")}</span>
              </div>
              <div class="nd-f">
                <b>희망 일정</b><span${r.Schedule ? "" : ' class="empty"'}>${escapeHtml(r.Schedule || "미입력")}</span>
              </div>
              <div class="nd-f nd-wide nd-budget">
                <b>가용 예산</b>${budgetDetailHtml(r)}
              </div>
              <div class="nd-f nd-wide">
                <b>주소</b><span${addressText ? "" : ' class="empty"'}>${escapeHtml(addressText || "미입력")}</span>
              </div>
            </div>
            ${
              attachments.length
                ? `<div class="nd-attach">
                     <b>첨부 ${attachments.length}</b>
                     ${attachments
                       .map(
                         (u) =>
                           `<a class="nd-file" href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer">${escapeHtml(fileLabel(u))}</a>`,
                       )
                       .join("")}
                   </div>`
                : ""
            }
          </div>

          ${
            formRows
              ? `<div class="nd-card">
                   <div class="nd-card-h">
                     <b>폼 응답</b><span class="tail">고객이 입력양식에 답한 원문</span>
                   </div>
                   <dl class="nd-kv">${formRows}</dl>
                 </div>`
              : ""
          }

          <div class="nd-card">
            <div class="nd-card-h"><b>메모</b><span class="tail">내부용</span></div>
            <div class="memo-thread" id="memoThread">
              ${memoCache[id] ? memoThreadHtml(memoCache[id]) : '<div class="memo-empty">불러오는 중...</div>'}
            </div>
            <div class="memo-editor">
              <textarea id="memoInput" placeholder="새 메모를 입력하세요 (Ctrl+Enter 저장)"></textarea>
              <div class="memo-editor-row">
                <input type="text" id="memoAuthor" placeholder="작성자 (선택)" style="width:140px;padding:6px 8px;border:1px solid var(--c-border);border-radius:6px;font-size:12px;" />
                <button class="btn btn-primary" id="btnAddMemo" type="button">메모 추가</button>
              </div>
            </div>
          </div>
        </div>

        <div class="nd-col work">
          <div class="nd-colhead">상담 처리 <em>· 일정·담당·계약</em></div>

          <div class="nd-card">
            <div class="nd-card-h"><b>상담 관리</b></div>
            <div class="est-manage-grid">
              <div class="field">
                <label>상태</label>
                <select id="editStatus">
                  ${statusOptions(r.Status)}
                </select>
              </div>
              <div class="field">
                <label>담당자</label>
                <input type="text" id="editAssignee" value="${escapeHtml(r.Assignee || "")}" />
              </div>
              <div class="field">
                <label>첫 연락 일시</label>
                <input type="datetime-local" id="editContactedAt" value="${toLocalInputValue(r.ContactedAt)}" />
              </div>
              <div class="field">
                <label>상담 예약 일시</label>
                <input type="datetime-local" id="editConsultAt" value="${toLocalInputValue(r.ConsultAt)}" />
              </div>
              <div class="field">
                <label>미팅 종류</label>
                <select id="editConsultTypeId">${meetingTypeOptions(r.ConsultTypeId)}</select>
              </div>
              <p class="nd-sync">
                📅 저장하면 <b>상담 캘린더</b>에 올라가고
                <b>데이원디자인 상담일정관리</b> 채널로 알림이 갑니다.
                일시를 비우면 예약이 없던 것이 되고, 캘린더에서 취소하면
                일정은 <b>취소됨</b>으로 남습니다.
              </p>
              <div class="field">
                <label>상담 지점</label>
                <select id="editConsultBranch">
                  <option value="">미정</option>
                  ${CONSULT_BRANCHES.map(
                    (b) =>
                      `<option value="${escapeHtml(b)}"${r.ConsultBranch === b ? " selected" : ""}>${escapeHtml(b)}</option>`,
                  ).join("")}
                  ${
                    r.ConsultBranch &&
                    !CONSULT_BRANCHES.includes(r.ConsultBranch)
                      ? `<option value="${escapeHtml(r.ConsultBranch)}" selected>${escapeHtml(r.ConsultBranch)}</option>`
                      : ""
                  }
                </select>
              </div>
            </div>
            <div class="nd-contract">${contractPanelHtml(r)}</div>
          </div>
        </div>
      </div>

      <div class="nd-folds">
        ${
          inflowCount
            ? `<details class="nd-fold nd-fold-inflow">
                 <summary>
                   <span>
                     <span class="lb">유입 경로</span>
                     <span class="nd-hint">${inflowCount}항목 · 경로와 검색어</span>
                   </span>
                 </summary>
                 <div class="in"><dl class="nd-kv">${inflowRows}</dl></div>
               </details>`
            : ""
        }
        <details class="nd-fold nd-fold-history">
          <summary>
            <span>
              <span class="lb">변경 이력 · 방문 히스토리</span>
              <span class="nd-hint">상태 변경과 회차별 방문 경로</span>
            </span>
          </summary>
          <div class="in">
            <div id="historyBox">${historyHtml(history)}</div>
            <div class="visit-history-thread" id="visitHistoryThread" style="margin-top:10px">
              <div class="visit-history-empty">불러오는 중...</div>
            </div>
          </div>
        </details>
      </div>
    </div>

    <div class="nd-savebar">
      <button class="btn btn-danger" id="btnDelete" type="button">테스트 접수 삭제</button>
      <span class="hint" id="saveHint">고치면 여기에 알려 드립니다</span>
      <span class="sp"></span>
      <button class="btn btn-primary" id="btnPatch">상담 정보 저장</button>
    </div>
  `;

  openModal(detailModal);

  // 고친 것이 있으면 저장 바와 탭에 표시한다 — 좁은 화면에서는 다른 탭으로
  // 넘어가면 고친 칸이 화면에서 사라지므로 점으로 알린다
  const markDirty = () => {
    detail.classList.add("has-unsaved");
    const hint = detail.querySelector("#saveHint");
    if (hint) {
      hint.textContent = "변경한 내용이 있습니다";
      hint.classList.add("on");
    }
  };
  detail
    .querySelectorAll(".nd-col.work input, .nd-col.work select")
    .forEach((el) => {
      el.addEventListener("change", markDirty);
      el.addEventListener("input", markDirty);
    });

  detail.querySelector("#btnCopyContact")?.addEventListener("click", () => {
    const text = [r.Phone, r.Email].filter(Boolean).join(" / ");
    if (!text) return;
    navigator.clipboard
      ?.writeText(text)
      .then(() => adminUtil.toast("연락처를 복사했습니다"))
      .catch(() => adminUtil.toast("복사하지 못했습니다", "error"));
  });
  detail.querySelector("#btnOpenCustomerEditInline")?.addEventListener("click", () => openCustomerEdit(id));
  detail.querySelector("[data-budget-edit]")?.addEventListener("click", () => {
    openCustomerEdit(id);
    customerForm?.querySelector("#cBudget")?.focus();
  });

  detail.querySelector("#btnContractAdd")?.addEventListener("click", () => {
    const panel = detail.querySelector("#contractPanel");
    const body = panel?.querySelector(".est-contract-body");
    if (!panel || !body) return;
    body.hidden = false;
    detail.querySelector("#editContractAmount")?.focus();
    loadContractHistory(id);
  });
  detail.querySelector("#editContractRegion")?.addEventListener("focus", (e) => {
    if (!e.target.value) e.target.value = [r.Address || ""].join(" ").trim().split(/\s+/).slice(0, 3).join(" ");
  });
  detail.querySelector("#btnContractAddressSearch")?.addEventListener("click", () => {
    if (!window.daum?.Postcode) {
      adminUtil.toast("다음 주소 검색을 불러오지 못했습니다", "error");
      return;
    }
    new window.daum.Postcode({
      oncomplete(data) {
        const address = data.roadAddress || data.jibunAddress || "";
        detail.querySelector("#editContractPostcode").value = data.zonecode || "";
        detail.querySelector("#editContractAddress").value = address;
        detail.querySelector("#editContractRegion").value = address.split(/\s+/).slice(0, 3).join(" ");
        detail.querySelector("#editContractAddressDetail")?.focus();
      },
    }).open();
  });
  detail.querySelector("#btnSaveContract")?.addEventListener("click", () => saveContract(id));
  detail.querySelector("#btnContractCancel")?.addEventListener("click", () => {
    const panel = detail.querySelector("#contractPanel");
    if (!panel) return;
    panel.dataset.open = "0";
    panel.dataset.release = "1";
    adminUtil.toast("계약 해제 상태입니다. 저장을 눌러야 반영됩니다.");
  });
  detail
    .querySelector("#btnPatch")
    .addEventListener("click", () => doPatch(id));
  detail
    .querySelector("#btnDelete")
    .addEventListener("click", () => doDelete(id, r.Name));
  detail
    .querySelector("#btnAddMemo")
    .addEventListener("click", () => addMemo(id));
  detail.querySelector("#memoInput").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      addMemo(id);
    }
  });
  bindMemoActions(id);

  // 메모 + 회차 + 방문 히스토리 병렬 로드
  if (!memoCache[id]) loadMemos(id);
  if (!historyCache[id]) loadHistory(id);
  loadMeetingSettings().then(() => {
    const typeSelect = detail.querySelector("#editConsultTypeId");
    if (typeSelect) typeSelect.innerHTML = meetingTypeOptions(r.ConsultTypeId);
  });
  loadContractHistory(id);
  loadVisitHistory(id, r.SubmittedAt);
}

function contractHistoryHtml(records) {
  if (!Array.isArray(records) || !records.length) return `<div class="est-contract-empty">아직 계약금 저장 이력이 없습니다.</div>`;
  return `<ol class="est-contract-history-list">${records.map((item) => {
    const delta = Number(item.amount || 0) - Number(item.previousAmount || 0);
    const sign = delta >= 0 ? "+" : "−";
    return `<li><div><b>${escapeHtml(item.stage || "협의")}</b><span>${escapeHtml(item.savedAtKst || fmtDateTime(item.savedAt))}</span></div><strong>${fmtInt(item.amount)}원</strong><small>${fmtInt(item.previousAmount)}원 → ${fmtInt(item.amount)}원 (${sign}${fmtInt(Math.abs(delta))}원) · ${escapeHtml(item.reason || "사유 미입력")} · ${escapeHtml(item.region || "지역 미입력")}</small></li>`;
  }).join("")}</ol>`;
}

const contractHistoryState = {};
const contractRequestState = {};

function contractRequestKey() {
  return window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function loadContractHistory(id, cursor = "") {
  const slot = detail?.querySelector("#contractHistory");
  if (!slot) return;
  try {
    const state = contractHistoryState[id] || { rows: [], cursor: "", hasMore: false };
    const data = await adminUtil.api(`/api/estimates/${id}/contracts?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    const rows = data?.records || data?.contracts || [];
    state.rows = cursor ? [...state.rows, ...rows] : rows;
    state.cursor = data?.nextCursor || "";
    state.hasMore = Boolean(data?.hasMore && state.cursor);
    contractHistoryState[id] = state;
    slot.innerHTML = contractHistoryHtml(state.rows) + (state.hasMore ? `<button type="button" class="btn btn-ghost btn-sm est-contract-more" id="btnContractMore">이력 더보기</button>` : "");
    slot.querySelector("#btnContractMore")?.addEventListener("click", () => loadContractHistory(id, state.cursor));
    const region = rows[0]?.region;
    const regionInput = detail?.querySelector("#editContractRegion");
    if (regionInput && region && !regionInput.value) regionInput.value = region;
  } catch (e) {
    slot.innerHTML = `<div class="est-contract-empty">계약금 이력을 불러오지 못했습니다.</div>`;
  }
}

const visitHistoryCache = {};

// 방문 히스토리 — 페이지 기록을 방문 회차(30분 공백)로 묶어 진입 경로·본 페이지를 한 줄씩 보여 준다
// (2026-11-21 사용자 지시: 광고로 먼저 왔다가 다른 경로로 접수한 고객의 경로가 카드에 회차별로 남아야 한다).
// 진입 판정·표기는 워커 알림(worker/src/routes/estimates.js visitEntryLabel)과 같다. 네이버만 서비스별로 더 자세히 쓴다.
const VISIT_GAP_MS = 30 * 60 * 1000;
const VISIT_PAGE_LABELS = {
  "/": "홈",
  "/index": "홈",
  "/pages/about": "회사소개",
  "/pages/portfolio": "포트폴리오",
  "/pages/estimates": "견적문의",
  "/pages/project-flow": "진행절차",
  "/pages/community": "커뮤니티",
  "/pages/community-detail": "커뮤니티 글",
  "/lp/all": "통합 랜딩",
  "/lp/gangnam": "서울 랜딩",
  "/lp/bundang": "판교 랜딩",
  "/lp/mag": "매거진 랜딩",
};
const VISIT_LANDING_LABELS = { "lp-all": "통합", "lp-bd": "판교·수지·광교·동탄", "lp-gn": "서울" };
// 정확히 일치할 때만 잡는 utm_source → 출처 키(바이럴 링크·네이버 GFA 광고).
// 워커 normalizeEstimateAttribution(EXACT_UTM_SOURCES)과 같은 표다.
const VISIT_EXACT_SOURCES = new Map([
  ["viral-blog", "viral_blog"],
  ["viral-insta", "viral_insta"],
  ["viral-thread", "viral_threads"],
  ["viral-page", "viral_page"],
  ["viral-clip", "viral_clip"],
  ["naver-gfa", "naver_gfa"],
]);

function visitPageLabel(path) {
  const p = String(path || "").replace(/\.html$/, "").replace(/(.)\/$/, "$1");
  return VISIT_PAGE_LABELS[p] || p || "/";
}

function visitHost(ref) {
  try {
    return ref ? new URL(ref).hostname : "";
  } catch {
    return ref || "";
  }
}

function visitEntryLabel(ev) {
  const host = visitHost(ev.referrer);
  const camp = String(ev.utmCampaign || "");
  const raw = [ev.utmSource, ev.utmMedium, camp, host].join(" ").normalize("NFC").toLowerCase();
  const withCamp = (label) => (camp ? `${label} (${camp})` : label);
  // 바이럴 링크·네이버 GFA 광고는 utm_source 가 정확히 일치하면 리퍼러(인스타·스레드·네이버)보다 먼저 잡는다
  const exact = VISIT_EXACT_SOURCES.get(String(ev.utmSource || "").trim().toLowerCase());
  if (exact) {
    const detail = camp || host;
    return detail ? `${SOURCE_LABEL_MAP[exact]} (${detail})` : SOURCE_LABEL_MAP[exact];
  }
  if (/(instagram-official|인스타그램 오피셜)/.test(raw)) return withCamp("IG오피셜");
  if (/(instagram-marketing|인스타그램 마케팅)/.test(raw)) return withCamp("IG마케팅");
  if (/(facebook|instagram|meta|fbclid|fb\.|ig\.|threads|메타|페이스북|페북|인스타)/.test(raw)) {
    if (/^(paid|cpc|ads?)$/i.test(ev.utmMedium || "")) {
      if (/^lp-[a-z0-9-]+$/i.test(camp)) {
        const name = VISIT_LANDING_LABELS[camp.toLowerCase()];
        return `Meta 광고 · ${name ? `${name} 랜딩 (${camp})` : camp}`;
      }
      return withCamp("Meta 광고");
    }
    return camp ? `Meta (${camp})` : host ? `Meta (${host})` : "Meta";
  }
  if (!ev.utmSource && !host) return "직접 방문";
  const key = /(youtube|youtu\.be|유튜브)/.test(raw)
    ? "youtube"
    : /(naver|nclid|네이버)/.test(raw)
      ? "naver"
      : /(google|gclid|doubleclick|adwords|구글)/.test(raw)
        ? "google"
        : /(kakao|daum|tistory|카카오|카톡|다음)/.test(raw)
          ? "kakao"
          : "";
  const label = key ? sourceLabelDetailed(key, host) : host || ev.utmSource;
  const detail = camp || (key ? host : "");
  return detail ? `${label} (${detail})` : label;
}

function groupVisitEvents(events) {
  const visits = [];
  for (const ev of events) {
    const t = Date.parse(ev.createdAt);
    if (!Number.isFinite(t)) continue;
    const cur = visits[visits.length - 1];
    if (!cur || t - cur.lastT > VISIT_GAP_MS) visits.push({ startT: t, lastT: t, events: [ev] });
    else {
      cur.events.push(ev);
      cur.lastT = t;
    }
  }
  return visits;
}

function visitHistoryHtml(payload, submittedAt) {
  if (!payload || !payload.events || !payload.events.length) {
    return `<div class="visit-history-empty">방문 이력이 없습니다 (SessionId 미수집 또는 첫 page_view 이전 폼 제출)</div>`;
  }
  const submitT = Date.parse(submittedAt || "");
  const visits = groupVisitEvents(payload.events);
  return `<ol class="visit-history-list">${visits
    .map((v, i) => {
      const entry = v.events.find((ev) => ev.referrer || ev.utmSource) || v.events[0];
      const pages = [];
      for (const ev of v.events) {
        const label = visitPageLabel(ev.page);
        if (pages[pages.length - 1] !== label) pages.push(label);
      }
      // 페이지별 시각은 마우스를 올리면 보인다(예전 한 줄씩 목록의 정보)
      const timeline = v.events.map((ev) => `${fmtDateTime(ev.createdAt)} ${visitPageLabel(ev.page)}`).join("\n");
      let mark = "";
      if (Number.isFinite(submitT)) {
        if (submitT >= v.startT && submitT <= v.lastT + VISIT_GAP_MS) mark = " · <b>이 방문에서 접수</b>";
        else if (v.startT > submitT) mark = " · 접수 후 방문";
      }
      const loc = [entry.city, entry.country].filter(Boolean).join(" · ");
      // 카드 옆 패널이 좁아 진입 경로 · 본 페이지 · 기기를 한 칸에 세로로 쌓는다(낱말 중간 줄바꿈 없이)
      return `<li class="visit-history-item ${i === 0 ? "is-first" : ""}" style="grid-template-columns:118px 1fr">
        <span class="visit-time">${escapeHtml(fmtDateTime(entry.createdAt))}</span>
        <div style="display:grid;gap:2px;min-width:0;word-break:keep-all">
          <span class="visit-from" style="white-space:normal;color:var(--c-text)">${escapeHtml(visitEntryLabel(entry))}${mark}</span>
          <span class="visit-page" style="white-space:normal;font-weight:400" title="${escapeHtml(timeline)}">${escapeHtml(pages.join(" → "))}</span>
          <span class="visit-meta" style="white-space:normal">${escapeHtml(entry.device || "")}${loc ? " · " + escapeHtml(loc) : ""}</span>
        </div>
      </li>`;
    })
    .join("")}</ol>`;
}

async function loadVisitHistory(id, submittedAt) {
  const slot = detail?.querySelector("#visitHistoryThread");
  if (!slot) return;
  try {
    if (visitHistoryCache[id]) {
      slot.innerHTML = visitHistoryHtml(visitHistoryCache[id], submittedAt);
      return;
    }
    const data = await adminUtil.api(`/api/estimates/${id}/visit-history`);
    visitHistoryCache[id] = data;
    slot.innerHTML = visitHistoryHtml(data, submittedAt);
  } catch (e) {
    slot.innerHTML = `<div class="visit-history-empty">불러오기 실패</div>`;
  }
}

async function saveContract(id) {
  const panel = detail?.querySelector("#contractPanel");
  const btn = panel?.querySelector("#btnSaveContract");
  if (!panel || !btn) return;
  const amount = Number(panel.querySelector("#editContractAmount")?.value || 0);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    adminUtil.toast("변경 후 총 계약금액을 입력하세요", "error");
    return;
  }
  const record = detailCache[id] || {};
  const request = contractRequestState[id] || { key: contractRequestKey(), expectedVersion: Number(record.ContractVersion || 0) };
  contractRequestState[id] = request;
  btn.disabled = true;
  try {
    await adminUtil.api(`/api/estimates/${id}/contracts`, {
      method: "POST",
      headers: { "Idempotency-Key": request.key },
      json: {
        amount,
        reason: panel.querySelector("#editContractReason")?.value.trim() || "",
        stage: panel.querySelector("#editContractStage")?.value.trim() || "협의",
        contractDate: kstLocalToIso(panel.querySelector("#editContractAt")?.value) || new Date().toISOString(),
        address: panel.querySelector("#editContractAddress")?.value.trim() || record.Address || "",
        addressDetail: panel.querySelector("#editContractAddressDetail")?.value.trim() || record.AddressDetail || "",
        region: panel.querySelector("#editContractRegion")?.value.trim() || "",
        idempotencyKey: request.key,
        expectedVersion: request.expectedVersion,
      },
    });
    try {
      const latest = await adminUtil.api(`/api/estimates/${id}`);
      Object.assign(record, latest?.estimate || latest?.updated || latest || {});
    } catch {
      record.ContractVersion = request.expectedVersion + 1;
    }
    record.ContractAmount = amount;
    listMemo.clear(); // 계약이 상태를 바꿀 수 있다
    const chip = panel.querySelector(".est-contract-chip");
    if (chip) chip.textContent = record.Status === CONTRACT_STATUS ? `계약완료 · 현재 ${fmtInt(amount)}원` : `현재 ${fmtInt(amount)}원`;
    const current = panel.querySelector(".est-contract-current b");
    if (current) current.textContent = `${fmtInt(amount)}원`;
    adminUtil.toast("계약금액 변경을 저장했습니다");
    panel.querySelector("#editContractAmount").value = "";
    panel.querySelector("#editContractReason").value = "";
    delete contractRequestState[id];
    await loadContractHistory(id);
  } catch (e) {
    if (String(e.message || "").toLowerCase().includes("changed")) {
      try {
        const latest = await adminUtil.api(`/api/estimates/${id}`);
        Object.assign(record, latest?.estimate || latest?.updated || latest || {});
        request.expectedVersion = Number(record.ContractVersion || request.expectedVersion);
        await loadContractHistory(id);
        adminUtil.toast("최신 계약금액을 다시 불러왔습니다. 같은 요청키로 재시도할 수 있습니다.", "error");
      } catch {
        adminUtil.toast("최신 계약금액을 불러오지 못했습니다", "error");
      }
    } else {
      adminUtil.toast("계약금액 저장 실패: " + e.message, "error");
    }
  } finally {
    btn.disabled = false;
  }
}

async function doPatch(id) {
  const btn = detail.querySelector("#btnPatch");
  btn.disabled = true;
  const payload = {
    Status: detail.querySelector("#editStatus").value,
    Assignee: detail.querySelector("#editAssignee").value.trim(),
  };
  const contractPanel = detail.querySelector("#contractPanel");
  if (contractPanel) {
    if (contractPanel.dataset.release === "1" && payload.Status === CONTRACT_STATUS) {
      // 계약을 해제했는데 상태가 계약완료로 남으면 집계가 어긋난다.
      payload.Status = "접수대기";
      payload.ContractAt = "";
      payload.ContractOwner = "";
      payload.ContractAmount = 0;
    }
  }
  const ca = detail.querySelector("#editContactedAt").value;
  if (ca) payload.ContactedAt = kstLocalToIso(ca);
  // 예약을 지우는 것도 저장이라 빈 값이면 빈 문자열을 보낸다 — if 로 감싸면
  // 한 번 잡힌 예약을 화면에서 비워도 서버에 남는다.
  const consultAt = detail.querySelector("#editConsultAt").value;
  payload.ConsultAt = consultAt ? kstLocalToIso(consultAt) : "";
  payload.ConsultTypeId = detail.querySelector("#editConsultTypeId")?.value || "initial";
  payload.ConsultBranch = detail.querySelector("#editConsultBranch").value;
  try {
    const d = await adminUtil.api(`/api/estimates/${id}`, {
      method: "PATCH",
      json: payload,
    });
    adminUtil.cacheInvalidate("/api/estimates");
    const r = detailCache[id];
    mergeSaved(r, d.updated);
    refreshRow(id);
    // 머리의 상태 뱃지와 예약 띠를 새 값으로 바꾼다. 예약을 고쳤으면 띠의
    // 날짜와 D-day 도 같이 따라가야 한다
    const row1 = detail.querySelector(".nd-row1");
    const oldBadge = row1?.querySelector(".badge");
    if (oldBadge) oldBadge.outerHTML = statusBadge(payload.Status);
    const band = detail.querySelector(".nd-book");
    if (band) band.outerHTML = consultBandHtml(r);
    detail.classList.remove("has-unsaved");
    const hint = detail.querySelector("#saveHint");
    if (hint) {
      hint.textContent = "저장했습니다";
      hint.classList.remove("on");
    }
    adminUtil.toast("저장 완료");
  } catch (e) {
    adminUtil.toast("저장 실패: " + e.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function doSaveCustomer(id) {
  const btn = customerForm?.querySelector("#btnSaveCustomer");
  if (!customerForm || !btn) return;
  btn.disabled = true;
  const val = (sel) => customerForm.querySelector(sel)?.value?.trim() ?? "";
  const name = val("#cName");
  const phone = val("#cPhone");
  if (!name || !phone) {
    adminUtil.toast("이름·연락처는 필수입니다", "error");
    btn.disabled = false;
    return;
  }
  const payload = {
    Name: name,
    Phone: phone,
    Email: val("#cEmail"),
    SpaceType: val("#cSpaceType"),
    SpaceSize: val("#cSpaceSize"),
    Postcode: val("#cPostcode"),
    Address: val("#cAddress"),
    AddressDetail: val("#cAddressDetail"),
    Schedule: val("#cSchedule"),
    Branch: val("#cBranch"),
    Referral: val("#cReferral"),
    Detail: customerForm.querySelector("#cDetail")?.value ?? "",
  };
  const budgetInput = customerForm.querySelector("#cBudget");
  if (
    budgetInput &&
    budgetInput.value.trim() !== (budgetInput.dataset.initial || "")
  ) {
    const hint = budgetInputHint(detailCache[id], budgetInput.value);
    if (!hint.ok) {
      adminUtil.toast("가용 예산 금액을 읽지 못했습니다. 단위를 붙여 적어 주세요", "error");
      btn.disabled = false;
      budgetInput.focus();
      return;
    }
    payload.EstimateAmount = hint.amount;
  }
  try {
    const d = await adminUtil.api(`/api/estimates/${id}`, {
      method: "PATCH",
      json: payload,
    });
    adminUtil.cacheInvalidate("/api/estimates");
    mergeSaved(detailCache[id], d.updated);
    refreshRow(id);
    closeCustomerModal();
    openDetail(id);
    adminUtil.toast("고객 정보 저장 완료");
  } catch (e) {
    adminUtil.toast("저장 실패: " + e.message, "error");
  } finally {
    if (btn.isConnected) btn.disabled = false;
  }
}

// 담당자 접수 테스트를 지우는 버튼(2026-12-08 요청). 2026-09-03 에 잘못 눌러 고객
// 기록이 사라질까 봐 뺐던 버튼이라 이름과 확인 문구로 테스트 전용임을 밝힌다.
// 지운 행은 D1 에서 빠지므로 대시보드·유입 통계·KPI(삭제 트리거가 재집계를 건다)에서도 빠진다.
async function doDelete(id, name) {
  const label = name ? `"${name}"` : "이 접수 건";
  if (
    !confirm(
      `${label}을(를) 테스트 접수로 보고 영구 삭제합니다.\n삭제하면 통계에서도 빠지고 메모·이력·첨부파일은 복구할 수 없습니다.\n실제 고객 접수라면 취소를 눌러 주세요.`,
    )
  )
    return;
  const btn = detail.querySelector("#btnDelete");
  const patchBtn = detail.querySelector("#btnPatch");
  btn.disabled = true;
  if (patchBtn) patchBtn.disabled = true;
  try {
    await adminUtil.api(`/api/estimates/${id}`, { method: "DELETE" });
    adminUtil.cacheInvalidate("/api/estimates");
    const gone = rows.find((x) => x.id === id);
    if (gone) {
      rows = rows.filter((x) => x !== gone);
      listState.total = Math.max(0, listState.total - 1);
      const day = kstDateKey(gone.SubmittedAt);
      if (listState.days[day]) listState.days[day] -= 1;
    }
    delete detailCache[id];
    selectedId = null;
    closeCustomerModal();
    closeDetailModal();
    detail.innerHTML = "";
    render();
    reloadStats();
    adminUtil.toast("삭제 완료");
  } catch (e) {
    adminUtil.toast("삭제 실패: " + e.message, "error");
    btn.disabled = false;
    if (patchBtn) patchBtn.disabled = false;
  }
}

// -- memos ----------------------------------------------------

async function loadMemos(id) {
  try {
    const d = await adminUtil.api(`/api/estimates/${id}/memos`);
    memoCache[id] = d.memos || [];
  } catch (e) {
    memoCache[id] = [];
  }
  if (selectedId === id) {
    const thread = detail.querySelector("#memoThread");
    if (thread) thread.innerHTML = memoThreadHtml(memoCache[id]);
    bindMemoActions(id);
  }
}

async function loadHistory(id) {
  try {
    const d = await adminUtil.api(`/api/estimates/${id}/history`);
    historyCache[id] = d;
  } catch {
    historyCache[id] = { sessionNo: 1, previous: [] };
  }
  if (selectedId === id) {
    const slot = detail.querySelector("#detailSessionSlot");
    if (slot)
      slot.innerHTML = sessionBadgeHtml(historyCache[id]?.sessionNo || 1);
    const historyBox = detail.querySelector("#historyBox");
    if (historyBox) historyBox.innerHTML = historyHtml(historyCache[id]);
  }
}

async function addMemo(id) {
  const input = detail.querySelector("#memoInput");
  const authorEl = detail.querySelector("#memoAuthor");
  const text = input.value.trim();
  if (!text) return;
  const author = authorEl.value.trim();
  try {
    const d = await adminUtil.api(`/api/estimates/${id}/memos`, {
      method: "POST",
      json: { body: text, author },
    });
    memoCache[id] = [...(memoCache[id] || []), d.memo];
    detail.querySelector("#memoThread").innerHTML = memoThreadHtml(
      memoCache[id],
    );
    bindMemoActions(id);
    input.value = "";
    adminUtil.toast("메모 추가됨");
  } catch (e) {
    adminUtil.toast("메모 저장 실패: " + e.message, "error");
  }
}

function bindMemoActions(id) {
  const thread = detail.querySelector("#memoThread");
  if (!thread) return;
  thread.querySelectorAll(".memo-item").forEach((el) => {
    const mid = el.dataset.memoId;
    el.querySelectorAll(".memo-actions button").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.dataset.act;
        if (act === "edit") editMemoInline(id, mid, el);
        if (act === "del") deleteMemo(id, mid);
      });
    });
  });
}

function editMemoInline(estimateId, memoId, el) {
  const memo = (memoCache[estimateId] || []).find((m) => m.id === memoId);
  if (!memo) return;
  el.innerHTML = `
    <div class="memo-editor">
      <textarea data-role="edit-body">${escapeHtml(memo.body)}</textarea>
      <div class="memo-editor-row">
        <button class="btn" data-act="cancel" type="button">취소</button>
        <button class="btn btn-primary" data-act="save" type="button">저장</button>
      </div>
    </div>
  `;
  const ta = el.querySelector("textarea");
  ta.focus();
  el.querySelector('[data-act="cancel"]').addEventListener("click", () => {
    el.outerHTML = memoItemHtml(memo);
    bindMemoActions(estimateId);
  });
  el.querySelector('[data-act="save"]').addEventListener("click", async () => {
    const text = ta.value.trim();
    if (!text) return;
    try {
      const d = await adminUtil.api(
        `/api/estimates/${estimateId}/memos/${memoId}`,
        { method: "PATCH", json: { body: text } },
      );
      memoCache[estimateId] = memoCache[estimateId].map((m) =>
        m.id === memoId ? d.memo : m,
      );
      detail.querySelector("#memoThread").innerHTML = memoThreadHtml(
        memoCache[estimateId],
      );
      bindMemoActions(estimateId);
      adminUtil.toast("메모 수정됨");
    } catch (e) {
      adminUtil.toast("수정 실패: " + e.message, "error");
    }
  });
}

async function deleteMemo(estimateId, memoId) {
  if (!confirm("이 메모를 삭제하시겠습니까?")) return;
  try {
    await adminUtil.api(`/api/estimates/${estimateId}/memos/${memoId}`, {
      method: "DELETE",
    });
    memoCache[estimateId] = (memoCache[estimateId] || []).filter(
      (m) => m.id !== memoId,
    );
    detail.querySelector("#memoThread").innerHTML = memoThreadHtml(
      memoCache[estimateId],
    );
    bindMemoActions(estimateId);
    adminUtil.toast("메모 삭제됨");
  } catch (e) {
    adminUtil.toast("삭제 실패: " + e.message, "error");
  }
}

// -- 목록 불러오기 ---------------------------------------------
// 통계와 첫 페이지를 함께 받고, 「더 보기」는 다음 페이지를 이어 붙인다. 필터가 바뀌어 새
// 요청이 나가면 앞선 요청은 끊고 결과도 버린다(늦게 온 옛 응답이 새 목록을 덮지 않게).
const PAGE_SIZE = 50;
let listSeq = 0;
let listAbort = null;
// 조회 조건 → 그때 그린 목록·통계. 같은 조건을 다시 고르면 요청 없이 바로 그린다. 30초가 지났으면
// 그린 뒤 한 번 확인하고(데이터가 그대로면 워커가 304 로 본문 없이 답한다), 저장·삭제가 있으면 비운다.
const MEMO_FRESH_MS = 30000;
const listMemo = new Map();
let listVersion = null;

function showList(state) {
  rows = state.rows;
  listState = state.listState;
  lastStats = state.stats;
  budgetFilterKey = state.budget;
  listVersion = state.version;
  if (lastStats) {
    renderChannelStats(lastStats);
    renderBudgetStats(lastStats);
  }
  render();
}

function rememberList(key) {
  listMemo.delete(key);
  listMemo.set(key, { at: Date.now(), version: listVersion, rows, listState, stats: lastStats, budget: budgetFilterKey });
  if (listMemo.size > 30) listMemo.delete(listMemo.keys().next().value);
}

async function reloadList({ pageOnly = false } = {}) {
  const seq = ++listSeq;
  listAbort?.abort();
  const key = listParams({ budget: budgetFilterKey }).toString();
  const memo = listMemo.get(key);
  if (memo) {
    showList(memo);
    if (Date.now() - memo.at < MEMO_FRESH_MS) return;
  }
  const ctl = new AbortController();
  listAbort = ctl;
  try {
    // 처음 열 때·필터를 바꿀 때는 통계를 같은 응답에 싣는다. 예산 막대만 바꿀 때는 통계가 그대로라 빼고 받는다.
    const withStats = !(pageOnly && lastStats);
    const page = await adminUtil.api(
      listUrl("page", { limit: PAGE_SIZE, with: withStats ? "stats" : "", budget: budgetFilterKey }),
      { signal: ctl.signal },
    );
    if (seq !== listSeq) return;
    if (memo && memo.version === page.version) {
      memo.at = Date.now(); // 그린 그대로가 최신이다(「더 보기」로 받은 줄도 유지)
      return;
    }
    // 고른 예산 구간이 이 조건에서 비면 워커가 풀고 돌려준다(예전 화면과 같은 규칙)
    showList({
      version: page.version,
      rows: page.records || [],
      listState: {
        total: page.total || 0,
        nextCursor: page.nextCursor || "",
        days: page.days || {},
        truncated: !!page.truncated,
      },
      stats: page.stats || lastStats,
      budget: page.budget || "",
    });
    rememberList(key);
  } catch (e) {
    if (seq !== listSeq || memo) return;
    body.innerHTML = `<div class="empty-state">로드 실패: ${escapeHtml(e.message)}</div>`;
  }
}

async function loadMore() {
  const btn = body.querySelector("#btnEstMore");
  if (!listState.nextCursor || btn?.disabled) return;
  if (btn) btn.disabled = true;
  const seq = listSeq;
  const key = listParams({ budget: budgetFilterKey }).toString();
  try {
    const page = await adminUtil.api(
      listUrl("page", { limit: PAGE_SIZE, budget: budgetFilterKey, cursor: listState.nextCursor }),
    );
    if (seq !== listSeq) return;
    rows = rows.concat(page.records || []);
    listState = {
      ...listState,
      total: page.total ?? listState.total,
      nextCursor: page.nextCursor || "",
      days: { ...listState.days, ...(page.days || {}) },
    };
    render();
    rememberList(key);
  } catch (e) {
    if (seq !== listSeq) return;
    adminUtil.toast("목록을 더 불러오지 못했습니다: " + e.message, "error");
    if (btn?.isConnected) btn.disabled = false;
  }
}

async function reloadStats() {
  listMemo.clear(); // 저장·삭제 뒤라 다른 조건의 메모도 옛 값이다
  const seq = listSeq;
  try {
    const stats = await adminUtil.api(listUrl("stats"));
    if (seq !== listSeq) return;
    lastStats = stats;
    renderChannelStats(stats);
    renderBudgetStats(stats);
  } catch {
    /* 통계는 다음 조회 때 다시 받는다 */
  }
}

// 저장 응답(D1 행)의 첨부 목록은 JSON 문자열이라 화면이 쓰는 배열을 덮지 않는다
function mergeSaved(r, updated) {
  if (!r || !updated) return;
  const { ConceptFiles, FloorPlans, ...rest } = updated;
  Object.assign(r, rest);
}

// 저장한 뒤 목록의 그 줄을 새 값으로 고치고 통계를 다시 받는다. 조건에서 빠지게 된 줄도
// 다음 조회 전까지는 남겨 두어, 처리하던 줄이 눈앞에서 사라지지 않게 한다.
const ROW_FIELDS = [
  "Name",
  "Phone",
  "Email",
  "Status",
  "SpaceType",
  "SpaceSize",
  "Schedule",
  "Branch",
  "Referral",
  "Campaign",
  "ConsultAt",
  "ConsultCancelledAt",
  "ConsultBranch",
];
function refreshRow(id) {
  const r = detailCache[id];
  const row = rows.find((x) => x.id === id);
  if (r && row) {
    for (const f of ROW_FIELDS) row[f] = r[f];
    const b = estimateBudget(r);
    row.Budget = { band: b.band, kind: b.kind };
  }
  render();
  reloadStats();
}

// -- init -----------------------------------------------------

filterStatus.addEventListener("change", () => reloadList());
if (sourceTabs) {
  sourceTabs.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-source-tab]");
    if (!btn) return;
    sourceTabKey = btn.dataset.sourceTab || "";
    sourceTabs.querySelectorAll("[data-source-tab]").forEach((b) => {
      const on = b === btn;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    reloadList();
  });
}
if (periodSeg) {
  periodSeg.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-period]");
    if (!btn) return;
    const period = btn.dataset.period;
    applyPeriod(period);
    setActivePeriod(period);
    togglePeriodPicker(period);
    reloadList();
  });
}
// 검색은 입력을 멈추고 0.3초 뒤에 한 번만 묻는다
let searchTimer = 0;
filterSearch.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => reloadList(), 300);
});
// 날짜 입력은 '선택기간' 일 때만 노출되므로 여기서 세그 상태를 건드릴 일이 없다
if (filterFrom) filterFrom.addEventListener("change", () => reloadList());
if (filterTo) filterTo.addEventListener("change", () => reloadList());
if (btnExportCsv) btnExportCsv.addEventListener("click", exportFilteredCsv);
document.getElementById("btnCreateCustomer")?.addEventListener("click", openCustomerCreate);

(async () => {
  await adminUtil.ensureAuth();
  adminUtil.pingApi();
  await reloadList();
  // 상담 캘린더에서 estimates?id=rec... 로 넘어오면 그 건을 바로 펼친다.
  // 목록만 열리면 상담 인력이 캘린더에서 본 고객을 다시 찾아야 한다. 첫 페이지에 없는
  // 오래된 접수도 그 한 건을 받아 연다.
  const wantId = new URLSearchParams(location.search).get("id");
  if (wantId && /^rec[a-zA-Z0-9]{14}$/.test(wantId)) openDetail(wantId, { quiet: true });
  const logoutBtn = document.getElementById("btnLogout");
  if (logoutBtn) {
    logoutBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      try {
        await adminUtil.api("/api/auth/logout", { method: "POST" });
      } catch {}
      adminUtil.clearToken();
      location.href = "login.html";
    });
  }
})();

// ========== SMS (LMS) 발송 모달 ==========
function utf8ByteLength(s) {
  return new TextEncoder().encode(String(s || "")).length;
}

function updateSmsCounters() {
  if (smsSubjectLen)
    smsSubjectLen.textContent = String((smsSubject?.value || "").length);
  if (smsContentLen)
    smsContentLen.textContent = String((smsContent?.value || "").length);
  if (smsContentBytes)
    smsContentBytes.textContent = String(utf8ByteLength(smsContent?.value));
}

smsSubject?.addEventListener("input", updateSmsCounters);
smsContent?.addEventListener("input", updateSmsCounters);

async function loadSmsTemplatesOnce() {
  if (smsTemplatesCache) return smsTemplatesCache;
  try {
    const data = await adminUtil.api("/api/sms/templates");
    smsTemplatesCache = data.records || [];
  } catch (e) {
    smsTemplatesCache = [];
    adminUtil.toast("템플릿 목록 로드 실패: " + (e.message || ""), "error");
  }
  return smsTemplatesCache;
}

function fillSmsTemplateOptions(list) {
  if (!smsTemplate) return;
  smsTemplate.innerHTML =
    '<option value="">— 직접 작성 —</option>' +
    list
      .map(
        (t) =>
          `<option value="${escapeHtml(t.id)}">${escapeHtml(t.Name || "이름 없음")}</option>`,
      )
      .join("");
}

smsTemplate?.addEventListener("change", () => {
  const id = smsTemplate.value;
  if (!id || !smsTemplatesCache) return;
  const tpl = smsTemplatesCache.find((t) => t.id === id);
  if (!tpl) return;
  smsSubject.value = tpl.Subject || "";
  smsContent.value = tpl.Content || "";
  updateSmsCounters();
});

async function openSmsModal(estimateId) {
  const r = detailCache[estimateId];
  if (!r) return;
  smsForm.dataset.estimateId = estimateId;
  smsTo.value = r.Phone || "";
  smsSubject.value = "";
  smsContent.value = "";
  if (smsTemplate) smsTemplate.value = "";
  updateSmsCounters();
  if (smsHint) smsHint.hidden = true;

  // 템플릿 로딩은 모달 띄운 뒤 비동기
  openModal(smsModal);
  setTimeout(() => smsTo.focus(), 30);
  const list = await loadSmsTemplatesOnce();
  fillSmsTemplateOptions(list);
}

smsForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const estimateId = smsForm.dataset.estimateId || "";
  const to = (smsTo.value || "").replace(/\D/g, "");
  const subject = (smsSubject.value || "").trim();
  const content = (smsContent.value || "").replace(/\r\n/g, "\n").trim();
  if (!/^010\d{7,8}$/.test(to)) {
    adminUtil.toast("올바른 전화번호를 입력하세요 (010으로 시작)", "warn");
    return;
  }
  if (!subject) {
    adminUtil.toast("제목을 입력하세요.", "warn");
    return;
  }
  if (!content) {
    adminUtil.toast("본문을 입력하세요.", "warn");
    return;
  }
  const btn = document.getElementById("btnSendSmsSubmit");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "발송 중...";
  }
  try {
    const res = await adminUtil.api("/api/sms/send", {
      method: "POST",
      json: {
        to,
        subject,
        content,
        estimateId,
        templateId: smsTemplate?.value || "",
      },
    });
    if (res.status === "sent") {
      adminUtil.toast("문자를 발송했습니다.");
      closeSmsModal();
    } else if (res.status === "skipped") {
      if (smsHint) {
        smsHint.hidden = false;
        smsHint.textContent =
          "발신번호 검수 대기 중이라 실제 문자는 전송되지 않았습니다. 이력에는 기록됩니다. (사유: " +
          (res.detail || "") +
          ")";
      }
      adminUtil.toast("검수 통과 전 — 실제 전송 없이 이력만 기록", "warn");
    } else {
      adminUtil.toast("발송 실패: " + (res.detail || "알 수 없음"), "error");
    }
  } catch (e) {
    adminUtil.toast("발송 요청 실패: " + (e.message || ""), "error");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "발송";
    }
  }
});
