// 접수자 방문 정보 — 30일 방문 횟수·재방문 여부·기기.
//
// 방문 횟수는 자체 트래커(site/js/tracker.js)가 브라우저에 30일 동안 보관하는 방문자 ID
// (_d1_hm_sid) 기준이다. ID 는 방문할 때마다 30일이 다시 연장되고, 마지막 방문에서 30일이
// 지나면 새로 발급된다. 같은 ID 의 최근 30일 page_view 를 30분 공백 기준으로 묶어 방문으로 센다
// (estimates.js 의 first-touch 방문 경계와 같은 기준).
//
// 기기 이름은 User-Agent 로만 읽는다. 인스타그램·페이스북 앱 브라우저는 UA 에 기종 코드를
// 싣는다(예: "Instagram … (iPhone15,2; iOS 26_6; …)", "FBDV/iPhone15,2", "SM-S918N").
// 일반 크롬·사파리는 기종을 숨기므로 "모델 미표시"로 남는다.

export const VISIT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const VISIT_GAP_MS = 30 * 60 * 1000;
// 사람 한 명이 30일 동안 남기는 page_view 는 수십 건이다. 상한은 폭주 방지용.
const VISIT_ROW_LIMIT = 2000;

// createdAtList: ISO 시각 목록(순서 무관). 이번 방문이 아직 기록되지 않았으면
// (트래커 전송 전에 접수) 이번 방문을 1회로 더한다 — 지금 접수한 방문은 항상 센다.
export function countVisits(createdAtList, nowMs = Date.now()) {
  const ts = (Array.isArray(createdAtList) ? createdAtList : [])
    .map((v) => Date.parse(v || ""))
    .filter(
      (t) =>
        Number.isFinite(t) &&
        t >= nowMs - VISIT_WINDOW_MS &&
        t <= nowMs + 60_000,
    )
    .sort((a, b) => a - b);
  let visits = 0;
  let prev = null;
  for (const t of ts) {
    if (prev === null || t - prev > VISIT_GAP_MS) visits++;
    prev = t;
  }
  if (prev === null || nowMs - prev > VISIT_GAP_MS) visits++;
  return {
    visitCount: visits,
    isRevisit: visits >= 2,
    firstVisitAt: new Date(ts.length ? ts[0] : nowMs).toISOString(),
  };
}

// 방문 경로 — 30일 page_view 를 방문 단위(30분 공백)로 묶는다. 방문마다 시작 시각, 진입 단서
// (출처가 실린 가장 이른 행, 없으면 첫 행), 본 페이지 순서(연속 중복 제거)를 남긴다.
// current 는 접수 시점이 속한 방문이다(마지막 기록이 30분 안).
export function groupVisits(rows, nowMs = Date.now()) {
  const list = (Array.isArray(rows) ? rows : [])
    .map((r) => ({ r, t: Date.parse(r?.CreatedAt || "") }))
    .filter(
      ({ t }) =>
        Number.isFinite(t) && t >= nowMs - VISIT_WINDOW_MS && t <= nowMs + 60_000,
    )
    .sort((a, b) => a.t - b.t);
  const groups = [];
  for (const item of list) {
    const cur = groups.at(-1);
    if (!cur || item.t - cur.lastT > VISIT_GAP_MS) {
      groups.push({ startT: item.t, lastT: item.t, rows: [item.r] });
    } else {
      cur.rows.push(item.r);
      cur.lastT = item.t;
    }
  }
  return groups.map(({ startT, lastT, rows: visitRows }) => {
    const entry = visitRows.find((r) => r.Referrer || r.UtmSource) || visitRows[0];
    const pages = [];
    for (const r of visitRows) {
      const page = String(r.Page || "");
      if (page && pages.at(-1) !== page) pages.push(page);
    }
    return {
      startAt: new Date(startT).toISOString(),
      current: nowMs - lastT <= VISIT_GAP_MS,
      referrer: String(entry.Referrer || ""),
      utmSource: String(entry.UtmSource || ""),
      utmMedium: String(entry.UtmMedium || ""),
      utmCampaign: String(entry.UtmCampaign || ""),
      pages,
    };
  });
}

