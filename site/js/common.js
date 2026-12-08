// ========== HEADER SCROLL ==========
(function initDayoneAnalytics() {
  const tagId = String(window.DAY1_GA4_ID || "").trim();
  const enabled = /^G-[A-Z0-9]+$/i.test(tagId);
  const ATTRIBUTION_KEY = "day1_attribution";

  // Meta Pixel(데이터세트) — 15~16자리 숫자 ID 검증 후 활성. day1Track 이 GA4 와
  // 함께 아래 매핑된 표준 이벤트를 fbq 로도 전송한다.
  const pixelId = String(window.DAY1_META_PIXEL_ID || "").trim();
  const pixelEnabled = /^\d{15,16}$/.test(pixelId);
  const META_EVENT_MAP = {
    generate_lead: "Lead",
    phone_click: "Contact",
    email_click: "Contact",
    estimate_cta_click: "InitiateCheckout",
  };
  const INTERNAL_EVENT_MAP = {
    form_start: "FormStart",
    form_submit_attempt: "SubmitAttempt",
    form_validation_error: "ValidationError",
    form_submit_error: "SubmitError",
    form_submit_success: "FormSuccess",
  };

  function cleanParams(params = {}) {
    return Object.fromEntries(
      Object.entries(params).filter(
        ([, value]) => value !== undefined && value !== null && value !== "",
      ),
    );
  }

  function classifySource(raw) {
    const text = String(raw || "").toLowerCase();
    // 바이럴 전용 계정(블로그·인스타·스레드·Facebook 페이지)은 utm_source 값으로만 가른다. 리퍼러가 네이버 블로그·인스타·스레드라
    // 아래 naver·meta 분기에 먼저 걸리지 않도록 맨 앞에서 판별한다 (2026-11-21, 워커 normalizeEstimateAttribution 과 같은 규칙).
    const viral = /(?:^|\s)viral-(blog|insta|thread|page|clip)(?:\s|$)/.exec(text);
    if (viral) {
      return {
        blog: { source: "viral_blog", platform: "바이럴블로그" },
        insta: { source: "viral_insta", platform: "바이럴인스타" },
        thread: { source: "viral_threads", platform: "바이럴스레드" },
        page: { source: "viral_page", platform: "바이럴페이지" },
        clip: { source: "viral_clip", platform: "바이럴클립" },
      }[viral[1]];
    }
    // 네이버 성과형 디스플레이 광고(GFA)는 utm_source naver-gfa 로 들어온다. 아래 naver 분기에 걸려
    // 검색·블로그와 합쳐지지 않도록 바이럴처럼 정확히 일치할 때만 먼저 잡는다 (2026-11-26, 워커와 같은 규칙).
    if (/(?:^|\s)naver-gfa(?:\s|$)/.test(text)) {
      return { source: "naver_gfa", platform: "네이버GFA" };
    }
    // 인스타 프로필(리틀리) 링크 = 오가닉. 계정별로 갈라 보고, Meta 유료광고보다
    // 먼저 판별한다 (아래 meta 분기의 instagram 이 이 값을 먼저 삼킨다).
    if (/instagram-official/.test(text)) {
      return { source: "instagram_official", platform: "IG오피셜" };
    }
    if (/instagram-marketing/.test(text)) {
      return { source: "instagram_mkt", platform: "IG마케팅" };
    }
    if (/(facebook|instagram|meta|fbclid|fb\.|ig\.|threads)/.test(text)) {
      return { source: "meta", platform: "Meta" };
    }
    if (/(youtube|youtu\.be)/.test(text)) {
      return { source: "youtube", platform: "YouTube" };
    }
    if (/(naver|nclid)/.test(text)) {
      return { source: "naver", platform: "Naver" };
    }
    if (/(google|gclid|doubleclick|adwords)/.test(text)) {
      return { source: "google", platform: "Google" };
    }
    if (/(kakao|daum|tistory)/.test(text)) {
      return { source: "kakao", platform: "Kakao" };
    }
    if (text) return { source: "referral", platform: "Referral" };
    return { source: "homepage", platform: "Homepage" };
  }

  // 마케팅 슬러그 꼬리표를 "이번 방문(탭)" 범위로 붙잡아 둔다. 접수 폼은 30일짜리
  // d1d_src 쿠키를 그대로 last-touch 로 읽어서, 과거에 누른 슬러그가 오늘 접수에
  // 도장 찍히는 오염이 있었다 (2026-08-14 실측: 구글 검색으로 들어온 접수가 며칠 전
  // 네이버 블로그 슬러그로 기록). 랜딩 페이지가 어디든 잡히도록 common.js 에 둔다
  // — estimates.js 는 견적 페이지에서만 실행돼 다른 페이지 랜딩을 놓친다.
  (function captureMarketingTag() {
    try {
      const qs = new URLSearchParams(location.search);
      const label = qs.get("src") || "";
      const utmSource = qs.get("utm_source") || "";
      if (!label && !utmSource) return;
      sessionStorage.setItem(
        "day1_marketing_attr",
        JSON.stringify({
          label,
          utm_source: utmSource,
          utm_medium: qs.get("utm_medium") || "",
          utm_campaign: qs.get("utm_campaign") || "",
        }),
      );
    } catch {}
  })();

  function readStoredAttribution() {
    try {
      return JSON.parse(sessionStorage.getItem(ATTRIBUTION_KEY) || "null");
    } catch {
      return null;
    }
  }

  function writeStoredAttribution(attribution) {
    try {
      sessionStorage.setItem(ATTRIBUTION_KEY, JSON.stringify(attribution));
    } catch {}
  }

  function resolveAttribution() {
    const params = new URLSearchParams(location.search);
    const utmSource = params.get("utm_source") || "";
    const utmMedium = params.get("utm_medium") || "";
    const campaign = params.get("utm_campaign") || "";
    // 광고별 식별: utm_content(소재/adset) · utm_term(광고) · utm_id(ad.id) · fbclid
    const utmContent = params.get("utm_content") || "";
    const utmTerm = params.get("utm_term") || "";
    const adId = params.get("utm_id") || params.get("ad_id") || "";
    const campaignId = params.get("campaign_id") || "";
    const adsetId = params.get("adset_id") || "";
    const fbclid = params.get("fbclid") || "";
    const clickSource =
      (params.has("fbclid") && "fbclid") ||
      (params.has("gclid") && "gclid") ||
      (params.has("nclid") && "nclid") ||
      "";
    let referrerHost = "";
    let viralReferrer = "";
    try {
      const referrer = document.referrer ? new URL(document.referrer) : null;
      if (referrer && referrer.hostname !== location.hostname) {
        referrerHost = referrer.hostname;
        // 신규 블로그(day1design_project1) 글 안 링크는 UTM 이 없다. 리퍼러 경로의 블로그 아이디로 바이럴 블로그로 본다
        // (2026-12-04, 워커 viral-sources.js 와 같은 규칙).
        if (
          !utmSource &&
          /^(?:m\.)?blog\.naver\.com$/i.test(referrer.hostname) &&
          /(?:^\/|[?&]blogId=)day1design_project1(?:[/?&#]|$)/i.test(referrer.pathname + referrer.search)
        ) {
          viralReferrer = "viral-blog";
        }
      }
    } catch {}

    const raw = [viralReferrer, utmSource, clickSource, referrerHost, utmMedium]
      .filter(Boolean)
      .join(" ");
    if (!raw && !campaign && !adId && !fbclid) {
      return (
        readStoredAttribution() || {
          source: "homepage",
          platform: "Homepage",
          campaign: "",
          medium: "",
          referrerHost: "",
          adset: "",
          ad: "",
          adId: "",
          campaignId: "",
          adsetId: "",
          fbclid: "",
        }
      );
    }

    const classified = classifySource(raw);
    const attribution = {
      ...classified,
      campaign,
      medium: utmMedium,
      referrerHost,
      adset: utmContent,
      ad: utmTerm,
      adId,
      campaignId,
      adsetId,
      fbclid,
    };
    writeStoredAttribution(attribution);
    return attribution;
  }

  const attribution = resolveAttribution();
  window.day1Attribution = function day1Attribution() {
    return { ...attribution };
  };

  // pixel_events(D1) 적재용 비콘 — fbq 와 별개로 우리 Worker 에 상호작용 기록.
  function pixelSessionId() {
    try {
      return String(
        JSON.parse(localStorage.getItem("_d1_hm_sid") || "null")?.id || "",
      );
    } catch {
      return "";
    }
  }
  function pixelBeacon(metaName, gaName, eventId, details = {}) {
    try {
      const base = String(window.DAY1_API_BASE || "").replace(/\/$/, "");
      if (!base || typeof navigator.sendBeacon !== "function") return;
      const payload = JSON.stringify({
        event_name: metaName,
        ga4_name: gaName || "",
        event_id: eventId || "",
        page_path: location.pathname,
        source: attribution.source,
        session_id: pixelSessionId(),
        campaign: attribution.campaign || "",
        adset: attribution.adset || "",
        ad: attribution.ad || "",
        ad_id: attribution.adId || "",
        fbclid: attribution.fbclid || "",
        event_detail: details.event_detail || details.error_reason || "",
        estimate_id: details.estimate_id || "",
      });
      navigator.sendBeacon(
        base + "/api/pixel-events",
        new Blob([payload], { type: "text/plain;charset=UTF-8" }),
      );
    } catch {}
  }
  window.day1PixelBeacon = pixelBeacon;
  // ===== 네이버 광고 전환 추적(wcslog, 2026-11-26) =====
  // config.js 의 DAY1_NAVER_WA(네이버 공통키)가 비어 있으면 아무것도 받지 않는다.
  // 광고 유입 정보(NaPm)는 착지 페이지에서 저장돼야 하므로 랜딩·견적 페이지는 바로 받고,
  // 나머지 페이지는 로드 뒤에 받는다. 신청완료(lead)는 메타 Lead 와 같은 시점
  // (day1Track("generate_lead"))에 보내고, 스크립트가 오기 전에 생긴 전환은 기다렸다 보낸다.
  const naverWa = String(window.DAY1_NAVER_WA || "").trim();
  const naverEnabled = /^[A-Za-z0-9_]{4,40}$/.test(naverWa);
  const naverPending = [];
  let naverReady = false;
  function naverConversion(type) {
    if (!naverEnabled) return;
    if (!naverReady) return void naverPending.push(type);
    try {
      window.wcs.trans({ type });
    } catch {}
  }
  function startNaverWcs() {
    const s = document.createElement("script");
    s.async = true;
    s.src = "https://wcs.naver.net/wcslog.js";
    s.onload = () => {
      try {
        window.wcs_add = window.wcs_add || {};
        window.wcs_add.wa = naverWa;
        window.wcs.inflow("day1design.co.kr");
        window.wcs_do();
        naverReady = true;
        naverPending.splice(0).forEach((type) => window.wcs.trans({ type }));
      } catch {}
    };
    document.head.appendChild(s);
  }
  if (naverEnabled) {
    const naverPath = location.pathname;
    if (naverPath.startsWith("/lp/") || naverPath.includes("/estimates")) startNaverWcs();
    else if (document.readyState === "complete") setTimeout(startNaverWcs, 1500);
    else
      window.addEventListener("load", () => setTimeout(startNaverWcs, 1500), {
        once: true,
      });
  }

  window.day1Track = function day1Track(eventName, params = {}, metaOpts = {}) {
    const name = String(eventName || "").trim();
    if (!name) return;
    // GA4
    if (enabled && typeof window.gtag === "function") {
      window.gtag(
        "event",
        name,
        cleanParams({
          traffic_source_platform: attribution.source,
          traffic_source_campaign: attribution.campaign,
          ...params,
        }),
      );
    }
    // Meta Pixel — 매핑된 표준 이벤트만 전송 (Lead/Contact 등).
    // eventID 전달 시 서버 CAPI 와 중복제거(deduplication).
    const metaEvent = META_EVENT_MAP[name];
    const internalEvent = INTERNAL_EVENT_MAP[name];
    if (pixelEnabled && metaEvent && typeof window.fbq === "function") {
      if (metaOpts && metaOpts.eventID) {
        window.fbq("track", metaEvent, {}, { eventID: metaOpts.eventID });
      } else {
        window.fbq("track", metaEvent);
      }
    }
    // 네이버 광고 전환: 신청완료(lead)
    if (name === "generate_lead") naverConversion("lead");
    // pixel_events 적재 — Lead 는 서버 CAPI 가 channel=both 로 기록하므로 제외(중복방지)
    if (metaEvent && metaEvent !== "Lead") {
      pixelBeacon(metaEvent, name, metaOpts && metaOpts.eventID, params);
    } else if (internalEvent) {
      pixelBeacon(internalEvent, name, metaOpts && metaOpts.eventID, params);
    }
  };

  // ===== 외부 추적 스크립트는 페이지 로드가 끝난 뒤 받는다 =====
  // gtag·fbevents·Clarity 를 합치면 약 500KB 다. 처음부터 받으면 느린 폰 회선에서 히어로 사진·
  // 폰트와 대역을 다퉈 첫 화면이 늦게 뜬다(2026-10-14 실측). fbq·gtag·clarity 는 큐 함수를
  // 먼저 만들어 두므로 스크립트가 도착하기 전에 부른 이벤트도 도착한 뒤 그대로 전송된다.
  // 로드 뒤 브라우저가 한가할 때(최대 1.5초 대기) 받고, 로드가 늦어져도 6초 뒤에는 받는다.
  // 견적 페이지는 전환 측정이 우선이라 예전처럼 바로 받는다.
  const trackerQueue = [];
  let trackerReady = /\/estimates(\/|$)/.test(location.pathname);
  function addTrackerScript(src) {
    const s = document.createElement("script");
    s.async = true;
    s.src = src;
    document.head.appendChild(s);
  }
  function releaseTrackers() {
    if (trackerReady) return;
    trackerReady = true;
    trackerQueue.splice(0).forEach(addTrackerScript);
  }
  function loadTrackerScript(src) {
    if (trackerReady) addTrackerScript(src);
    else trackerQueue.push(src);
  }
  if (!trackerReady) {
    const whenIdle = () => {
      if ("requestIdleCallback" in window) {
        requestIdleCallback(releaseTrackers, { timeout: 1500 });
      } else {
        setTimeout(releaseTrackers, 1000);
      }
    };
    if (document.readyState === "complete") whenIdle();
    else window.addEventListener("load", whenIdle, { once: true });
    setTimeout(releaseTrackers, 6000);
  }

  // ===== Microsoft Clarity — 예전에는 9개 페이지 <head> 에 같은 코드로 들어 있었다 =====
  // head 에서 바로 받으면 첫 화면 사진·폰트와 대역을 다투므로 여기로 옮겨 로드 뒤에 받는다.
  window.clarity =
    window.clarity ||
    function () {
      (window.clarity.q = window.clarity.q || []).push(arguments);
    };
  loadTrackerScript("https://www.clarity.ms/tag/wty53osevq");

  // ===== Meta Pixel (fbq) 로더 — GA4 활성 여부와 독립 =====
  if (pixelEnabled) {
    /* eslint-disable */
    !(function (f, b, e, v, n, t, s) {
      if (f.fbq) return;
      n = f.fbq = function () {
        n.callMethod
          ? n.callMethod.apply(n, arguments)
          : n.queue.push(arguments);
      };
      if (!f._fbq) f._fbq = n;
      n.push = n;
      n.loaded = !0;
      n.version = "2.0";
      n.queue = [];
      // 스크립트 본체는 페이지 로드 뒤에 받는다(큐에 쌓인 이벤트는 도착 뒤 전송된다).
      loadTrackerScript(v);
    })(
      window,
      document,
      "script",
      "https://connect.facebook.net/en_US/fbevents.js",
    );
    /* eslint-enable */
    window.fbq("init", pixelId);
    window.fbq("track", "PageView");
  }

  // ===== pixel_events(D1) 적재 — PageView 전 페이지 + 견적페이지 ViewContent =====
  pixelBeacon("PageView", "page_view");
  if (/\/estimates(\/|$)/.test(location.pathname)) {
    pixelBeacon("ViewContent", "view_estimate");
    if (pixelEnabled && typeof window.fbq === "function") {
      window.fbq("track", "ViewContent");
    }
  }

  if (!enabled) return;

  window.dataLayer = window.dataLayer || [];
  window.gtag =
    window.gtag ||
    function gtag() {
      window.dataLayer.push(arguments);
    };

  loadTrackerScript(
    `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(tagId)}`,
  );

  window.gtag("js", new Date());
  // page_path 를 같이 보내지 않는다. page_location 이 이미 쿼리를 담고 있어서
  // 둘 다 주면 GA4 가 합치는 과정에서 쿼리가 두 번 붙는다 —
  // 실측(2026-08-21): /pages/portfolio?size=30-40?size=30-40 처럼 찍혀
  // 같은 페이지가 착지 페이지 보고서에서 여러 줄로 쪼개졌다. 쿼리 없는 페이지는 멀쩡했다.
  // fbclid 만 달고 UTM 없이 들어온 유입을 GA4 는 (direct) 로 떨어뜨린다.
  // fbclid 가 붙었다는 건 페이스북·인스타 앱에서 나온 클릭이라는 확정 단서인데,
  // GA4 는 gclid 와 달리 이 파라미터를 소스 판정에 쓰지 않기 때문이다 —
  // 실측(2026-08-21): /pages/about?fbclid=... 같은 深페이지 착지가 (direct) 587세션에 섞였다.
  // UTM 이 하나라도 붙은 유입은 GA4 가 알아서 귀속하므로 건드리지 않고,
  // 아무 꼬리표도 없을 때만 보정한다. 유료인지 오가닉인지는 fbclid 로 가릴 수 없어
  // medium 은 social 로 두고, 보정분 규모를 따로 셀 수 있도록 캠페인 이름을 박아 둔다.
  // 아임웹 시절 게시판 주소(bmode=view · t=board · q=YToxOnt…)로 들어오는 유입도 같은 처지다.
  // 그 주소를 사람이 외워서 입력할 리는 없으니 외부 어딘가에 남아 있는 옛 링크를 타고 온 것인데,
  // 리퍼러가 없어 (direct) 에 섞인다 — 실측(2026-08-21): 194세션이고 그중 193이 신규 방문자로
  // (direct) 587 의 33% 였다. 직접 입력·북마크와 구분되도록 따로 세운다.
  const gaCampaign = (() => {
    // GA4 가 이미 출처를 아는 유입은 건드리지 않는다 — UTM 이 붙었거나 리퍼러가 살아
    // 있으면 그쪽이 항상 정확하다. 보정은 단서가 하나도 없을 때만 개입한다.
    if (attribution.medium || attribution.campaign || attribution.referrerHost) {
      return {};
    }
    if (attribution.fbclid) {
      return {
        campaign_source: "facebook",
        campaign_medium: "social",
        campaign_name: "fbclid-recovered",
      };
    }
    // 인앱 브라우저·옛 게시판 링크 판정은 config.js 한 곳에 있다(tracker·접수와 공유).
    const app = window.DAY1_INFLOW_APP || "";
    if (app === "legacy-link") {
      return {
        campaign_source: "legacy-link",
        campaign_medium: "referral",
        campaign_name: "legacy-imweb-board",
      };
    }
    if (app) {
      return {
        campaign_source: app,
        campaign_medium: "referral",
        campaign_name: "inapp-browser",
      };
    }
    return {};
  })();

  window.gtag("config", tagId, {
    page_title: document.title,
    page_location: location.href,
    traffic_source_platform: attribution.source,
    traffic_source_campaign: attribution.campaign,
    ...gaCampaign,
  });

  document.addEventListener("click", (event) => {
    const link = event.target.closest?.("a[href]");
    if (!link) return;

    const href = link.getAttribute("href") || "";
    const text = (link.textContent || link.getAttribute("aria-label") || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 80);

    let url;
    try {
      url = new URL(link.href, location.href);
    } catch {
      return;
    }

    if (href.startsWith("tel:")) {
      window.day1Track("phone_click", {
        link_text: text,
        page_path: location.pathname,
      });
      return;
    }

    if (href.startsWith("mailto:")) {
      window.day1Track("email_click", {
        link_text: text,
        page_path: location.pathname,
      });
      return;
    }

    if (url.hostname !== location.hostname && !href.startsWith("#")) {
      window.day1Track("outbound_click", {
        link_domain: url.hostname,
        link_text: text,
        page_path: location.pathname,
      });
      return;
    }

    if (url.pathname.endsWith("/pages/estimates.html")) {
      window.day1Track("estimate_cta_click", {
        link_text: text,
        page_path: location.pathname,
      });
    }
  });
})();

(function initVisitorIpCheck() {
  const apiBase = String(window.DAY1_API_BASE || "").replace(/\/$/, "");
  if (!apiBase || !/^https?:$/.test(location.protocol)) return;
  if (location.pathname.toLowerCase().startsWith("/admin")) return;

  const payload = {
    path: location.pathname + location.search,
    referrer: document.referrer || "",
    title: document.title || "",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Seoul",
  };

  const send = () => {
    fetch(`${apiBase}/api/analytics/visit`, {
      method: "POST",
      mode: "cors",
      credentials: "omit",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(() => {});
  };

  if (document.readyState === "complete") send();
  else window.addEventListener("load", send, { once: true });
})();

// 헤더는 항상 흰색 배경 고정 (스크롤에 따른 색상 변환 없음)

// ========== MOBILE MENU ==========
const hamburger = document.getElementById("hamburger");
const mobileNav = document.getElementById("mobileNav");
if (hamburger) {
  hamburger.addEventListener("click", () => {
    mobileNav.classList.toggle("open");
    hamburger.classList.toggle("active");
  });
}

// ========== HEADER DROPDOWN LNB (hover) ==========
(function injectNavDropdowns() {
  const DROPDOWNS = {
    PORTFOLIO: [
      { label: "HOUSE 전체", href: "portfolio.html" },
      { label: "20~30평", href: "portfolio.html?size=20-30" },
      { label: "30~40평", href: "portfolio.html?size=30-40" },
      { label: "40~50평", href: "portfolio.html?size=40-50" },
      { label: "50평 이상", href: "portfolio.html?size=50%2B" },
      { label: "OFFICE", href: "portfolio.html?cat=office" },
    ],
  };

  // 루트(index.html) 기준에서는 "pages/" prefix, pages/ 내부에서는 그대로
  const isRoot = !location.pathname.includes("/pages/");
  const prefix = isRoot ? "pages/" : "";

  document.querySelectorAll(".nav-list .menu-item").forEach((a) => {
    // 메뉴 한글화로 .en 스팬을 제거했으므로 data-menu 속성으로 키를 잡는다.
    // (텍스트로 키를 잡으면 문구가 바뀔 때마다 드롭다운이 조용히 사라진다)
    const en = a.dataset.menu;
    if (!en || !DROPDOWNS[en]) return;

    const li = a.closest("li");
    if (!li || li.querySelector(".nav-dropdown")) return;
    li.classList.add("nav-item", "has-dropdown");

    const dd = document.createElement("div");
    dd.className = "nav-dropdown";
    const inner = document.createElement("div");
    inner.className = "nav-dropdown-inner";

    // 현재 URL과 매칭되는 항목 active 표시
    const currentPath = location.pathname.split("/").pop() || "index.html";
    const currentQuery = location.search;

    DROPDOWNS[en].forEach((item) => {
      const link = document.createElement("a");
      link.href = prefix + item.href;
      link.textContent = item.label;
      // active 체크: href 끝부분이 현재 URL과 일치하면
      const itemPath = item.href.split("?")[0];
      const itemQuery = item.href.includes("?")
        ? "?" + item.href.split("?")[1]
        : "";
      if (itemPath === currentPath && itemQuery === currentQuery) {
        link.classList.add("active");
      }
      inner.appendChild(link);
    });
    dd.appendChild(inner);
    li.appendChild(dd);
  });

  // nav-list li 전체에 .nav-item 기본 class 부여 (position:relative 적용용)
  document.querySelectorAll(".nav-list li").forEach((li) => {
    li.classList.add("nav-item");
  });
})();

// ========== POPUP (어드민에서 등록된 활성 팝업을 동적 노출) ==========
// 좌표: 데스크탑 절대 좌표 (top/left px, 1920×1080 기준). 모바일에서는 화면 중앙 자동.
// 모드: sequential = 한 번에 1개씩 (닫으면 다음), parallel = 활성 팝업 모두 동시.
// dismiss: "1일 보지 않음" 클릭 시 localStorage 에 popup id 별로 24시간 기록.
(function initDynamicPopups() {
  let root = document.getElementById("popupRoot");
  if (!root) {
    root = document.createElement("div");
    root.id = "popupRoot";
    root.setAttribute("aria-live", "polite");
    document.body.appendChild(root);
  }
  const POPUP_API =
    (window.DAY1_API_BASE
      ? String(window.DAY1_API_BASE).replace(/\/$/, "")
      : "") + "/api/popups";
  const DISMISS_KEY_PREFIX = "day1_popup_dismissed_";
  const DISMISS_MS = 24 * 60 * 60 * 1000;
  const MOBILE_MAX = 768;

  function isDismissed(id) {
    const v = localStorage.getItem(DISMISS_KEY_PREFIX + id);
    if (!v) return false;
    const t = parseInt(v, 10);
    if (!Number.isFinite(t)) return false;
    return Date.now() - t < DISMISS_MS;
  }
  function setDismissed(id) {
    localStorage.setItem(DISMISS_KEY_PREFIX + id, String(Date.now()));
  }

  function isMobile() {
    return window.innerWidth <= MOBILE_MAX;
  }

  // mode: 'modal' = 화면 dim + 중앙 정렬 (sequential / 모바일)
  //       'floating' = dim 없이 좌상단 좌표대로 떠 있음 (parallel 데스크탑)
  function buildPopupNode(p, mode, onClose) {
    const isFloating = mode === "floating";
    const wrap = document.createElement("div");
    wrap.className = isFloating
      ? "popup-overlay popup-overlay--floating"
      : "popup-overlay";
    wrap.dataset.id = p.id;

    const box = document.createElement("div");
    box.className = "popup";
    if (isFloating) {
      box.style.position = "fixed";
      box.style.top = (p.topPx || 0) + "px";
      box.style.left = (p.leftPx || 0) + "px";
    } else {
      box.style.position = "relative";
    }
    if (p.widthPx) box.style.width = p.widthPx + "px";
    box.style.maxWidth = "90vw";

    const close = document.createElement("span");
    close.className = "popup-close";
    close.setAttribute("aria-label", "닫기");
    close.innerHTML = "&times;";

    const imgWrap = p.linkUrl
      ? document.createElement("a")
      : document.createElement("div");
    if (p.linkUrl) {
      imgWrap.href = p.linkUrl;
      imgWrap.target = "_blank";
      imgWrap.rel = "noopener";
    }
    const img = document.createElement("img");
    img.src = p.imageUrl;
    img.alt = p.alt || "";
    img.style.width = "100%";
    img.style.display = "block";
    imgWrap.appendChild(img);

    const footer = document.createElement("div");
    footer.className = "popup-footer";
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.textContent = "1일 동안 보지 않음";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "닫기";
    footer.appendChild(dismissBtn);
    footer.appendChild(closeBtn);

    box.appendChild(close);
    box.appendChild(imgWrap);
    box.appendChild(footer);
    wrap.appendChild(box);

    function remove() {
      wrap.remove();
      if (typeof onClose === "function") onClose();
    }
    close.addEventListener("click", remove);
    closeBtn.addEventListener("click", remove);
    dismissBtn.addEventListener("click", () => {
      setDismissed(p.id);
      remove();
    });

    return wrap;
  }

  function showSequential(queue) {
    if (!queue.length) return;
    const p = queue.shift();
    if (isDismissed(p.id)) {
      showSequential(queue);
      return;
    }
    root.appendChild(buildPopupNode(p, "modal", () => showSequential(queue)));
  }

  function showParallel(list) {
    list.forEach((p) => {
      if (isDismissed(p.id)) return;
      root.appendChild(buildPopupNode(p, "floating"));
    });
  }

  // 워커가 공개 사이트 응답에 30초 브라우저 캐시를 붙인다. 페이지를 옮길 때마다 다시 받지 않도록 no-store 를 뺐다.
  fetch(POPUP_API)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (!data) return;
      const list = Array.isArray(data.popups) ? data.popups : [];
      if (!list.length) return;
      const mode = data.displayMode === "parallel" ? "parallel" : "sequential";
      if (mode === "sequential" || isMobile()) {
        showSequential(list.slice());
      } else {
        showParallel(list);
      }
    })
    .catch(() => {});
})();

// ========== 하단 탭바 Popover LNB (모바일) ==========
(function initBottomNavPopover() {
  const tabbar = document.querySelector(".bottom-nav");
  if (!tabbar) return;

  const SUBMENUS = {
    portfolio: [
      { label: "HOUSE 전체", href: "portfolio.html" },
      { label: "20~30평", href: "portfolio.html?size=20-30" },
      { label: "30~40평", href: "portfolio.html?size=30-40" },
      { label: "40~50평", href: "portfolio.html?size=40-50" },
      { label: "50평 이상", href: "portfolio.html?size=50%2B" },
      { separator: true },
      { label: "OFFICE", href: "portfolio.html?cat=office" },
    ],
  };

  const isRoot = !location.pathname.includes("/pages/");
  const prefix = isRoot ? "pages/" : "";
  const currentPath = location.pathname.split("/").pop() || "index.html";
  const currentQuery = location.search;

  // Popover DOM 1개 생성해 재사용
  const pop = document.createElement("div");
  pop.className = "bn-popover";
  pop.setAttribute("role", "menu");
  document.body.appendChild(pop);

  let activeTrigger = null;

  function renderSubmenu(key) {
    const items = SUBMENUS[key];
    if (!items) return;
    pop.innerHTML = items
      .map((item) => {
        if (item.separator) return '<div class="bn-pop-divider"></div>';
        const itemPath = item.href.split("?")[0];
        const itemQuery = item.href.includes("?")
          ? "?" + item.href.split("?")[1]
          : "";
        const isActive = itemPath === currentPath && itemQuery === currentQuery;
        return `<a href="${prefix + item.href}"${isActive ? ' class="active"' : ""}>${item.label}</a>`;
      })
      .join("");
  }

  function positionPopover(trigger) {
    const r = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const pw = pop.offsetWidth;
    const margin = 12; // 뷰포트 끝 여유
    const triggerCx = r.left + r.width / 2;
    // popover 중심 좌표를 뷰포트 안쪽으로 clamp
    const minCx = margin + pw / 2;
    const maxCx = vw - margin - pw / 2;
    const cx = Math.max(minCx, Math.min(maxCx, triggerCx));
    pop.style.left = cx + "px";
    // 탭바가 헤더 아래 상단에 위치 → popover는 트리거 탭 하단에서 아래로 떨어진다.
    pop.style.top = r.bottom + 14 + "px";
    // 화살표는 여전히 트리거 탭 중앙을 가리키도록 offset 계산
    pop.style.setProperty("--bn-arrow-x", triggerCx - cx + "px");
  }

  function openPopover(trigger, key) {
    renderSubmenu(key);
    pop.classList.add("open");
    positionPopover(trigger);
    trigger.classList.add("submenu-open");
    activeTrigger = trigger;
  }

  function closePopover() {
    pop.classList.remove("open");
    if (activeTrigger) activeTrigger.classList.remove("submenu-open");
    activeTrigger = null;
  }

  tabbar.querySelectorAll("[data-submenu]").forEach((link) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const key = link.dataset.submenu;
      if (activeTrigger === link) {
        closePopover();
      } else {
        if (activeTrigger) closePopover();
        openPopover(link, key);
      }
    });
  });

  // 외부 클릭 닫기 (popover 내부 클릭은 링크 이동이라 자동 닫힘)
  document.addEventListener("click", (e) => {
    if (!activeTrigger) return;
    if (pop.contains(e.target) || activeTrigger.contains(e.target)) return;
    closePopover();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePopover();
  });
  window.addEventListener("resize", closePopover);
})();

