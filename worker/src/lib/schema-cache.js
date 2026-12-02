// D1 표 구조 조회(PRAGMA) 메모.
//
// CRM 분석·유입 요약·광고 카드는 원본 표에 필요한 칸과 (tenant, 날짜) 인덱스가 있는지 확인한 뒤에 읽는다.
// 예전에는 요청마다 PRAGMA table_info·index_list·인덱스 수만큼 index_info 를 다시 보내 한 요청이
// D1 에 30번 넘게 왕복했다(2026-12-02 진단). 표 구조는 마이그레이션 때만 바뀌므로 같은 DB 연결에서는
// 10분 동안 결과를 기억한다. DB 객체마다 따로 기억하므로(WeakMap) 시험마다 만든 DB 는 서로 섞이지 않는다.
// 실패는 기억하지 않는다. 마이그레이션 직후에도 늦어도 10분 안에 새 구조를 본다.
const TTL_MS = 10 * 60 * 1000;
const memo = new WeakMap();

function remember(db, key, load) {
  if (!db || typeof db !== "object") return load();
  let entries = memo.get(db);
  if (!entries) {
    entries = new Map();
    memo.set(db, entries);
  }
  const hit = entries.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = load().catch((error) => {
    entries.delete(key);
    throw error;
  });
  entries.set(key, { value, until: Date.now() + TTL_MS });
  return value;
}

// 예전 모듈들의 safeIdentifier 와 같은 인용(큰따옴표, 안의 " 는 두 번)
const quoted = (name) => `"${String(name).replaceAll('"', '""')}"`;

// D1 은 { results } 를, 일부 실행 환경은 배열을 바로 돌려준다(예전 rowsOf 와 같게 둘 다 받는다)
const rows = (result) =>
  Array.isArray(result) ? result : Array.isArray(result?.results) ? result.results : [];

/** 표의 칸 이름 집합. 표가 없으면 빈 집합. */
export function cachedTableColumns(db, table) {
  return remember(db, `columns:${table}`, async () => {
    const result = await db.prepare(`PRAGMA table_info(${quoted(table)})`).all();
    return new Set(rows(result).map((row) => String(row.name || "")));
  });
}

/** 표의 인덱스마다 칸 이름 배열(앞에서부터). */
export function cachedIndexColumns(db, table) {
  return remember(db, `indexes:${table}`, async () => {
    const list = await db.prepare(`PRAGMA index_list(${quoted(table)})`).all();
    const out = [];
    for (const index of rows(list)) {
      const name = String(index.name || "");
      if (!name) continue;
      const info = await db.prepare(`PRAGMA index_info(${quoted(name)})`).all();
      out.push(rows(info).map((row) => String(row.name || "")));
    }
    return out;
  });
}

/** (first, second) 로 시작하는 인덱스가 있는가. */
export async function cachedHasLeadingIndex(db, table, first, second) {
  const indexes = await cachedIndexColumns(db, table);
  return indexes.some((names) => names[0] === first && names[1] === second);
}
