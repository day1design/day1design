-- 네이버 GFA(성과형 디스플레이) 일별 통계 영속화 (2026-11-30)
-- 원천: 데이원 맥1 수집기(~/day1-naver/gfa-collect.mjs, 데이원 에이전트 운영)
--       GFA API 는 네이버 공식 파트너사 전용이라, 로그인된 전용 프로필로 광고 화면이 쓰는 데이터를 읽는다.
-- 입력: POST /api/naver-gfa/ingest (시크릿 헤더) — 매 회차 최근 35일을 다시 보내고, 값이 바뀐 행만 쓴다.
-- 어드민·리포트는 이 테이블만 읽는다.

-- 캠페인·광고그룹·소재 이름표 (매 회차 갱신)
CREATE TABLE IF NOT EXISTS NaverGfaEntities (
  Level       TEXT NOT NULL,               -- 'campaign' | 'adset' | 'creative'
  EntityId    TEXT NOT NULL,               -- campaignNo / adSetNo / realCreativeNo
  CampaignId  TEXT NOT NULL DEFAULT '',
  AdSetId     TEXT NOT NULL DEFAULT '',    -- 캠페인이면 빈 값
  Name        TEXT NOT NULL DEFAULT '',
  Status      TEXT NOT NULL DEFAULT '',    -- 캠페인·광고그룹 운영 상태 / 소재 검수 상태(ACCEPT 등)
  Objective   TEXT NOT NULL DEFAULT '',    -- CONVERSION 등
  DailyBudget REAL NOT NULL DEFAULT 0,
  Detail      TEXT NOT NULL DEFAULT '{}',  -- JSON: 켜짐 여부·입찰·게재 위치·소재 유형
  UpdatedAt   TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (Level, EntityId)
);

-- 일별 성과 (실적이 있는 날만 행이 생긴다. 행이 없으면 0)
CREATE TABLE IF NOT EXISTS NaverGfaDaily (
  Date        TEXT NOT NULL,               -- YYYY-MM-DD (KST)
  Level       TEXT NOT NULL,
  EntityId    TEXT NOT NULL,
  CampaignId  TEXT NOT NULL DEFAULT '',
  AdSetId     TEXT NOT NULL DEFAULT '',
  Impressions INTEGER NOT NULL DEFAULT 0,  -- impCount
  Clicks      INTEGER NOT NULL DEFAULT 0,  -- clickCount
  Cost        REAL NOT NULL DEFAULT 0,     -- sales(화면의 총비용, 원)
  Results     REAL NOT NULL DEFAULT 0,     -- 전환 결과 수(전환 추적 설치 전에는 0)
  ConvRaw     TEXT NOT NULL DEFAULT '{}',  -- 전환 관련 원문(conversion·result*) — 필드가 늘어도 버리지 않는다
  FetchedAt   TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (Date, Level, EntityId)
);

CREATE INDEX IF NOT EXISTS idx_naver_gfa_daily_level_date ON NaverGfaDaily (Level, Date);
CREATE INDEX IF NOT EXISTS idx_naver_gfa_daily_campaign_date ON NaverGfaDaily (CampaignId, Date);

-- 수집 상태 (마지막 성공·실패·끊김 알림 시각)
CREATE TABLE IF NOT EXISTS NaverGfaSyncState (
  Key       TEXT PRIMARY KEY,
  Value     TEXT NOT NULL DEFAULT '',
  UpdatedAt TEXT NOT NULL DEFAULT ''
);
