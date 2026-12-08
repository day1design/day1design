// 데이원 스캐너 대응 장치 로컬 검증(운영을 부르지 않는다). 폴라애드 workers/guard/scripts/guard-check.mjs 를 데이원 구조에 맞게 옮겼다.
// - 가짜 Vercel · 텔레그램 서버를 127.0.0.1:8784 에 띄운다.
// - Worker 는 이 스크립트가 임시 D1 폴더로 wrangler dev(127.0.0.1:8783)를 띄운다. 끝나면 끈다.
// - 사이트 미들웨어(site/middleware.js)는 이 프로세스 안에서 Request 를 넣어 직접 부른다(Vercel 이 부르는 방식과 같은 함수).
// 포트는 폴라애드(8790 · 8797) · 세움랩(8791 · 8799) 검증과 겹치지 않게 따로 쓴다(두 세션이 동시에 돌면 가짜 서버로 호출이 샌다).
// 실행: node workers/guard/scripts/guard-check.mjs   (저장소 루트 또는 아무 곳에서)
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD_DIR = resolve(HERE, "..");
const REPO = resolve(GUARD_DIR, "../..");
const SITE_DIR = join(REPO, "site");
const WRANGLER = join(REPO, "worker", "node_modules", "wrangler", "bin", "wrangler.js");
const WORKER_PORT = Number(process.env.WORKER_PORT || 8783);
const FAKE_PORT = Number(process.env.FAKE_PORT || 8784);
const WORKER = `http://127.0.0.1:${WORKER_PORT}`;
const SECRET = "guard-check-secret-" + Math.random().toString(16).slice(2);
const ADMIN = "guard-check-admin-" + Math.random().toString(16).slice(2);
const P1 = "prj_testaaaa1";

// ── 가짜 외부 서버 ──
const fake = { vercel: {}, tg: [], calls: [], vercelDown: false };
let seq = 0;
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {}
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    fake.calls.push(`${req.method} ${u.pathname}`);
    if (u.pathname.startsWith("/tg/")) {
      fake.tg.push(body?.text || "");
      return send(200, { ok: true });
    }
    if (u.pathname.startsWith("/vercel/")) {
      if (fake.vercelDown) return send(500, {});
      const prj = u.searchParams.get("projectId");
      if (req.headers.authorization !== "Bearer test") return send(403, {});
      if (u.pathname.endsWith("/config/active"))
        return fake.vercel[prj] ? send(200, { rules: Object.values(fake.vercel[prj]) }) : send(404, { error: { code: "not_found" } });
      if (req.method === "PATCH") {
        const rules = (fake.vercel[prj] ||= {});
        if (body.action === "rules.insert") {
          const id = `rule_${++seq}`;
          rules[id] = { id, ...body.value };
          return send(200, { active: true }); // 실제 응답에 id 가 없을 수도 있다(Worker 가 다시 조회해 찾는다)
        }
        if (body.action === "rules.update") {
          if (!rules[body.id]) return send(404, {});
          rules[body.id] = { id: body.id, ...body.value };
          return send(200, {});
        }
      }
      return send(400, {});
    }
    send(404, {});
  });
});
await new Promise((r) => server.listen(FAKE_PORT, "127.0.0.1", r));

