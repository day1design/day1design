-- 0111: 서치콘솔 생성형 AI 표를 날짜별로 보관 (2026-12-04)
--
-- 0110 은 수집기가 매일 최근 3개월 합계 표를 보내고 워커가 GscAiBreakdown 'rolling' 스냅샷을 통째로
-- 바꿨다. 이제 수집기는 GET /api/gsc-ai/state 의 lastDay 이후 날짜와 서치콘솔이 나중에 고치는
-- 최근 7일만 kind 'daily' 로 보내고, 워커는 날짜별 행 가운데 값이 바뀐 것만 쓴다.
-- 관리자 요약은 선택 기간의 날짜별 행을 합쳐 표를 만든다.
--
-- GscAiBreakdown 은 더 쓰지 않지만 지우지 않는다(DROP 은 사용자 승인 사항).

-- Dim 'page'·'country'·'device' = AI 보고서 표, 'web_page' = 같은 날 구글 웹검색 페이지별(서치콘솔 API)
CREATE TABLE IF NOT EXISTS GscAiDayBreakdown (
  Day         TEXT NOT NULL,
  Dim         TEXT NOT NULL,
  KeyName     TEXT NOT NULL,
  Clicks      INTEGER NOT NULL DEFAULT 0,
  Impressions INTEGER NOT NULL DEFAULT 0,
  UpdatedAt   TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (Day, Dim, KeyName)
);

-- 요약은 Dim 하나와 기간(Day BETWEEN)으로 합친다. 수신 때 그날 그 표의 빠진 key 삭제는 기본키를 탄다
CREATE INDEX IF NOT EXISTS idx_gsc_ai_day_breakdown_dim_day
  ON GscAiDayBreakdown(Dim, Day);
