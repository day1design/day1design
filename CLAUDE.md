# Day1Design — 프로젝트 작업 규칙

## 불변규칙 (Invariants — 임의 변경/회귀 금지)

아래 항목은 사용자 명시 승인 없이 변경·제거·약화·리팩토링하면 안 된다. 위반은 회귀(regression)로 간주한다.

1. **접수 안전망 (누락 0)** — 모든 견적/상담 폼 제출 시도는 결과와 무관하게 흔적이 남아야 한다.
   - 정상(accepted)·origin거부(403)·검증실패(400)·허니팟·파싱실패·D1저장실패 등 **모든 outcome 을 R2 `estimates-attempts/{Y}/{M}/{D}/{ISO}-{ip}-{outcome}.json` 에 원문 보관**한다.
   - **사람으로 보이는 거부/오류는 D1 `Estimates` 에도 `Status='오류'` 레코드로 남긴다** (명백한 봇·허니팟 스팸은 R2만, 접수관리 오염 방지).
   - **자동완성 허니팟 오탐은 '정상 접수'로 살린다(고객 리드 보존)**: 허니팟이 채워져도 사람(이름·연락처 형식 정상) + 타이밍 정상(\_ts≥3초 또는 없음) + URL 없음이면 `Status='접수대기'` 로 일반 접수와 동일 처리(드롭 금지). 봇 드롭(가짜200 + R2 `honeypot_bot`)은 **허니팟 + 복합신호(초고속 \_ts<3s / URL 삽입 / 이름·연락처 둘 다 깨짐)** 가 같이 있을 때만. 허니팟 단독 차단 금지.
   - **허니팟 필드명은 자동완성 자석 금지**: `website`/`url`/`email`/`organization`/`address` 등 금지, 중립 토큰(`_hp_field`) 유지. (자석 이름이면 브라우저 자동완성이 채워 정상고객 오탐)
   - 관련 코드: `worker/src/lib/estimate-archive.js`(`archiveAttemptToR2`·`recordRejectToD1`·`captureRejectedSubmission`), `worker/src/lib/security.js`(`botSignals`), `worker/src/routes/estimates.js`(submitEstimate 각 outcome 분기·복합신호 판정), `worker/src/index.js`(origin 거부 캡처), `site/pages/estimates.html`+`site/js/estimates.js`(허니팟 필드명). **이들을 임의 제거/리팩토링 금지.**

2. **가짜 성공 금지** — 폼 제출의 성공(HTTP 200 `received`)은 **D1 저장이 확정된 뒤에만** 반환한다. D1 insert 실패 시 R2 `d1_failed` 보관 + 텔레그램 알림 + 고객에게 재시도 응답(500). 저장 안 됐는데 200 주는 코드 금지.

3. **리팩토링/배포 전 `git stash list` 확인** — 미복구 WIP stash 로 기능이 유실되는 사고를 막는다.
   - 실제 사고: 2026-05-29 폼 간소화 배포(`7a35a85`)가 **커밋되지 않고 stash 로만 남아있던** `archiveAttemptToR2` 안전망을 라이브에서 덮어써 유실 → 약 2주간 거부건 흔적 0.
   - `stash@{0}`(2026-05-26 WIP)는 **증거/복구 원본이므로 함부로 `git stash drop` 하지 말 것.**

4. **사용자가 요청하지 않은 동작 제거(회귀) 절대 금지** — "정리/간소화/리팩토링" 중이라도 기존 기능을 임의로 빼지 않는다. 빼야 한다고 판단되면 먼저 사용자에게 명시 확인.

5. **불변규칙 회귀 가드 테스트** — `worker/tests/estimates-safetynet.test.mjs` 가 위 1·2 를 강제한다. 이 테스트가 깨지면 안전망 회귀이므로 코드를 고치지 말고 원인(회귀)을 되돌린다. (`npm test` 로 실행)

6. **Meta 리드 멱등키(`Estimates.MetaLeadId`)** — 폴러는 48h 를 겹쳐 조회하므로 leadId 유니크가 중복 접수·중복 문자를 막는 유일한 장치다(Cache API dedup 은 10분·콜로별이라 불충분). 마이그 `0031_meta_lead_poll.sql` 의 부분 유니크 인덱스와 `worker/src/routes/meta-lead.js` 의 leadId 분기를 제거·약화 금지. 가드: `worker/tests/meta-lead-poll.test.mjs`.

7. **Meta 입력폼 변경 자동대응** — 폼 질문이 조정돼도 코드 수정 없이 상담카드·알림이 따라가야 한다.
   - 리드 원문 응답은 `Estimates.MetaFieldData`(JSON `[{q,a,f}]`)에 전량 보관하고, 상담카드의 '폼 응답'과
     텔레그램의 `📋 폼 응답` 블록이 이 원문을 렌더한다. **매핑(FIELD_RULES)에 안 걸리는 질문을 버리는 코드 금지.**
   - 매핑 판정(`matchStandardField`)은 **워커 한 곳에서만** 한다. 폴러는 폼 질문 목록을 가공 없이
     `/api/meta-lead/form-schema` 로 넘길 뿐이다(폴러가 따로 판정하면 두 규칙이 어긋난다).
   - 폼 질문 변경은 워커가 `MetaFormSchemas` 스냅샷과 비교해 감지하고, 이름·연락처가 어느 질문에도
     안 걸리면 즉시 경고한다(그 폼 리드는 전량 '오류' 카드가 된다).
   - 폼별 리드 조회는 try/catch 로 격리한다 — 폼 하나의 오류가 나머지 폼 수집을 멈추면 안 된다.
   - 가드: `worker/tests/meta-lead-poll.test.mjs` 의 "입력폼 변경 자동대응 가드" 6종.

## 배포

- **main = 운영 코드.** 2026-12-08 에 main 과 `release/admin-20260911` 을 운영 배포본 기준으로 합쳤다. release 브랜치와 그 worktree 는 더 이상 쓰지 않는다.
- 홈페이지·관리자: main 에 바꾼 파일만 커밋·푸시하면 Vercel 이 운영 배포한다. 작업트리 `vercel --prod` 와 `deploy.ps1 main|admin|all` 은 막아 두었다.
- Worker: main 에 커밋한 뒤 main 작업트리 `worker` 폴더에서 `wrangler deploy` 한다(`scripts/deploy.ps1 worker` 는 main 이 아니거나 worker 에 커밋 안 한 변경이 있으면 멈춘다).
- 운영에 안 나갈 미완성 작업은 main 작업트리에 쌓지 말고 별도 브랜치·worktree 에서 한다. 미완성 변경이 main 작업트리에 쌓이면 main 과 운영이 다시 갈라진다. 합치기 전까지 main 작업트리에 있던 미완성 작업은 `wip/main-20261208` 브랜치에 있다.
