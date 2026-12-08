// 운영 중인 메인 사이트(Vercel day1design) 배포본과 똑같은 파일 묶음을 만들고, 이번 변경 파일만 더한다.
// main 작업 트리에는 아직 배포하지 않은 변경이 섞여 있어 그대로 올리면 안 된다(메모 project_deploy_targets).
// 원본: .workspace/meta-campaign-20261102/tools/make-stage.cjs(2026-11-02 /lp 배포). 운영 배포 id 와 변경 파일을 인자로 받게 바꿨다.
//
// 실행: VERCEL_TOKEN=… LIVE_DPL=dpl_… CHANGED=site/middleware.js node scripts/vercel-stage-live.cjs <빈 폴더>
//   → <빈 폴더> 에 운영본 + 변경 파일, <빈 폴더>-expected.json 에 배포 뒤 대조할 파일 해시(sha1)를 쓴다.
//   이어서 그 폴더에서 `vercel deploy --prod --token …` 을 실행한다(.vercel/project.json 을 함께 복사한다).
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const T = process.env.VERCEL_TOKEN;
const TEAM = "team_fuEnkCHCSVhgGlS7m39Jhz1e";
const LIVE = process.env.LIVE_DPL;
const REPO = path.resolve(__dirname, "..");
const STAGE = process.argv[2];
const CHANGED = String(process.env.CHANGED || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
if (!T || !LIVE || !STAGE || !CHANGED.length) {
  console.log("FAIL VERCEL_TOKEN · LIVE_DPL · CHANGED · 폴더 인자가 필요합니다");
  process.exit(1);
}
const api = async (u, raw) => {
  const r = await fetch("https://api.vercel.com" + u + (u.includes("?") ? "&" : "?") + "teamId=" + TEAM, {
    headers: { Authorization: "Bearer " + T },
  });
  if (!r.ok) throw new Error(u + " " + r.status);
  return raw ? Buffer.from(await r.arrayBuffer()) : r.json();
};
const sha1 = (b) => crypto.createHash("sha1").update(b).digest("hex");
(async () => {
  if (fs.existsSync(STAGE) && fs.readdirSync(STAGE).length) throw new Error("빈 폴더가 아님: " + STAGE);
  const tree = await api(`/v6/deployments/${LIVE}/files`);
  const files = [];
  const walk = (n, q) => {
    for (const x of n) {
      const z = q ? q + "/" + x.name : x.name;
      if (x.type === "directory") walk(x.children || [], z);
      // out/ 은 Vercel 이 빌드한 결과물(11-13 부터 생긴 out/middleware 함수 등)이라 소스가 아니다. 다시 빌드되므로 복제하지 않는다
      else if (!z.startsWith("out/")) files.push([z.replace(/^src\//, ""), x.uid]);
    }
  };
  walk(tree, "");
  let fromRepo = 0;
  let fromLive = 0;
  for (const [rel, uid] of files) {
    if (CHANGED.includes(rel)) continue;
    const local = path.join(REPO, rel);
    let buf = fs.existsSync(local) ? fs.readFileSync(local) : null;
    if (buf && sha1(buf) === uid) fromRepo++;
    else {
      // 운영본과 다른 로컬 파일은 운영본 그대로 받아 쓴다
      const got = await api(`/v7/deployments/${LIVE}/files/${uid}`, true);
      let data = got;
      try {
        const j = JSON.parse(got.toString("utf8"));
        if (j && typeof j.data === "string") data = Buffer.from(j.data, "base64");
      } catch (e) {}
      if (sha1(data) !== uid) throw new Error("운영본 내려받기 해시 불일치: " + rel);
      buf = data;
      fromLive++;
    }
    fs.mkdirSync(path.dirname(path.join(STAGE, rel)), { recursive: true });
    fs.writeFileSync(path.join(STAGE, rel), buf);
  }
  for (const rel of CHANGED) {
    fs.mkdirSync(path.dirname(path.join(STAGE, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO, rel), path.join(STAGE, rel));
  }
  fs.mkdirSync(path.join(STAGE, ".vercel"), { recursive: true });
  fs.copyFileSync(path.join(REPO, ".vercel/project.json"), path.join(STAGE, ".vercel/project.json"));
  const expected = Object.fromEntries(files.map(([r, u]) => [r, u]));
  for (const rel of CHANGED) expected[rel] = sha1(fs.readFileSync(path.join(STAGE, rel)));
  fs.writeFileSync(STAGE + "-expected.json", JSON.stringify(expected));
  console.log(
    `운영본 파일 ${files.length}개 (저장소 일치 ${fromRepo} · 운영본에서 받음 ${fromLive}) + 이번 변경 ${CHANGED.length}개 → 총 ${Object.keys(expected).length}개`,
  );
})().catch((e) => {
  console.log("FAIL", e.message);
  process.exit(1);
});
