// 관리자 「Naver 광고」 화면 (2026-11-30)
// 수치는 /api/naver-ads/summary 한 번으로 받는다. 채널 탭은 받은 수치를 다시 그리기만 하고 다시 부르지 않는다.
// admin.js 의 전역(api·toast·escapeHtml)과 이름이 겹치지 않도록 IIFE 로 감싼다.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const DAY_MS = 86400000;
  const KST_MS = 9 * 3600000;
  const MAX_DAYS = 400;
  const LATE_MS = 30 * 3600000; // GFA 수치가 이보다 오래되면 늦어졌다고 알린다
  const DROP_MIN_BASE = 10; // 앞 단계가 이보다 적으면 '가장 크게 빠짐' 후보에서 뺀다(표본이 작아 흔들림)
  const CREATIVE_CODES_FROM = "2026-11-30"; // 소재별 방문·접수를 세기 시작한 날
  const nf = new Intl.NumberFormat("ko-KR");

  const n0 = (v) => nf.format(Math.round(Number(v) || 0));
  const won = (v) => `${n0(v)}원`;
  const per = (cost, count) => (count > 0 ? won(cost / count) : "—");
  const ctr = (clicks, imps) =>
    imps > 0 ? `${((clicks / imps) * 100).toFixed(2)}%` : "—";
  const pctShort = (a, b) => {
    if (!(b > 0)) return "—";
    const r = (a / b) * 100;
    return `${r > 0 && r < 1 ? r.toFixed(1) : Math.round(r)}%`;
  };
  const esc = (s) => escapeHtml(s);

  const kstDate = (offset = 0) =>
    new Date(Date.now() + KST_MS + offset * DAY_MS).toISOString().slice(0, 10);
  const shift = (d, days) =>
    new Date(Date.parse(`${d}T00:00:00Z`) + days * DAY_MS)
      .toISOString()
      .slice(0, 10);
  const spanDays = (from, to) =>
    Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
  const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const longDate = (d) => `${d.slice(0, 4)}.${d.slice(5, 7)}.${d.slice(8, 10)}`;

  function presetRange(key) {
    const y = kstDate(-1);
    if (key === "yesterday") return { from: y, to: y };
    if (key === "30") return { from: shift(y, -29), to: y };
    if (key === "month") {
      const today = kstDate(0);
      return { from: `${today.slice(0, 8)}01`, to: today };
    }
    return { from: shift(y, -6), to: y };
  }

  const state = {
    range: presetRange("7"),
    channel: "all",
    data: null,
    seq: 0,
    saOpen: false,
  };
  const responses = new Map(); // 같은 기간을 다시 고르면 다시 부르지 않는다
  const mobile = window.matchMedia("(max-width: 640px)");

  // ─── 불러오기 ─────────────────────────────────────
  async function load() {
    const { from, to } = state.range;
    renderRangeLabel();
    const key = `${from}:${to}`;
    const seq = ++state.seq;
    try {
      let data = responses.get(key);
      if (!data) {
        data = await api(`/api/naver-ads/summary?from=${from}&to=${to}`);
        responses.set(key, data);
        if (responses.size > 20)
          responses.delete(responses.keys().next().value);
      }
      if (seq !== state.seq) return;
      state.data = data;
      render();
    } catch (e) {
      if (seq !== state.seq || e?.message === "Unauthorized") return;
      toast("네이버 광고 수치를 불러오지 못했습니다", "error");
    }
  }

  function render() {
    const d = state.data;
    if (!d) return;
    const ch = state.channel;
    document.querySelectorAll("[data-channels]").forEach((el) => {
      el.hidden = !el.dataset.channels.split(" ").includes(ch);
    });
    renderUpdated(d.lastUpdated || {});
    renderKpi(d, ch);
    renderChart(d.daily || [], ch);
    renderFunnel(d.funnel || {});
    renderCreatives(d);
    renderSa(d);
  }

  function renderRangeLabel() {
    const { from, to } = state.range;
    const thisYear = kstDate(0).slice(0, 4);
    const fmt = (d) => (d.slice(0, 4) === thisYear ? md(d) : longDate(d));
    $("nadsRangeLabel").textContent =
      from === to ? fmt(from) : `${fmt(from)} ~ ${fmt(to)}`;
  }

  // ─── 마지막 업데이트 ─────────────────────────────
  function when(iso) {
    const t = Date.parse(iso || "");
    if (!Number.isFinite(t)) return "기록 없음";
    const kst = new Date(t + KST_MS).toISOString();
    const day = kst.slice(0, 10);
    const hm = kst.slice(11, 16);
    if (day === kstDate(0)) return `오늘 ${hm}`;
    if (day === kstDate(-1)) return `어제 ${hm}`;
    return `${md(day)} ${hm}`;
  }

  function renderUpdated(u) {
    const gfaAt = Date.parse(u.gfa || "");
    const late = Number.isFinite(gfaAt) && Date.now() - gfaAt > LATE_MS;
    $("nadsUpdated").innerHTML =
      `마지막 업데이트 · GFA ${esc(when(u.gfa))} · 검색광고 ${esc(when(u.sa))}` +
      (late
        ? `<small class="is-late">GFA 수치가 하루 넘게 갱신되지 않았습니다</small>`
        : "") +
      `<small>GFA는 하루 한 번, 검색광고는 매일 오전에 전날 수치까지 갱신합니다</small>`;
  }

  // ─── 핵심 수치 ───────────────────────────────────
  function totals(d, ch) {
    const { sa, gfa } = d.kpi;
    const parts = ch === "sa" ? [sa] : ch === "gfa" ? [gfa] : [sa, gfa];
    const sum = (k) => parts.reduce((s, p) => s + (Number(p[k]) || 0), 0);
    return {
      cost: sum("cost"),
      impressions: sum("impressions"),
      clicks: sum("clicks"),
    };
  }

  const card = ({ label, value, subs = [], alert = false }) =>
    `<article class="nads-card${alert ? " is-alert" : ""}">
      <div class="nads-card-label">${label}</div>
      <div class="nads-card-value">${value}</div>
      ${subs
        .filter(Boolean)
        .map((s) => `<div class="nads-card-sub">${s}</div>`)
        .join("")}
    </article>`;
  const mini = (label, value, muted = false) =>
    `<div class="nads-mini-card"><span>${label}</span><b class="${muted ? "is-muted" : ""}">${value}</b></div>`;

  function renderKpi(d, ch) {
    const t = totals(d, ch);
    const { sa, gfa } = d.kpi;
    const f = d.funnel;
    const gfaOn = ch !== "sa";
    const days = Math.max(1, d.range?.days || 1);

    const costSub =
      ch === "all"
        ? `GFA ${n0(gfa.cost)} · 검색 ${n0(sa.cost)}`
        : `하루 평균 ${won(t.cost / days)}`;

    let visitValue = "—";
    let visitSub = "검색광고 방문은 따로 구분되지 않습니다";
    if (gfaOn) {
      visitValue = n0(f.visits);
      visitSub =
        ch === "all"
          ? `방문당 ${per(gfa.cost, f.visits)} · GFA ${n0(f.visits)} · 검색 구분 불가`
          : `방문당 ${per(gfa.cost, f.visits)}`;
    }

    let leadValue = "—";
    let leadSubs = ["검색광고 접수는 따로 구분되지 않습니다"];
    if (gfaOn) {
      leadValue = `${n0(f.leads)}건`;
      let first;
      if (f.leads > 0) first = "GFA 광고로 들어온 마지막 유입 기준";
      else if (f.formStarted > 0)
        first = `신청서 작성 시작 ${n0(f.formStarted)}명에서 멈춤`;
      else if (f.formReached > 0)
        first = `신청서까지 ${n0(f.formReached)}명이 내려왔지만 작성 전`;
      else first = "아직 신청서까지 온 방문이 없습니다";
      leadSubs = [first, `첫 유입 기준 ${n0(f.firstTouchLeads)}건`];
    }

    $("nadsKpi").innerHTML = [
      card({ label: "광고비", value: won(t.cost), subs: [costSub] }),
      card({
        label: "클릭",
        value: n0(t.clicks),
        subs: [
          `클릭률 ${ctr(t.clicks, t.impressions)} · 클릭당 ${per(t.cost, t.clicks)}`,
        ],
      }),
      card({
        label: "홈페이지 방문 <small>(자체 측정)</small>",
        value: visitValue,
        subs: [visitSub],
      }),
      card({
        label: "접수",
        value: leadValue,
        subs: leadSubs,
        alert: gfaOn && f.leads === 0 && gfa.cost > 0,
      }),
    ].join("");

    let conv;
    let convMuted = false;
    if (ch === "sa") conv = n0(sa.conversions);
    else if (gfa.results > 0)
      conv = n0(gfa.results + (ch === "all" ? sa.conversions : 0));
    else if (ch === "all" && sa.conversions > 0)
      conv = `검색 ${n0(sa.conversions)} · GFA 설치 전`;
    else {
      conv = "전환 추적 설치 전";
      convMuted = true;
    }
    const perLead = gfaOn && f.leads > 0 ? won(gfa.cost / f.leads) : "—";
    $("nadsMini").innerHTML = [
      mini("노출", n0(t.impressions)),
      mini(
        "1,000회 노출당",
        t.impressions > 0 ? won((t.cost / t.impressions) * 1000) : "—",
        !(t.impressions > 0),
      ),
      mini("네이버 집계 전환", conv, convMuted),
      mini("접수당 비용", perLead, perLead === "—"),
    ].join("");
  }

  // ─── 일별 차트 (막대 = 광고비 쌓기, 선 = 클릭) ───
  function chartRows(daily, ch) {
    const rows = daily.map((r) => ({
      label: md(r.date),
      title: md(r.date),
      gfa: ch === "sa" ? 0 : Number(r.gfaCost) || 0,
      sa: ch === "gfa" ? 0 : Number(r.saCost) || 0,
      clicks:
        (ch === "sa" ? 0 : Number(r.gfaClicks) || 0) +
        (ch === "gfa" ? 0 : Number(r.saClicks) || 0),
    }));
    if (rows.length <= 92) return rows;
    // 석 달이 넘으면 7일씩 묶어 막대 하나로 그린다
    const weeks = [];
    for (let i = 0; i < rows.length; i += 7) {
      const part = rows.slice(i, i + 7);
      const sum = (k) => part.reduce((s, r) => s + r[k], 0);
      weeks.push({
        label: part[0].label,
        title: `${part[0].label} ~ ${part[part.length - 1].label}`,
        gfa: sum("gfa"),
        sa: sum("sa"),
        clicks: sum("clicks"),
      });
    }
    return weeks;
  }

  function renderChart(daily, ch) {
    const legend = [];
    if (ch !== "sa")
      legend.push(`<span><i class="nads-swatch-gfa"></i>GFA 광고비</span>`);
    if (ch !== "gfa")
      legend.push(`<span><i class="nads-swatch-sa"></i>검색 광고비</span>`);
    legend.push(`<span><i class="is-line"></i>클릭</span>`);
    $("nadsLegend").innerHTML = legend.join("");

    const rows = chartRows(daily, ch);
    const n = rows.length;
    const maxCost = Math.max(0, ...rows.map((r) => r.gfa + r.sa));
    const maxClicks = Math.max(0, ...rows.map((r) => r.clicks));
    const box = $("nadsChart");
    if (!n || (!maxCost && !maxClicks)) {
      box.innerHTML = `<div class="nads-chart-empty">이 기간에는 광고비와 클릭이 없습니다</div>`;
      return;
    }
    const showValues = n <= (mobile.matches ? 7 : 14);
    const every = Math.max(1, Math.ceil(n / (mobile.matches ? 6 : 12)));
    const gap = n <= 14 ? 8 : n <= 40 ? 3 : 1;
    const scale = showValues ? 84 : 92; // 위쪽 금액 글자 자리를 남긴다
    const h = (v) => (maxCost ? (v / maxCost) * scale : 0);
    const weekly = daily.length > 92;

    const cols = rows
      .map((r) => {
        const total = r.gfa + r.sa;
        const title = `${r.title}${weekly ? " (7일 합계)" : ""} · GFA ${won(r.gfa)} · 검색 ${won(r.sa)} · 클릭 ${n0(r.clicks)}`;
        return `<div class="nads-col${total ? "" : " is-empty"}" title="${esc(title)}">
          ${showValues ? `<div class="nads-col-value">${n0(total)}</div>` : ""}
          ${r.gfa ? `<div class="nads-bar nads-bar-gfa" style="height:${h(r.gfa).toFixed(2)}%"></div>` : ""}
          ${r.sa ? `<div class="nads-bar nads-bar-sa" style="height:${h(r.sa).toFixed(2)}%"></div>` : ""}
        </div>`;
      })
      .join("");

    const points = rows
      .map((r, i) => {
        const x = (i + 0.5) * 10;
        const y = maxClicks ? 100 - (r.clicks / maxClicks) * 94 : 100;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

    const axis = rows
      .map((r, i) => {
        const showDate = i % every === 0 || i === n - 1;
        const clicks = showValues
          ? `<small>${i === 0 ? "클릭 " : ""}${n0(r.clicks)}</small>`
          : "";
        return `<span>${showDate ? esc(r.label) : "&nbsp;"}${clicks}</span>`;
      })
      .join("");

    box.innerHTML = `<div class="nads-plot" style="--n:${n};--gap:${gap}px">
        <div class="nads-bars">${cols}</div>
        <svg class="nads-line" viewBox="0 0 ${n * 10} 100" preserveAspectRatio="none" aria-hidden="true">
          <polyline fill="none" stroke="#1f2937" stroke-width="2" vector-effect="non-scaling-stroke" points="${points}"/>
        </svg>
      </div>
      <div class="nads-axis" style="--n:${n};--gap:${gap}px">${axis}</div>`;
  }

  // ─── GFA 깔때기 ──────────────────────────────────
  function renderFunnel(f) {
    const steps = [
      { label: "노출", v: f.impressions, cls: "is-ad" },
      {
        label: "클릭",
        v: f.clicks,
        cls: "is-ad",
        sub: ctr(f.clicks, f.impressions),
      },
      { label: "홈페이지 방문", v: f.visits, sub: "자체 측정" },
      {
        label: "신청서까지 내려옴",
        v: f.formReached,
        sub: pctShort(f.formReached, f.visits),
      },
      {
        label: "작성 시작",
        v: f.formStarted,
        sub: pctShort(f.formStarted, f.formReached),
      },
      {
        label: "접수",
        v: f.leads,
        cls: "is-lead",
        sub: f.formStarted > 0 ? pctShort(f.leads, f.formStarted) : "",
      },
    ];
    // 방문 이후 단계 중 앞 단계 대비 남는 비율이 가장 낮은 칸을 강조한다
    let drop = -1;
    let worst = 1;
    for (let i = 2; i < steps.length; i++) {
      const prev = Number(steps[i - 1].v) || 0;
      if (prev < DROP_MIN_BASE) continue;
      const ratio = (Number(steps[i].v) || 0) / prev;
      if (ratio < worst) {
        worst = ratio;
        drop = i;
      }
    }
    $("nadsFunnel").innerHTML = steps
      .map((s, i) => {
        const cls = [
          "nads-step",
          s.cls || "",
          i === drop ? "is-drop" : "",
          s.cls === "is-lead" && !s.v ? "is-zero" : "",
        ]
          .filter(Boolean)
          .join(" ");
        const sub = i === drop ? `${s.sub} · 가장 크게 빠짐` : s.sub;
        return `<div class="${cls}">
          <div class="nads-step-label">${s.label}</div>
          <div class="nads-step-value">${n0(s.v)}</div>
          ${sub ? `<div class="nads-step-sub">${esc(sub)}</div>` : ""}
        </div>`;
      })
      .join("");
  }

  // ─── GFA 소재별 ──────────────────────────────────
  const TEMPLATE_LABEL = {
    FEED_SINGLE_IMAGE_SQUARE: "피드 1:1",
    FEED_SINGLE_IMAGE: "피드 16:9",
    BANNER_1250X560: "배너",
  };
  const TYPE_LABEL = {
    IMAGE_BANNER: "배너",
    SINGLE_IMAGE: "피드",
    SINGLE_VIDEO: "동영상",
    VIDEO: "동영상",
    CAROUSEL: "캐러셀",
  };
  const STATUS_LABEL = {
    ACCEPT: ["승인", "is-ok"],
    APPROVED: ["승인", "is-ok"],
    REJECT: ["반려", "is-bad"],
    REJECTED: ["반려", "is-bad"],
    PENDING_IN_OPERATION: ["운영 중 검수", "is-wait"],
    REJECT_IN_OPERATION: ["운영 중 반려", "is-bad"],
    PENDING: ["검수 중", "is-wait"],
    REVIEW: ["검수 중", "is-wait"],
    UNDER_REVIEW: ["검수 중", "is-wait"],
    INSPECTING: ["검수 중", "is-wait"],
    WAITING: ["검수 중", "is-wait"],
  };
  const shortName = (c) => {
    let name = c.name || c.id;
    if (c.campaignName && name.startsWith(`${c.campaignName}_`))
      name = name.slice(c.campaignName.length + 1);
    return name.replace(/_/g, " · ");
  };
  const statusBadge = (s) => {
    const [label, cls] = STATUS_LABEL[String(s || "").toUpperCase()] || [
      s || "—",
      "",
    ];
    return `<span class="nads-badge ${cls}">${esc(label)}</span>`;
  };

  function renderCreatives(d) {
    const list = [...(d.creatives || [])];
    const rate = (c) => (c.impressions > 0 ? c.clicks / c.impressions : -1);
    list.sort((a, b) => rate(b) - rate(a) || b.cost - a.cost);
    const imps = list.reduce((s, c) => s + c.impressions, 0);
    const clicks = list.reduce((s, c) => s + c.clicks, 0);
    const avg = imps > 0 ? clicks / imps : 0;
    const countCell = (v) =>
      v == null
        ? `<td class="num is-muted">—</td>`
        : `<td class="num">${n0(v)}</td>`;

    $("nadsCreatives").innerHTML = list.length
      ? list
          .map((c) => {
            const thumb = c.thumb
              ? `<button type="button" class="nads-thumb-btn" data-peek="${esc(c.thumb)}" aria-label="소재 크게 보기" aria-expanded="false"><img class="nads-thumb" src="${esc(c.thumb)}" alt="" width="40" height="40" loading="lazy" decoding="async" referrerpolicy="no-referrer"></button>`
              : `<span class="nads-thumb" aria-hidden="true"></span>`;
            const kind =
              TEMPLATE_LABEL[c.template] || TYPE_LABEL[c.type] || "—";
            const best = c.impressions > 0 && rate(c) >= avg && c.clicks > 0;
            return `<tr>
              <td><div class="nads-creative">${thumb}<span title="${esc(c.name)}">${esc(shortName(c))}</span></div></td>
              <td>${esc(kind)}</td>
              <td class="num">${n0(c.impressions)}</td>
              <td class="num">${n0(c.clicks)}</td>
              <td class="num${best ? " is-best" : ""}">${ctr(c.clicks, c.impressions)}</td>
              <td class="num">${per(c.cost, c.clicks)}</td>
              <td class="num">${won(c.cost)}</td>
              ${countCell(c.visits)}
              ${countCell(c.leads)}
              <td class="num">${statusBadge(c.status)}</td>
            </tr>`;
          })
          .join("")
      : `<tr class="nads-empty-row"><td colspan="10">등록된 GFA 소재가 없습니다</td></tr>`;

    const active = (d.gfaAdsets || []).filter((a) => a.cost > 0);
    const adsets = active.length ? active : (d.gfaAdsets || []).slice(0, 1);
    let sub = "클릭률 높은 순";
    if (adsets.length === 1) {
      const a = adsets[0];
      if (a.campaignName) sub += ` · 캠페인 ${a.campaignName}`;
      if (a.dailyBudget > 0) sub += ` · 광고그룹 하루 ${won(a.dailyBudget)}`;
    } else if (adsets.length > 1) sub += ` · 광고그룹 ${adsets.length}개`;
    $("nadsCreativeSub").textContent = sub;

    const notes = [];
    if (list.some((c) => c.visits == null))
      notes.push(
        "방문·접수가 —인 소재는 다른 소재와 같은 링크를 써서 따로 셀 수 없습니다.",
      );
    if (list.some((c) => c.visits != null)) {
      if (d.range.from < CREATIVE_CODES_FROM)
        notes.push("소재별 방문·접수는 11월 30일부터 셉니다.");
      notes.push(
        "소재별 방문은 홈페이지 자체 측정이라 위 방문 수와 조금 다를 수 있습니다.",
      );
    }
    $("nadsCreativeNote").textContent = notes.join(" ");
  }

  // ─── 검색광고 캠페인별 ───────────────────────────
  const SA_TYPE = {
    WEB_SITE: "파워링크",
    POWER_CONTENTS: "파워컨텐츠",
    PLACE: "플레이스",
    SHOPPING: "쇼핑검색",
    BRAND_SEARCH: "브랜드검색",
  };
  const saType = (t) => SA_TYPE[t] || t || "—";

  function saRow(c) {
    return `<tr>
      <td>${esc(c.name)}${c.locked ? `<span class="nads-off">꺼짐</span>` : ""}</td>
      <td>${esc(saType(c.type))}</td>
      <td class="num">${n0(c.impressions)}</td>
      <td class="num">${n0(c.clicks)}</td>
      <td class="num">${won(c.cost)}</td>
      <td class="num${c.avgRank == null ? " is-muted" : ""}">${c.avgRank == null ? "—" : `${Number(c.avgRank).toFixed(1)}위`}</td>
      <td class="num${c.conversions ? "" : " is-muted"}">${n0(c.conversions)}</td>
    </tr>`;
  }

  function renderSa(d) {
    const all = d.saCampaigns || [];
    const spent = all.filter((c) => c.cost > 0);
    const zero = all.filter((c) => !(c.cost > 0));
    $("nadsSaSpent").innerHTML = spent.length
      ? spent.map(saRow).join("")
      : `<tr class="nads-empty-row"><td colspan="7">이 기간에 지출한 캠페인이 없습니다</td></tr>`;
    $("nadsSaZero").innerHTML = zero.map(saRow).join("");
    $("nadsSaZero").hidden = !state.saOpen;

    const byType = new Map();
    zero.forEach((c) => {
      const t = saType(c.type);
      byType.set(t, (byType.get(t) || 0) + 1);
    });
    const kinds = [...byType].map(([t, k]) => `${t} ${k}`).join(" · ");
    $("nadsSaToggleRow").innerHTML = zero.length
      ? `<tr><td colspan="7"><button type="button" class="nads-toggle" id="nadsSaToggle" aria-expanded="${state.saOpen}" aria-controls="nadsSaZero">${state.saOpen ? "▾ 지출 없는 캠페인 접기" : `▸ 지출 없는 캠페인 ${zero.length}개 보기`}${kinds ? ` (${esc(kinds)})` : ""}</button></td></tr>`
      : "";
    $("nadsSaSub").textContent =
      `지출 있는 캠페인 ${spent.length}개` +
      (zero.length ? ` · 지출 없는 캠페인 ${zero.length}개는 접어 둠` : "");
  }

  // ─── 이벤트 ──────────────────────────────────────
  function setActive(selector, btn) {
    document
      .querySelectorAll(selector)
      .forEach((b) => b.classList.toggle("active", b === btn));
  }

  document.querySelectorAll("[data-range]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setActive("[data-range]", btn);
      const picker = $("nadsRangePicker");
      if (btn.dataset.range === "custom") {
        $("nadsFrom").value = state.range.from;
        $("nadsTo").value = state.range.to;
        picker.hidden = false;
        return;
      }
      picker.hidden = true;
      state.range = presetRange(btn.dataset.range);
      load();
    });
  });

  $("nadsApply").addEventListener("click", () => {
    const from = $("nadsFrom").value;
    const to = $("nadsTo").value;
    if (!from || !to) return toast("시작일과 종료일을 골라 주세요", "error");
    if (from > to) return toast("시작일이 종료일보다 늦습니다", "error");
    if (spanDays(from, to) > MAX_DAYS)
      return toast(`기간은 최대 ${MAX_DAYS}일까지 볼 수 있습니다`, "error");
    state.range = { from, to };
    load();
  });

  document.querySelectorAll("[data-channel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setActive("[data-channel]", btn);
      state.channel = btn.dataset.channel;
      render();
    });
  });

  $("nadsSaToggleRow").addEventListener("click", (e) => {
    if (!e.target.closest("#nadsSaToggle")) return;
    state.saOpen = !state.saOpen;
    if (state.data) renderSa(state.data);
  });

  // 썸네일 주소가 깨지면 빈 칸으로 바꾼다(크게 보기 버튼도 함께 없앤다)
  $("nadsCreatives").addEventListener(
    "error",
    (e) => {
      if (e.target.tagName !== "IMG") return;
      const box = document.createElement("span");
      box.className = "nads-thumb";
      (e.target.closest(".nads-thumb-btn") || e.target).replaceWith(box);
    },
    true,
  );

  mobile.addEventListener("change", () => {
    if (state.data) renderChart(state.data.daily || [], state.channel);
  });

  load();
})();