// ========== 견적문의 플로팅 배너 ==========
// 우측 하단 고정 카드. 스크롤 400px 이후 등장, 견적문의 페이지에선 미노출,
// 닫으면 해당 세션 동안만 숨김(localStorage 로 영구히 숨기면 재방문 리드를 놓친다).
(function injectEstimateFab() {
  const SHOW_AFTER = 400;
  const DISMISS_KEY = "day1_est_fab_dismissed";

  const isRoot = !location.pathname.includes("/pages/");
  const prefix = isRoot ? "pages/" : "";
  const page = location.pathname.split("/").pop() || "index.html";

  // 자기 자신으로 가는 CTA 방지
  if (/^estimates(\.html)?$/.test(page)) return;
  try {
    if (sessionStorage.getItem(DISMISS_KEY) === "1") return;
  } catch {}

  const fab = document.createElement("div");
  fab.className = "est-fab";
  fab.innerHTML = `
    <div class="est-fab__card">
      <button type="button" class="est-fab__close" aria-label="배너 닫기">✕</button>
      <div class="est-fab__title">무료 견적 상담</div>
      <a class="est-fab__cta" href="${prefix}estimates.html">1분 견적신청 <span aria-hidden="true">→</span></a>
    </div>`;
  document.body.appendChild(fab);

  fab.querySelector(".est-fab__close").addEventListener("click", () => {
    fab.classList.remove("is-visible");
    try {
      sessionStorage.setItem(DISMISS_KEY, "1");
    } catch {}
  });

  // CTA 클릭은 common.js 의 기존 위임 핸들러가 estimate_cta_click 으로 이미 추적한다.
  // 여기서 별도 추적을 붙이면 같은 클릭이 두 번 집계된다.

  let ticking = false;
  function sync() {
    fab.classList.toggle("is-visible", window.scrollY > SHOW_AFTER);
    ticking = false;
  }
  window.addEventListener(
    "scroll",
    () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(sync);
    },
    { passive: true },
  );
  sync();
})();
