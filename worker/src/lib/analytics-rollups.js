const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const MAX_BOUND_PARAMETERS = 100;

function chunkRows(rows, columnsPerRow) {
  const size = Math.max(1, Math.floor(MAX_BOUND_PARAMETERS / columnsPerRow));
  const chunks = [];
  for (let index = 0; index < rows.length; index += size) {
    chunks.push(rows.slice(index, index + size));
  }
  return chunks;
}

export function kstKeysFromIso(iso) {
  const time = Date.parse(String(iso || ""));
  if (!Number.isFinite(time)) throw new Error("analytics_invalid_event_time");
  const shifted = new Date(time + KST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  const hour = String(shifted.getUTCHours()).padStart(2, "0");
  const dayKey = `${year}-${month}-${day}`;
  return { dayKey, hourKey: `${dayKey}T${hour}` };
}

export function kstRangeToUtc(startDate, endDate) {
  const startMs = Date.parse(`${startDate}T00:00:00+09:00`);
  const endMs = Date.parse(`${endDate}T00:00:00+09:00`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new Error("analytics_invalid_range");
  }
  return {
    startUtc: new Date(startMs).toISOString(),
    endExclusiveUtc: new Date(endMs + 24 * 60 * 60 * 1000).toISOString(),
  };
}

/// SQLite 가 문자열을 비교하는 순서(UTF-8 바이트 순서 = 코드 포인트 순서)로 더 큰 값을 고른다.
// 세션-일 집계의 기기·지역·유입 칸은 예전부터 "비어 있지 않은 값 중 가장 큰 값"이었다.
function maxText(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  const x = Array.from(left);
  const y = Array.from(right);
  const length = Math.min(x.length, y.length);
  for (let index = 0; index < length; index += 1) {
    const diff = x[index].codePointAt(0) - y[index].codePointAt(0);
    if (diff !== 0) return diff > 0 ? left : right;
  }
  return x.length >= y.length ? left : right;
}

const SESSION_DAY_TEXT_FIELDS = [
  ["Device", "device"],
  ["Country", "country"],
  ["Region", "region"],
  ["City", "city"],
  ["Referrer", "referrer"],
  ["UtmSource", "utmSource"],
  ["UtmMedium", "utmMedium"],
  ["UtmCampaign", "utmCampaign"],
];

export function buildAnalyticsRollupStatements(env, events) {
  if (!env?.DB || !Array.isArray(events)) return [];

  const validEvents = events
    .filter((event) => !event.isBot && event.sessionId)
    .map((event) => ({ ...event, ...kstKeysFromIso(event.createdAt) }));
  if (!validEvents.length) return [];

  const statements = [];

  // AnalyticsEvents(모든 기록의 복사본)에는 더 쓰지 않는다(2026-12-02). 세션-일 집계를 다시 만드는 데만
  // 쓰던 표라, 기록 1건마다 4행 쓰기(하루 약 9,300행)가 들었다. 집계를 요청 단위로 갱신하면서 필요가 없어졌다.
  const pageviews = validEvents.filter((event) => event.type === "page_view");
  if (pageviews.length) {
    for (const rows of chunkRows(pageviews, 14)) {
      const values = rows
        .map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .join(", ");
      const args = rows.flatMap((event) => [
        event.id,
        event.sessionId,
        event.createdAt,
        event.dayKey,
        event.hourKey,
        event.page,
        event.device,
        event.country,
        event.region,
        event.city,
        event.referrer,
        event.utmSource,
        event.utmMedium,
        event.utmCampaign,
      ]);
      statements.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO AnalyticsPageViews (
             id, SessionId, CreatedAt, DayKey, HourKey, Page, Device,
             Country, Region, City, Referrer, UtmSource, UtmMedium, UtmCampaign
           ) VALUES ${values}`,
        ).bind(...args),
      );
    }
  }

  // 세션-일 집계는 이 요청에 담긴 기록만으로 갱신한다(읽기 없음, 세션-일마다 1행 쓰기).
  // 예전에는 요청마다 그 세션의 하루치를 처음부터 다시 읽어, 읽는 양이 기록 수의 제곱으로 늘었다
  // (2026-12-01 자동 클릭 세션 하나가 2,170만 행).
  // - 처음·마지막 시각과 기기·지역·유입 칸은 MIN/MAX 로 합친다.
  // - 페이지뷰 수와 기록 수는 이 요청의 건수를 더한다. 기록 id 는 서버가 요청마다 새로 만들므로 같은 기록이
  //   두 번 더해지는 경로는 없다. 집계가 실패한 날은 scripts/apply-analytics-rollups.ps1 로 원본에서 다시 만든다.
  const sessionDays = new Map();
  for (const event of validEvents) {
    const key = `${event.dayKey}\u0000${event.sessionId}`;
    let day = sessionDays.get(key);
    if (!day) {
      day = {
        dayKey: event.dayKey,
        sessionId: event.sessionId,
        firstSeenAt: event.createdAt,
        lastSeenAt: event.createdAt,
        pageviews: 0,
        eventCount: 0,
        text: {},
      };
      sessionDays.set(key, day);
    }
    if (event.createdAt < day.firstSeenAt) day.firstSeenAt = event.createdAt;
    if (event.createdAt > day.lastSeenAt) day.lastSeenAt = event.createdAt;
    if (event.type === "page_view") day.pageviews += 1;
    day.eventCount += 1;
    for (const [column, field] of SESSION_DAY_TEXT_FIELDS) {
      day.text[column] = maxText(day.text[column], event[field]);
    }
  }
  for (const rows of chunkRows(Array.from(sessionDays.values()), 14)) {
    const values = rows
      .map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .join(", ");
    const args = rows.flatMap((day) => [
      day.dayKey,
      day.sessionId,
      day.firstSeenAt,
      day.lastSeenAt,
      day.pageviews,
      day.eventCount,
      ...SESSION_DAY_TEXT_FIELDS.map(([column]) => day.text[column]),
    ]);
    statements.push(
      env.DB.prepare(
        `INSERT INTO AnalyticsSessionDays (
           DayKey, SessionId, FirstSeenAt, LastSeenAt, Pageviews, EventCount,
           Device, Country, Region, City, Referrer, UtmSource, UtmMedium, UtmCampaign
         ) VALUES ${values}
         ON CONFLICT(DayKey, SessionId) DO UPDATE SET
           FirstSeenAt = MIN(AnalyticsSessionDays.FirstSeenAt, excluded.FirstSeenAt),
           LastSeenAt = MAX(AnalyticsSessionDays.LastSeenAt, excluded.LastSeenAt),
           Pageviews = AnalyticsSessionDays.Pageviews + excluded.Pageviews,
           EventCount = AnalyticsSessionDays.EventCount + excluded.EventCount,
           Device = MAX(AnalyticsSessionDays.Device, excluded.Device),
           Country = MAX(AnalyticsSessionDays.Country, excluded.Country),
           Region = MAX(AnalyticsSessionDays.Region, excluded.Region),
           City = MAX(AnalyticsSessionDays.City, excluded.City),
           Referrer = MAX(AnalyticsSessionDays.Referrer, excluded.Referrer),
           UtmSource = MAX(AnalyticsSessionDays.UtmSource, excluded.UtmSource),
           UtmMedium = MAX(AnalyticsSessionDays.UtmMedium, excluded.UtmMedium),
           UtmCampaign = MAX(AnalyticsSessionDays.UtmCampaign, excluded.UtmCampaign)`,
      ).bind(...args),
    );
  }

  // 방문자 집계(재방문 일수·총 페이지뷰)는 페이지뷰가 들어올 때만 바뀐다. 페이지뷰가 든 세션만 다시 계산한다.
  const affectedSessions = Array.from(
    new Set(pageviews.map((event) => event.sessionId)),
  );
  if (affectedSessions.length) {
    const affectedSessionValues = affectedSessions.map(() => "(?)").join(", ");
    statements.push(
      env.DB.prepare(
        `WITH affected(SessionId) AS (
           VALUES ${affectedSessionValues}
         ),
         rebuilt AS (
           SELECT
             session_days.SessionId,
             MIN(session_days.FirstSeenAt) AS FirstSeenAt,
             MAX(session_days.LastSeenAt) AS LastSeenAt,
             MIN(CASE WHEN session_days.Pageviews > 0 THEN session_days.DayKey END) AS FirstDayKey,
             MAX(CASE WHEN session_days.Pageviews > 0 THEN session_days.DayKey END) AS LastDayKey,
             SUM(CASE WHEN session_days.Pageviews > 0 THEN 1 ELSE 0 END) AS ActiveDayCount,
             SUM(session_days.Pageviews) AS TotalPageviews
           FROM AnalyticsSessionDays session_days
           JOIN affected USING (SessionId)
           GROUP BY session_days.SessionId
           HAVING SUM(session_days.Pageviews) > 0
         )
         INSERT INTO AnalyticsSessions (
           SessionId, FirstSeenAt, LastSeenAt, FirstDayKey, LastDayKey,
           ActiveDayCount, TotalPageviews
         )
         SELECT
           SessionId, FirstSeenAt, LastSeenAt, FirstDayKey, LastDayKey,
           ActiveDayCount, TotalPageviews
         FROM rebuilt
         WHERE true
         ON CONFLICT(SessionId) DO UPDATE SET
           FirstSeenAt = excluded.FirstSeenAt,
           LastSeenAt = excluded.LastSeenAt,
           FirstDayKey = excluded.FirstDayKey,
           LastDayKey = excluded.LastDayKey,
           ActiveDayCount = excluded.ActiveDayCount,
           TotalPageviews = excluded.TotalPageviews`,
      ).bind(...affectedSessions),
    );
  }

  return statements;
}
