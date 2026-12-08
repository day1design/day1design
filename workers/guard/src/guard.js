// =====================================================================
// 스캐너 차단(2026-11-13). 폴라애드 polarad-guard(세움랩 seumlab/api/src/guard.js 이식본)를 데이원에 맞게 옮겼다.
//
// 흐름: 홈페이지 미들웨어(site/middleware.js) → POST /guard-report(서명) → guard_blocks(D1)
//       → ① Vercel 방화벽 사용자 규칙 한 개(프로젝트마다)에 차단 IP 목록을 올린다  ② 인프라봇 알림.
// 단계: 같은 IP 가 다시 걸리면 1회 7일 → 2회 30일 → 3회부터 영구. 같은 대역(IPv4 /24, IPv6 /64)에서 24시간 안에
//       서로 다른 주소 3개 이상(또는 2개 이상 + 신고 20건 이상)이 걸리면 대역을 막는다.
// 폴라애드와 다른 점:
//   - 알림: 미끼 경로 1 · 2회째 차단(흔한 스캐너)은 바로 알리지 않고 6시간 크론이 한 건으로 묶어 알린다(GUARD_ALERT_ROUTINE=each 면 건마다).
//     미끼 값 사용 · 함정 주소 접속 · 영구 차단 · 대역 차단 · 차단하지 않은 주소는 바로 알린다. 인프라봇 채널의 500 · 로그인 공격 알림이 묻히지 않게 했다.
//   - 텔레그램 시크릿 이름은 데이원 관례(INFRA_BOT_TOKEN · INFRA_CHAT_ID)를 따른다.
// 공통:
//   - 이 Worker 는 신고만 받는다. 스캐너가 직접 부를 일이 없어 상담 접수 Worker(day1design-api)와 같은 계정의 호출 한도를 쓰지 않는다.
//   - day1design.co.kr 은 Cloudflare DNS only 라 Cloudflare 접근 규칙이 홈페이지를 지키지 못한다. 차단은 Vercel 방화벽만 맡는다.
//   - workers.dev 에서는 Cache API 가 동작하지 않는다. 횟수 · 한 번만 알림은 D1(guard_state)로 센다.
// 호출 방향: 사이트 → Worker → Vercel API · 텔레그램. Worker 는 사이트를 부르지 않는다(순환 없음).
// 시크릿: GUARD_SECRET(사이트와 같은 값), VERCEL_FW_TOKEN · VERCEL_GUARD_TEAM · VERCEL_GUARD_PROJECTS(쉼표),
//         GUARD_ALLOW_IPS(선택, 쉼표), VERCEL_GUARD_CIDR("1" 이면 대역도 Vercel 규칙에 올린다), INFRA_BOT_TOKEN · INFRA_CHAT_ID.
// 상한: 활성 차단 IP 는 GUARD_MAX_IPS(750)까지 규칙에 올린다(Vercel 조건 한 개 75개 × 묶음 10개).
//       Vercel 동기화는 분당 20회, 신고 한 건의 외부 호출은 Vercel 프로젝트당 최대 3 + 텔레그램 2. 바로 알림은 10분에 10건까지.
// =====================================================================

const TAG = "데이원 보안";
export const GUARD_RULE_NAME = "day1design-guard trap blocklist";
const BLOCK_STEPS_DAYS = [7, 30]; // 1회 · 2회. 3회부터 영구
const PERMANENT = "9999-12-31T00:00:00.000Z";
const RANGE_WINDOW_MS = 24 * 3600e3;
const RANGE_MIN_IPS = 3;
const RANGE_MIN_HITS = 20; // 서로 다른 주소가 2개 이상일 때만 본다
const GUARD_MAX_IPS = 750;
const CHUNK = 75;
const SYNC_PER_MIN = 20;
const ALERT_PER_10MIN = 10;
const REPORT_SKEW_MS = 5 * 60e3;
const KEEP_DAYS = 400; // 해제된 행을 남겨 두는 기간(다시 걸렸을 때 횟수를 잇는다)
const COUNTER_KEEP_MS = 2 * 86400e3; // 횟수 · 한 번만 알림 표지를 남겨 두는 기간
const LIST_MAX = 100;
const MAX_PROJECTS = 6;
const PLACEHOLDER_IP = "192.0.2.1"; // 문서용 주소(RFC 5737). 차단할 IP 가 없을 때 규칙을 끈 채로 채워 둔다.

