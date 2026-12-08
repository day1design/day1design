# day1design-guard: 스캐너 · 크롤링 방어 (2026-11-13)

세움랩 · 위드오너(`F:\kimyounghee\seumlab`)와 폴라애드(`polarad_frontend` workers/guard)에 설치한 장치를 데이원에 옮겼습니다.
검색엔진 · AI 검색 · 링크 미리보기 로봇과 일반 방문 · 견적 접수는 막지 않습니다. 견적 접수 Worker(`day1design-api`) · 접수 D1 과는 코드를 나누지 않습니다.

## 구성

| 층 | 위치 | 하는 일 |
| --- | --- | --- |
| api 호스트 엣지 규칙 | Cloudflare 존 day1design.co.kr 사용자 규칙 `[edge-guard api.day1design.co.kr]` (id `e06d85bc24f24d889ccdd399391dabed`, 2026-11-13 적용) | `/api`, `/api/…`, `/r/…` 만 Worker 로 보냅니다. 나머지 경로와 점(`.`)이 든 경로는 Cloudflare 가 403 으로 막습니다(직원 앱 설치 파일 `/api/mobile/app-update/artifacts/…apk` 는 예외) |
| 미끼 · 함정 주소 | `site/middleware.js` (Vercel Routing Middleware, Edge) | matcher 에 걸린 경로에서만 실행됩니다. `/.env` · `/.git/config` · `wp-config.php` 등에는 요청마다 서명한 가짜 설정 파일(카나리아 값)을 주고 그 밖의 탐색 경로에는 404 를 줍니다. 미끼 속 주소는 모두 함정 주소(`/internal/<토큰>/…`)이며 접속하면 401 과 함께 신고합니다 |
| 신고 · 차단 | `workers/guard` (Worker `day1design-guard`, D1 `day1design-guard`) | 서명된 신고만 받습니다. 차단 목록을 Vercel 방화벽 사용자 규칙 `day1design-guard trap blocklist`(프로젝트 `day1design`, 메인 + 관리자)에 올리고 인프라봇으로 알립니다 |

차단 단계는 1회 7일 → 2회 30일 → 3회부터 영구입니다. 같은 /24(IPv6 /64)에서 24시간 안에 주소 3개 이상이 걸리면 대역도 기록합니다(Vercel 규칙에는 주소 단위로만 올립니다, `VERCEL_GUARD_CIDR=0`). 사설 · Cloudflare · `GUARD_ALLOW_IPS` 주소는 막지 않습니다.

폴라애드와 다른 점은 다음과 같습니다.

- 메인 사이트가 프레임워크 없는 정적 사이트라서 `site/middleware.js` 한 파일(외부 패키지 없음)로 만들었습니다. Vercel CLI 로컬 빌드에서 Edge 미들웨어로 빌드되고 원본 파일은 정적 파일로 나가지 않는 것을 확인했습니다.
- `/api` 에는 미들웨어를 걸지 않았습니다. 관리자 API 호출마다 미들웨어가 돌면 비용과 지연이 생기기 때문입니다. 대신 미끼 속 주소를 모두 함정 주소로 바꿔서, 미끼 값을 쓰면 함정 주소 접속으로 잡히게 했습니다.
- 신고하지 않는 UA 목록에서 CCBot · Bytespider · Amazonbot · meta-externalagent 를 뺐습니다. 2026-11-06~12 api.day1design.co.kr 의 `.env` 탐색 대부분이 이런 이름(GrokBot · Qwenbot · Kimi 등 포함)을 달고 왔기 때문입니다. Googlebot · Yeti · Bingbot · GPTBot · ClaudeBot(robots.txt 허용) · facebookexternalhit · kakaotalk-scrap 은 404 만 받습니다.
- 미끼 경로 1 · 2회째 차단은 6시간 크론이 한 건으로 묶어 알립니다(`[데이원 보안/digest]`). 미끼 값 사용 · 함정 주소 접속 · 영구 차단 · 대역 차단 · 방화벽 반영 실패 · 차단하지 않은 주소는 바로 알립니다. 건마다 받으려면 Worker 시크릿 `GUARD_ALERT_ROUTINE=each` 를 넣습니다.
- Vercel 빈도 제한 규칙은 넣지 않았습니다. Hobby 요금제는 사용자 규칙이 3개(그중 빈도 제한 1개, 월 100만 건 포함)까지이고 통신사 공유 주소 뒤의 정상 방문자를 막을 위험이 있습니다.

