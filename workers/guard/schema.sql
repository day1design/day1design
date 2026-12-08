-- day1design-guard D1(day1design-guard) 스키마. 새 D1 에 한 번 실행한다(다시 실행해도 안전).
-- 차단 목록. 주소 행은 net 에 그 주소의 대역 표기(구할 수 없으면 ''), 대역 행(ip 가 CIDR)은 net 이 NULL.
CREATE TABLE IF NOT EXISTS guard_blocks (
  ip          TEXT PRIMARY KEY,
  reason      TEXT NOT NULL,                 -- trap(미끼 경로) | canary(미끼 값 사용) | trapurl(함정 주소) | range(대역)
  site        TEXT NOT NULL DEFAULT '',      -- day1design | manual
  path        TEXT NOT NULL DEFAULT '',
  ua          TEXT NOT NULL DEFAULT '',
  hits        INTEGER NOT NULL DEFAULT 1,
  first_at    TEXT NOT NULL,
  last_at     TEXT NOT NULL,
  expires_at  TEXT NOT NULL,                 -- ISO. 지금보다 이전이면 해제된 것
  block_count INTEGER NOT NULL DEFAULT 1,
  net         TEXT
);
-- 활성 목록(WHERE expires_at > ? ORDER BY expires_at DESC, ip DESC LIMIT) · 기한 지난 행 정리. ip 까지 넣어 영구 차단 행끼리도 순서가 고정된다
CREATE INDEX IF NOT EXISTS idx_guard_blocks_expires ON guard_blocks(expires_at, ip);
-- 대역 집계(WHERE net = ? AND last_at > ?)
CREATE INDEX IF NOT EXISTS idx_guard_blocks_net ON guard_blocks(net, last_at);
-- 6시간 요약(WHERE reason = 'trap' AND first_at > ? AND first_at <= ? ORDER BY first_at DESC LIMIT)
CREATE INDEX IF NOT EXISTS idx_guard_blocks_reason_first ON guard_blocks(reason, first_at);

-- 상태: vercel:<프로젝트>(규칙 id · 목록 해시), n:<키>(횟수), once:<키>(한 번만 알림 표지), digest:last(마지막 요약 시각)
CREATE TABLE IF NOT EXISTS guard_state (
  k          TEXT PRIMARY KEY,
  v          TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
