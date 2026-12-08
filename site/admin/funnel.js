// 유입 퍼널: 광고·채널마다 「① 광고·채널 → ② Meta 집계 → ③ 거치는 곳 → ④ 홈페이지 도착 → ⑤ 접수」를 한 줄씩 그린다.
// 숫자는 워커 /api/analytics/funnel-map 한 번으로 받는다(워커가 기간별로 캐시). 새 Meta 캠페인은 워커가 광고 링크로
// 도착지를 가려 내려 주므로 이 파일을 고치지 않아도 줄이 생긴다. admin.js 의 escapeHtml·adminUtil 을 쓴다.
(function () {
  const $ = (id) => document.getElementById(id);
  const fmt = (n) => Number(n || 0).toLocaleString("ko-KR");
  const esc = (v) => escapeHtml(String(v ?? ""));

  // 유입통계에 없는 줄 이름(네이버를 들어온 곳으로 나눈 줄, 접수만 있는 줄)
  const EXTRA = {
    naver_search: "네이버 검색",
    naver_place: "네이버 플레이스",
    naver_blog: "네이버 블로그",
    meta_form: "Meta 잠재고객 폼",
    manual: "관리자 수기 등록",
  };
  const PAGES = {
    "/": "홈페이지 첫 화면",
    "/pages/portfolio": "포트폴리오 페이지",
    "/pages/estimates": "견적문의 페이지",
  };
  // ③ 거치는 곳 설명. 없는 키는 「다른 사이트 링크」로 보인다
  const VIA = {
    instagram: [
      "인스타그램 게시물·스토리 링크",
      "리틀리 전용 링크를 거치지 않은 인스타 유입",
    ],
    facebook: ["페이스북 링크", "광고 꼬리표가 없는 페이스북 유입"],
    threads: ["스레드 링크", ""],
    meta: ["Meta 계열 링크", "광고 꼬리표가 없는 유입"],
    google: ["구글 검색 결과", ""],
    direct: [
      "주소 직접 입력·즐겨찾기·메신저 링크",
      "출처가 안 남은 방문, 출처 없이 들어온 홈페이지 접수 포함",
    ],
    kakao: ["카카오·다음 링크", ""],
    youtube: ["유튜브 링크", ""],
    ai: ["AI 검색 답변 링크", ""],
    search: ["그 밖의 검색엔진", ""],
    community: ["커뮤니티 글 링크", ""],
    recruit: ["채용 사이트 링크", ""],
    social: ["그 밖의 SNS 링크", ""],
    referral: ["다른 사이트 링크", ""],
    internal: ["개발·테스트 접속", "실제 고객이 아닙니다"],
    other: ["분류되지 않은 출처", ""],
    manual: ["관리자가 직접 등록", "전화·방문 등으로 받은 상담"],
  };
  const SECTION_OF = {
    instagram: "ig",
    facebook: "ig",
    threads: "ig",
    meta: "ig",
  };

  let current = "7";
  let labels = {};
  const label = (key) => EXTRA[key] || labels[key] || key;

  function cell(col, cls, html, rowSpan, row) {
    const place =
      rowSpan > 1 ? `grid-row:1 / span ${rowSpan}` : `grid-row:${row || 1}`;
    return `<div class="fn-cell c${col} ${cls}" style="grid-column:${col};${place}">${html}</div>`;
  }
  const arrive = (key, visits) =>
    `<span class="fn-lbl">${esc(label(key))}</span><div><b>${fmt(visits)}명</b></div>`;
  const leadCell = (n, sub = "") =>
    cell(
      5,
      n ? "" : "zero",
      `<b>${fmt(n)}건</b>${sub ? `<div class="s">${esc(sub)}</div>` : ""}`,
    );

  // rows: [{c1, c2}] 줄마다 다른 칸, shared: 묶음 전체가 함께 쓰는 ③④⑤ (rowSpan 으로 세로로 합친다)
  function group(rows, shared) {
    const n = rows.length;
    const body = rows.map((r, i) => r.c1(i + 1) + r.c2(i + 1)).join("");
    return `<div class="fn-group">${body}${shared(n)}</div>`;
  }
  const src = (color, tag, name, sub) => (row) =>
    cell(
      1,
      `${color}`,
      `<div class="t">${tag}${esc(name)}</div>${sub ? `<div class="s">${esc(sub)}</div>` : ""}`,
      1,
      row,
    );
  const stats = (html, skip) => (row) =>
    cell(2, skip ? "skip" : "", html, 1, row);
  const AD = '<span class="fn-tag ad">광고</span>';
  const ORG = '<span class="fn-tag org">오가닉</span>';
  const VIRAL = '<span class="fn-tag">바이럴</span>';

  function metaStats(c) {
    const second = {
      profile: ["프로필 이동", c.linkClicks],
      form: ["앱 안 신청", c.formLeads],
      landing: ["링크 클릭", c.linkClicks],
    }[c.dest] || ["링크 클릭", c.linkClicks];
    const extra =
      c.dest === "landing"
        ? `<div>랜딩 조회 <b>${fmt(c.landingViews)}</b></div>`
        : "";
    return stats(
      `<div>노출 <b>${fmt(c.impressions)}</b></div><div>${second[0]} <b>${fmt(second[1])}</b></div>${extra}`,
    );
  }
  const DEST_NAME = {
    site: "홈페이지행 트래픽",
    landing: "랜딩 광고",
    profile: "인스타 프로필행",
    form: "앱 안 신청서",
    external: "외부 링크",
    unknown: "도착지 확인 중",
  };

  function render(data) {
    labels = data.labels || {};
    const visits = { ...data.visits };
    const leads = { ...data.leads };
    const clicks = data.clicks || {};
    const used = new Set();
    const take = (obj, key) => {
      used.add(key);
      return obj[key] || 0;
    };
    const out = [];
    const section = (title, groups) => {
      if (groups.length)
        out.push(`<div class="fn-section">${title}</div>${groups.join("")}`);
    };

    // ── Meta 광고: 같은 링크 꼬리표를 쓰는 캠페인끼리, 같은 인스타 계정으로 보내는 캠페인끼리 묶는다
    const camps = data.campaigns || [];
    const buckets = new Map();
    for (const c of camps) {
      const key = c.tag
        ? `tag:${c.tag}`
        : c.dest === "profile"
          ? c.channel
          : `${c.dest}:${c.id}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(c);
    }
    const metaGroups = [];
    for (const [key, list] of buckets) {
      const first = list[0];
      const rows = list.map((c) => ({
        c1: src("meta", AD, c.name, DEST_NAME[c.dest]),
        c2: metaStats(c),
      }));
      if (first.dest === "profile") {
        // 리틀리를 거치면 광고로 온 사람과 계정을 직접 찾아온 사람이 한 숫자로 합쳐진다
        rows.push({
          c1: src(
            "ig",
            ORG,
            first.channel === "instagram_mkt"
              ? "인스타 마케팅 계정"
              : "인스타 공식 계정",
            "광고 없이 프로필을 찾아온 사람",
          ),
          c2: stats('<div class="s">광고가 아니라 Meta 집계 없음</div>', true),
        });
        const v = take(visits, key);
        const l = take(leads, key);
        metaGroups.push(
          group(
            rows,
            (n) =>
              cell(
                3,
                "warn",
                `<div class="t">@${esc(first.handle)} 프로필 → 리틀리</div><div class="s">리틀리 클릭 ${fmt(clicks[key])}회 · 광고로 온 사람과 직접 찾아온 사람이 섞입니다</div>`,
                n,
              ) +
              cell(4, "", arrive(key, v), n) +
              cell(5, l ? "" : "zero", `<b>${fmt(l)}건</b>`, n),
          ),
        );
        continue;
      }
      if (first.dest === "form") {
        const l = take(leads, `form:${first.id}`);
        metaGroups.push(
          group(
            rows,
            (n) =>
              cell(
                3,
                "skip",
                '<div class="t">페북·인스타 앱 안 신청서</div><div class="s">홈페이지를 거치지 않습니다</div>',
                n,
              ) +
              cell(
                4,
                "skip",
                '<div class="t">방문자 없음</div><div class="s">유입통계 방문자에 안 잡힙니다</div>',
                n,
              ) +
              cell(
                5,
                l ? "" : "zero",
                `<b>${fmt(l)}건</b><div class="s">Meta 잠재고객 폼</div>`,
                n,
              ),
          ),
        );
        continue;
      }
      if (first.tag) {
        const v = take(visits, key);
        const l = take(leads, key);
        const via =
          first.dest === "landing"
            ? `<div class="t">랜딩 페이지 ${esc(first.path)}</div><div class="s">${list.length > 1 ? `캠페인 ${list.length}개가 같은 링크를 써서 방문자·접수는 합쳐서 셉니다` : "상담 신청서가 있는 페이지"}</div>`
            : `<div class="t">거치는 곳 없음</div><div class="s">광고를 누르면 ${esc(PAGES[first.path] || first.path)}가 바로 열립니다</div>`;
        metaGroups.push(
          group(
            rows,
            (n) =>
              cell(3, first.dest === "landing" ? "" : "skip", via, n) +
              cell(4, "", arrive("meta_ad", v), n) +
              cell(5, l ? "" : "zero", `<b>${fmt(l)}건</b>`, n),
          ),
        );
        continue;
      }
      // 링크가 아직 저장되지 않은 캠페인: 다음 Meta 동기화(매일 새벽 4시) 뒤 자동으로 위 묶음 중 하나로 옮겨 간다
      metaGroups.push(
        group(
          rows,
          (n) =>
            cell(
              3,
              "skip",
              `<div class="t">${first.dest === "external" ? esc(first.link) : "광고 링크 확인 중"}</div><div class="s">다음 Meta 동기화 뒤 도착지가 자동으로 연결됩니다</div>`,
              n,
            ) +
            cell(
              4,
              "skip",
              '<div class="s">연결 전에는 아래 「캠페인을 알 수 없는 Meta 광고」에 잡힙니다</div>',
              n,
            ) +
            cell(5, "zero", "<b>—</b>", n),
        ),
      );
    }
    // 캠페인 꼬리표가 안 맞는 Meta 광고 유입·접수
    for (const key of ["meta_ad", "instagram_ad", "facebook_ad", "meta_form"]) {
      const v = take(visits, key);
      const l = take(leads, key);
      if (!v && !l) continue;
      const form = key === "meta_form";
      metaGroups.push(
        group(
          [
            {
              c1: src(
                "meta",
                AD,
                `캠페인을 알 수 없는 ${label(key)}`,
                form
                  ? "캠페인 정보 없이 들어온 신청서"
                  : "광고 링크 꼬리표가 어느 캠페인과도 안 맞음",
              ),
              c2: stats('<div class="s">캠페인을 특정할 수 없음</div>', true),
            },
          ],
          (n) =>
            cell(
              3,
              "skip",
              `<div class="t">${form ? "페북·인스타 앱 안 신청서" : "거치는 곳 없음"}</div>`,
              n,
            ) +
            cell(
              4,
              form ? "skip" : "",
              form ? '<div class="t">방문자 없음</div>' : arrive(key, v),
              n,
            ) +
            leadCell(l),
        ),
      );
    }
    section("Meta 광고", metaGroups);

    // 한 줄짜리 채널: ① 이름 ② (광고 아님) ③ 거치는 곳 ④ 도착 ⑤ 접수
    const line = (color, tag, key, name, sub, via, viaSub, statsHtml) => {
      const v = take(visits, key);
      const l = take(leads, key);
      const click = clicks[key] ? `짧은 링크 클릭 ${fmt(clicks[key])}회` : "";
      const s2 = [viaSub, click].filter(Boolean).join(" · ");
      return group(
        [
          {
            c1: src(color, tag, name, sub),
            c2: stats(
              statsHtml || '<div class="s">광고가 아니라 Meta 집계 없음</div>',
              !statsHtml,
            ),
          },
        ],
        () =>
          cell(
            3,
            via ? "" : "skip",
            `<div class="t">${esc(via || "거치는 곳 없음")}</div>${s2 ? `<div class="s">${esc(s2)}</div>` : ""}`,
          ) +
          cell(
            4,
            key === "manual" ? "skip" : "",
            key === "manual"
              ? '<div class="t">방문 없음</div>'
              : arrive(key, v),
          ) +
          leadCell(l),
      );
    };
    const has = (key) => visits[key] || leads[key];

    // ── 인스타·페이스북: 광고가 없는 계정의 리틀리, 리틀리를 거치지 않은 유입
    const ig = [];
    for (const [key, name] of [
      ["instagram_official", "인스타 공식 계정"],
      ["instagram_mkt", "인스타 마케팅 계정"],
    ]) {
      if (used.has(key)) continue;
      ig.push(
        line(
          "ig",
          ORG,
          key,
          name,
          "프로필 리틀리 링크",
          "프로필 → 리틀리",
          "리틀리 전용 링크로 셉니다",
        ),
      );
    }
    for (const key of Object.keys(SECTION_OF))
      if (has(key) && !used.has(key))
        ig.push(line("ig", ORG, key, label(key), "", VIA[key][0], VIA[key][1]));
    section("인스타그램·페이스북", ig);

    // ── 네이버: GFA 광고, 검색·플레이스·블로그를 들어온 곳으로 나눈다
    const naver = [
      line(
        "naver",
        AD,
        "naver_gfa",
        "네이버 GFA",
        "성과형 디스플레이 광고",
        "",
        "광고를 누르면 홈페이지가 바로 열립니다",
        '<div class="s">네이버 광고 메뉴에서 확인</div>',
      ),
      line(
        "naver",
        ORG,
        "naver_search",
        "네이버 검색",
        "검색 결과·네이버 첫 화면",
        "네이버 검색 결과",
        "유입통계에서는 Naver 하나로 합쳐 보입니다",
      ),
      line(
        "naver",
        ORG,
        "naver_place",
        "네이버 플레이스",
        "강남점·판교점 플레이스",
        "플레이스(지도) → 홈페이지 링크",
        "지점 정보가 넘어오지 않아 강남·판교를 나누지 못합니다",
      ),
      line(
        "naver",
        ORG,
        "naver_blog",
        "네이버 블로그",
        "바이럴 링크를 쓰지 않은 블로그 글",
        "블로그 글 → 홈페이지 링크",
        "유입통계에서는 Naver 하나로 합쳐 보입니다",
      ),
    ];
    section("네이버", naver);

    // ── 바이럴: 블로그·클립·인스타는 0이어도 늘 보이고, 스레드·페이지는 기록이 있을 때 보인다
    const viral = [];
    for (const [key, via] of [
      ["viral_blog", "바이럴 블로그 글 → 링크"],
      ["viral_clip", "바이럴 클립 영상 → 링크"],
      ["viral_insta", "바이럴 인스타 게시물 → 링크"],
      ["viral_threads", "바이럴 스레드 글 → 링크"],
      ["viral_page", "바이럴 페이지 → 링크"],
    ]) {
      if (key === "viral_threads" || key === "viral_page")
        if (!has(key)) continue;
      viral.push(line("viral", VIRAL, key, label(key), "", via, ""));
    }
    section("바이럴", viral);

    // ── 그 밖: 남은 출처를 하나도 묶지 않고 방문자 많은 순으로 한 줄씩
    const rest = [...new Set([...Object.keys(visits), ...Object.keys(leads)])]
      .filter((k) => !used.has(k) && (visits[k] || leads[k]))
      .sort(
        (a, b) =>
          (visits[b] || 0) - (visits[a] || 0) ||
          (leads[b] || 0) - (leads[a] || 0),
      );
    section(
      "검색·직접·그 밖",
      rest.map((key) =>
        line(
          "etc",
          "",
          key,
          label(key),
          "",
          (VIA[key] || ["다른 사이트 링크"])[0],
          (VIA[key] || [])[1] || "",
        ),
      ),
    );

    $("fnFlow").innerHTML =
      out.join("") || '<p class="fn-empty">이 기간에는 기록이 없습니다.</p>';

    // 요약 네 칸
    const sum = (obj) =>
      Object.values(obj || {}).reduce((a, b) => a + Number(b || 0), 0);
    const totalLeads = sum(data.leads);
    const formLeads = Object.entries(data.leads || {})
      .filter(([k]) => k.startsWith("form:") || k === "meta_form")
      .reduce((a, [, n]) => a + n, 0);
    const manual = (data.leads || {}).manual || 0;
    $("fnSum").innerHTML = [
      [
        "Meta 광고 노출",
        fmt(camps.reduce((a, c) => a + c.impressions, 0)),
        `켜진 캠페인 ${camps.length}개 합계`,
      ],
      [
        "Meta 링크 클릭",
        fmt(camps.reduce((a, c) => a + c.linkClicks, 0)),
        "프로필 이동 포함",
      ],
      [
        "홈페이지 방문자",
        `${fmt(sum(data.visits))}명`,
        "유입통계 「유입 경로」 합계와 같은 기준",
      ],
      [
        "접수",
        `${fmt(totalLeads)}건`,
        `홈페이지 폼 ${fmt(totalLeads - formLeads - manual)} · 잠재고객 폼 ${fmt(formLeads)} · 수기 ${fmt(manual)}`,
      ],
    ]
      .map(
        ([t, v, s]) =>
          `<div><span>${t}</span><b>${v}</b><span>${esc(s)}</span></div>`,
      )
      .join("");

    const r = data.range || {};
    const md = (d) =>
      d ? `${Number(d.slice(5, 7))}월 ${Number(d.slice(8, 10))}일` : "";
    $("fnRangeLabel").textContent =
      r.startDate === r.endDate
        ? md(r.startDate)
        : `${md(r.startDate)} ~ ${md(r.endDate)}`;
    const synced = data.metaSyncedAt
      ? new Date(data.metaSyncedAt).toLocaleString("ko-KR", {
          timeZone: "Asia/Seoul",
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
      : "기록 없음";
    $("fnNote").textContent =
      `② Meta 광고 통계는 매일 새벽 4시에 모읍니다(마지막 ${synced}). ④ 방문자는 홈페이지 자체 측정으로 센 사람 수이고, 한 사람은 처음 들어온 경로 한 곳에만 셉니다. ` +
      "Meta 링크 클릭과 방문자 수는 세는 방식이 달라 조금씩 차이가 납니다. ⑤ 접수도 그 사람이 처음 들어온 경로로 셉니다.";
  }

  async function load(range) {
    current = range;
    document.querySelectorAll("#fnRange .seg-btn").forEach((b) => {
      const on = b.dataset.range === range;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    try {
      await adminUtil.ensureAuth();
      const data = await adminUtil.apiCached(
        `/api/analytics/funnel-map?range=${encodeURIComponent(range)}`,
        { ttl: 60_000 },
      );
      if (current === range) render(data);
    } catch (e) {
      console.error("funnel load failed:", e);
      $("fnFlow").innerHTML =
        '<p class="fn-empty">불러오지 못했습니다. 잠시 뒤 다시 열어 주세요.</p>';
    }
  }

  document.getElementById("fnRange").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (btn && btn.dataset.range !== current) load(btn.dataset.range);
  });
  load(current);
})();