// ── Worker(wrangler dev, 임시 D1) ──
const persist = mkdtempSync(join(tmpdir(), "day1-guard-check-"));
const vars = {
  GUARD_SECRET: SECRET,
  GUARD_ADMIN_TOKEN: ADMIN,
  INFRA_BOT_TOKEN: "test",
  INFRA_CHAT_ID: "1",
  TELEGRAM_API_BASE: `http://127.0.0.1:${FAKE_PORT}/tg`,
  VERCEL_API_BASE: `http://127.0.0.1:${FAKE_PORT}/vercel`,
  VERCEL_FW_TOKEN: "test",
  VERCEL_GUARD_TEAM: "team_test",
  VERCEL_GUARD_PROJECTS: P1,
  GUARD_ALLOW_IPS: "48.1.1.200",
  VERCEL_GUARD_CIDR: "0",
  GUARD_ALERT_PER_10MIN: "1000",
  GUARD_SYNC_PER_MIN: "1000",
};
execFileSync(process.execPath, [WRANGLER, "d1", "execute", "day1design-guard", "--local", "--persist-to", persist, "--file=schema.sql"], {
  cwd: GUARD_DIR,
  stdio: "ignore",
});
const dev = spawn(
  process.execPath,
  [WRANGLER, "dev", "--port", String(WORKER_PORT), "--ip", "127.0.0.1", "--persist-to", persist, "--test-scheduled", ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])],
  { cwd: GUARD_DIR, stdio: ["ignore", "pipe", "pipe"] },
);
let devLog = "";
dev.stdout.on("data", (d) => (devLog += d));
dev.stderr.on("data", (d) => (devLog += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60; i++) {
  try {
    if ((await fetch(`${WORKER}/health`)).ok) break;
  } catch {}
  await sleep(1000);
  if (i === 59) {
    console.error("wrangler dev 가 뜨지 않았습니다\n" + devLog.slice(-2000));
    process.exit(2);
  }
}
const cleanup = () => {
  try {
    dev.kill();
  } catch {}
  server.close();
  try {
    rmSync(persist, { recursive: true, force: true });
  } catch {}
};

// ── 사이트 미들웨어(같은 프로세스) ──
process.env.GUARD_SECRET = SECRET;
process.env.GUARD_REPORT_URL = `${WORKER}/guard-report`;
delete process.env.GUARD_SITE_ORIGIN; // 운영과 같은 함정 주소 바탕(https://day1design.co.kr)
const mw = await import(pathToFileURL(join(SITE_DIR, "middleware.js")).href);
const { classify, mintCanary, readCanary, resolveClientIp, isCloudflareIp, config } = mw;
const middleware = mw.default;

// ── 도구 ──
let pass = 0;
let fail = 0;
const ok = (cond, name, detail = "") => {
  cond ? pass++ : fail++;
  console.log(`${cond ? "  ✓" : "  ✗"} ${name}${cond || !detail ? "" : `  → ${detail}`}`);
};
const hmac = async (msg) => {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Buffer.from(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg))).toString("hex");
};
async function report(body, { sig, ts = String(Date.now()) } = {}) {
  const text = JSON.stringify(body);
  return fetch(`${WORKER}/guard-report`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-guard-ts": ts, "x-guard-sig": sig || (await hmac(`report:${ts}.${text}`)) },
    body: text,
  });
}
const trapReport = async (ip, path = "/.env") => {
  await report({ reason: "trap", site: "day1design", ip, path, ua: "scanner/1.0", kind: "env" });
  await sleep(900);
};
const blockedIps = (prj = P1) =>
  Object.values(fake.vercel[prj] || {}).flatMap((r) => (r.active ? r.conditionGroup.flatMap((g) => g.conditions.flatMap((c) => c.value)) : []));
const admin = (path, init = {}) => fetch(`${WORKER}${path}`, { ...init, headers: { Authorization: `Bearer ${ADMIN}`, ...(init.headers || {}) } });
const unblock = (ip, extra = "") => admin(`/admin/guard/blocks?ip=${encodeURIComponent(ip)}${extra}`, { method: "DELETE" });
const listBlocks = async () => (await (await admin("/admin/guard/blocks")).json()).items || [];
const lastTg = (needle) => [...fake.tg].reverse().find((t) => t.includes(needle)) || "";
const tgWith = (needle) => fake.tg.filter((t) => t.includes(needle)).length;
const cron = async () => {
  await fetch(`${WORKER}/__scheduled?cron=${encodeURIComponent("23 */6 * * *")}`);
  await sleep(1500);
};
const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

/** 미들웨어를 Vercel 처럼 부른다. waitUntil 로 넘긴 신고는 응답 뒤에 끝까지 기다린다. */
async function hit(path, { ua = BROWSER, ip = "60.1.1.21", headers = {}, method = "GET", host = "day1design.co.kr", waitUntil = true } = {}) {
  const jobs = [];
  const req = new Request(`https://${host}${path}`, { method, headers: { "user-agent": ua, "x-real-ip": ip, "x-forwarded-for": ip, ...headers } });
  const res = await middleware(req, waitUntil ? { waitUntil: (p) => jobs.push(p) } : undefined);
  const text = method === "HEAD" ? "" : await res.text();
  await Promise.all(jobs);
  return { status: res.status, text, headers: res.headers };
}