// known=false 는 방문자 ID 가 없거나(트래커 차단·저장소 막힘) 조회가 실패한 경우다.
export async function fetchVisitStats(env, sessionId, nowMs = Date.now()) {
  const empty = {
    visitCount: 0,
    isRevisit: false,
    firstVisitAt: "",
    known: false,
    visits: [],
  };
  if (!sessionId || !env?.DB) return empty;
  try {
    const since = new Date(nowMs - VISIT_WINDOW_MS).toISOString();
    // idx_heatmap_session_created(SessionId, CreatedAt) 를 탄다.
    const res = await env.DB.prepare(
      `SELECT CreatedAt, Page, Referrer, UtmSource, UtmMedium, UtmCampaign
       FROM HeatmapEvents
       WHERE SessionId = ? AND CreatedAt >= ? AND EventType = 'page_view'
       ORDER BY CreatedAt DESC
       LIMIT ${VISIT_ROW_LIMIT}`,
    )
      .bind(sessionId, since)
      .all();
    const rows = res?.results || [];
    return {
      ...countVisits(
        rows.map((r) => r.CreatedAt),
        nowMs,
      ),
      known: true,
      visits: groupVisits(rows, nowMs),
    };
  } catch {
    return empty;
  }
}

function formatKstDate(iso) {
  const t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return "";
  const kst = new Date(t + 9 * 60 * 60 * 1000);
  return `${kst.getUTCMonth() + 1}/${kst.getUTCDate()}`;
}

// "3회 (재방문 · 첫 방문 10/28)" / "1회 (첫 방문)" / "확인 불가 (방문 기록 없음)"
export function formatVisitLine(stats) {
  if (!stats?.known || !stats.visitCount) return "확인 불가 (방문 기록 없음)";
  if (!stats.isRevisit) return `${stats.visitCount}회 (첫 방문)`;
  const first = formatKstDate(stats.firstVisitAt);
  return `${stats.visitCount}회 (재방문${first ? ` · 첫 방문 ${first}` : ""})`;
}

// ─── 기기 ──────────────────────────────────────────────

const IPHONE_MODELS = {
  "iPhone10,1": "iPhone 8",
  "iPhone10,4": "iPhone 8",
  "iPhone10,2": "iPhone 8 Plus",
  "iPhone10,5": "iPhone 8 Plus",
  "iPhone10,3": "iPhone X",
  "iPhone10,6": "iPhone X",
  "iPhone11,2": "iPhone XS",
  "iPhone11,4": "iPhone XS Max",
  "iPhone11,6": "iPhone XS Max",
  "iPhone11,8": "iPhone XR",
  "iPhone12,1": "iPhone 11",
  "iPhone12,3": "iPhone 11 Pro",
  "iPhone12,5": "iPhone 11 Pro Max",
  "iPhone12,8": "iPhone SE (2세대)",
  "iPhone13,1": "iPhone 12 mini",
  "iPhone13,2": "iPhone 12",
  "iPhone13,3": "iPhone 12 Pro",
  "iPhone13,4": "iPhone 12 Pro Max",
  "iPhone14,4": "iPhone 13 mini",
  "iPhone14,5": "iPhone 13",
  "iPhone14,2": "iPhone 13 Pro",
  "iPhone14,3": "iPhone 13 Pro Max",
  "iPhone14,6": "iPhone SE (3세대)",
  "iPhone14,7": "iPhone 14",
  "iPhone14,8": "iPhone 14 Plus",
  "iPhone15,2": "iPhone 14 Pro",
  "iPhone15,3": "iPhone 14 Pro Max",
  "iPhone15,4": "iPhone 15",
  "iPhone15,5": "iPhone 15 Plus",
  "iPhone16,1": "iPhone 15 Pro",
  "iPhone16,2": "iPhone 15 Pro Max",
  "iPhone17,1": "iPhone 16 Pro",
  "iPhone17,2": "iPhone 16 Pro Max",
  "iPhone17,3": "iPhone 16",
  "iPhone17,4": "iPhone 16 Plus",
  "iPhone17,5": "iPhone 16e",
  "iPhone18,1": "iPhone 17 Pro",
  "iPhone18,2": "iPhone 17 Pro Max",
  "iPhone18,3": "iPhone 17",
  "iPhone18,4": "iPhone Air",
  "iPhone18,5": "iPhone 17e",
  // 2026-09 출시분(Apple Wiki·EveryMac 확인, 2026-11-04). 19,7 은 18 Pro Max 의 C2 모뎀판이다.
  "iPhone19,2": "iPhone 18 Pro",
  "iPhone19,3": "iPhone 18 Pro Max",
  "iPhone19,7": "iPhone 18 Pro Max",
  "iPhone19,4": "iPhone Duo",
};