## 운영 반영 · 되돌리기

```bash
bash /f/day1design_homepage/workers/guard/scripts/apply.sh          # 반영(D1 · Worker · Vercel 환경변수 · 메인 사이트 복제 배포 · 확인)
bash /f/day1design_homepage/workers/guard/scripts/apply.sh status   # 상태만 읽기
bash /f/day1design_homepage/workers/guard/scripts/apply.sh rollback # 차단 목록 규칙 끔 + 반영 직전 운영 배포로 되돌림
```

메인 사이트는 `main` 푸시로 배포하지 않습니다. GitHub 자동 운영 배포가 미커밋 운영 변경을 되돌리기 때문입니다. `scripts/vercel-stage-live.cjs` 가 지금 운영 배포본을 복제하고 `site/middleware.js` 만 더합니다.

## 운영 명령

토큰은 `site/.env.local` 의 `GUARD_ADMIN_TOKEN` 입니다. 주소는 경로가 아니라 `?ip=` 로 넘깁니다.

```bash
G=https://day1design-guard.day1design-co.workers.dev
curl "$G/admin/guard/blocks" -H "Authorization: Bearer $GUARD_ADMIN_TOKEN"                                      # 지금 막고 있는 목록(최대 100)
curl -X DELETE "$G/admin/guard/blocks?ip=203.0.113.7" -H "Authorization: Bearer $GUARD_ADMIN_TOKEN"            # 해제(횟수는 남김)
curl -X DELETE "$G/admin/guard/blocks?ip=203.0.113.0/24&forget=1" -H "Authorization: Bearer $GUARD_ADMIN_TOKEN" # 대역 해제 + 횟수 지움
curl -X POST "$G/admin/guard/blocks?ip=203.0.113.9" -H "Authorization: Bearer $GUARD_ADMIN_TOKEN"              # 직접 차단
curl -X POST "$G/admin/guard/sync" -H "Authorization: Bearer $GUARD_ADMIN_TOKEN"                               # Vercel 규칙 다시 올리기
```

- 사무실 공인 IP 가 바뀌면 Worker 시크릿 `GUARD_ALLOW_IPS` 와 `apply.sh` 의 `OFFICE_IP` 를 함께 고칩니다.
- 메인 사이트 앞에 Cloudflare 프록시를 켜면 미들웨어가 `CF-Connecting-IP` 를 쓰고(직전 구간이 Cloudflare 일 때만) Cloudflare 주소는 차단하지 않습니다.
- api 호스트 Worker 에 `/api` · `/r/` 밖의 새 경로를 추가하면 Cloudflare 규칙도 같은 배포에서 고칩니다(전역 규칙 `cloudflare-edge-guard.md`).

## 로컬 검증

```bash
node /f/day1design_homepage/workers/guard/scripts/guard-check.mjs
```

가짜 Vercel · 텔레그램 서버(8784)와 임시 D1 의 `wrangler dev`(8783)를 스스로 띄우고 끕니다. 미들웨어는 같은 프로세스에서 Request 를 넣어 부릅니다. 사이트 실제 파일이 미끼 분류나 matcher 에 걸리지 않는지도 확인합니다. 2026-11-13 결과는 137개 통과입니다.

## 한계

- 미끼는 상대가 값을 실제로 써 봐야 2차 탐지가 됩니다. 받아 가기만 하면 1차 IP 차단에서 끝납니다.
- 주소를 바꿔 가며 오는 스캐너(가정용 프록시 망)는 주소마다 처음부터 걸립니다.
- 브라우저가 부르는 `day1design-api.day1design-co.workers.dev` 는 Cloudflare 존 규칙 밖입니다. 지금 워커 호출은 계정 전체 하루 약 8천 건(한도 10만)이라 따로 막지 않았습니다.
- 공유 주소(통신사 CGNAT)를 영구 차단하면 같은 주소를 쓰는 방문자도 막힙니다. 영구 · 대역 차단 알림이 오면 주소 소유자를 한 번 확인합니다.
