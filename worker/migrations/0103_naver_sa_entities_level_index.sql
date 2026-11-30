-- 검색광고 이름표를 Level 로 읽는 조회(관리자 Naver 광고 요약)가 표 전체를 훑지 않게 한다 (2026-11-30)
CREATE INDEX IF NOT EXISTS idx_naver_sa_entities_level ON NaverSaEntities (Level);