// 삼성 모델 코드 앞 4자리(지역 접미사 N·B·U 등 제외) → 제품명.
const GALAXY_MODELS = {
  G981: "S20",
  G986: "S20+",
  G988: "S20 Ultra",
  G991: "S21",
  G996: "S21+",
  G998: "S21 Ultra",
  G990: "S21 FE",
  S901: "S22",
  S906: "S22+",
  S908: "S22 Ultra",
  S911: "S23",
  S916: "S23+",
  S918: "S23 Ultra",
  S711: "S23 FE",
  S921: "S24",
  S926: "S24+",
  S928: "S24 Ultra",
  S721: "S24 FE",
  S731: "S25 FE",
  S931: "S25",
  S936: "S25+",
  S938: "S25 Ultra",
  S937: "S25 Edge",
  S942: "S26",
  S947: "S26+",
  S948: "S26 Ultra",
  N971: "Note10",
  N976: "Note10+",
  N981: "Note20",
  N986: "Note20 Ultra",
  F711: "Z Flip3",
  F721: "Z Flip4",
  F731: "Z Flip5",
  F741: "Z Flip6",
  F761: "Z Flip7 FE",
  F766: "Z Flip7",
  F926: "Z Fold3",
  F936: "Z Fold4",
  F946: "Z Fold5",
  F956: "Z Fold6",
  F966: "Z Fold7",
  A155: "A15",
  A156: "A15",
  A165: "A16",
  A166: "A16",
  A256: "A25",
  A346: "A34",
  A356: "A35",
  A366: "A36",
  A536: "A53",
  A546: "A54",
  A556: "A55",
  A566: "A56",
};

// UA 축소(크롬 110+)로 기종 자리에 들어가는 가짜 값.
const HIDDEN_ANDROID_MODELS = new Set(["K", "WV", "MOBILE", "U", ""]);

// 인스타그램·스레드 앱이 UA 끝에 붙이는 기기 토큰. 앞쪽 "Linux; Android 10; K" 가 축소된
// 가짜 값이어도 이 토큰에는 실제 Android 버전과 기종이 남는다.
// "Android (37/17; 420dpi; 1080x2340; samsung; SM-S938N; pa3q; …)" → 버전 17, 제조사, 기종
const IN_APP_ANDROID_RE =
  /Android \(\d+\/([\d.]+); [^;]*; [^;]*; ([^;]+); ([^;]+);/;

// 크롬 UA 축소는 기종을 "K", 버전을 "10" 으로 고정한다. 이때 "Android 10" 은 실제 버전이 아니다.
function isReducedAndroid(ua) {
  return /Android 10; K[;)]/.test(ua) && !IN_APP_ANDROID_RE.test(ua);
}

function cleanToken(value, max = 40) {
  return String(value || "")
    .replace(/[^\w ,.+()\-가-힣]/g, "")
    .trim()
    .slice(0, max);
}

