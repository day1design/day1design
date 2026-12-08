#!/usr/bin/env bash
# 데이원 스캐너 · 크롤링 방어 운영 반영(2026-11-13). 로컬 구현 · 검증(guard-check.mjs 137개 통과)은 끝났고, 이 스크립트가 운영을 바꾼다.
# 실행:   bash /f/day1design_homepage/workers/guard/scripts/apply.sh            반영(다시 실행해도 된다)
#         bash …/apply.sh status     지금 상태만 읽기(바꾸지 않는다)
#         bash …/apply.sh rollback   차단 목록 규칙을 끄고, 메인 사이트를 반영 직전 운영 배포로 되돌린다
#
# 바꾸는 외부 설정(견적 접수 Worker day1design-api · 접수 D1 은 건드리지 않는다):
#   ① D1 day1design-guard 생성 + 스키마, Worker day1design-guard 배포 + 시크릿
#      (GUARD_SECRET · GUARD_ADMIN_TOKEN 은 site/.env.local 에 없으면 만들어 넣는다. 인프라봇은 데이원 인프라봇과 같은 봇 · 채널인지 확인한 뒤 쓴다)
#   ② Vercel day1design 프로젝트 환경변수 GUARD_SECRET(production, sensitive)
#   ③ 메인 사이트: 지금 운영 배포본을 그대로 복제하고 site/middleware.js 만 더해 운영 배포(main 푸시 금지: 자동 운영 배포가 미커밋 운영 변경을 되돌린다)
#   ④ Vercel 방화벽 사용자 규칙 「day1design-guard trap blocklist」(Worker 가 만든다. Hobby 는 사용자 규칙 3개까지라 이것 하나만 쓴다)
#   ⑤ 확인: 홈 · 견적 · 랜딩 · 관리자 · robots · sitemap · 단축링크(브라우저 · Googlebot), 미끼 · 함정 주소, 문서용 시험 주소 차단 → 해제
# 스캐너 경로는 호스트당 2건만 보낸다. 이 PC 주소는 허용 목록이라 차단되지 않는다.
set -euo pipefail
MODE="${1:-apply}"
ROOT=/f/day1design_homepage
GW=$ROOT/workers/guard
WR="node $ROOT/worker/node_modules/wrangler/bin/wrangler.js"
TEAM=team_fuEnkCHCSVhgGlS7m39Jhz1e
PRJ=prj_3Il3d4tAP1SalDgSQT9X63ncQmRF
OFFICE_IP=182.214.41.78
INFRA_BOT_ID=8615678717          # 데이원 인프라봇(bas263thBot, 메모 project_infra_telegram_bot)
INFRA_CHAT=-1004487628453
GUARD=https://day1design-guard.day1design-co.workers.dev
SITE=https://day1design.co.kr
ADMIN_SITE=https://admin.day1design.co.kr
TEST_IP=203.0.113.77
STATE_FILE=$ROOT/.workspace/guard-apply-state.json
BROWSER="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
GOOGLEBOT="Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
TRAP_RULE="day1design-guard trap blocklist"

cd $ROOT
set -a && . ./site/.env.local && set +a
unset CLOUDFLARE_API_TOKEN
VT="$VERCEL_TOKEN"

vapi() { curl -s -m 30 "https://api.vercel.com$1$( [[ "$1" == *\?* ]] && echo "&" || echo "?" )teamId=$TEAM" -H "Authorization: Bearer $VT" "${@:2}"; }
fw_get() { vapi "/v1/security/firewall/config/active?projectId=$PRJ"; }
code() { curl -s -o /dev/null -m 20 -w '%{http_code}' "$@"; }
alias_dpl() { vapi "/v4/aliases/$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).deploymentId||"")}catch{}})'; }

show_status() {
  echo "── Worker"
  printf "   %s/health %s · /guard-report GET %s(405) · 무인증 관리 %s(401)\n" "$GUARD" "$(code $GUARD/health)" "$(code $GUARD/guard-report)" "$(code $GUARD/admin/guard/blocks)"
  echo "── Vercel 방화벽(규칙 이름 · 켜짐 · 막는 주소 수)"
  fw_get | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let j={};try{j=JSON.parse(s)}catch{};console.log("   "+((j.rules||[]).map(r=>r.name+"="+(r.active?"켜짐":"꺼짐")+"("+r.conditionGroup.flatMap(g=>g.conditions.flatMap(c=>Array.isArray(c.value)?c.value:[c.value])).length+")").join(" · ")||"규칙 없음"))})'
  echo "── 환경변수 GUARD_SECRET(production): $(vapi "/v10/projects/$PRJ/env" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const e=(JSON.parse(s).envs||[]).find(x=>x.key==="GUARD_SECRET"&&x.target.includes("production"));process.stdout.write(e?"있음("+e.type+")":"없음")})')"
  echo "── 운영 배포: day1design.co.kr $(alias_dpl day1design.co.kr) · admin $(alias_dpl admin.day1design.co.kr)"
  printf "── 미들웨어: /.env(Googlebot UA) %s(404면 정상) · 틀린 함정 주소 %s(404)\n" "$(code -A "$GOOGLEBOT" $SITE/.env)" "$(code -A "$BROWSER" $SITE/internal/00000000000000000000000000000000/v1)"
  [ -n "${GUARD_ADMIN_TOKEN:-}" ] && echo "── 차단 목록: $(curl -s -m 15 $GUARD/admin/guard/blocks -H "Authorization: Bearer $GUARD_ADMIN_TOKEN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write("활성 "+j.total+"건")}catch{process.stdout.write("읽기 실패")}})')"
  return 0
}