const enc = new TextEncoder();
const hex = (buf) =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
export async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
export function sameHex(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ── 카나리아 값(src/lib/guard.ts 와 같은 식) ─────────────────────────
// 용도 "canary" 는 인증 헤더 · 쿼리에 실려 온 미끼 값, "trap" 은 함정 주소 토큰이다.
async function readCanary(secret, token, use = "canary") {
  if (!/^[0-9a-f]{32}$/.test(String(token || ""))) return null;
  const head = token.slice(0, 20);
  const want = (await hmacHex(secret, `${use}:${head}`)).slice(0, 12);
  if (!sameHex(want, token.slice(20))) return null;
  const f = head.slice(8, 16);
  return {
    issuedAt: parseInt(head.slice(0, 8), 16) * 1000,
    issuedTo:
      head[16] === "4"
        ? [0, 2, 4, 6].map((i) => parseInt(f.slice(i, i + 2), 16)).join(".")
        : head[16] === "6"
          ? `ipv6#${f}`
          : "unknown",
  };
}

// ── IP · 대역 ────────────────────────────────────────────────────────
function cleanIp(s) {
  const v = String(s || "")
    .trim()
    .toLowerCase()
    .slice(0, 45);
  return /^[0-9a-f:.]{3,45}$/.test(v) && (v.includes(".") || v.includes(":"))
    ? v
    : "";
}
/** 사설 · 루프백 · 링크 로컬 · 문서용(192.0.2.0/24) 주소는 차단하지 않는다. */
function isPrivate(ip) {
  if (ip.includes(":"))
    return (
      ip === "::1" ||
      ip === "::" ||
      /^f[cd]/.test(ip) ||
      /^fe[89ab]/.test(ip) ||
      ip.startsWith("::ffff:")
    );
  const o = ip.split(".").map(Number);
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n > 255))
    return true;
  return (
    o[0] === 10 ||
    o[0] === 127 ||
    o[0] === 0 ||
    (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
    (o[0] === 192 && o[1] === 168) ||
    (o[0] === 169 && o[1] === 254) ||
    (o[0] === 192 && o[1] === 0 && o[2] === 2)
  );
}
// Cloudflare 자체 대역(https://www.cloudflare.com/ips/, 2026-11-12 확인). 나중에 홈페이지 앞에 프록시를 켰을 때
// 이 주소가 신고되면 방문자 전체를 막게 되므로 어떤 경우에도 차단하지 않는다.
const CF_V4 = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
].map((c) => {
  const [a, bits] = c.split("/");
  return [
    a.split(".").reduce((v, o) => v * 256 + Number(o), 0),
    2 ** (32 - Number(bits)),
  ];
});
const CF_V6 =
  /^(2400:cb00|2606:4700|2803:f800|2405:b500|2405:8100|2a06:98c[0-7]|2c0f:f248):/;
function isCloudflare(ip) {
  if (ip.includes(":")) return CF_V6.test(ip);
  const n = ip.split(".").reduce((v, o) => v * 256 + Number(o), 0);
  return CF_V4.some(([base, size]) => n >= base && n < base + size);
}

