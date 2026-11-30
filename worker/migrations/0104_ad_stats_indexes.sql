-- 광고 통계 조회가 표 전체를 훑지 않게 한다 (2026-11-30, 사용자 지시 "D1 저장 페이지네이션 인덱스 캐시 구조로 무제한 호출 발생하지 않게")
--
-- 1) Meta 분해 통계(지면·위치·기기·연령성별·지역·시간대·주별 잠재고객)는 Dimension 이 같고 Date 가 기간 안인 행만 읽는다.
--    기존 인덱스로는 Dimension 의 모든 날짜를 읽은 뒤 기간을 걸러서, 30일 개요 한 번에 약 1.8만 행을 읽었다(기간 행은 약 1.9천).
CREATE INDEX IF NOT EXISTS idx_meta_breakdown_dim_date ON MetaAdsBreakdown (Dimension, Date);

-- 2) 개요 캐시 키와 요약이 매 요청 "마지막 성공 동기화 시각"을, 매시간 cron 이 백필 구간 완료 여부를 묻는다.
--    둘 다 MetaSyncLog 를 처음부터 끝까지 훑고 정렬했다(행은 동기화마다 늘어난다).
CREATE INDEX IF NOT EXISTS idx_meta_sync_log_status_completed ON MetaSyncLog (Status, CompletedAt);
CREATE INDEX IF NOT EXISTS idx_meta_sync_log_type_status_created ON MetaSyncLog (SyncType, Status, CreatedAt);