function detectApp(ua) {
  // 스레드 앱 UA 는 "Barcelona"(스레드의 내부 이름)로 표시되고 Instagram 문자열이 없다.
  if (/Barcelona \d/.test(ua)) return "스레드 앱";
  if (/Instagram \d/.test(ua)) return "인스타그램 앱";
  if (/FBAN\/|FBAV\/|FB_IAB|FBIOS/.test(ua)) return "페이스북 앱";
  if (/KAKAOTALK/i.test(ua)) return "카카오톡";
  if (/NAVER\(inapp|NAVER\//.test(ua)) return "네이버 앱";
  if (/DaumApps/.test(ua)) return "다음 앱";
  if (/ Line\//.test(ua)) return "라인";
  if (/SamsungBrowser\//.test(ua)) return "삼성 인터넷";
  if (/Whale\//.test(ua)) return "웨일";
  if (/EdgiOS\/|EdgA\/|Edg\//.test(ua)) return "Edge";
  if (/FxiOS\/|Firefox\//.test(ua)) return "Firefox";
  // 안드로이드 WebView("; wv)")는 크롬이 아니라 다른 앱 안의 브라우저다.
  if (/; wv\)/.test(ua)) return "앱 내 브라우저";
  if (/CriOS\/|Chrome\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return "";
}

function detectOs(ua) {
  let m = ua.match(/(?:iPhone OS|CPU OS|iOS) (\d+)[_.](\d+)/);
  if (m) return `iOS ${m[1]}.${m[2]}`;
  m = ua.match(IN_APP_ANDROID_RE);
  if (m) return `Android ${m[1]}`;
  if (isReducedAndroid(ua)) return "";
  m = ua.match(/Android (\d+(?:\.\d+)?)/);
  if (m) return `Android ${m[1]}`;
  if (/Windows NT/.test(ua)) return "Windows";
  if (/Mac OS X/.test(ua)) return "macOS";
  return "";
}

function galaxyName(code) {
  const m = code.match(/^SM-([A-Z]\d{3})/i);
  if (!m) return "";
  const name = GALAXY_MODELS[m[1].toUpperCase()];
  return name ? `갤럭시 ${name} (${code})` : `삼성 ${code}`;
}

function detectModel(ua) {
  const ios = ua.match(/\b(iPhone\d+,\d+|iPad\d+,\d+)\b/);
  if (ios) {
    if (IPHONE_MODELS[ios[1]]) return IPHONE_MODELS[ios[1]];
    // 표에 없는 새 기종은 코드만 보여 주면 기종처럼 읽히므로 제품군과 함께 적는다.
    return ios[1].startsWith("iPad")
      ? `iPad (${ios[1]})`
      : `iPhone 신규 기종 (${ios[1]})`;
  }
  if (/iPhone/.test(ua)) return "iPhone (모델 미표시)";
  if (/iPad/.test(ua)) return "iPad";

  if (/Android/.test(ua)) {
    // 인스타그램·스레드 앱 토큰(IN_APP_ANDROID_RE)을 먼저 본다.
    const ig = ua.match(IN_APP_ANDROID_RE);
    // 브라우저 공통: "Linux; Android 14; SM-S918N Build/…)" 또는 "…; SAMSUNG SM-S918N)"
    const linux = ua.match(
      /Android [\d.]+;(?: [a-z]{2}[-_][a-z]{2};)? ([^;)]+?)(?: Build\/[^;)]*)?(?:;|\))/i,
    );
    const raw = cleanToken(ig ? ig[3] : linux ? linux[1] : "").replace(
      /^SAMSUNG\s+/i,
      "",
    );
    if (HIDDEN_ANDROID_MODELS.has(raw.toUpperCase())) {
      return isReducedAndroid(ua)
        ? "Android 폰 (모델·버전 미표시)"
        : "Android 폰 (모델 미표시)";
    }
    const galaxy = galaxyName(raw);
    if (galaxy) return galaxy;
    // "Google/google" 처럼 제조사·브랜드가 붙어 오는 경우 앞쪽만 쓴다.
    const maker = ig ? cleanToken(ig[2].split("/")[0], 20) : "";
    return maker && !raw.toLowerCase().startsWith(maker.toLowerCase())
      ? `${maker} ${raw}`
      : raw;
  }
  if (/Windows NT|Macintosh|X11/.test(ua)) return "PC";
  return "";
}

// "iPhone 14 Pro · iOS 26.6 · 인스타그램 앱"
export function describeDevice(ua) {
  const s = String(ua || "").slice(0, 600);
  if (!s) return "";
  return [detectModel(s), detectOs(s), detectApp(s)]
    .filter(Boolean)
    .join(" · ")
    .slice(0, 160);
}

// Meta 광고 URL 매개변수 utm_term={{site_source_name}} 값 → 플랫폼(2026-11-04 랜딩 광고 6개에 추가).
// 프런트(common.js)는 utm_term 을 _fb_ad 로 보내고 D1 MetaAd 칸에 저장한다. 그 전 접수의 MetaAd 에는
// Meta 가 자동으로 붙인 광고세트 ID(숫자)가 들어 있어 여기 표에 걸리지 않는다.
const SITE_SOURCE_PLATFORMS = {
  ig: "Instagram",
  fb: "Facebook",
  msg: "Messenger",
  an: "Audience Network",
  th: "Threads",
  threads: "Threads",
};
export function metaPlatformFromSite(siteSource) {
  return (
    SITE_SOURCE_PLATFORMS[
      String(siteSource || "")
        .trim()
        .toLowerCase()
    ] || ""
  );
}

// 광고 플랫폼 이름(Meta 리드 알림의 "플랫폼" 칸과 같은 표기).
// 1) 인앱 브라우저 UA — 그 앱 안에서 열었다는 직접 증거라 가장 먼저 믿는다.
// 2) 광고 URL 의 site_source_name — 고객이 앱 밖 브라우저로 열어도 남는다.
// 3) inflowApp — 첫 방문 때 추정한 값이라 마지막에 쓴다.
export function metaPlatformFromUa(ua, inflowApp = "", siteSource = "") {
  const s = String(ua || "");
  if (/Barcelona \d/.test(s)) return "Threads";
  if (/Instagram \d/.test(s)) return "Instagram";
  if (/FBAN\/|FBAV\/|FB_IAB|FBIOS/.test(s)) return "Facebook";
  const site = metaPlatformFromSite(siteSource);
  if (site) return site;
  if (inflowApp === "instagram-app") return "Instagram";
  if (inflowApp === "facebook-app") return "Facebook";
  return "";
}

// ─── 광고 출처(접수카드·알림 공통) ──────────────────────

// 지역 랜딩(site/lp/*.html)은 utm_campaign 을 lp-<지역> 으로 싣는다.
export const LANDING_LABELS = {
  "lp-all": "통합",
  "lp-bd": "판교·수지·광교·동탄",
  "lp-gn": "서울",
};

export function isLandingCampaign(utmCampaign) {
  return /^lp-[a-z0-9-]+$/i.test(String(utmCampaign || "").trim());
}

// "서울 랜딩 (lp-gn)" — 표에 없는 lp-* 코드는 코드만 쓴다.
export function landingCampaignLabel(utmCampaign) {
  const code = String(utmCampaign || "")
    .trim()
    .toLowerCase();
  const label = LANDING_LABELS[code];
  return label ? `${label} 랜딩 (${code})` : code;
}

// 소재 코드 → 광고 이름. 광고 이름에 코드가 들어 있지 않은 소재만 적는다(2026-12-03 사용자:
// "utm 코드가 찍혀도 지금 변경된 제목으로 보이게"). 새 소재를 이름만 붙여 만들면 여기에 한 줄 더한다.
const CREATIVE_NAMES = {
  i1: "261203_신규소재-랜딩_정사각이미지",
  c1: "261203_신규소재-랜딩_캐러셀",
  r1: "261203_신규소재-랜딩_릴스",
  f1: "261203_신규소재-랜딩_정지형릴스",
  r2: "261210_신규소재-랜딩_실용적설계",
  r3: "261210_신규소재-랜딩_신봉마을",
  r4: "261210_신규소재-랜딩_우드앤화이트",
  r5: "261210_신규소재-랜딩_인스타감성",
};

// 소재 코드(utm_content s1~s3·p1~p3)는 광고 이름 표기(S-1·P-3)로 보여 준다. 이름표에 있는 코드는 광고 이름으로.
export function formatCreativeCode(value) {
  const name = CREATIVE_NAMES[String(value || "").trim().toLowerCase()];
  if (name) return name;
  return String(value || "")
    .trim()
    .replace(/^([a-z])(\d+)$/i, (_, a, n) => `${a.toUpperCase()}-${n}`);
}

// Meta 입력양식 리드의 Platform 칸 값 → 표기
const LEAD_PLATFORM_LABELS = {
  instagram: "Instagram",
  ig: "Instagram",
  facebook: "Facebook",
  fb: "Facebook",
  messenger: "Messenger",
  threads: "Threads",
  audience_network: "Audience Network",
};

// 접수 레코드(D1 Estimates 칸) → Meta 광고 출처. Meta 접수가 아니면 null.
// channel: 입력양식 | 랜딩 | 견적문의 폼, platform: Instagram·Facebook·Threads(모르면 ""),
// campaign: 캠페인 표기, creative: 소재(랜딩은 S-2 같은 광고 코드, 입력양식은 광고 이름).
export function describeAdSource(r) {
  if (String(r?.Source || "").toLowerCase() !== "meta") return null;
  if (r.MetaLeadId) {
    const campaign = String(r.MetaCampaign || r.Campaign || "").trim();
    const ad = String(r.MetaAd || "").trim();
    const key = String(r.Platform || "")
      .trim()
      .toLowerCase();
    return {
      channel: "입력양식",
      platform: LEAD_PLATFORM_LABELS[key] || String(r.Platform || "").trim(),
      campaign,
      creative: ad && ad !== campaign ? ad : "",
    };
  }
  const landing = isLandingCampaign(r.UtmCampaign);
  return {
    channel: landing ? "랜딩" : "견적문의 폼",
    platform: metaPlatformFromUa(r.UserAgent, r.FirstInflowApp, r.MetaAd),
    campaign: landing
      ? landingCampaignLabel(r.UtmCampaign)
      : String(r.MetaCampaign || r.UtmCampaign || r.Campaign || "").trim(),
    creative: formatCreativeCode(r.MetaAdset),
  };
}
