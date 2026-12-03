-- 신규 네이버 클립 @day1design_1st 프로필 링크용 짧은 주소 /r/vr-cl-mag (2026-12-04).
-- /r/vr-ig-mag 와 같은 형식: 매거진 랜딩, utm_source viral-clip(출처 키 viral_clip, 라벨 바이럴 클립).
-- 관리자 화면은 utm 을 직접 지정할 수 없어 D1 에 바로 넣는다. 이미 있으면 건드리지 않는다.
INSERT OR IGNORE INTO MarketingSlugs
  (Slug, SourceLabel, TargetUrl, UtmSource, UtmMedium, UtmCampaign, Active, Clicks, LastClickAt, CreatedAt, UpdatedAt, CreatedBy, DeletedAt)
VALUES
  ('vr-cl-mag', '바이럴 클립 - 매거진', 'https://day1design.co.kr/lp/mag', 'viral-clip', 'social', 'gn-mag', 1, 0, '', '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z', 'admin', '');