try {
  // ── 1. 분류 · 카나리아 · 접속 주소 ──
  console.log("1. 경로 분류 · 카나리아 · 접속 주소");
  for (const [p, want] of [
    ["/.env", "env"], ["/.env.production", "env"], ["/api/.env", "env"], ["/backend/app.env", "env"], ["/.git/config", "git"],
    ["/config.json", "json"], ["/wp-config.php", "php"], ["/wp-config.php.bak", "php"], ["/config.yml", "yaml"], ["/docker-compose.yml", "yaml"],
    ["/.aws/credentials", "none"], ["/wp-login.php", "none"], ["/xmlrpc.php", "none"], ["/backup.sql", "none"], ["/.git/HEAD", "none"],
    ["/phpmyadmin/", "none"], ["/@vite/client", "none"], ["/@fs/etc/passwd", "none"], ["/__vite_ping", "none"], ["/cgi-bin/luci", "none"],
    ["/etc/passwd", "none"], ["/proc/self/environ", "none"], ["/.vercel/project.json", "none"], ["/privatekey.key", "none"],
    ["/", null], ["/pages/estimates", null], ["/pages/portfolio", null], ["/pages/community-detail", null], ["/lp/all", null],
    ["/r/insta-bio", null], ["/admin/login", null], ["/js/config.js", null], ["/css/main.css", null], ["/data/content.json", null],
    ["/data/community/1.json", null], ["/robots.txt", null], ["/sitemap.xml", null], ["/llms.txt", null], ["/.well-known/security.txt", null],
    ["/api/workflow/state", null], ["/fonts/pretendard.woff2", null], ["/images/portfolio/a/001.webp", null], ["/environment", null],
    ["/dayoneworkflow", null], ["/internal/abc/v1", null],
  ])
    ok(classify(p) === want, `classify ${p} = ${want}`, String(classify(p)));
  {
    const c = await mintCanary(SECRET, "203.0.113.50");
    const r = await readCanary(SECRET, c);
    ok(/^[0-9a-f]{32}$/.test(c) && r?.issuedTo === "203.0.113.50" && Math.abs(r.issuedAt - Date.now()) < 5000, "카나리아 발급 · 검증(받은 주소 · 시각 복원)");
    ok((await readCanary(SECRET, c.slice(0, 31) + (c[31] === "0" ? "1" : "0"))) === null, "한 글자 바뀐 값은 거절");
    ok((await readCanary("other-secret", c)) === null, "다른 비밀키로는 거절");
    const t = await mintCanary(SECRET, "203.0.113.50", Date.now(), "trap");
    ok((await readCanary(SECRET, t, "trap"))?.issuedTo === "203.0.113.50" && (await readCanary(SECRET, t)) === null && (await readCanary(SECRET, c, "trap")) === null, "함정 토큰과 비밀번호 칸 카나리아는 서로 통하지 않음");
    ok(isCloudflareIp("104.16.5.5") && isCloudflareIp("2606:4700::1") && !isCloudflareIp("8.8.8.8") && !isCloudflareIp("172.80.0.1"), "Cloudflare 대역 판정");
    ok(resolveClientIp("104.16.5.5", "51.1.1.1") === "51.1.1.1" && resolveClientIp("52.1.1.1", "8.8.8.8") === "52.1.1.1", "CF-Connecting-IP 는 직전 구간이 Cloudflare 일 때만 사용");
  }

  // ── 2. matcher · 사이트 실제 파일 ──
  console.log("2. matcher 와 사이트 실제 파일");
  const matcherRes = config.matcher.filter((m) => m.startsWith("/(")).map((m) => new RegExp(`^${m}$`));
  const fixed = config.matcher.filter((m) => !m.startsWith("/("));
  ok(fixed.length === 2 && fixed.includes("/middleware.js") && fixed.includes("/internal/:path*"), "matcher 고정 항목은 /middleware.js · /internal/:path* 둘뿐", fixed.join(","));
  const matched = (p) => matcherRes.some((re) => re.test(p)) || p === "/middleware.js" || p === "/internal" || p.startsWith("/internal/");
  const baitPaths = ["/.env", "/.env.production", "/api/.env", "/backend/app.env", "/.git/config", "/config.json", "/wp-config.php", "/wp-config.php.bak", "/config.yml", "/docker-compose.yml", "/.aws/credentials", "/wp-login.php", "/xmlrpc.php", "/backup.sql", "/.git/HEAD", "/phpmyadmin/", "/@vite/client", "/@fs/etc/passwd", "/__vite_ping", "/cgi-bin/luci", "/etc/passwd", "/proc/self/environ", "/.vercel/project.json", "/privatekey.key", "/resources/.env", "/api/v2/.env", "/phpinfo.php.bak"];
  const missed = baitPaths.filter((p) => !matched(p));
  ok(missed.length === 0, `미끼 경로 ${baitPaths.length}개가 모두 matcher 에 걸림`, missed.join(", "));
  // 사이트 실제 파일(배포에 올라가는 것)이 분류 · matcher 에 걸리면 정상 파일이 404 가 된다
  const files = [];
  // site/.vercelignore 의 이름(.env.local · .vercel · .assetsignore · .gitignore)은 어느 폴더에 있어도 배포에 올라가지 않는다
  const ignored = new Set(["node_modules", ".git", ".vercelignore", ...readFileSync(join(SITE_DIR, ".vercelignore"), "utf8").split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"))]);
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      if (ignored.has(name)) continue;
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else files.push("/" + relative(SITE_DIR, full).split(sep).join("/"));
    }
  };
  walk(SITE_DIR);
  const clash = [];
  for (const f of files) {
    if (f === "/middleware.js") continue;
    for (const p of [f, f.replace(/\.html$/, ""), f.replace(/\/index\.html$/, "/")]) if (classify(p) !== null || matched(p)) clash.push(p);
  }
  ok(files.length > 100 && clash.length === 0, `사이트 실제 파일 ${files.length}개 중 미끼로 잡히는 파일 0`, clash.slice(0, 10).join(", "));

  // ── 3. Worker 신고 · 차단 · 알림 ──
  console.log("3. Worker /guard-report · 차단 · 알림");
  ok((await fetch(`${WORKER}/guard-report`)).status === 405, "GET /guard-report 405");
  ok((await fetch(`${WORKER}/guard-report`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status === 401, "서명 없음 401");
  ok((await fetch(`${WORKER}/guard-report`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" })).status === 415, "JSON 아님 415");
  ok((await report({ ip: "203.0.113.7" }, { sig: "0".repeat(64) })).status === 401, "서명 틀림 401");
  ok((await report({ ip: "203.0.113.7" }, { ts: String(Date.now() - 3600e3) })).status === 401, "오래된 시각 401");
  ok(fake.calls.length === 0, "거절된 신고는 외부 호출 0");

  const IP_A = "203.0.113.7";
  ok((await report({ reason: "trap", site: "day1design", ip: IP_A, path: "/.env", ua: "python-requests/2.31 <b>x</b>", kind: "env" })).status === 202, "정상 신고 202");
  await sleep(1500);
  ok(blockedIps().includes(IP_A), "Vercel 규칙에 IP 반영", JSON.stringify(fake.vercel));
  {
    const rule = Object.values(fake.vercel[P1] || {})[0];
    ok(rule?.name === "day1design-guard trap blocklist" && rule.action?.mitigate?.action === "deny" && rule.conditionGroup?.[0]?.conditions?.[0]?.type === "ip_address", "규칙 이름 · deny · ip_address 조건", JSON.stringify(rule));
  }
  ok(fake.tg.length === 0, "미끼 경로 1회째 차단은 바로 알리지 않음(6시간 요약)", fake.tg.join("\n---\n"));

  let before = fake.calls.length;
  await report({ reason: "trap", site: "day1design", ip: IP_A, path: "/.git/config", ua: "x", kind: "git" });
  await report({ reason: "trap", site: "day1design", ip: IP_A, path: "/wp-login.php", ua: "x", kind: "none" });
  await sleep(1000);
  ok(fake.calls.length === before, "같은 IP 재신고: 외부 호출 0(횟수만 올림)", fake.calls.slice(before).join(", "));

  before = fake.calls.length;
  for (const ip of ["192.168.0.10", "127.0.0.1", "104.16.1.1", "48.1.1.200"]) await report({ reason: "trap", site: "day1design", ip, path: "/.env", ua: "x", kind: "env" });
  await sleep(1200);
  ok(!["192.168.0.10", "104.16.1.1", "48.1.1.200"].some((ip) => blockedIps().includes(ip)) && fake.calls.filter((c, i) => i >= before && !c.includes("/tg/")).length === 0, "사설 · 루프백 · Cloudflare 대역 · 허용 목록 주소는 차단하지 않음");
  ok(lastTg("48.1.1.200").includes("차단하지 않았습니다"), "차단하지 않은 주소는 바로 알림");
  before = fake.tg.length;
  await report({ reason: "trap", site: "day1design", ip: "48.1.1.200", path: "/.env", ua: "x", kind: "env" });
  await sleep(800);
  ok(fake.tg.length === before, "같은 허용 주소 알림은 1시간에 한 번(D1 표지)");

  // ── 4. 단계 차단 ──
  console.log("4. 단계 차단(1회 7일 → 2회 30일 → 3회 영구)");
  const IP_E = "46.1.1.1";
  await trapReport(IP_E);
  ok((await listBlocks()).find((x) => x.ip === IP_E)?.block_count === 1 && tgWith(IP_E) === 0, "1회째 7일(바로 알림 없음)");
  ok((await unblock(IP_E)).status === 200 && !blockedIps().includes(IP_E), "해제(DELETE ?ip=) → 규칙에서 빠짐");
  await trapReport(IP_E);
  ok((await listBlocks()).find((x) => x.ip === IP_E)?.block_count === 2 && blockedIps().includes(IP_E) && tgWith(IP_E) === 0, "다시 걸리면 2회째 30일(바로 알림 없음)");
  await unblock(IP_E);
  await trapReport(IP_E);
  {
    const row = (await listBlocks()).find((x) => x.ip === IP_E);
    ok(lastTg(IP_E).includes("차단 영구(3회째") && lastTg(IP_E).includes("해제 없음") && lastTg(IP_E).includes("[데이원 보안/trap]") && row?.permanent === 1, "3회째 영구 → 바로 알림(네임태그 · 해제 없음)", `${lastTg(IP_E)} ${JSON.stringify(row)}`);
  }
  ok((await unblock(IP_E, "&forget=1")).status === 200 && !(await listBlocks()).some((x) => x.ip === IP_E), "forget=1 해제는 기록까지 지움");

  // ── 5. 대역 차단 ──
  console.log("5. 대역 차단(IPv4 /24 · IPv6 /64)");
  const hasRow = async (ip) => (await listBlocks()).some((x) => x.ip === ip);
  await trapReport("47.1.1.10");
  await trapReport("47.1.1.11");
  ok(!(await hasRow("47.1.1.0/24")), "같은 /24 에서 주소 2개까지는 대역을 막지 않음");
  await trapReport("47.1.1.12");
  ok((await hasRow("47.1.1.0/24")) && lastTg("[데이원 보안/range]").includes("47.1.1.0/24") && lastTg("[데이원 보안/range]").includes("주소 3개"), "주소 3개째에 /24 차단 + 바로 알림", lastTg("range"));
  ok(!blockedIps().includes("47.1.1.0/24") && blockedIps().includes("47.1.1.12"), "VERCEL_GUARD_CIDR=0 이면 Vercel 규칙에는 주소만");
  before = fake.calls.length;
  await trapReport("47.1.1.99");
  ok(fake.calls.length === before && (await listBlocks()).find((x) => x.ip === "47.1.1.0/24")?.hits === 2, "차단된 대역의 다른 주소: 외부 호출 0, 대역 횟수만 올림");
  for (const i of [1, 2, 3]) await trapReport(`48.1.1.${i}`);
  ok(!(await hasRow("48.1.1.0/24")) && blockedIps().includes("48.1.1.3"), "허용 목록 주소가 든 대역은 막지 않음(주소는 각각 차단)");
  for (const i of [1, 2, 3]) await trapReport(`2001:db8:1:2::${i}`);
  ok((await hasRow("2001:db8:1:2::/64")) && blockedIps().includes("2001:db8:1:2::3"), "IPv6 는 /64 로 묶음");
  ok((await unblock("47.1.1.0/24")).status === 200 && !(await hasRow("47.1.1.0/24")), "대역 해제(DELETE ?ip=47.1.1.0/24)");

  // ── 6. 미끼 값 사용 · 함정 주소 · 방화벽 실패 ──
  console.log("6. 미끼 값 사용 · 함정 주소 · 방화벽 반영 실패");
  {
    const c = await mintCanary(SECRET, "203.0.113.50");
    await report({ reason: "canary", site: "day1design", ip: "50.1.1.9", path: "/internal/…/api", ua: "x", canary: c });
    await sleep(1200);
    const m = lastTg("[데이원 보안/canary]");
    ok(m.includes("203.0.113.50") && m.includes("50.1.1.9") && m.includes("미끼 발급") && blockedIps().includes("50.1.1.9"), "미끼 값 사용 → 차단 + 바로 알림(발급받은 주소 표시)", m);
    const t = await mintCanary(SECRET, "203.0.113.60", Date.now(), "trap");
    await report({ reason: "trapurl", site: "day1design", ip: "51.1.1.9", path: "/internal/…/v1", ua: "attacker-second-server", canary: t });
    await sleep(1200);
    const n = lastTg("[데이원 보안/trap-url]");
    ok(n.includes("51.1.1.9") && n.includes("203.0.113.60") && blockedIps().includes("51.1.1.9") && !n.includes(t), "함정 주소 → 2차 서버 차단 + 바로 알림(토큰 원문 없음)", n);
  }
  fake.vercelDown = true;
  await trapReport("52.1.1.9");
  fake.vercelDown = false;
  ok(lastTg("52.1.1.9").includes("실패"), "방화벽 반영이 실패하면 1회째 차단도 바로 알림", lastTg("52.1.1.9"));

  // ── 7. 6시간 크론(요약 · 강제 동기화) ──
  console.log("7. 6시간 크론");
  {
    const beforeTg = fake.tg.length;
    await cron();
    const d = fake.tg.slice(beforeTg).find((t) => t.includes("[데이원 보안/digest]")) || "";
    ok(d.includes("새로 막은 주소") && d.includes("/.env") && /새로 막은 주소: \d+건/.test(d), "크론이 묶어 둔 차단을 한 건으로 요약", d);
    ok(blockedIps().includes("52.1.1.9"), "크론 강제 동기화가 실패했던 주소를 규칙에 다시 올림");
    const beforeTg2 = fake.tg.length;
    await cron();
    ok(!fake.tg.slice(beforeTg2).some((t) => t.includes("/digest]")), "새 차단이 없으면 요약을 보내지 않음");
  }

  // ── 8. Worker 정상 경로 · 관리자 ──
  console.log("8. Worker 정상 경로 · 관리자");
  ok((await fetch(`${WORKER}/health`)).status === 200, "/health 200");
  ok((await fetch(`${WORKER}/`)).status === 404 && (await fetch(`${WORKER}/.env`)).status === 404, "등록되지 않은 경로 404");
  ok((await fetch(`${WORKER}/admin/guard/blocks`)).status === 401, "/admin/guard/blocks 무인증 401");
  ok((await fetch(`${WORKER}/admin/guard/blocks`, { headers: { Authorization: `Bearer ${"a".repeat(64)}` } })).status === 401, "틀린 관리자 토큰 401");
  {
    const r = await admin("/admin/guard/blocks?ip=53.1.1.1", { method: "POST" });
    await sleep(300);
    ok(r.status === 200 && blockedIps().includes("53.1.1.1") && (await fetch(`${WORKER}/admin/guard/blocks?ip=53.1.1.2`, { method: "POST" })).status === 401 && !blockedIps().includes("53.1.1.2"), "직접 차단(POST ?ip=)은 관리자 토큰으로만");
    const row = (await listBlocks()).find((x) => x.ip === IP_A);
    ok(!!row && row.hits === 3, "차단 목록: 재신고 횟수 3", JSON.stringify(row));
    const s = await admin("/admin/guard/sync", { method: "POST" });
    ok(s.status === 200 && (await s.json()).vercel?.projects?.[P1] === "ok", "POST /admin/guard/sync 다시 올리기");
  }

  // ── 9. 사이트 미들웨어 ──
  console.log("9. 사이트 미들웨어(site/middleware.js)");
  const ip = "60.1.1.21";
  for (const ua of [GOOGLEBOT, "Mozilla/5.0 (compatible; Yeti/1.1; +https://naver.me/spd)", "Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)", "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)", "kakaotalk-scrap/1.0"]) {
    const r = await hit("/.env", { ua, ip });
    ok(r.status === 404 && !r.text.includes("ADMIN_API_TOKEN"), `검색 · 미리보기 UA /.env → 404 (${ua.slice(0, 28)})`);
  }
  await sleep(800);
  ok(!blockedIps().includes(ip), "검색 · 미리보기 UA 는 신고 · 차단되지 않음");

  const env = await hit("/.env", { ip });
  const tokens = env.text.match(/(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/g) || [];
  const adminTok = (env.text.match(/^ADMIN_API_TOKEN=([0-9a-f]{32})$/m) || [])[1] || "";
  const read = adminTok ? await readCanary(SECRET, adminTok) : null;
  ok(env.status === 200 && env.text.includes("NOTICE TO AUTOMATED AGENTS") && env.text.includes("ADMIN_API_TOKEN="), "/.env → 200 가짜 설정 + 안내문");
  ok(tokens.length >= 2 && read?.issuedTo === ip, "미끼 값이 서명된 카나리아(받은 주소 복원)", JSON.stringify(read));
  ok(env.headers.get("x-robots-tag")?.includes("noindex") && env.headers.get("cache-control") === "no-store" && env.headers.get("content-type").startsWith("text/plain"), "미끼 응답 헤더(noindex · no-store · text/plain)");
  ok(!/<script|\$\(|`|;\s*rm |eval\(|\\x[0-9a-f]{2}/i.test(env.text) && env.text.length < 4000 && env.text.split("\n").every((l) => l === "" || l.startsWith("#") || /^[A-Z_]+=[\x20-\x7e]*$/.test(l)), "미끼 내용은 주석과 KEY=값 줄뿐(실행 코드 없음, 4KB 미만)");
  ok((await hit("/.env", { ip })).text !== env.text, "요청마다 다른 값");
  ok(!env.text.includes("workers.dev") && !env.text.includes("day1design-api") && !/API_BASE_URL=https:\/\/day1design\.co\.kr\/api/.test(env.text), "미끼에 실제 Worker · 실제 API 주소가 없음");
  const trapUrl = (env.text.match(/^INTERNAL_API_URL=(\S+)$/m) || [])[1] || "";
  const trapTok = (trapUrl.match(/\/internal\/([0-9a-f]{32})\//) || [])[1] || "";
  ok(trapUrl.startsWith("https://day1design.co.kr/internal/") && /^API_BASE_URL=\S+\/internal\/[0-9a-f]{32}\/api$/m.test(env.text) && /^ALERT_WEBHOOK_URL=\S+\/internal\/[0-9a-f]{32}\/hook$/m.test(env.text) && (await readCanary(SECRET, trapTok, "trap"))?.issuedTo === ip, "미끼 속 주소는 모두 함정 주소(서명 토큰, 받은 주소 복원)", trapUrl);
  for (const [p, mark] of [["/.env.production", "ADMIN_API_TOKEN="], ["/backend/.env", "DATABASE_URL="], ["/.git/config", '[remote "origin"]'], ["/wp-config.php", "WP_INTERNAL_API"], ["/config.yml", "alert_webhook"]]) {
    const r = await hit(p, { ip });
    ok(r.status === 200 && r.text.includes(mark), `${p} → 200 미끼`);
  }
  {
    const r = await hit("/config.json", { ip });
    let j = null;
    try {
      j = JSON.parse(r.text);
    } catch {}
    ok(r.status === 200 && j?._notice?.includes("decoy") && !!(await readCanary(SECRET, j.adminApiToken)) && /\/internal\/[0-9a-f]{32}\/v1$/.test(j.internalApiUrl), "/config.json → 200 올바른 JSON 미끼");
  }
  {
    const g = await hit("/.git/config", { ip });
    const remote = (g.text.match(/url = (\S+)/) || [])[1] || "";
    ok(/^https:\/\/deploy:[0-9a-f]{32}@day1design\.co\.kr\/internal\/[0-9a-f]{32}\/git\//.test(remote), "git 미끼의 원격 주소도 함정 주소", remote);
  }
  for (const p of ["/.aws/credentials", "/wp-login.php", "/xmlrpc.php", "/backup.sql", "/.git/HEAD", "/phpmyadmin/index.php", "/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php", "/@vite/client", "/__vite_ping", "/cgi-bin/luci"])
    ok((await hit(p, { ip })).status === 404, `${p} → 404(내용 없음, 신고만)`);
  {
    const h = await hit("/.env", { ip, method: "HEAD" });
    ok(h.status === 200 && h.text === "", "HEAD 는 본문 없이 200");
  }
  await sleep(2000);
  ok(blockedIps().includes(ip), "사이트 → Worker 신고 → 규칙에 IP 반영");
  {
    const reports = fake.calls.length;
    for (let i = 0; i < 5; i++) await hit("/.env", { ip: "60.1.1.22" });
    await sleep(1500);
    const vercelCalls = fake.calls.slice(reports).filter((c) => c.includes("/vercel/")).length;
    ok(blockedIps().includes("60.1.1.22") && vercelCalls <= 3, "같은 IP 미끼 5번 → 신고 1번(10분 간격), Vercel 반영 1번", `vercel calls ${vercelCalls}`);
  }
  {
    const tool = "61.1.2.21";
    const r = await hit("/.env", { ua: "python-requests/2.31", ip: tool });
    const grok = "61.1.3.21";
    const g = await hit("/.env", { ua: "Mozilla/5.0 (compatible; GrokBot/1.0; +https://x.ai)", ip: grok });
    await sleep(1500);
    ok(r.status === 200 && blockedIps().includes(tool), "도구 UA(python-requests) 스캐너도 미끼를 받고 차단됨");
    ok(g.status === 200 && blockedIps().includes(grok), "이름만 단 AI 봇(GrokBot) 스캐너도 차단됨(폴라애드 목록과 다른 점)");
  }
  {
    const viaAdmin = "61.1.4.21";
    const r = await hit("/.env", { host: "admin.day1design.co.kr", ip: viaAdmin });
    await sleep(1200);
    ok(r.status === 200 && blockedIps().includes(viaAdmin), "관리자 호스트(admin.day1design.co.kr)의 미끼 경로도 같은 처리");
  }
  {
    const nw = "61.1.5.21";
    const r = await hit("/.env", { ip: nw, waitUntil: false });
    await sleep(1200);
    ok(r.status === 200 && blockedIps().includes(nw), "waitUntil 이 없는 실행 환경에서도 신고가 끝남");
  }

  // 미끼에서 꺼낸 함정 주소로 다른 서버가 접속 → 그 서버가 차단된다
  {
    const second = "71.1.1.5";
    const tr = await hit(new URL(trapUrl).pathname, { ua: "attacker-second-server", ip: second });
    await sleep(1500);
    ok(tr.status === 401 && tr.text === '{"ok":false}' && blockedIps().includes(second) && lastTg("[데이원 보안/trap-url]").includes(second) && lastTg("[데이원 보안/trap-url]").includes(ip), "함정 주소로 접속한 2차 주소 차단 + 알림(미끼를 받은 주소 표시)", `${tr.status} ${tr.text} ${lastTg("trap-url")}`);
    const wrong = "71.1.2.5";
    const c = await mintCanary(SECRET, "203.0.113.70");
    const a = await hit(`/internal/${"0".repeat(32)}/v1`, { ip: wrong });
    const b = await hit(`/internal/${c}/v1`, { ip: wrong });
    const d = await hit("/internal/hello", { ip: wrong });
    await sleep(1200);
    ok(a.status === 404 && b.status === 404 && d.status === 404 && !blockedIps().includes(wrong), "틀린 토큰 · 비밀번호 칸 카나리아 · 토큰 아닌 /internal 경로는 404, 차단 없음");
  }
  {
    const a = await hit("/.env", { ip: "104.16.5.5", headers: { "cf-connecting-ip": "81.1.1.1" } });
    const b = await hit("/.env", { ip: "91.1.1.1", headers: { "cf-connecting-ip": "8.8.8.8" } });
    const who = async (t) => (await readCanary(SECRET, (t.match(/ADMIN_API_TOKEN=([0-9a-f]{32})/) || [])[1] || ""))?.issuedTo;
    await sleep(1500);
    ok((await who(a.text)) === "81.1.1.1" && blockedIps().includes("81.1.1.1") && !blockedIps().includes("104.16.5.5"), "프록시 뒤: 방문자 주소로 신고(Cloudflare 주소는 차단하지 않음)");
    ok((await who(b.text)) === "91.1.1.1" && !blockedIps().includes("8.8.8.8"), "프록시 없이 위조한 CF-Connecting-IP 는 무시");
  }
  ok((await hit("/middleware.js")).status === 404, "/middleware.js 원문은 내려주지 않음");
  ok((await hit("/.well-known/security.txt")).status === 404 && !(await hit("/.well-known/security.txt")).text.includes("NOTICE"), "/.well-known 은 미끼 아님");
  {
    const saved = process.env.GUARD_SECRET;
    delete process.env.GUARD_SECRET;
    const r = await hit("/.env", { ip: "62.1.1.1" });
    const t = await hit(new URL(trapUrl).pathname, { ip: "62.1.1.2" });
    process.env.GUARD_SECRET = saved;
    await sleep(800);
    ok(r.status === 404 && t.status === 404 && !blockedIps().includes("62.1.1.1"), "GUARD_SECRET 이 없으면 장치가 꺼짐(404, 신고 없음)");
  }
} catch (e) {
  fail++;
  console.log("  ✗ 실행 중 오류: " + (e?.stack || e));
}

console.log(`\n결과: 통과 ${pass} · 실패 ${fail} · 가짜 외부 호출 ${fake.calls.length}건(Vercel ${fake.calls.filter((c) => c.includes("/vercel/")).length} · 텔레그램 ${fake.tg.length})`);
if (process.env.GUARD_CHECK_DUMP) console.log(fake.tg.join("\n────\n"));
cleanup();
process.exit(fail ? 1 : 0);
