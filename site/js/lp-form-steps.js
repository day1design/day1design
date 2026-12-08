/**
 * 랜딩(/lp/*) 신청서 단계 기록 — 방문자가 어느 칸에서 멈추는지 본다 (2026-11-22).
 *
 * 이름·전화번호 같은 입력값은 보내지 않는다. 칸 이름과 채움 여부만 pixel_events 에 FormProgress 로 남긴다.
 *   last  마지막으로 손댄 칸 (view = 신청서가 화면에 들어옴, submit = 신청 버튼)
 *   done  채운 칸
 *   sheet 선택 창 (? 열림 · + 고름 · - 고르지 않고 닫음)
 *   sec   페이지를 연 뒤 지난 초
 * 앱 안 브라우저는 X 로 닫히는 순간을 알려 주지 않으므로 상태가 바뀔 때마다 지금까지의 진행을 보낸다.
 * 한 방문의 마지막 줄이 멈춘 지점이다. 신청 코드와 분리된 파일이라 여기서 오류가 나도 접수에는 영향이 없다.
 */
(function () {
  "use strict";

  const form = document.getElementById("form");
  if (!form || typeof window.day1PixelBeacon !== "function") return;

  const MAX_SENDS = 25; // 한 페이지에서 보내는 상한
  const FORM_NAME = "lp_" + (location.pathname.split("/")[2] || "");
  const el = (id) => document.getElementById(id);
  const picked = (group) =>
    !!form.querySelector(`.opts[data-group="${group}"] .opt.on`);
  const DONE = {
    name: () => el("fName").value.trim().length >= 2,
    phone: () =>
      /^(0|82)1[016789]\d{7,8}$/.test(el("fPhone").value.replace(/\D/g, "")),
    size: () => picked("size"),
    budget: () => picked("budget"),
    schedule: () => picked("schedule"),
    branch: () => picked("branch"),
    detail: () => !!el("fDetail").value.trim(),
    privacy: () => el("fPrivacy").checked,
  };
  const REQUIRED = Object.keys(DONE).filter((k) => k !== "detail");
  const fieldOf = (t) => t.closest(".fld")?.dataset.f || "";
  const track = (name, extra) =>
    window.day1Track?.(name, { form_name: FORM_NAME, ...extra });

  const born = Date.now();
  const sheets = {};
  let started = false;
  let sent = 0;
  let lastLine = "";

  function send(step) {
    const done = Object.keys(DONE).filter((k) => DONE[k]());
    const sheet = Object.entries(sheets).map(([k, v]) => k + v);
    const line = `last=${step}|done=${done}|sheet=${sheet}`;
    if (!step || line === lastLine || sent >= MAX_SENDS) return;
    lastLine = line;
    sent += 1;
    window.day1PixelBeacon("FormProgress", "form_progress", "", {
      event_detail: `${line}|sec=${Math.round((Date.now() - born) / 1000)}`,
    });
  }
  function start() {
    if (started) return;
    started = true;
    track("form_start");
  }

  new IntersectionObserver(
    (entries, io) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      send("view");
    },
    { rootMargin: "0px 0px -30% 0px" },
  ).observe(form);

  form.addEventListener("focusin", (e) => {
    if (e.target.matches("input, textarea")) send(fieldOf(e.target));
  });
  ["input", "change"].forEach((type) =>
    form.addEventListener(type, (e) => {
      const key = fieldOf(e.target);
      if (!key) return;
      start();
      send(key);
    }),
  );
  form.addEventListener("click", (e) => {
    const key = fieldOf(e.target);
    if (!key) return;
    if (e.target.closest(".pick")) {
      start();
      sheets[key] = "?";
      send(key);
    } else if (e.target.closest(".opt")) {
      // 답을 펼쳐 둔 버튼(2026-11-24~)은 고르는 것부터 시작할 수 있다
      start();
      // 고른 표시(.on)를 붙이는 랜딩 코드가 먼저 끝나도록 한 박자 뒤에 읽는다
      setTimeout(() => {
        sheets[key] = "+";
        send(key);
      });
    } else if (
      sheets[key] === "?" &&
      (e.target.closest("[data-close]") || e.target.classList.contains("modal"))
    ) {
      sheets[key] = "-";
      send(key);
    }
  });
  form.addEventListener("submit", () => {
    const missing = REQUIRED.filter((k) => !DONE[k]());
    track("form_submit_attempt");
    if (missing.length)
      track("form_validation_error", {
        error_reason: missing.join(","),
        error_count: missing.length,
      });
    send("submit");
  });

  // 접수 완료 화면이 열리면 성공으로 남긴다
  const complete = el("cpLive");
  if (complete) {
    new MutationObserver((_, mo) => {
      if (complete.hidden) return;
      mo.disconnect();
      track("form_submit_success");
    }).observe(complete, { attributes: true, attributeFilter: ["hidden"] });
  }
})();
