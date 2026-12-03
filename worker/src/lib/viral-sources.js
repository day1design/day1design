// 신규 브랜드 바이럴 채널(블로그 day1design_project1 · 인스타 @day1design_1st · 클립 @day1design_1st) 판정.
// 관리자 「유입·통계 → 바이럴 유입」 카드, 유입 집계 요약표(AnalyticsPageViews), 접수 첫 유입이 같이 쓴다.
// 출처 키 자체(viral-blog → viral_blog …)는 analytics.js EXACT_TRAFFIC_SOURCES · estimates.js EXACT_UTM_SOURCES 에 있다.

// 카드에 나오는 순서. utm 은 링크에 심는 utm_source 값이고, 이 값이 AnalyticsPageViews.UtmSource 에 그대로 쌓인다.
export const VIRAL_CARD_CHANNELS = Object.freeze([
  {
    ch: "blog",
    key: "viral_blog",
    utm: "viral-blog",
    name: "신규 블로그",
    link: "블로그 글 아래 상담 이미지 · 블로그 프로필 (/r/vr-bl-mag) · 블로그 글에서 누른 링크",
  },
  {
    ch: "insta",
    key: "viral_insta",
    utm: "viral-insta",
    name: "신규 인스타",
    link: "인스타그램 프로필 링크 (/r/vr-ig-mag)",
  },
  {
    ch: "clip",
    key: "viral_clip",
    utm: "viral-clip",
    name: "신규 클립",
    link: "클립 프로필 링크 (/r/vr-cl-mag)",
  },
]);

// 바이럴 링크가 처음 나간 날(2026-11-21). 「전체」 기간은 이날부터 센다 — 그 앞은 바이럴 기록이 있을 수 없어
// 색인을 끝까지 훑을 이유가 없다.
export const VIRAL_SINCE_DAY = "2026-11-21";

// 신규 블로그의 네이버 블로그 아이디. 글 안 링크에는 UTM 이 없어도 리퍼러 경로에 이 아이디가 남는다
// (실측 RefPath: "/PostView.naver?blogId=<id>&logNo=…", "/<id>/<logNo>").
const PROJECT_BLOG_ID = "day1design_project1";
const BLOG_HOST_RE = /^(?:m\.)?blog\.naver\.com$/i;
const PROJECT_BLOG_PATH_RE = new RegExp(
  `(?:^/|[?&]blogId=)${PROJECT_BLOG_ID}(?:[/?&#]|$)`,
  "i",
);

export function isProjectBlogReferral(host, refPath) {
  return (
    BLOG_HOST_RE.test(String(host || "").trim()) &&
    PROJECT_BLOG_PATH_RE.test(String(refPath || ""))
  );
}

// UTM 없이 신규 블로그 글에서 넘어온 방문에 utm_source 를 채워 준다. 리퍼러가 아니면 빈값.
// 원본 기록(HeatmapEvents)은 그대로 두고, 집계 행과 접수 첫 유입 판정에만 쓴다.
export function viralUtmFromReferrer(host, refPath) {
  return isProjectBlogReferral(host, refPath) ? "viral-blog" : "";
}