/** IPv4 는 /24, IPv6 는 /64 대역 표기. 구할 수 없으면 "". */
export function netOf(ip) {
  if (!ip.includes(":")) {
    const o = ip.split(".");
    return o.length === 4 ? `${o[0]}.${o[1]}.${o[2]}.0/24` : "";
  }
  if (ip.includes(".")) return ""; // IPv4 가 섞인 표기는 대역으로 묶지 않는다
  const [headPart, tailPart] = ip.split("::");
  const head = headPart ? headPart.split(":") : [];
  const tail = tailPart ? tailPart.split(":") : [];
  if (ip.includes("::")) {
    if (head.length + tail.length > 7) return "";
  } else if (head.length !== 8) return "";
  const groups = [
    ...head,
    ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"),
    ...tail,
  ];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g)))
    return "";
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}
const allowList = (env) =>
  String(env.GUARD_ALLOW_IPS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

// ── 상태(guard_state) ────────────────────────────────────────────────
// k 표기: vercel:<프로젝트>(규칙 id · 목록 해시), n:<키>(횟수), once:<키>(한 번만 알림 표지)
async function stateGet(env, k) {
  const r = await env.DB.prepare("SELECT v FROM guard_state WHERE k = ?")
    .bind(k)
    .first();
  return r ? r.v : null;
}
const stateSet = (env, k, v) =>
  env.DB.prepare(
    `INSERT INTO guard_state (k, v, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`,
  )
    .bind(k, v, new Date().toISOString())
    .run();

/** key 의 횟수를 하나 올리고 올린 값을 돌려준다. key 에 시간 구간(분 · 10분)을 넣어 창을 나눈다. */
async function bump(env, key) {
  const r = await env.DB.prepare(
    `INSERT INTO guard_state (k, v, updated_at) VALUES (?, '1', ?)
     ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(guard_state.v AS INTEGER) + 1 AS TEXT), updated_at = excluded.updated_at
     RETURNING v`,
  )
    .bind(`n:${key}`, new Date().toISOString())
    .first();
  return Number(r?.v) || 1;
}

/** 같은 key 로 window 안에 처음 부를 때만 true(알림 중복 방지). */
export async function firstInWindow(env, key, windowSec) {
  const now = Date.now();
  const r = await env.DB.prepare(
    `INSERT INTO guard_state (k, v, updated_at) VALUES (?, '1', ?)
     ON CONFLICT(k) DO UPDATE SET updated_at = excluded.updated_at WHERE guard_state.updated_at < ?
     RETURNING k`,
  )
    .bind(
      `once:${key}`,
      new Date(now).toISOString(),
      new Date(now - windowSec * 1000).toISOString(),
    )
    .first();
  return !!r;
}

// ── Vercel 방화벽 ────────────────────────────────────────────────────
const vercelOn = (env) =>
  !!(env.VERCEL_FW_TOKEN && env.VERCEL_GUARD_TEAM && env.VERCEL_GUARD_PROJECTS);
const vercelProjects = (env) =>
  String(env.VERCEL_GUARD_PROJECTS || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^prj_[A-Za-z0-9]{8,40}$/.test(s))
    .slice(0, MAX_PROJECTS);

async function vercelCall(env, method, path, projectId, body) {
  const base = String(env.VERCEL_API_BASE || "https://api.vercel.com").replace(
    /\/+$/,
    "",
  );
  const q = `projectId=${encodeURIComponent(projectId)}&teamId=${encodeURIComponent(env.VERCEL_GUARD_TEAM)}`;
  const res = await fetch(`${base}${path}?${q}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.VERCEL_FW_TOKEN}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // 본문이 없거나 JSON 이 아니면 상태 코드만 쓴다
  }
  return { status: res.status, ok: res.ok, data };
}

function ruleValue(ips) {
  const list = ips.length ? ips : [PLACEHOLDER_IP];
  const conditionGroup = [];
  for (let i = 0; i < list.length; i += CHUNK)
    conditionGroup.push({
      conditions: [
        { type: "ip_address", op: "inc", value: list.slice(i, i + CHUNK) },
      ],
    });
  return {
    name: GUARD_RULE_NAME,
    description:
      "미끼 경로 접근 · 미끼 값 사용 · 함정 주소 접속 IP. day1design-guard Worker 가 관리한다(직접 고치지 않는다).",
    active: ips.length > 0,
    conditionGroup,
    action: { mitigate: { action: "deny" } },
  };
}

async function findRuleId(env, projectId) {
  const r = await vercelCall(
    env,
    "GET",
    "/v1/security/firewall/config/active",
    projectId,
  );
  if (r.status === 404) return null; // 방화벽 설정이 아직 없는 프로젝트
  if (!r.ok) throw new Error(`vercel_config_${r.status}`);
  const rule = (r.data?.rules || []).find((x) => x?.name === GUARD_RULE_NAME);
  return rule?.id || null;
}

const limitOf = (v, d) => (Number(v) > 0 ? Math.min(Number(v), 10000) : d);

/** 활성 차단 IP 목록을 프로젝트마다 규칙 한 개에 올린다. 목록이 같으면 부르지 않는다. */
export async function syncVercel(env, { force = false } = {}) {
  if (!vercelOn(env)) return { skipped: "not_configured" };
  if (
    (await bump(env, `sync/${Math.floor(Date.now() / 60e3)}`)) >
    limitOf(env.GUARD_SYNC_PER_MIN, SYNC_PER_MIN)
  )
    return { skipped: "throttled" }; // 다음 신고나 6시간 크론이 이어서 올린다
  // 동시에 들어온 신고 두 건이 함께 올리면, 먼저 읽은 옛 목록이 나중에 덮어써 새 주소가 빠질 수 있다(로컬 검증에서 재현).
  // 그래서 올린 뒤 목록을 다시 읽어 달라졌으면 한 번 더 올린다(최대 3번). 마지막에 끝나는 쪽이 늘 최신 목록을 확인하고 끝난다.
  let list = await activeList(env);
  let out = null;
  for (let round = 0; round < 3; round++) {
    out = await pushList(env, list, force && round === 0);
    const again = await activeList(env);
    if (again.digest === list.digest) break;
    list = again;
  }
  return out;
}

/** 지금 막고 있는 주소 목록과 그 해시. 대역(CIDR) 행은 VERCEL_GUARD_CIDR=1 일 때만 넣는다(사용자 규칙의 ip_address 조건이 대역을 받는지 실측한 뒤 켠다). */
async function activeList(env) {
  const withCidr = env.VERCEL_GUARD_CIDR === "1";
  const { results } = await env.DB.prepare(
    `SELECT ip FROM guard_blocks WHERE expires_at > ?${withCidr ? "" : " AND net IS NOT NULL"}
     ORDER BY expires_at DESC, ip DESC LIMIT ?`,
  )
    .bind(new Date().toISOString(), GUARD_MAX_IPS)
    .all();
  const ips = results.map((r) => r.ip);
  const digest = hex(
    await crypto.subtle.digest("SHA-256", enc.encode(ips.join(","))),
  ).slice(0, 24);
  return { ips, digest };
}

async function pushList(env, { ips, digest }, force) {
  const out = { ips: ips.length, projects: {} };
  for (const prj of vercelProjects(env)) {
    try {
      const key = `vercel:${prj}`;
      const st = JSON.parse((await stateGet(env, key)) || "{}");
      if (!force && st.digest === digest && st.ruleId) {
        out.projects[prj] = "same";
        continue;
      }
      const value = ruleValue(ips);
      let ruleId = st.ruleId || (await findRuleId(env, prj));
      let r = null;
      if (ruleId) {
        r = await vercelCall(
          env,
          "PATCH",
          "/v1/security/firewall/config",
          prj,
          {
            action: "rules.update",
            id: ruleId,
            value,
          },
        );
        if (r.status === 404 || r.status === 400) ruleId = null; // 대시보드에서 지워진 규칙
      }
      if (!ruleId) {
        r = await vercelCall(
          env,
          "PATCH",
          "/v1/security/firewall/config",
          prj,
          {
            action: "rules.insert",
            id: null,
            value,
          },
        );
        if (r.ok) ruleId = r.data?.id || (await findRuleId(env, prj));
      }
      if (!r.ok || !ruleId) {
        out.projects[prj] = `fail_${r.status}`;
        await stateSet(env, key, JSON.stringify({ ruleId: null, digest: "" }));
        continue;
      }
      await stateSet(env, key, JSON.stringify({ ruleId, digest }));
      out.projects[prj] = "ok";
    } catch (e) {
      out.projects[prj] = `fail_${String(e?.message || e).slice(0, 40)}`;
    }
  }
  return out;
}

// ── 차단 ─────────────────────────────────────────────────────────────
const short = (s, n) =>
  String(s || "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .slice(0, n);

async function alert(env, deps, text) {
  const cap = limitOf(env.GUARD_ALERT_PER_10MIN, ALERT_PER_10MIN);
  const n = await bump(env, `alert/${Math.floor(Date.now() / 600e3)}`);
  if (n > cap + 1) return;
  await deps.notifyInfra(
    env,
    n === cap + 1
      ? `🧱 <b>[${TAG}/guard] 차단 알림 과다</b>\n└ 10분 동안 ${cap}건을 넘어 이후 알림은 묶습니다. 차단은 계속 진행됩니다(목록: GET /admin/guard/blocks)\n시각: ${deps.escapeHtml(deps.kstStamp(new Date().toISOString()))} KST`
      : text,
  );
}

/** 차단 횟수에 따른 해제 시각과 표기. 1회 7일, 2회 30일, 3회부터 영구. */
function stepOf(count, now) {
  const days = BLOCK_STEPS_DAYS[count - 1];
  return days
    ? {
        until: new Date(now + days * 86400e3).toISOString(),
        label: `${days}일`,
      }
    : { until: PERMANENT, label: "영구" };
}
const untilText = (deps, until) =>
  until === PERMANENT ? "해제 없음" : `해제 ${deps.kstStamp(until)} KST`;
/** 바로 알리지 않고 6시간 요약으로 묶는 차단: 미끼 경로(trap) 1 · 2회째. GUARD_ALERT_ROUTINE=each 면 묶지 않는다. */
const isRoutine = (env, reason, count) =>
  env.GUARD_ALERT_ROUTINE !== "each" && reason === "trap" && count < 3;

const REASONS = {
  trap: { tag: "trap", title: "미끼 경로 접근" },
  canary: { tag: "canary", title: "미끼 값 사용 감지" },
  trapurl: { tag: "trap-url", title: "함정 주소 접속" },
};

const vercelText = (v) =>
  v.skipped
    ? `건너뜀(${v.skipped})`
    : v.fail
      ? `실패(${v.fail})`
      : Object.values(v.projects || {}).every((s) => s === "ok" || s === "same")
        ? `반영(${v.ips}개, 프로젝트 ${Object.keys(v.projects || {}).length}개)`
        : `일부 실패(${Object.values(v.projects).join(", ")})`;

/**
 * IP 를 차단 목록에 올린다. 이미 차단 중이면 횟수만 올린다(외부 호출 · 알림 없음).
 * info: { ip, reason: "trap"|"canary"|"trapurl", site, path, ua, extra }
 */
export async function blockIp(env, deps, info) {
  const e = deps.escapeHtml;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const stamp = e(deps.kstStamp(nowIso));
  const ip = cleanIp(info.ip);
  const reason = REASONS[info.reason] ? info.reason : "trap";
  const site = short(info.site, 20);
  const path = short(info.path, 200);
  const ua = short(info.ua, 200);
  const head = `🪤 <b>[${TAG}/${REASONS[reason].tag}] ${REASONS[reason].title}</b>`;
  const lines = (tail) =>
    `${head}\n├ IP: <b>${e(ip || "(알 수 없음)")}</b>\n├ 사이트: ${e(site || "-")}\n├ 경로: ${e(path || "-")}\n├ UA: ${e(ua.slice(0, 120) || "(없음)")}\n${info.extra ? `├ ${e(short(info.extra, 160))}\n` : ""}└ ${tail}\n시각: ${stamp} KST`;

  if (!ip || isPrivate(ip) || isCloudflare(ip) || allowList(env).includes(ip)) {
    if (await firstInWindow(env, `guard-skip/${ip || "none"}`, 3600))
      await alert(
        env,
        deps,
        lines(
          "차단하지 않았습니다(내부 · 허용 목록 · Cloudflare 주소이거나 주소를 알 수 없습니다)",
        ),
      );
    return { blocked: false, skipped: true };
  }

  const net = netOf(ip);
  const { results: rows } = await env.DB.prepare(
    "SELECT ip, expires_at, block_count FROM guard_blocks WHERE ip IN (?, ?) LIMIT 2",
  )
    .bind(ip, net || ip)
    .all();
  const prev = rows.find((r) => r.ip === ip);
  const range = net ? rows.find((r) => r.ip === net) : null;
  if (range && Date.parse(range.expires_at) > now) {
    await env.DB.prepare(
      "UPDATE guard_blocks SET hits = hits + 1, last_at = ?, path = ? WHERE ip = ?",
    )
      .bind(nowIso, path, net)
      .run();
    return { blocked: true, already: true, range: net };
  }
  if (prev && Date.parse(prev.expires_at) > now) {
    await env.DB.prepare(
      "UPDATE guard_blocks SET hits = hits + 1, last_at = ?, path = ?, reason = ? WHERE ip = ?",
    )
      .bind(nowIso, path, reason, ip)
      .run();
    const r = await maybeBlockRange(env, deps, net, { site, ip });
    return { blocked: true, already: true, range: r };
  }

  const count = (prev?.block_count || 0) + 1;
  const step = stepOf(count, now);
  await env.DB.prepare(
    `INSERT INTO guard_blocks (ip, reason, site, path, ua, hits, first_at, last_at, expires_at, block_count, net)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 1, ?)
     ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason, site = excluded.site, path = excluded.path, ua = excluded.ua,
       hits = 1, first_at = excluded.first_at, last_at = excluded.last_at, expires_at = excluded.expires_at,
       block_count = ?, net = excluded.net`,
  )
    .bind(
      ip,
      reason,
      site,
      path,
      ua,
      nowIso,
      nowIso,
      step.until,
      net || "",
      count,
    )
    .run();

  const vercel = await syncVercel(env).catch((err) => ({
    fail: String(err?.message || err).slice(0, 40),
  }));
  const vercelOk = !vercel.fail && !vercel.skipped && Object.values(vercel.projects || {}).every((s) => s === "ok" || s === "same");
  // 흔한 스캐너(미끼 경로 1 · 2회째)는 6시간 요약으로 묶는다. 방화벽 반영이 실패했으면 바로 알린다.
  if (!(isRoutine(env, reason, count) && vercelOk))
    await alert(
      env,
      deps,
      lines(
        `차단 ${step.label}(${count}회째, ${e(untilText(deps, step.until))}) · 홈페이지 방화벽 ${e(vercelText(vercel))}`,
      ),
    );
  const r = await maybeBlockRange(env, deps, net, { site, ip });
  return { blocked: true, vercel, range: r };
}

/**
 * 같은 대역(IPv4 /24, IPv6 /64)에서 24시간 안에 여러 주소가 걸렸으면 대역을 막는다.
 * 허용 목록 주소가 든 대역, 사설 · Cloudflare 대역은 막지 않는다.
 */
async function maybeBlockRange(env, deps, net, info) {
  if (!net) return null;
  const now = Date.now();
  const stat = await env.DB.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(hits), 0) AS h FROM guard_blocks WHERE net = ? AND last_at > ?",
  )
    .bind(net, new Date(now - RANGE_WINDOW_MS).toISOString())
    .first();
  const n = stat?.n || 0;
  const h = stat?.h || 0;
  if (!(n >= RANGE_MIN_IPS || (n >= 2 && h >= RANGE_MIN_HITS))) return null;
  if (allowList(env).some((a) => netOf(a) === net)) return null;
  const prev = await env.DB.prepare(
    "SELECT expires_at, block_count FROM guard_blocks WHERE ip = ?",
  )
    .bind(net)
    .first();
  if (prev && Date.parse(prev.expires_at) > now) return net;
  const nowIso = new Date(now).toISOString();
  const count = (prev?.block_count || 0) + 1;
  const step = stepOf(count, now);
  // 대역 행은 net 을 비워 둔다(주소 행만 대역 집계에 들어간다).
  await env.DB.prepare(
    `INSERT INTO guard_blocks (ip, reason, site, path, ua, hits, first_at, last_at, expires_at, block_count, net)
     VALUES (?, 'range', ?, '', '', 1, ?, ?, ?, 1, NULL)
     ON CONFLICT(ip) DO UPDATE SET hits = 1, first_at = excluded.first_at, last_at = excluded.last_at,
       expires_at = excluded.expires_at, block_count = ?`,
  )
    .bind(net, info.site, nowIso, nowIso, step.until, count)
    .run();
  const vercel =
    env.VERCEL_GUARD_CIDR === "1"
      ? await syncVercel(env).catch(() => ({ fail: "error" }))
      : { skipped: "대역은 주소 단위로만 반영" };
  const e = deps.escapeHtml;
  await alert(
    env,
    deps,
    `🧱 <b>[${TAG}/range] 대역 차단</b>\n├ 대역: <b>${e(net)}</b>\n├ 최근 24시간 이 대역에서 걸린 주소 ${n}개 · 신고 ${h}건(마지막 ${e(info.ip)})\n└ 차단 ${step.label}(${count}회째, ${e(untilText(deps, step.until))}) · 홈페이지 방화벽 ${e(vercelText(vercel))}\n시각: ${e(deps.kstStamp(nowIso))} KST`,
  );
  return net;
}

// ── POST /guard-report (홈페이지 미들웨어 전용, 서명 필수) ─────────────
const issuedText = (deps, c) =>
  `미끼 발급: ${deps.kstStamp(new Date(c.issuedAt).toISOString())} KST, 받은 주소 ${c.issuedTo}`;

export async function handleGuardReport(request, env, ctx, deps, json) {
  if (!env.GUARD_SECRET) return json({ error: "server_error" }, 500);
  if (
    !(request.headers.get("Content-Type") || "")
      .toLowerCase()
      .includes("application/json")
  )
    return json({ error: "unsupported_media_type" }, 415);
  const ts = request.headers.get("x-guard-ts") || "";
  const sig = (request.headers.get("x-guard-sig") || "").toLowerCase();
  if (!/^\d{13}$/.test(ts) || !/^[0-9a-f]{64}$/.test(sig))
    return json({ error: "unauthorized" }, 401);
  const text = await request.text();
  if (text.length > 2048) return json({ error: "payload_too_large" }, 413);
  if (
    Math.abs(Date.now() - Number(ts)) > REPORT_SKEW_MS ||
    !sameHex(await hmacHex(env.GUARD_SECRET, `report:${ts}.${text}`), sig)
  )
    return json({ error: "unauthorized" }, 401);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  if (!body || typeof body !== "object" || !cleanIp(body.ip))
    return json({ error: "bad_request" }, 400);
  const reason = REASONS[body.reason] ? body.reason : "trap";
  let extra = "";
  if (reason === "canary" || reason === "trapurl") {
    const c = await readCanary(
      env.GUARD_SECRET,
      String(body.canary || ""),
      reason === "trapurl" ? "trap" : "canary",
    );
    if (c) extra = issuedText(deps, c);
  } else if (body.kind) extra = `미끼 종류: ${short(body.kind, 10)}`;
  ctx.waitUntil(
    blockIp(env, deps, {
      ip: body.ip,
      reason,
      site: body.site,
      path: body.path,
      ua: body.ua,
      extra,
    }).catch((err) =>
      deps.notifyInfra(
        env,
        `🚨 <b>[${TAG}/guard-report] 500</b>\n└ 오류: ${deps.escapeHtml(String(err?.message || err).slice(0, 200))}\n시각: ${deps.escapeHtml(deps.kstStamp(new Date().toISOString()))} KST`,
      ),
    ),
  );
  return json({ ok: true }, 202);
}

// ── 6시간 크론: 기한 지난 차단을 규칙에서 빼고, 묶어 둔 차단을 요약해 알리고, 오래된 기록을 지운다 ─────
export async function guardCron(env, deps) {
  // 기한이 지난 주소는 활성 목록에서 빠진다. 대시보드에서 규칙이 바뀌었거나 어긋났어도 여기서 바로잡도록 강제로 올린다(프로젝트당 PATCH 1회)
  const vercel = await syncVercel(env, { force: true });
  const digest = deps ? await routineDigest(env, deps, vercel) : null;
  const old = new Date(Date.now() - KEEP_DAYS * 86400e3).toISOString();
  const counterOld = new Date(Date.now() - COUNTER_KEEP_MS).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM guard_blocks WHERE expires_at <= ?").bind(old),
    env.DB.prepare(
      "DELETE FROM guard_state WHERE ((k >= 'n:' AND k < 'n;') OR (k >= 'once:' AND k < 'once;')) AND updated_at < ?",
    ).bind(counterOld),
  ]);
  return { vercel, digest };
}

const DIGEST_SCAN = 500; // 요약 한 번에 읽는 행 상한(6시간에 이보다 많으면 "500건 이상"으로 적는다)

/** 지난 요약 뒤에 새로 묶어 둔 차단(미끼 경로 1 · 2회째)을 한 건으로 알린다. 새 차단이 없으면 보내지 않는다. */
async function routineDigest(env, deps, vercel) {
  if (env.GUARD_ALERT_ROUTINE === "each") return null;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const since =
    (await stateGet(env, "digest:last")) ||
    new Date(now - 6 * 3600e3).toISOString();
  // 인덱스 idx_guard_blocks_reason_first(reason, first_at)
  const { results } = await env.DB.prepare(
    `SELECT path, block_count FROM guard_blocks
     WHERE reason = 'trap' AND first_at > ? AND first_at <= ?
     ORDER BY first_at DESC LIMIT ?`,
  )
    .bind(since, nowIso, DIGEST_SCAN)
    .all();
  await stateSet(env, "digest:last", nowIso);
  const rows = results.filter((r) => r.block_count < 3);
  if (!rows.length) return { sent: false, n: 0 };
  const byPath = {};
  for (const r of rows) {
    const p = String(r.path || "-").slice(0, 60);
    byPath[p] = (byPath[p] || 0) + 1;
  }
  const top = Object.entries(byPath)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);
  const active = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM guard_blocks WHERE expires_at > ?",
  )
    .bind(nowIso)
    .first();
  const e = deps.escapeHtml;
  const n = results.length >= DIGEST_SCAN ? `${DIGEST_SCAN}건 이상` : `${rows.length}건`;
  const again = rows.filter((r) => r.block_count === 2).length;
  await deps.notifyInfra(
    env,
    `🪤 <b>[${TAG}/digest] 스캐너 차단 요약</b>\n├ 기간: ${e(deps.kstStamp(since))} ~ ${e(deps.kstStamp(nowIso))} KST\n├ 새로 막은 주소: ${e(n)}${again ? ` (그중 다시 걸린 주소 ${again}개는 30일)` : ""}\n├ 많이 노린 경로: ${top.map(([p, c]) => `${e(p)} ${c}`).join(" · ")}\n├ 지금 막고 있는 주소: ${active?.n || 0}개 · 홈페이지 방화벽 ${e(vercelText(vercel))}\n└ 미끼 경로 1 · 2회째 차단은 이 요약으로만 알립니다(미끼 값 사용 · 함정 주소 · 영구 · 대역 차단은 바로 알림)`,
  );
  return { sent: true, n: rows.length };
}

// ── 관리자: 목록 · 직접 차단 · 해제 · 다시 올리기 ─────────────────────
export async function guardAdmin(request, env, seg, json, deps) {
  const m = request.method;
  // 직접 차단: POST /admin/guard/blocks?ip=<주소>  (밖에서 알게 된 주소를 올릴 때. 단계 · 예외 규칙은 같다)
  if (seg.length === 2 && seg[1] === "blocks" && m === "POST") {
    const ip = cleanIp(new URL(request.url).searchParams.get("ip"));
    if (!ip) return json({ error: "bad_request" }, 400);
    const r = await blockIp(env, deps, {
      ip,
      reason: "trap",
      site: "manual",
      path: "",
      ua: "",
      extra: "관리자가 직접 올린 주소",
    });
    return json({ ok: true, blocked: !!r.blocked, already: !!r.already });
  }
  if (seg.length === 2 && seg[1] === "blocks" && m === "GET") {
    const now = new Date().toISOString();
    const [{ results }, cnt] = await Promise.all([
      env.DB.prepare(
        `SELECT ip, reason, site, path, ua, hits, first_at, last_at, expires_at, block_count,
                expires_at = '${PERMANENT}' AS permanent
         FROM guard_blocks WHERE expires_at > ? ORDER BY expires_at DESC LIMIT ?`,
      )
        .bind(now, LIST_MAX)
        .all(),
      env.DB.prepare(
        "SELECT COUNT(*) AS n FROM guard_blocks WHERE expires_at > ?",
      )
        .bind(now)
        .first(),
    ]);
    return json({ items: results, total: cnt?.n || 0, limit: LIST_MAX });
  }
  // 해제: DELETE /admin/guard/blocks?ip=<주소 또는 대역>  (예: ?ip=203.0.113.7, ?ip=203.0.113.0/24)
  // &forget=1 이면 누적 횟수도 지운다(잘못 걸린 주소를 처음 상태로 되돌린다).
  if (seg.length === 2 && seg[1] === "blocks" && m === "DELETE") {
    const q = new URL(request.url).searchParams;
    const [addrRaw, bits] = String(q.get("ip") || "").split("/");
    const addr = cleanIp(addrRaw);
    if (!addr || (bits !== undefined && !/^(24|64)$/.test(bits)))
      return json({ error: "bad_request" }, 400);
    const ip = bits ? `${addr}/${bits}` : addr;
    const row = await env.DB.prepare("SELECT ip FROM guard_blocks WHERE ip = ?")
      .bind(ip)
      .first();
    if (!row) return json({ error: "not_found" }, 404);
    if (q.get("forget") === "1")
      await env.DB.prepare("DELETE FROM guard_blocks WHERE ip = ?")
        .bind(ip)
        .run();
    else
      await env.DB.prepare(
        "UPDATE guard_blocks SET expires_at = ? WHERE ip = ?",
      )
        .bind(new Date().toISOString(), ip)
        .run();
    const vercel = await syncVercel(env, { force: true });
    return json({ ok: true, vercel });
  }
  if (seg.length === 2 && seg[1] === "sync" && m === "POST")
    return json({ ok: true, vercel: await syncVercel(env, { force: true }) });
  return json({ error: "not_found" }, 404);
}