if [ "$MODE" = status ]; then show_status; exit 0; fi

if [ "$MODE" = rollback ]; then
  PREV=$(node -e 'try{process.stdout.write(require(process.argv[1]).prevDeployment||"")}catch{}' "$STATE_FILE")
  echo "되돌리기: 차단 목록 규칙 끔 · 메인 사이트를 반영 직전 운영 배포(${PREV:-기록 없음})로"
  BODY=$(fw_get | NAME="$TRAP_RULE" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=(JSON.parse(s).rules||[]).find(x=>x.name===process.env.NAME);if(!r)return;process.stdout.write(JSON.stringify({action:"rules.update",id:r.id,value:{name:r.name,description:r.description||"",active:false,conditionGroup:r.conditionGroup,action:r.action}}))})')
  [ -n "$BODY" ] && echo "   규칙 끔: $(curl -s -o /dev/null -w '%{http_code}' -m 20 -X PATCH "https://api.vercel.com/v1/security/firewall/config?projectId=$PRJ&teamId=$TEAM" -H "Authorization: Bearer $VT" -H 'Content-Type: application/json' -d "$BODY")"
  if [ -n "$PREV" ]; then
    vercel rollback "$PREV" --yes --token "$VT" --scope "$TEAM" 2>&1 | tail -2 | sed 's/^/   /' || true
  fi
  echo "   Worker 는 신고가 없으면 규칙을 다시 켜지 않는다(미들웨어가 빠진 배포에서는 신고가 오지 않는다)"
  show_status; exit 0
fi

