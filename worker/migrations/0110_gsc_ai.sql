-- 0100: 구글 서치콘솔 생성형 AI 보고서(AI 개요·AI 모드) 수치 보관 (2026-12-04)
--
-- 서치콘솔 API 는 AI 노출·클릭을 주지 않는다(2026-12-04 discovery 확인). 데이원 맥미니1 수집기가
-- 서치콘솔 화면 표를 읽어 POST /api/gsc-ai/ingest 로 보내고, 워커는 같은 기간의 구글 웹검색 전체를
-- 서치콘솔 API 로 받아 함께 저장한다. 관리자 요약은 GET /api/analytics/gsc-ai.
--
-- 모든 쓰기는 기본키 기준 UPSERT/교체라 수집기가 같은 기간을 여러 번 보내도 행이 늘지 않는다.

-- 일별 클릭·노출. Surface 'ai' = AI 개요·AI 모드 합계(수집기), 'web' = 구글 웹검색 전체(서치콘솔 API)
CREATE TABLE IF NOT EXISTS GscDaily (
  Day         TEXT NOT NULL,
  Surface     TEXT NOT NULL,
  Clicks      INTEGER NOT NULL DEFAULT 0,
  Impressions INTEGER NOT NULL DEFAULT 0,
  UpdatedAt   TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (Day, Surface)
);

-- 요약이 마지막 집계일(MAX(Day) WHERE Surface='ai')을 매번 읽는다
CREATE INDEX IF NOT EXISTS idx_gsc_daily_surface_day
  ON GscDaily(Surface, Day);

-- 기간 스냅샷 표. Kind 'rolling' = 최근 3개월(매일 통째 교체), 'monthly' = 지난달 고정 보관.
-- Dim 'page'·'country'·'device' = AI 보고서 표, 'web_page' = 같은 기간 구글 웹검색 페이지별
CREATE TABLE IF NOT EXISTS GscAiBreakdown (
  Kind        TEXT NOT NULL,
  PeriodStart TEXT NOT NULL,
  PeriodEnd   TEXT NOT NULL DEFAULT '',
  Dim         TEXT NOT NULL,
  KeyName     TEXT NOT NULL,
  Clicks      INTEGER NOT NULL DEFAULT 0,
  Impressions INTEGER NOT NULL DEFAULT 0,
  UpdatedAt   TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (Kind, PeriodStart, Dim, KeyName)
);

CREATE INDEX IF NOT EXISTS idx_gsc_ai_breakdown_kind_dim
  ON GscAiBreakdown(Kind, Dim, PeriodEnd);

-- 수신 기록. 관리자 패널의 수집 상태(마지막 수집·멈춘 일수·실패 이유)가 여기서 나온다
CREATE TABLE IF NOT EXISTS GscAiIngestLog (
  Id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ReceivedAt  TEXT NOT NULL DEFAULT '',
  CollectedAt TEXT NOT NULL DEFAULT '',
  Kind        TEXT NOT NULL DEFAULT '',
  PeriodStart TEXT NOT NULL DEFAULT '',
  PeriodEnd   TEXT NOT NULL DEFAULT '',
  Status      TEXT NOT NULL DEFAULT '',
  Reason      TEXT NOT NULL DEFAULT '',
  Rows        INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_gsc_ai_ingest_log_status
  ON GscAiIngestLog(Status, Id);
