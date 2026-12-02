-- 0107: 접수 목록 캐시 전용 버전 번호.
--
-- 관리자 「상담신청」 목록 색인(estimates:index)과 엑셀 재료는 CrmDataRevisions(day1design) 번호를
-- 캐시 키로 썼다. 그런데 그 번호는 Estimates 말고도 MetaAdsDaily 한 행 저장, GA4 스냅샷,
-- KPI 이력·배치가 모두 올린다. 그래서 접수가 그대로여도 광고 동기화가 돌 때마다 다음 목록 요청이
-- 접수 전체(최대 5,000행)를 다시 읽었다(2026-12-02 진단 보고서 P1).
--
-- 이 표는 도메인마다 따로 번호를 둔다. 'estimates' 는 Estimates 의 INSERT·UPDATE·DELETE 만 올린다.
-- CrmDataRevisions 는 모바일 /sync·KPI 가 계속 쓰므로 그대로 둔다.
CREATE TABLE IF NOT EXISTS DomainRevisions (
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, domain)
) WITHOUT ROWID;

INSERT OR IGNORE INTO DomainRevisions(tenant_id, domain, version, updated_at)
VALUES ('day1design', 'estimates', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- CrmTenantId 가 비어 있는 행도 Estimates 쓰기를 막지 않게 '' 로 바꿔 넣는다(WITHOUT ROWID 는 NULL 키를 거부한다).
CREATE TRIGGER IF NOT EXISTS trg_domain_rev_estimates_insert AFTER INSERT ON Estimates BEGIN
  INSERT INTO DomainRevisions(tenant_id, domain, version, updated_at)
  VALUES (COALESCE(NEW.CrmTenantId, ''), 'estimates', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT(tenant_id, domain) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_domain_rev_estimates_update AFTER UPDATE ON Estimates BEGIN
  INSERT INTO DomainRevisions(tenant_id, domain, version, updated_at)
  VALUES (COALESCE(NEW.CrmTenantId, ''), 'estimates', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT(tenant_id, domain) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at;
  INSERT INTO DomainRevisions(tenant_id, domain, version, updated_at)
  SELECT COALESCE(OLD.CrmTenantId, ''), 'estimates', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE COALESCE(OLD.CrmTenantId, '') <> COALESCE(NEW.CrmTenantId, '')
  ON CONFLICT(tenant_id, domain) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_domain_rev_estimates_delete AFTER DELETE ON Estimates BEGIN
  INSERT INTO DomainRevisions(tenant_id, domain, version, updated_at)
  VALUES (COALESCE(OLD.CrmTenantId, ''), 'estimates', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT(tenant_id, domain) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at;
END;
