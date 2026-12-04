// ========== 유입통계 · 바이럴 유입 (신규 블로그·인스타·클립) ==========
// 2026-12-04 사용자 지시: "바이럴유입으로 해서 신규블로그 신규인스타 신규클립 이 세곳의 유기록도 개별기록 및 저장출력".
// - 요약: GET /api/analytics/viral?period= (어제까지 집계, 서버·브라우저 모두 자정까지 캐시)
// - 방문 기록: GET /api/analytics/viral/visits?period=&ch=&cursor= (30건씩), CSV 는 export=1 (최대 500건)
// 카드가 화면에 들어올 때 처음 한 번 부르고, 이후에는 기간·채널을 바꾸거나 「더 보기」를 누를 때만 부른다.
(() => {
  const section = document.getElementById("viralSection");
  if (!section || !window.adminUtil) return;

  const $ = (id) => document.getElementById(id);
  const esc = (v) => adminUtil.escapeHtml(String(v ?? ""));
  const num = new Intl.NumberFormat("ko-KR");
  const pct = new Intl.NumberFormat("ko-KR", {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const kstParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const PERIOD_NAMES = {
    1: "어제",
    7: "최근 7일",
    30: "최근 30일",
    all: "전체",
  };
  const APP_NAMES = {
    "naver-app": "네이버 앱",
    kakaotalk: "카카오톡",
    "instagram-app": "인스타 앱",
    "facebook-app": "페이스북 앱",
    "legacy-link": "옛 링크",
  };
  const PAGE_NAMES = {
    "/": "홈",
    "/lp/mag": "매거진 랜딩",
    "/pages/estimates": "견적문의",
    "/pages/portfolio": "포트폴리오",
    "/pages/about": "회사소개",
  };
  const BLOG_ID = "day1design_project1";

  const state = { period: "30", ch: "all", cursor: "", seq: 0, recSeq: 0 };

  function kst(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return { short: "", full: "" };
    const p = Object.fromEntries(
      kstParts.formatToParts(d).map((x) => [x.type, x.value]),
    );
    return {
      short: `${p.month}.${p.day} ${p.hour}:${p.minute}`,
      full: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`,
    };
  }

  function spark(vals) {
    const w = 160;
    const h = 30;
    const pad = 3;
    const step = (w - pad * 2) / Math.max(1, vals.length);
    const hi = Math.max(1, ...vals);
    const bw = Math.max(2, step - 1.5);
    const bars = vals
      .map((v, i) => {
        const bh = v ? Math.max(2, (v / hi) * (h - pad * 2)) : 0;
        return bh
          ? `<rect x="${(pad + step * i).toFixed(1)}" y="${(h - pad - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1" fill="#5a5448"><title>${v}명</title></rect>`
          : "";
      })
      .join("");
    return `<svg class="viral-spark" width="${w}" height="${h}" role="img" aria-label="최근 30일 일별 방문자"><rect width="${w}" height="${h}" rx="5" fill="#faf8f4"/><line x1="${pad}" x2="${w - pad}" y1="${h - pad}" y2="${h - pad}" stroke="#e6e1d8"/>${bars}</svg>`;
  }

  function renderSummary(data) {
    const rows = data?.channels || [];
    $("viralSub").textContent = data
      ? `${PERIOD_NAMES[state.period]} · ${data.from} ~ ${data.to} (어제까지 집계)`
      : "신규 블로그·신규 인스타·신규 클립에서 들어온 방문";
    $("viralSum").innerHTML = rows.length
      ? rows
          .map(
            (c) => `<tr>
              <td><span class="viral-ch">${esc(c.name)}</span></td>
              <td class="viral-link">${esc(c.link)}</td>
              <td class="num">${num.format(c.clicks || 0)}</td>
              <td class="num"><b>${num.format(c.visitors)}</b></td>
              <td class="num">${num.format(c.pageviews)}</td>
              <td class="num">${num.format(c.leads)}</td>
              <td class="num">${c.visitors ? pct.format(c.conversionRate) : "–"}</td>
              <td>${spark(c.daily || [])}</td>
            </tr>`,
          )
          .join("")
      : `<tr><td colspan="8" class="viral-empty">데이터를 불러오지 못했습니다</td></tr>`;
  }

  // 들어온 곳: 블로그는 리퍼러 경로에 글 번호가 있으면 글 안에서 누른 것이다.
  // 상담 이미지(/r/vr-bl-mag)는 utm_campaign gn-mag 가 실려 오고, 글 본문 링크는 UTM 없이 온다.
  function fromLabel(v) {
    const ref = [v.referrer, v.refPath].filter(Boolean).join("") || "리퍼러 없음";
    if (v.ch === "blog") {
      const log = new RegExp(`(?:logNo=|/${BLOG_ID}/)(\\d{6,})`).exec(v.refPath || "");
      if (!log) return { text: "블로그 프로필 링크", ref };
      return {
        text: v.campaign ? "블로그 글 상담 이미지" : "블로그 글에서 누른 링크",
        href: `https://blog.naver.com/${BLOG_ID}/${log[1]}`,
        ref,
      };
    }
    if (v.ch === "insta") return { text: "인스타 프로필 링크", ref };
    if (v.ch === "clip") return { text: "클립 프로필 링크", ref };
    return { text: v.referrer || "리퍼러 없음", ref };
  }

  const pageName = (p) =>
    PAGE_NAMES[p] ? `${PAGE_NAMES[p]} (${p})` : p || "/";
  const deviceName = (v) =>
    [
      v.device === "pc" ? "PC" : v.device === "mobile" ? "모바일" : "",
      APP_NAMES[v.app] || "",
    ]
      .filter(Boolean)
      .join(" · ") || "–";
  const placeName = (v) => [v.city, v.region].filter(Boolean).join(", ") || "–";

  function recRow(v) {
    const from = fromLabel(v);
    const fromHtml = from.href
      ? `<a href="${esc(from.href)}" target="_blank" rel="noopener" title="${esc(from.ref)}">${esc(from.text)}</a>`
      : `<span title="${esc(from.ref)}">${esc(from.text)}</span>`;
    const lead = v.lead
      ? `<a href="estimates?id=${encodeURIComponent(v.lead.id)}">접수 · ${esc(v.lead.name || "이름 없음")}</a>`
      : `<span class="viral-dim">–</span>`;
    return `<tr>
      <td>${esc(kst(v.at).short)}</td>
      <td>${esc(v.channel)}</td>
      <td class="viral-from">${fromHtml}</td>
      <td>${esc(pageName(v.firstPage))}</td>
      <td class="num">${num.format(v.pages)}</td>
      <td>${esc(deviceName(v))}</td>
      <td>${esc(placeName(v))}</td>
      <td>${lead}</td>
    </tr>`;
  }

  const visitsPath = (extra = "") =>
    `/api/analytics/viral/visits?period=${encodeURIComponent(state.period)}&ch=${encodeURIComponent(state.ch)}${extra}`;

  async function loadRecords(append = false) {
    if (append && !state.cursor) return;
    const seq = ++state.recSeq;
    const more = $("viralMore");
    more.disabled = true;
    if (!append) {
      state.cursor = "";
      $("viralRec").innerHTML =
        `<tr><td colspan="8" class="viral-empty">불러오는 중…</td></tr>`;
    }
    try {
      const data = await adminUtil.api(
        visitsPath(
          append && state.cursor
            ? `&cursor=${encodeURIComponent(state.cursor)}`
            : "",
        ),
      );
      if (seq !== state.recSeq) return;
      const html = (data?.visits || []).map(recRow).join("");
      if (append) $("viralRec").insertAdjacentHTML("beforeend", html);
      else
        $("viralRec").innerHTML =
          html ||
          `<tr><td colspan="8" class="viral-empty">이 기간에 들어온 방문이 없습니다</td></tr>`;
      state.cursor = data?.nextCursor || "";
      more.hidden = !state.cursor;
    } catch (e) {
      if (seq !== state.recSeq) return;
      console.error("viral visits load failed:", e);
      if (!append)
        $("viralRec").innerHTML =
          `<tr><td colspan="8" class="viral-empty">기록을 불러오지 못했습니다</td></tr>`;
    } finally {
      if (seq === state.recSeq) more.disabled = false;
    }
  }

  async function loadSummary() {
    const seq = ++state.seq;
    try {
      const data = await adminUtil.api(
        `/api/analytics/viral?period=${encodeURIComponent(state.period)}`,
      );
      if (seq === state.seq) renderSummary(data);
    } catch (e) {
      console.error("viral summary load failed:", e);
      if (seq === state.seq) renderSummary(null);
    }
  }

  const csvCell = (v) => {
    const s = String(v ?? "");
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  async function saveCsv() {
    const btn = $("viralCsv");
    btn.disabled = true;
    try {
      const data = await adminUtil.api(visitsPath("&export=1"), {
        timeoutMs: 30000,
      });
      const visits = data?.visits || [];
      const head = [
        "방문 시각",
        "채널",
        "들어온 곳",
        "리퍼러",
        "리퍼러 경로",
        "첫 페이지",
        "본 페이지",
        "기기",
        "유입 앱",
        "지역",
        "접수 고객",
        "접수 시각",
        "접수 번호",
      ];
      const lines = visits.map((v) =>
        [
          kst(v.at).full,
          v.channel,
          fromLabel(v).text,
          v.referrer,
          v.refPath,
          v.firstPage,
          v.pages,
          v.device === "pc"
            ? "PC"
            : v.device === "mobile"
              ? "모바일"
              : v.device,
          APP_NAMES[v.app] || v.app,
          placeName(v),
          v.lead?.name || "",
          v.lead ? kst(v.lead.at).full : "",
          v.lead?.id || "",
        ]
          .map(csvCell)
          .join(","),
      );
      const csv = "﻿" + [head.join(","), ...lines].join("\r\n");
      const chName = {
        all: "전체",
        blog: "신규블로그",
        insta: "신규인스타",
        clip: "신규클립",
      }[state.ch];
      const a = document.createElement("a");
      a.href = URL.createObjectURL(
        new Blob([csv], { type: "text/csv;charset=utf-8" }),
      );
      a.download = `바이럴유입_${chName}_${PERIOD_NAMES[state.period].replace(/\s/g, "")}_${kst(new Date().toISOString()).full.slice(0, 10)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      if (data?.nextCursor)
        adminUtil.toast?.(
          "최근 500건까지만 저장했습니다. 기간을 좁히면 나머지도 받을 수 있습니다.",
        );
    } catch (e) {
      console.error("viral csv failed:", e);
      adminUtil.toast?.("방문 기록을 저장하지 못했습니다", "error");
    } finally {
      btn.disabled = false;
    }
  }

  function pick(groupId, attr, value) {
    $(groupId)
      .querySelectorAll(".seg-btn")
      .forEach((b) => b.classList.toggle("active", b.dataset[attr] === value));
  }

  $("viralPeriod").addEventListener("click", (e) => {
    const b = e.target.closest("[data-period]");
    if (!b || b.dataset.period === state.period) return;
    state.period = b.dataset.period;
    pick("viralPeriod", "period", state.period);
    loadSummary();
    loadRecords();
  });
  $("viralCh").addEventListener("click", (e) => {
    const b = e.target.closest("[data-ch]");
    if (!b || b.dataset.ch === state.ch) return;
    state.ch = b.dataset.ch;
    pick("viralCh", "ch", state.ch);
    loadRecords();
  });
  $("viralMore").addEventListener("click", () => loadRecords(true));
  $("viralCsv").addEventListener("click", saveCsv);

  // 카드가 화면 가까이 오면 처음 한 번만 불러온다. 로그인 확인은 analytics.js 가 이미 하고,
  // 401 이면 adminUtil.api 가 로그인 화면으로 보낸다.
  const start = () => {
    loadSummary();
    loadRecords();
  };
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((en) => en.isIntersecting)) return;
        io.disconnect();
        start();
      },
      { rootMargin: "300px 0px" },
    );
    io.observe(section);
  } else {
    start();
  }
})();