echo "⓪ 사전 확인"
WHO=$(cd $GW && $WR whoami 2>&1 || true)
[[ "$WHO" == *"$CLOUDFLARE_ACCOUNT_ID"* ]] || { echo "   ✗ wrangler 계정이 site/.env.local CLOUDFLARE_ACCOUNT_ID 와 다릅니다. 멈춥니다"; exit 1; }
[ "$(code "https://api.vercel.com/v9/projects/$PRJ?teamId=$TEAM" -H "Authorization: Bearer $VT")" = 200 ] || { echo "   ✗ Vercel 토큰으로 $PRJ 를 읽지 못했습니다. 멈춥니다"; exit 1; }
for u in "$SITE/" "$SITE/pages/estimates" "$ADMIN_SITE/admin/login"; do
  [ "$(code -A "$BROWSER" "$u")" = 200 ] || { echo "   ✗ 시작 전인데 $u 가 200 이 아닙니다. 멈춥니다"; exit 1; }
done
MYIP=$(curl -4 -s -m 10 https://cloudflare.com/cdn-cgi/trace | sed -n 's/^ip=//p')
[ "$MYIP" = "$OFFICE_IP" ] || { echo "   ✗ 이 PC 공인 IP($MYIP)가 스크립트의 OFFICE_IP 와 다릅니다. OFFICE_IP 를 고치고 다시 실행합니다"; exit 1; }
LIVE=$(alias_dpl day1design.co.kr)
LIVE_ADMIN=$(alias_dpl admin.day1design.co.kr)
[ -n "$LIVE" ] && [ "$LIVE" = "$LIVE_ADMIN" ] || { echo "   ✗ 메인($LIVE)과 관리자($LIVE_ADMIN) 운영 배포가 다릅니다. 멈춥니다"; exit 1; }
echo "   ✓ Cloudflare 계정 · Vercel 프로젝트 · 홈/견적/관리자 200 · 사무실 IP · 운영 배포 $LIVE"

# 시크릿 두 개: site/.env.local 에 없으면 만든다(값은 화면에 내지 않는다. .env* 는 .gitignore 대상)
if [ -z "${GUARD_SECRET:-}" ] || [ -z "${GUARD_ADMIN_TOKEN:-}" ]; then
  GUARD_SECRET=$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')
  GUARD_ADMIN_TOKEN=$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')
  printf '\n# 스캐너 방어 day1design-guard (2026-11-13, workers/guard/README.md)\nGUARD_SECRET=%s\nGUARD_ADMIN_TOKEN=%s\n' "$GUARD_SECRET" "$GUARD_ADMIN_TOKEN" >> site/.env.local
  echo "   site/.env.local 에 GUARD_SECRET · GUARD_ADMIN_TOKEN 추가(길이 ${#GUARD_SECRET} · ${#GUARD_ADMIN_TOKEN})"
fi

echo "① D1 · Worker day1design-guard"
cd $GW
DBID=$($WR d1 list --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const d=JSON.parse(s).find(x=>x.name==="day1design-guard");process.stdout.write(d?d.uuid:"")}catch{}})')
if [ -z "$DBID" ]; then
  $WR d1 create day1design-guard --location apac 2>&1 | grep -E "Successfully|rror" | sed 's/^/   /' || true
  DBID=$($WR d1 list --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const d=JSON.parse(s).find(x=>x.name==="day1design-guard");process.stdout.write(d?d.uuid:"")}catch{}})')
fi
[ -n "$DBID" ] || { echo "   ✗ D1 id 를 얻지 못했습니다. 멈춥니다"; exit 1; }
sed -i "s/^database_id = .*/database_id = \"$DBID\"/" wrangler.toml
$WR d1 execute day1design-guard --remote --file=schema.sql 2>&1 | grep -E "Executed|rror" | sed 's/^/   /' || true
$WR deploy 2>&1 | grep -E "Uploaded|Deployed|Current Version ID|schedule|rror" | sed 's/^/   /' || true
# 인프라봇: 나라똔 .env.local 의 값이 데이원 인프라봇(같은 봇 · 채널)일 때만 쓴다. 통째로 source 하면 BOM · 따옴표 없는 값 때문에 실패한다.
INFRA_LINES=$(grep -E '^(TELEGRAM_INFRA_BOT_TOKEN|TELEGRAM_INFRA_CHAT_ID)=' /f/2026_naraddon/.env.local | tr -d '\r' | sed 's/^\xEF\xBB\xBF//')
INFRA_TOKEN=$(eval "$INFRA_LINES"; printf "%s" "${TELEGRAM_INFRA_BOT_TOKEN:-}")
INFRA_CHAT_SRC=$(eval "$INFRA_LINES"; printf "%s" "${TELEGRAM_INFRA_CHAT_ID:-}")
[ "${INFRA_TOKEN%%:*}" = "$INFRA_BOT_ID" ] && [ "$INFRA_CHAT_SRC" = "$INFRA_CHAT" ] || { echo "   ✗ 인프라봇 값이 데이원 인프라봇($INFRA_BOT_ID · $INFRA_CHAT)과 다릅니다. 멈춥니다"; exit 1; }
SECRETS=$(mktemp)
INFRA_TOKEN="$INFRA_TOKEN" GUARD_SECRET="$GUARD_SECRET" GUARD_ADMIN_TOKEN="$GUARD_ADMIN_TOKEN" node -e '
const e=process.env,t=(v)=>String(v||"").trim();
const s={GUARD_SECRET:t(e.GUARD_SECRET),GUARD_ADMIN_TOKEN:t(e.GUARD_ADMIN_TOKEN),VERCEL_FW_TOKEN:t(e.VERCEL_TOKEN),VERCEL_GUARD_TEAM:"'$TEAM'",
VERCEL_GUARD_PROJECTS:"'$PRJ'",GUARD_ALLOW_IPS:"'$OFFICE_IP'",INFRA_BOT_TOKEN:t(e.INFRA_TOKEN),INFRA_CHAT_ID:"'$INFRA_CHAT'",VERCEL_GUARD_CIDR:"0"};
for(const [k,v] of Object.entries(s)){if(!v){console.error("   ✗ 빈 값: "+k);process.exit(1)}console.error("   "+k.padEnd(22)+" 길이 "+v.length)}
process.stdout.write(JSON.stringify(s));' > "$SECRETS"
$WR secret bulk "$SECRETS" 2>&1 | grep -E "Success|Finished|rror" | sed 's/^/   /' || true
rm -f "$SECRETS"
sleep 3
printf "   /health %s · /guard-report GET %s(405) · 서명 없는 신고 %s(401) · 무인증 관리 %s(401)\n" \
  "$(code $GUARD/health)" "$(code $GUARD/guard-report)" \
  "$(code -X POST -H 'Content-Type: application/json' -d '{}' $GUARD/guard-report)" "$(code $GUARD/admin/guard/blocks)"
