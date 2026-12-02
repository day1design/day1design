-- 0106: 같은 칼럼을 두 번 들고 있는 인덱스를 지우고, 풀스캔이 남은 조회에 맞는 인덱스를 더한다.
--
-- D1 은 행을 쓸 때 인덱스마다 쓰기 1행을 더 센다. 중복 인덱스는 조회를 빠르게 하지 않으면서
-- 접수·광고 통계 저장의 쓰기 비용만 늘린다(2026-12-02 진단 보고서 P1).
--
-- 🔴 코드가 INDEXED BY 로 이름을 지목하는 인덱스는 지우면 그 조회가 "no such index" 로 멈춘다.
--   유지: idx_admin_kpi_estimate_intake·idx_admin_kpi_estimate_meeting·idx_admin_kpi_contract_first·
--         idx_admin_kpi_history_tenant_day(admin-kpi-refresh.js),
--         idx_meta_ads_ad_tenant_date_adid·idx_meta_ads_ad_tenant_adid_date(crm-meta-ad-cards.js),
--         idx_meta_ads_daily_tenant_date(admin-kpi.js).
--   그래서 MetaAdsAd 는 진단서와 반대쪽 쌍둥이(idx_meta_ads_ad_crm_tenant_date)를 지우고,
--   MetaAdsDaily 의 idx_meta_ads_daily_tenant_date 는 남긴다.

-- Estimates
DROP INDEX IF EXISTS idx_crm_estimates_new_customer;     -- = idx_admin_kpi_estimate_intake(CrmTenantId,SubmittedAt,id)
DROP INDEX IF EXISTS idx_estimates_admin_recent;         -- 같은 칼럼의 역순. SQLite 는 intake 를 거꾸로 읽는다
DROP INDEX IF EXISTS idx_estimates_crm_consult_cursor;   -- = idx_admin_kpi_estimate_meeting(CrmTenantId,ConsultAt,id)
DROP INDEX IF EXISTS idx_estimates_crm_tenant_date;      -- intake 의 앞부분
DROP INDEX IF EXISTS idx_estimates_status;               -- idx_estimates_status_submitted(Status,SubmittedAt) 의 앞부분

-- MetaAdsAd
DROP INDEX IF EXISTS idx_meta_ads_ad_crm_tenant_date;    -- = idx_meta_ads_ad_tenant_date_adid(CrmTenantId,Date,AdId)
DROP INDEX IF EXISTS idx_meta_ads_ad_date_adid;          -- = UNIQUE idx_meta_ads_ad_dedupe(Date,AdId)
DROP INDEX IF EXISTS idx_meta_ads_ad_date;               -- dedupe 의 앞부분

-- EstimateContractHistory
DROP INDEX IF EXISTS idx_contract_history_tenant_date;   -- = idx_admin_kpi_contract_first(estimate_id,stage,saved_at,id)

-- MetaAdsDaily
DROP INDEX IF EXISTS idx_meta_ads_daily_date;            -- UNIQUE idx_meta_ads_daily_dedupe(Date,Level,EntityId) 의 앞부분

-- MetaAdsBreakdown
DROP INDEX IF EXISTS idx_meta_breakdown_date_dim;        -- UNIQUE idx_meta_breakdown_dedupe(Date,Dimension,...) 의 앞부분

-- CrmNotificationTemplates
DROP INDEX IF EXISTS idx_crm_notification_templates_tenant; -- idx_crm_templates_enabled(tenant_id,kind,state,enabled) 의 앞부분

-- CrmGa4AnalyticsSnapshots
DROP INDEX IF EXISTS idx_crm_ga4_snapshot_lookup;        -- 같은 다섯 칼럼에 UNIQUE idx_crm_ga4_snapshot_binding 이 있어 한 행뿐이다

-- AdminKpiJobs
DROP INDEX IF EXISTS idx_admin_kpi_jobs_id;              -- id 가 PRIMARY KEY 다. 이 인덱스로 고르는 조회가 없다

-- 풀스캔·정렬용 임시 트리가 남은 조회
-- 이탈 팝업 통계: 'shown' 이벤트만 기간으로 읽는다(지금은 기간 안의 모든 이벤트를 읽고 거른다)
CREATE INDEX IF NOT EXISTS idx_exitguard_event_bot_day_session
  ON ExitGuardEvents(EventType, IsBot, DayKey, SessionId, CreatedAt);
-- 마케팅 링크 전환수: Estimates 전체를 훑지 않고 링크 이름으로만 센다(조회에 Referral <> '' 를 함께 건다)
CREATE INDEX IF NOT EXISTS idx_estimates_referral ON Estimates(Referral) WHERE Referral <> '';
-- 매분 상담 알림 대기열: tenant·상태·예정 시각 순서 그대로 읽어 정렬용 임시 트리를 없앤다
CREATE INDEX IF NOT EXISTS idx_admin_meeting_outbox_tenant_due
  ON AdminMeetingOutbox(tenant_id, status, due_at, id);
