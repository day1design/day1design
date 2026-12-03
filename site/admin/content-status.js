// 관리자 「콘텐츠 배포현황」 화면 (2026-12-04)
// 데이원 맥미니1이 매일 12:30 한 번 모아 저장한 JSON(/api/content-status)만 읽는다. 화면을 열 때 외부 수집은 없다.
// 같은 저장본이면 워커가 ETag 로 304 를 주고 브라우저가 저장해 둔 사본을 쓴다. 탭·필터는 받은 값을 다시 그리기만 한다.
// admin.js 의 전역(api·toast·escapeHtml)과 이름이 겹치지 않도록 IIFE 로 감싼다.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const DAY_MS = 86400000;
  const STALE_MS = 30 * 3600000; // 마지막 저장이 이보다 오래되면 늦어졌다고 알린다
  const WINDOW_DAYS = 30;
  const nf = new Intl.NumberFormat("ko-KR");
  const n0 = (v) => nf.format(Math.round(Number(v) || 0));
  const esc = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const LINK_HOSTS = new Set([
    "blog.naver.com",
    "m.blog.naver.com",
    "clip.naver.com",
    "www.instagram.com",
    "instagram.com",
  ]);
  const safeUrl = (u) => {
    try {
      const x = new URL(u);
      return x.protocol === "https:" && LINK_HOSTS.has(x.hostname)
        ? x.href
        : "";
    } catch {
      return "";
    }
  };
  const CH = {
    blog: "네이버 블로그",
    clip: "네이버 클립",
    car: "인스타 캐러셀",
    reel: "인스타 릴스",
  };
  const ST = {
    done: ["✓", "게시됨"],
    sched: ["◷", "예약"],
    wait: ["", "대기"],
    hold: ["!", "확인 필요"],
    fail: ["✕", "실패"],
  };

  const day = (s) => String(s || "").slice(0, 10);
  const md = (d) => day(d).slice(5).replace("-", ".");
  const dow = (d) =>
    "일월화수목금토"[new Date(`${day(d)}T00:00:00Z`).getUTCDay()];
  const hm = (at) =>
    /\d{2}:\d{2}$/.test(at || "") ? String(at).slice(-5) : "";
  const addDays = (d, n) =>
    new Date(Date.parse(`${day(d)}T00:00:00Z`) + n * DAY_MS)
      .toISOString()
      .slice(0, 10);
  const daysBetween = (a, b) =>
    Math.round(
      (Date.parse(`${day(b)}T00:00:00Z`) - Date.parse(`${day(a)}T00:00:00Z`)) /
        DAY_MS,
    );
  const kstStamp = (iso) =>
    new Date(Date.parse(iso) + 9 * 3600000)
      .toISOString()
      .slice(0, 16)
      .replace("T", " ");

  let D = null;
  let rows = [];
  let coverBase = "";
  const state = { deploy: "blog", filter: "all", kw: "전체", ig: "all" };

  // ─── 공통 조각 ───────────────────────────────────────
  const cover = (hash, size) =>
    coverBase && /^[a-f0-9]{16}$/.test(hash || "")
      ? `${coverBase}${hash}-${size}.jpg`
      : "";
  function th(c, { h = 72, cap = "", big = false, kind = "" } = {}) {
    const small = cover(c?.cover, "t");
    if (!small) return big ? `<div class="cst-noimg ${kind}"></div>` : "";
    const img = big
      ? `<img class="cst-vimg ${kind}" src="${cover(c.cover, "l")}" alt="" loading="lazy">`
      : `<img class="cst-th h${h} ${kind}" src="${small}" alt="" loading="lazy">`;
    return `<button type="button" class="cst-zoom" data-zoom="${esc(cover(c.cover, "l"))}" data-cap="${esc(cap)}" title="표지 크게 보기">${img}</button>`;
  }
  const kwTags = (kws) =>
    kws && kws.length
      ? `<div class="cst-kws">${kws.map((k) => `<span class="cst-kw">${esc(k)}</span>`).join("")}</div>`
      : "";
  const stBadge = (c) => {
    const [ic, tx] = ST[c.st] || ST.wait;
    return `<span class="cst-st ${esc(c.st)}"><i>${ic}</i>${tx}</span>`;
  };
  const whenText = (c) =>
    c.st === "sched"
      ? `${md(c.at)} ${hm(c.at)}`.trim()
      : c.st === "hold"
        ? `${hm(c.at) || md(c.at)} 예정 · 아직 안 보임`
        : "";
  const viewLink = (c) => {
    const u = c.st === "done" ? safeUrl(c.url) : "";
    return u
      ? `<a class="cst-lnk" href="${esc(u)}" target="_blank" rel="noopener">보기 ↗</a>`
      : `<span class="cst-muted">${esc(whenText(c))}</span>`;
  };
  const dayLabel = (r) => `${md(r.date)} (${dow(r.date)})`;
  const todayTag = (r) =>
    r.date === D.date ? '<span class="cst-today-tag">오늘</span>' : "";
  const ageTag = (pub, final) => {
    const a = daysBetween(pub, D.date);
    if (final || a > WINDOW_DAYS)
      return '<span class="cst-xs cst-muted">집계 종료</span>';
    if (a < 0) return "";
    return `<span class="cst-xs cst-nowrap">D+${a} <span class="cst-muted">· ${WINDOW_DAYS - a}일 남음</span></span>`;
  };
  const capOf = (r, t) =>
    t === "blog"
      ? r.blog.title
      : t === "clip"
        ? r.clip.site
        : t === "car"
          ? `${r.car.cap} · ${r.car.n}장`
          : r.reel.cap;
  const kwOf = (r, t) =>
    t === "blog" ? r.kw : t === "clip" ? r.clip.kw : null;
  const zoomCap = (r, t) =>
    `${r.d}일차 · ${dayLabel(r)} · ${CH[t]} · ${capOf(r, t)}${kwOf(r, t)?.length ? ` · 검색목표어 ${kwOf(r, t).join(", ")}` : ""}`;

  // 수집이 늦은 항목: 기대한 날짜보다 오래된 값이면 「n일 전 값」
  function freshTag(key) {
    const s = D.sources?.[key];
    const expected = key === "blogViews" ? addDays(D.date, -1) : D.date;
    if (!s?.asOf) return '<span class="cst-stale">아직 값이 없습니다</span>';
    const lag = daysBetween(s.asOf, expected);
    return lag > 0 ? `<span class="cst-stale">${lag}일 전 값</span>` : "";
  }

  // 게시 후 31칸(D+0 ~ D+30) 고정 축. 조회는 막대, 순위는 선(1위가 위). 순위 0 = 확인한 범위 밖
  function spark(vals, { rank = false, pub = "" } = {}) {
    const ok = (v) => (rank ? v > 0 : v != null);
    if (!Array.isArray(vals) || !vals.some(ok))
      return '<span class="cst-muted">–</span>';
    const w = 160;
    const h = 34;
    const pad = 5;
    const step = (w - 2 * pad) / (WINDOW_DAYS + 1);
    const hi = Math.max(...vals.filter(ok), rank ? 10 : 1);
    const x = (i) => (pad + step * (i + 0.5)).toFixed(1);
    const y = (v) =>
      rank
        ? pad + ((v - 1) / (hi - 1 || 1)) * (h - 2 * pad)
        : h - pad - (v / hi) * (h - 2 * pad);
    const tip = (i, v) =>
      `<title>${pub ? md(addDays(pub, i)) : `D+${i}`} · ${rank ? (v > 0 ? `${v}위` : "순위 밖") : n0(v)}</title>`;
    const track = `<rect width="${w}" height="${h}" rx="6" fill="#faf8f4"/><line x1="${pad}" x2="${w - pad}" y1="${h - pad}" y2="${h - pad}" stroke="#e6e1d8"/>`;
    let body = "";
    if (!rank) {
      const bw = Math.max(2, step - 1.5);
      body = vals
        .map((v, i) =>
          v == null
            ? ""
            : `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${y(v).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, h - pad - y(v)).toFixed(1)}" rx="1" fill="#5a5448">${tip(i, v)}</rect>`,
        )
        .join("");
    } else {
      const segs = [];
      let cur = [];
      vals.forEach((v, i) => {
        if (v > 0) cur.push(`${x(i)},${y(v).toFixed(1)}`);
        else if (cur.length) segs.push(cur.splice(0));
      });
      if (cur.length) segs.push(cur);
      body =
        segs
          .filter((s) => s.length > 1)
          .map(
            (s) =>
              `<polyline points="${s.join(" ")}" fill="none" stroke="#5a5448" stroke-width="2" stroke-linejoin="round"/>`,
          )
          .join("") +
        vals
          .map((v, i) =>
            v > 0
              ? `<circle cx="${x(i)}" cy="${y(v).toFixed(1)}" r="4" fill="#5a5448" stroke="#fff" stroke-width="2">${tip(i, v)}</circle>`
              : v === 0
                ? `<circle cx="${x(i)}" cy="${h - pad}" r="2.5" fill="#fff" stroke="#b8b0a3" stroke-width="1.5">${tip(i, v)}</circle>`
                : "",
          )
          .join("");
    }
    return `<svg class="cst-spark" width="${w}" height="${h}" role="img" aria-label="${rank ? "게시 후 30일 순위 추이" : "게시 후 30일 일별 값"}">${track}${body}</svg>`;
  }

  function rk(v, prev, outside = "확인한 범위 밖") {
    if (v == null)
      return '<span class="cst-muted" title="아직 확인하지 않았습니다">–</span>';
    if (v === 0)
      return `<span class="cst-muted" title="${esc(outside)}">–</span>`;
    let ch = "";
    if (prev > 0 && prev !== v)
      ch =
        prev > v
          ? ` <span class="cst-up">▲${prev - v}</span>`
          : ` <span class="cst-down">▼${v - prev}</span>`;
    else if (prev === 0) ch = ' <span class="cst-up">진입</span>';
    return `<span class="cst-rk">${v}위</span>${ch}`;
  }

  // ─── 한눈에 보기 ─────────────────────────────────────
  function renderSummary() {
    const has = (k) => rows.filter((r) => r[k]);
    const cnt = (k, s) => rows.filter((r) => r[k]?.st === s).length;
    const sum = (k, f) => rows.reduce((a, r) => a + (Number(f(r[k])) || 0), 0);
    const subline = (k) =>
      [
        ["sched", "편 예약"],
        ["wait", "편 대기"],
        ["hold", "편 확인 필요"],
        ["fail", "편 실패"],
      ]
        .map(([s, l]) => (cnt(k, s) ? `${cnt(k, s)}${l}` : ""))
        .filter(Boolean)
        .join(" · ") || "남은 게시 없음";
    const T = [
      [
        "blog",
        D.accounts?.blog || "day1design_project1",
        "누적 조회",
        n0(sum("blog", (c) => c?.views?.total)),
      ],
      [
        "clip",
        `@${D.accounts?.clip || "day1design_1st"}`,
        "누적 재생",
        n0(sum("clip", (c) => c?.views?.total)),
      ],
      [
        "car",
        `@${D.accounts?.ig || "day1design_1st"}`,
        "조회 · 도달",
        `${n0(sum("car", (c) => c?.ig?.views))} · ${n0(sum("car", (c) => c?.ig?.reach))}`,
      ],
      [
        "reel",
        `@${D.accounts?.ig || "day1design_1st"}`,
        "조회 · 도달",
        `${n0(sum("reel", (c) => c?.ig?.views))} · ${n0(sum("reel", (c) => c?.ig?.reach))}`,
      ],
    ];
    $("cstTiles").innerHTML = T.map(
      ([k, acct, label, val]) =>
        `<div class="cst-card cst-pad"><div class="cst-tile-name">${CH[k]}</div><div class="cst-xs cst-muted">${esc(acct)}</div>` +
        `<div class="cst-tile-num"><b>${cnt(k, "done")}</b><span class="cst-muted">/ ${has(k).length}편 게시</span></div>` +
        `<div class="cst-xs cst-muted">${subline(k)}</div>` +
        `<div class="cst-tile-foot"><span class="cst-muted">${label}</span><b class="cst-rk">${val}</b></div></div>`,
    ).join("");

    const best = {};
    for (const r of rows) {
      for (const [kw, v] of Object.entries(r.blog?.rank || {})) {
        const b = (best[kw] ||= { pcT: null, pcB: null, moT: null, moB: null });
        for (const f of ["pcT", "pcB", "moT", "moB"]) {
          if (v[f] == null) continue;
          if (b[f] == null || (v[f] > 0 && (b[f] === 0 || v[f] < b[f])))
            b[f] = v[f];
        }
      }
    }
    const kwRows = Object.entries(best);
    $("cstSumRank").innerHTML = kwRows.length
      ? `<table class="cst-table"><thead><tr><th>검색어</th><th class="num">PC 통합</th><th class="num">PC 블로그</th><th class="num">모바일 통합</th><th class="num">모바일 블로그</th></tr></thead><tbody>${kwRows
          .map(
            ([k, b]) =>
              `<tr><td>${esc(k)}</td>${["pcT", "pcB", "moT", "moB"].map((f) => `<td class="num">${rk(b[f])}</td>`).join("")}</tr>`,
          )
          .join("")}</tbody></table>`
      : '<div class="cst-muted cst-xs">게시된 블로그 글이 생기면 다음 수집부터 순위가 나옵니다.</div>';

    $("cstTodayLabel").textContent = `${md(D.date)} (${dow(D.date)})`;
    const t = rows.find((r) => r.date === D.date);
    if (!t) {
      $("cstToday").innerHTML =
        '<li class="cst-muted">오늘 예정된 게시물이 없습니다.</li>';
      return;
    }
    const timeOf = (c, fallback) =>
      c.st === "done" ? hm(c.at) || fallback : hm(c.at) || fallback;
    const list = [
      [
        "blog",
        "블로그",
        t.blog && timeOf(t.blog, "09:00"),
        t.blog && `${t.blog.site} · ${t.blog.space}`,
        t.kw,
      ],
      [
        "clip",
        "클립",
        t.clip && timeOf(t.clip, "11:00"),
        t.clip?.site,
        t.clip?.kw,
      ],
      ["car", "캐러셀", t.car && timeOf(t.car, "오전"), t.car?.cap],
      ["reel", "릴스", t.reel && timeOf(t.reel, "오전"), t.reel?.cap],
    ].filter(([k]) => t[k]);
    $("cstToday").innerHTML = list
      .map(
        ([k, name, tm, label, kws]) =>
          `<li>${th(t[k], { h: 44, cap: zoomCap(t, k), kind: k })}<div><div><span class="cst-muted">${esc(tm)}</span> · ${name} ${stBadge(t[k])}</div>` +
          `<div class="cst-truncate" title="${esc(label)}">${esc(label)}</div>${kwTags(kws)}</div></li>`,
      )
      .join("");
  }

  // ─── 게시글 배포현황 ─────────────────────────────────
  function renderDeploy() {
    const t = state.deploy;
    const f = state.filter;
    const pass = (c) =>
      c &&
      (f === "all" ||
        (f === "hold" ? ["hold", "fail"].includes(c.st) : c.st === f));
    for (const b of document.querySelectorAll("#cstDTabs .cst-tab")) {
      const k = b.dataset.t;
      b.innerHTML = `${CH[k]} <span class="cnt">${rows.filter((r) => r[k]?.st === "done").length} / ${rows.filter((r) => r[k]).length}</span>`;
      b.classList.toggle("on", k === t);
    }
    const list = rows.filter((r) => pass(r[t]));
    const box = $("cstDBox");
    if (!list.length) {
      box.innerHTML =
        '<div class="cst-card cst-empty">해당하는 게시물이 없습니다.</div>';
      return;
    }
    if (t === "blog") {
      box.innerHTML =
        '<div class="cst-card cst-scroll"><table class="cst-table"><thead><tr><th>표지</th><th>블로그 제목</th><th>검색목표어</th><th>게시일</th><th>상태</th><th></th></tr></thead><tbody>' +
        list
          .map(
            (r) =>
              `<tr${r.date === D.date ? ' class="today"' : ""}><td>${th(r.blog, { h: 54, cap: zoomCap(r, "blog"), kind: "blog" })}</td>` +
              `<td><div class="cst-title">${esc(r.blog.title)}</div><div class="cst-sub">${r.d}일차</div></td>` +
              `<td>${kwTags(r.kw)}</td><td class="cst-nowrap">${dayLabel(r)} ${esc(hm(r.blog.at))}${todayTag(r)}</td>` +
              `<td>${stBadge(r.blog)}</td><td class="cst-nowrap">${viewLink(r.blog)}</td></tr>`,
          )
          .join("") +
        "</tbody></table></div>";
      return;
    }
    box.innerHTML =
      '<div class="cst-vgrid">' +
      list
        .map((r) => {
          const c = r[t];
          const sub = t === "car" ? `${c.n}장` : t === "reel" ? c.site : "";
          return (
            `<div class="cst-vcard${r.date === D.date ? " today" : ""}">${th(c, { cap: zoomCap(r, t), big: true, kind: t })}` +
            `<div class="cst-vbody"><div class="cst-vtop"><span><b class="cst-title">${r.d}일차</b> <span class="cst-muted">${dayLabel(r)}</span>${todayTag(r)}</span></div>` +
            `<div class="cst-vmid">${stBadge(c)}<span>${viewLink(c)}</span></div>` +
            `<div class="cst-vcap">${esc(t === "clip" ? c.site : c.cap)}</div>` +
            (sub ? `<div class="cst-sub">${esc(sub)}</div>` : "") +
            kwTags(kwOf(r, t)) +
            "</div></div>"
          );
        })
        .join("") +
      "</div>";
  }

  // ─── 검색어 순위 ─────────────────────────────────────
  const rankedRows = () =>
    rows.filter((r) => r.blog?.st === "done" && r.blog.rank);
  function renderRankFilter() {
    const kws = [
      "전체",
      ...new Set(rankedRows().flatMap((r) => Object.keys(r.blog.rank))),
    ];
    if (!kws.includes(state.kw)) state.kw = "전체";
    $("cstKFilter").innerHTML = kws
      .map(
        (k) =>
          `<button type="button" class="cst-chip${k === state.kw ? " on" : ""}" data-k="${esc(k)}">${esc(k)}</button>`,
      )
      .join("");
  }
  function renderRank() {
    const out = [];
    for (const r of rankedRows()) {
      for (const [kw, v] of Object.entries(r.blog.rank)) {
        if (state.kw !== "전체" && kw !== state.kw) continue;
        const u = safeUrl(r.blog.url);
        out.push(
          `<tr><td class="cst-nowrap">${md(r.date)}</td>` +
            `<td><div class="cst-row">${th(r.blog, { h: 44, cap: zoomCap(r, "blog"), kind: "blog" })}<div>${u ? `<a class="cst-lnk" href="${esc(u)}" target="_blank" rel="noopener">${esc(r.blog.site)}</a>` : esc(r.blog.site)}<div class="cst-sub">${esc(r.blog.space)}</div></div></div></td>` +
            `<td><span class="cst-kw">${esc(kw)}</span></td>` +
            `<td class="num">${rk(v.pcT, v.pcTPrev, "통합검색 첫 화면에 없음")}</td>` +
            `<td class="num">${rk(v.pcB, v.pcBPrev, "블로그 탭 90위 밖")}</td>` +
            `<td class="num">${rk(v.moT, v.moTPrev, "통합검색 첫 화면에 없음")}</td>` +
            `<td class="num">${rk(v.moB, v.moBPrev, "블로그 탭 90위 밖")}</td>` +
            `<td>${spark(v.moBHist, { rank: true, pub: r.date })}</td></tr>`,
        );
      }
    }
    $("cstRBody").innerHTML =
      out.join("") ||
      '<tr><td colspan="8" class="cst-empty">게시된 블로그 글이 생기면 다음 수집부터 순위가 나옵니다.</td></tr>';
  }

  // ─── 조회수 ──────────────────────────────────────────
  function renderViews() {
    const blogRows = rows.filter((r) => r.blog?.st === "done");
    $("cstVBlog").innerHTML =
      blogRows
        .map((r) => {
          const v = r.blog.views;
          const u = safeUrl(r.blog.url);
          return (
            `<tr><td class="cst-nowrap">${md(r.date)} ${esc(hm(r.blog.at))}</td>` +
            `<td><div class="cst-row">${th(r.blog, { h: 56, cap: zoomCap(r, "blog"), kind: "blog" })}${u ? `<a class="cst-lnk" href="${esc(u)}" target="_blank" rel="noopener">${esc(r.blog.title)}</a>` : esc(r.blog.title)}</div></td>` +
            `<td>${kwTags(r.kw)}</td><td>${ageTag(r.date)}</td>` +
            `<td class="num">${v?.y == null ? "–" : n0(v.y)}</td><td class="num"><b>${v ? n0(v.total) : "–"}</b></td>` +
            `<td>${spark(v?.hist, { pub: r.date })}</td></tr>`
          );
        })
        .join("") ||
      '<tr><td colspan="7" class="cst-empty">아직 게시된 블로그 글이 없습니다.</td></tr>';

    const clipRows = rows.filter((r) => r.clip?.st === "done");
    $("cstVClip").innerHTML =
      clipRows
        .map((r) => {
          const v = r.clip.views;
          return (
            `<tr><td class="cst-nowrap">${md(r.clip.at)} ${esc(hm(r.clip.at))}</td>` +
            `<td><div class="cst-row">${th(r.clip, { h: 72, cap: zoomCap(r, "clip"), kind: "clip" })}<span>${esc(r.clip.site)}</span></div></td>` +
            `<td>${kwTags(r.clip.kw)}</td><td>${ageTag(r.clip.at)}</td>` +
            `<td class="num">${v?.y == null ? "–" : n0(v.y)}</td><td class="num"><b>${v ? n0(v.total) : "–"}</b></td>` +
            `<td class="num">${v ? n0(v.likes) : "–"}</td><td>${spark(v?.hist, { pub: r.date })}</td></tr>`
          );
        })
        .join("") ||
      '<tr><td colspan="8" class="cst-empty">아직 게시된 클립이 없습니다.</td></tr>';
  }

  // ─── 인스타그램 ──────────────────────────────────────
  function renderIG() {
    const acc = D.accounts || {};
    $("cstIgAccount").innerHTML =
      `@${esc(acc.ig || "day1design_1st")} · 팔로워 <b>${acc.igFollowers == null ? "–" : n0(acc.igFollowers)}</b> · 게시물 <b>${acc.igMedia == null ? "–" : n0(acc.igMedia)}</b> · ` +
      "게시물마다 게시 후 30일까지만 갱신하고, 30일이 지나면 마지막 값으로 고정합니다.";
    const items = [];
    for (const r of rows) {
      for (const k of ["car", "reel"]) {
        const c = r[k];
        if (!c?.ig || c.st !== "done" || (state.ig !== "all" && state.ig !== k))
          continue;
        items.push({ r, k, c, v: c.ig });
      }
    }
    items.sort((a, b) => String(a.c.at).localeCompare(String(b.c.at)));
    const max = Math.max(1, ...items.map((i) => i.v.views || 0));
    $("cstIBody").innerHTML =
      items
        .map(({ r, k, c, v }) => {
          const u = safeUrl(c.url);
          return (
            `<tr><td class="cst-nowrap">${md(c.at)} ${esc(hm(c.at))}</td><td class="cst-nowrap">${k === "reel" ? "릴스" : `캐러셀 ${c.n}장`}</td>` +
            `<td><div class="cst-row">${th(c, { h: 72, cap: zoomCap(r, k), kind: k })}<div>${esc(c.cap)}<div class="cst-sub">${r.d}일차</div></div></div></td>` +
            `<td>${ageTag(c.at, v.final)}</td>` +
            `<td class="num"><div class="cst-bar"><span style="width:${Math.max(1, Math.round(((v.views || 0) / max) * 64))}px"></span><b>${n0(v.views)}</b></div></td>` +
            ["reach", "likes", "comments", "shares", "saved"]
              .map((f) => `<td class="num">${n0(v[f])}</td>`)
              .join("") +
            `<td class="num">${v.avg != null ? `${Number(v.avg).toFixed(1)}초` : '<span class="cst-muted">–</span>'}</td>` +
            `<td class="cst-nowrap">${u ? `<a class="cst-lnk" href="${esc(u)}" target="_blank" rel="noopener">보기 ↗</a>` : ""}</td></tr>`
          );
        })
        .join("") ||
      '<tr><td colspan="12" class="cst-empty">아직 게시된 인스타그램 게시물이 없습니다.</td></tr>';
  }

  // ─── 화면 안 메뉴 ────────────────────────────────────
  function show(p) {
    if (!$(`p-${p}`)) p = "summary";
    for (const s of document.querySelectorAll(".cst-panel"))
      s.classList.toggle("on", s.id === `p-${p}`);
    for (const a of document.querySelectorAll("#cstNav a"))
      a.classList.toggle("on", a.dataset.p === p);
  }

  function renderAll() {
    const dates = rows.map((r) => r.date).sort();
    $("cstRange").textContent =
      `${dates[0] || ""} ~ ${dates[dates.length - 1] || ""} · 채널마다 하루 한 편 · 네이버 블로그 ${D.accounts?.blog || ""} · 네이버 클립 @${D.accounts?.clip || ""} · 인스타그램 @${D.accounts?.ig || ""}`;
    $("cstUpdated").innerHTML =
      `기준 <b>${esc(kstStamp(D.generatedAt))}</b><br>하루 한 번 12:30에 갱신됩니다`;
    const age = Date.now() - Date.parse(D.generatedAt);
    const alert = $("cstAlert");
    alert.hidden = !(age > STALE_MS);
    if (age > STALE_MS)
      alert.textContent = `마지막 갱신 후 ${Math.floor(age / 3600000)}시간이 지났습니다. 오늘 수집이 늦어지고 있어 이전 값을 보여 드립니다.`;
    $("cstRankFresh").innerHTML = freshTag("rank");
    $("cstBlogFresh").innerHTML = freshTag("blogViews");
    $("cstClipFresh").innerHTML = freshTag("clip");
    $("cstIgFresh").innerHTML = freshTag("ig");
    renderSummary();
    renderDeploy();
    renderRankFilter();
    renderRank();
    renderViews();
    renderIG();
    $("cstWrap").hidden = false;
    show(location.hash.slice(1));
  }

  function showMessage(text) {
    $("cstUpdated").textContent = "";
    const alert = $("cstAlert");
    alert.hidden = false;
    alert.textContent = text;
  }

  async function load() {
    try {
      const data = await api("/api/content-status");
      if (!data || data.v !== 1 || !Array.isArray(data.items))
        throw new Error("형식");
      D = data;
      rows = data.items.filter(
        (r) => r && /^\d{4}-\d{2}-\d{2}$/.test(r.date || ""),
      );
      const base = String(data.coverBase || "");
      coverBase =
        /^https:\/\/img\.day1design\.co\.kr\/[\w/-]+\/$/.test(base) ||
        /^\/[\w/-]+\/$/.test(base)
          ? base
          : "";
      renderAll();
    } catch (e) {
      if (String(e?.message) === "Unauthorized") return;
      showMessage(
        /없습니다/.test(String(e?.message))
          ? "아직 수집된 데이터가 없습니다. 매일 12:30에 처음 채워집니다."
          : "데이터를 불러오지 못했습니다. 잠시 후 새로고침해 주세요.",
      );
    }
  }

  // ─── 이벤트 ──────────────────────────────────────────
  $("cstDTabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-t]");
    if (!b || !D) return;
    state.deploy = b.dataset.t;
    renderDeploy();
  });
  $("cstDFilter").addEventListener("click", (e) => {
    const b = e.target.closest("[data-f]");
    if (!b || !D) return;
    for (const c of document.querySelectorAll("#cstDFilter .cst-chip"))
      c.classList.toggle("on", c === b);
    state.filter = b.dataset.f;
    renderDeploy();
  });
  $("cstKFilter").addEventListener("click", (e) => {
    const b = e.target.closest("[data-k]");
    if (!b || !D) return;
    state.kw = b.dataset.k;
    renderRankFilter();
    renderRank();
  });
  $("cstIFilter").addEventListener("click", (e) => {
    const b = e.target.closest("[data-f]");
    if (!b || !D) return;
    for (const c of document.querySelectorAll("#cstIFilter .cst-chip"))
      c.classList.toggle("on", c === b);
    state.ig = b.dataset.f;
    renderIG();
  });
  const zoom = $("cstZoom");
  document.addEventListener("click", (e) => {
    const z = e.target.closest("[data-zoom]");
    if (z && z.dataset.zoom) {
      $("cstZoomImg").src = z.dataset.zoom;
      $("cstZoomCap").textContent = z.dataset.cap || "";
      zoom.showModal();
      return;
    }
    if (e.target === zoom) zoom.close();
  });
  addEventListener("hashchange", () => {
    if (D) show(location.hash.slice(1));
  });

  load();
})();