# 규칙을 먼저 만들어 둔다(막을 주소가 없으면 문서용 주소 하나로 채운 꺼진 규칙). Hobby 에서 ip_address 목록 조건이 받아지는지 여기서 확인된다.
SYNC=$(curl -s -m 30 -X POST $GUARD/admin/guard/sync -H "Authorization: Bearer $GUARD_ADMIN_TOKEN")
echo "   규칙 동기화: $SYNC"
[[ "$SYNC" == *'"ok"'* ]] || { echo "   ✗ Vercel 방화벽 규칙을 만들지 못했습니다. 사이트는 바꾸지 않고 멈춥니다"; exit 1; }

echo "② Vercel 환경변수 GUARD_SECRET(production, sensitive)"
cd $ROOT
ENVRES=$(GUARD_SECRET="$GUARD_SECRET" node -e 'process.stdout.write(JSON.stringify({key:"GUARD_SECRET",value:process.env.GUARD_SECRET,type:"sensitive",target:["production"]}))' | \
  curl -s -m 30 -X POST "https://api.vercel.com/v10/projects/$PRJ/env?upsert=true&teamId=$TEAM" -H "Authorization: Bearer $VT" -H 'Content-Type: application/json' --data-binary @- | \
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j.error?"실패 "+j.error.code:"저장")}catch{process.stdout.write("응답 해석 실패")}})')
echo "   GUARD_SECRET: $ENVRES"
[ "$ENVRES" = "저장" ] || { echo "   ✗ 환경변수 저장 실패. 사이트는 바꾸지 않고 멈춥니다"; exit 1; }

