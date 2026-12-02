-- 클릭·스크롤 좌표 전용 표 (2026-12-02, 사용자 지시 "그럼 이걸 저장하게 하는건 좀더 효율적으로 교체할 수 있지 않나" → "니 추천대로 하고 ㄱㄱ")
--
-- 클릭·스크롤은 하루 기록의 86%인데, 읽는 곳은 관리자 히트맵 그림뿐이다(견적 출처·고객 방문 이력·유입 분석은 page_view 만 읽는다).
-- 그런데 색인 9개짜리 HeatmapEvents 와 복사본 AnalyticsEvents 에 함께 들어가 기록 1건이 14행 쓰기였다(11-28 하루 D1 쓰기의 60%).
-- 이 표는 기본 키가 곧 히트맵 조회 순서(페이지·기기·종류·시각)인 WITHOUT ROWID 표라, 따로 색인이 없고 기록 1건이 1행 쓰기다.
-- 봇 기록도 지금처럼 IsBot=1 로 남긴다(비파괴 표시). SessionId 는 스크롤 막대를 방문자별 최대 깊이로 셀 때와,
-- 집계가 실패했을 때 scripts/apply-analytics-rollups.ps1 이 세션-일 집계를 다시 만들 때 쓴다.
-- 이 표가 생기기 전의 클릭·스크롤은 HeatmapEvents 에 그대로 있고, 히트맵 화면은 두 표를 함께 읽는다(옮기지 않는다).
CREATE TABLE IF NOT EXISTS HeatmapPoints (
  Page           TEXT NOT NULL,
  Device         TEXT NOT NULL,
  EventType      TEXT NOT NULL,
  CreatedAt      TEXT NOT NULL,
  Id             TEXT NOT NULL,
  IsBot          INTEGER NOT NULL DEFAULT 0,
  XPct           REAL,
  YPct           REAL,
  ScrollDepthPct REAL,
  PageW          INTEGER NOT NULL DEFAULT 0,
  PageH          INTEGER NOT NULL DEFAULT 0,
  SessionId      TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (Page, Device, EventType, CreatedAt, Id)
) WITHOUT ROWID;
