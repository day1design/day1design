-- 관리자 「유입·통계 → 바이럴 유입」 카드(2026-12-04)가 바이럴 진입 행만 찾는 부분 색인.
-- 신규 블로그·인스타·클립 링크(utm_source viral-blog·viral-insta·viral-clip)로 들어온 페이지뷰만 색인에 들어가
-- 쓰기 비용은 그 행에만 든다. 조건 문구는 routes/analytics-viral.js 의 VIRAL_UTM_SQL 과 글자까지 같아야 한다.
CREATE INDEX IF NOT EXISTS idx_analytics_pageviews_viral
  ON AnalyticsPageViews(CreatedAt, id)
  WHERE UtmSource IN ('viral-blog', 'viral-insta', 'viral-clip');