echo "③ 메인 사이트: 운영본 복제 + site/middleware.js → 운영 배포"
mkdir -p $ROOT/.workspace
node -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({prevDeployment:process.argv[2],at:new Date().toISOString()},null,2))' "$STATE_FILE" "$LIVE"
STAGE=$(mktemp -d)/stage
LIVE_DPL="$LIVE" CHANGED=site/middleware.js node $ROOT/scripts/vercel-stage-live.cjs "$STAGE" | sed 's/^/   /'
[ -f "$STAGE/site/middleware.js" ] || { echo "   ✗ 복제 폴더 준비 실패. 멈춥니다"; exit 1; }
LOG=$(mktemp)
( cd "$STAGE" && vercel deploy --prod --yes --token "$VT" > "$LOG" 2>&1 ) || true
NEW_URL=$(grep -oE 'https://[a-z0-9-]+\.vercel\.app' "$LOG" | head -1 || true)
[ -n "$NEW_URL" ] || { echo "   ✗ 배포 주소를 얻지 못했습니다(로그 $LOG). 멈춥니다"; exit 1; }
NEW=$(vapi "/v13/deployments/${NEW_URL#https://}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.id||"")+" "+(j.readyState||""))})')
echo "   새 배포 $NEW"
[[ "$NEW" == *READY ]] || { echo "   ✗ 새 배포가 READY 가 아닙니다. 멈춥니다(되돌리기: apply.sh rollback)"; exit 1; }
NEW_ID=${NEW%% *}
# 파일 해시 대조(운영본 그대로 + middleware.js)
EXP="$STAGE-expected.json" NEW_ID="$NEW_ID" VT="$VT" TEAM="$TEAM" node -e '
const exp=require(process.env.EXP);(async()=>{const r=await fetch(`https://api.vercel.com/v6/deployments/${process.env.NEW_ID}/files?teamId=${process.env.TEAM}`,{headers:{Authorization:"Bearer "+process.env.VT}});
const tree=await r.json();const got={};const walk=(n,q)=>{for(const x of n){const z=q?q+"/"+x.name:x.name;if(x.type==="directory")walk(x.children||[],z);else got[z.replace(/^src\//,"")]=x.uid}};walk(tree,"");
const diff=Object.keys(exp).filter(k=>got[k]!==exp[k]);const extra=Object.keys(got).filter(k=>!(k in exp)&&!k.startsWith(".vercel"));
console.log("   파일 대조: 기대 "+Object.keys(exp).length+"개 · 다름 "+diff.length+" · 추가 "+extra.length+(diff.length?" ("+diff.slice(0,5).join(", ")+")":""));})()'
sleep 5
printf "   운영 별칭: day1design.co.kr %s · admin %s (새 배포 %s)\n" "$(alias_dpl day1design.co.kr)" "$(alias_dpl admin.day1design.co.kr)" "$NEW_ID"

echo "④ 확인(정상 방문 · 접수 경로)"
printf "   홈 %s · 홈(Googlebot) %s · 견적 %s · 랜딩 /lp/all %s · 포트폴리오 %s · robots %s · sitemap %s · 관리자 로그인 %s\n" \
  "$(code -A "$BROWSER" $SITE/)" "$(code -A "$GOOGLEBOT" $SITE/)" "$(code -A "$BROWSER" $SITE/pages/estimates)" "$(code -A "$BROWSER" $SITE/lp/all)" \
  "$(code -A "$BROWSER" $SITE/pages/portfolio)" "$(code $SITE/robots.txt)" "$(code $SITE/sitemap.xml)" "$(code -A "$BROWSER" $ADMIN_SITE/admin/login)"
printf "   정적 파일 css %s · js %s · /middleware.js %s(404) · /.well-known/x %s(404)\n" \
  "$(code -A "$BROWSER" $SITE/css/main.css)" "$(code -A "$BROWSER" $SITE/js/config.js)" "$(code -A "$BROWSER" $SITE/middleware.js)" "$(code -A "$BROWSER" $SITE/.well-known/x)"
echo "⑤ 확인(미끼 · 함정 주소 · 차단 흐름)"
printf "   /.env(Googlebot UA) %s(404)" "$(code -4 -A "$GOOGLEBOT" $SITE/.env)"
BAIT=$(curl -4 -s -m 20 -A "$BROWSER" $SITE/.env)
printf " · /.env 안내문 %s건(1) · 함정 주소 %s개(4)\n" "$(printf "%s" "$BAIT" | grep -c 'NOTICE TO AUTOMATED AGENTS' || true)" \
  "$(printf "%s" "$BAIT" | grep -cE '^(API_BASE_URL|INTERNAL_API_URL|DB_CONSOLE_URL|ALERT_WEBHOOK_URL)=https://day1design\.co\.kr/internal/[0-9a-f]{32}/' || true)"
TRAP=$(printf "%s" "$BAIT" | sed -n 's/^INTERNAL_API_URL=//p')
printf "   함정 주소 %s(401) · /internal 틀린 토큰 %s(404)\n" "$([ -n "$TRAP" ] && code -4 -A "$BROWSER" "$TRAP" || echo 없음)" "$(code -4 -A "$BROWSER" $SITE/internal/00000000000000000000000000000000/v1)"
echo "   시험 주소 $TEST_IP: 직접 차단 → Vercel 규칙 반영 → 기록까지 해제"
curl -s -o /dev/null -m 30 -X POST "$GUARD/admin/guard/blocks?ip=$TEST_IP" -H "Authorization: Bearer $GUARD_ADMIN_TOKEN"
sleep 5
echo "   차단 뒤 규칙에 시험 주소: $(fw_get | grep -c "$TEST_IP" | sed 's/^0$/✗ 없음/;s/^[1-9].*/✓ 있음/')"
curl -s -o /dev/null -m 30 -X DELETE "$GUARD/admin/guard/blocks?ip=$TEST_IP&forget=1" -H "Authorization: Bearer $GUARD_ADMIN_TOKEN"
sleep 5
echo "   해제 뒤 규칙에 시험 주소: $(fw_get | grep -c "$TEST_IP" | sed 's/^0$/✓ 없음/;s/^[1-9].*/✗ 남음/')"
show_status
echo "끝. 인프라봇 채널에 [데이원 보안/trap] 「차단하지 않았습니다」 알림 1건(이 PC 주소)이 왔는지 확인합니다."
echo "되돌리기: bash $GW/scripts/apply.sh rollback"
