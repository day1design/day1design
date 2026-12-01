// 광고 썸네일 크게 보기 (Meta 광고·Naver 광고 공용)
// data-peek 에 큰 이미지 주소가 있는 요소에 마우스를 올리면 옆에 큰 이미지를 띄운다.
// 마우스가 없는 화면은 누르면 열리고, 다시 누르거나 바깥을 누르면 닫힌다.
// popover 로 최상위 층에 올려 표의 가로 스크롤 영역·상단바에 잘리지 않게 한다.
// 바깥 누르기를 직접 처리하려고 manual 로 둔다(auto 는 썸네일을 다시 누를 때 닫혔다 곧바로 다시 열린다).
(function () {
  "use strict";
  const GAP = 10;
  const EDGE = 8;
  let tip = null;
  let img = null;
  let owner = null;
  let pinned = false;

  function ensure() {
    if (tip) return;
    tip = document.createElement("div");
    tip.className = "thumb-peek";
    tip.setAttribute("popover", "manual");
    img = document.createElement("img");
    img.alt = "";
    img.decoding = "async";
    img.addEventListener("load", () => {
      tip.classList.remove("is-loading");
      place();
    });
    img.addEventListener("error", close);
    tip.append(img);
    document.body.append(tip);
  }

  const isOpen = () => !!tip && tip.matches(":popover-open");

  // 오른쪽에 자리가 없으면 왼쪽, 양쪽 다 없으면 화면 가운데. 세로는 썸네일 높이에 맞추되 화면 안으로
  function place() {
    if (!owner || !isOpen()) return;
    const a = owner.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    let x = a.right + GAP;
    if (x + w > vw - EDGE) x = a.left - GAP - w;
    if (x < EDGE)
      x = Math.min(Math.max(EDGE, a.left + a.width / 2 - w / 2), vw - w - EDGE);
    const y = Math.min(
      Math.max(EDGE, a.top + a.height / 2 - h / 2),
      vh - h - EDGE,
    );
    tip.style.left = `${Math.max(EDGE, x)}px`;
    tip.style.top = `${Math.max(EDGE, y)}px`;
  }

  function open(el, pin) {
    const src = el.dataset.peek;
    if (!src) return;
    ensure();
    if (owner && owner !== el) owner.setAttribute("aria-expanded", "false");
    owner = el;
    pinned = pin;
    el.setAttribute("aria-expanded", "true");
    if (img.getAttribute("src") !== src) {
      tip.classList.add("is-loading");
      img.src = src;
    }
    if (!isOpen()) tip.showPopover();
    place();
  }

  function close() {
    if (isOpen()) tip.hidePopover();
    owner?.setAttribute("aria-expanded", "false");
    owner = null;
    pinned = false;
  }

  const peekOf = (t) =>
    t instanceof Element ? t.closest("[data-peek]") : null;

  document.addEventListener("pointerover", (e) => {
    if (e.pointerType !== "mouse") return;
    const el = peekOf(e.target);
    if (el && el !== owner) open(el, false);
  });
  document.addEventListener("pointerout", (e) => {
    if (e.pointerType !== "mouse" || pinned || !owner) return;
    if (peekOf(e.target) === owner && !owner.contains(e.relatedTarget)) close();
  });
  // 마우스로 띄운 것을 누르면 고정하고, 고정된 것을 다시 누르면 닫는다. 그 밖의 곳(큰 이미지 포함)을 누르면 닫는다
  document.addEventListener("click", (e) => {
    const el = peekOf(e.target);
    if (el) {
      if (el === owner && pinned) close();
      else open(el, true);
    } else if (owner) close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && owner) close();
  });
  window.addEventListener("scroll", () => owner && close(), {
    capture: true,
    passive: true,
  });
  window.addEventListener("resize", () => owner && close());
})();
