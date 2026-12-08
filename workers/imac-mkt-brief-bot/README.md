# 데이원 마케팅효율봇 (아이맥 상주)

텔레그램 방 **데이원-마케팅효율봇**에서 마케팅 성과를 물으면, 아이맥에 상주하는 이 봇이
데이터를 읽고 분석해 보고 하나를 올린다.

- 봇: `@day1_mkteff_bot`
- 방: 비공개 슈퍼그룹 `데이원-마케팅효율봇` (`chat_id = -1004350998116`)
- 아이맥 경로: `/Users/pola/day1design-mkt-bot`
- LaunchAgent: `com.day1design.mkt-brief-bot`

## 왜 이렇게 만들었나

방에서는 담당자 한 명이지만 뒤에서는 넷이 나눠 일한다.

| 단계 | 담당 | 하는 일 |
| --- | --- | --- |
| 의도 | 클로드 CLI | 질문에서 기간과 초점을 뽑는다. 실패하면 규칙 파서가 받친다 |
| 통계 | `stats.mjs` | 비율·신뢰구간·이상치·검출경계를 **직접 계산**한다 |
| 해석 | 클로드 CLI | 무슨 일이 있었고 왜인지, 무엇을 할지 초안을 만든다 |
| 감사 | 코덱스 `gpt-5.6-sol` | 그 초안이 데이터로 버티는지 따진다 |
| 종합 | 코덱스 `gpt-5.6-sol` | 넷을 받아 최종 보고 하나를 쓴다 |

- **계산을 모델에게 맡기지 않는 이유**: 검산할 때마다 값이 달라진다. 특히 기간 CTR 을
  일별 CTR 의 평균으로 내는 실수와, 접수 12건 대 15건을 "25% 개선"이라고 단정하는 실수가
  잦다. 그래서 `stats.mjs` 가 먼저 확정하고 모델은 인용만 한다.
- **해석과 감사를 나눈 이유**: 자기가 세운 가설을 자기가 검증하면 대개 통과시킨다.
- **방에 과정을 노출하지 않는 이유**: "클로드는 이렇고 코덱스는 저렇다"는 보고는 읽는
  사람에게 판단을 떠넘긴다. 담당자는 하나의 답을 들고 와야 한다.

한 단계가 죽어도 남은 것으로 답을 낸다. 침묵이 가장 나쁜 결과다.

## 기간을 말하는 대로 읽는다

"이번 주", "지난달", "지난주랑 이번 주 비교해줘" 를 그대로 알아듣는다. 의도 해석 단계가
기간과 초점을 JSON 으로 뽑고, 그 단계가 실패하면 `parsePeriod` 규칙 파서가 받친다.
해석한 기간은 분석을 시작할 때 먼저 알려 준다 — 결과를 다 읽고 나서야 다른 기간이었다는
걸 알아채면 그 시간이 통째로 버려진다.

브리프 API 는 `range=today|7|30|cur-month|prev-month|custom(start,end)` 와 `days=N` 을
받는다. 접수 집계도 그 구간으로 자르고 일자는 KST 로 끊는다.

## 보고의 뼈대 — 흐름이 어디서 꺾이는가

광고는 언제나 같은 순서로 흐른다. 돈 → 노출 → 클릭 → 접수. `stats.funnel` 이 각 단계가
직전 구간 대비 몇 배가 됐는지와 통과율을 계산하고, 가장 크게 새는 자리 하나를 병목으로
짚는다. 종합 단계는 그 판단을 보고 첫 줄에 쓴다.

실측(2026-08-29, 30일): 지출 1.33배 · 노출 3.03배 · 클릭 2.63배 · 링크클릭 3.80배 ·
Meta 집계 리드 1.13배. 병목은 링크클릭→리드이고 통과율 30% 다. 트래픽은 세 배로 샀는데
리드는 그만큼 오지 않았다는 뜻이다.

단계가 고르게 늘었으면 병목을 만들어내지 않는다. 직전 구간이 없으면 이 블록을 비운다.

## 명령

| 입력 | 동작 |
| --- | --- |
| 자유 질문 | 마케팅 범위면 분석, 아니면 안내만 |
| `/brief [기간]` | 기본 브리프. 기간을 안 쓰면 최근 30일 (`/brief 이번주`, `/brief 14`) |
| `/data [기간]` | 분석 없이 원본 숫자만 |
| `/ping` | 봇·데이터 연결 확인 |
| `/help` | 도움말 |

### 범위 게이트

이 방은 데이원디자인의 **유입 분석과 Meta 광고 분석**만 답한다. 시스템·코드·계정·일반
질문은 게이트에서 막고 안내문만 돌려준다. 게이트를 뚫려도 분석기 프롬프트에 같은 제한이
걸려 있고, 두 분석기 모두 도구가 없다(클로드는 `--disallowed-tools`, 코덱스는
`--sandbox read-only`).

입구에서 끊는 것은 **명백히 위험한 요청**(시스템·코드·계정)뿐이다. 마케팅 낱말이 없다고
막지 않는다 — 그러면 "요즘 어때?" 같은 맥락 질문까지 안내문만 받고 끝난다. 그 판단은
의도 해석 단계가 맡고, 거기서 범위 밖으로 판정되면 그때 안내한다.
`node bot.mjs --selftest` 로 게이트와 기간 파서를 함께 확인한다.

## 데이터

워커의 `GET /api/brief/marketing` 한 곳에서만 받는다(`range=` 또는 `days=`). 단계마다 따로 긁으면 호출
시점이 어긋나 같은 기간을 두고 숫자가 달라진다.

- 인증: `X-Brief-Secret` 헤더 (워커 시크릿 `BRIEF_SECRET`)
- **호스트는 `api.day1design.co.kr`** 이다. `day1design.co.kr/api/brief` 는 Vercel 이
  먼저 받아 404 를 낸다(워커는 API 호스트와 admin 호스트에서만 `/api/*` 를 처리한다).

## 통화

광고계정 통화는 **USD** 다(`act_986916453663066`, `currency: USD`). 보고에 "원"으로 적으면
대표가 환산된 금액으로 읽는다. 프롬프트에도 환산 금지를 못 박아 두었다.

## 아는 함정

- **Meta 집계 리드 ≠ 저장된 접수.** 실측(2026-08-29, 30일): Meta 188 vs D1 의 Meta 계열
  95. `stats.leadReconciliation` 이 이 격차를 항상 표면화한다. 원인은 단정하지 않는다.
- **CPC 두 가지.** Meta 화면은 링크 클릭 기준이고 전체 클릭 기준과 1.5배쯤 차이난다
  (실측 $0.90 대 $0.59). `rates.cpc` 와 `rates.costPerLinkClick` 을 함께 낸다.
- **전체 리드단가는 광고 단가가 아니다.** 전체 접수를 분모로 쓰면 홈페이지 유입까지
  광고 성과로 계산된다(실측 $28 대 Meta 단독 $39.21). `leads.metaCostPerLead` 를 쓴다.
- **접수 30건 미만이면 세분화하지 않는다.** 캠페인별로 쪼개면 대부분 잡음이다.

## 매일 아침 리포트 (물어보지 않아도 온다)

`daily-report.mjs` 가 **매일 오전 10시**에 전날 하루 성과를 흰 바탕 이미지 한 장으로
만들어 같은 방에 올린다. 물어봐야 답하는 위 파이프라인과 별개로 도는 작업이다.

- LaunchAgent: `com.day1design.mkt-daily-report` (`StartCalendarInterval` 10:00)
- 실행 스크립트: `run_daily_report.sh` — 로그를 남기고 30일 지난 이미지를 지운다
- 로그: `logs/daily-report.log`, 산출물: `report/daily-YYYYMMDD.png`

2026-11-04부터 **두 장을 한 묶음(sendMediaGroup)** 으로 보낸다(사용자 지시 "복합 브리핑 데이터로 개선").
한 장에 다 넣으면 텔레그램이 긴 변을 줄여 글씨가 작아진다.

- 1장(`daily-YYYYMMDD.png`): 어제 광고 집행 카드 10칸(지출·노출·도달·영상 조회(ThruPlay)·클릭·CPM·링크 클릭·Meta 리드·실제 접수·리드단가),
  최근 7일 같은 카드 + 일자별(지출·노출·클릭·CPM·Meta 리드·실제 접수), 어제 캠페인별, 최근 7일 잠재고객 캠페인과 **다음 손** 권고.
- 2장(`daily-YYYYMMDD-2.png`): 최근 7일 노출 플랫폼(비중·클릭·CTR·지출·리드·리드단가·어제 노출), 노출 연령대(성별 합산, 여성 비중),
  접수 고객 금액별(브리프 `leads.byBudget`, 관리자 KPI 와 같은 구간·직원 입력 금액 우선, 1억원 이상 강조).
- 텔레그램이 묶음을 거절하면 1장만 보낸다. curl 시간 초과는 이미 올라갔을 수 있어 다시 보내지 않는다.
- 금액별은 워커 브리프 API 가 `leads.byBudget` 을 내려 줘야 나온다(없으면 안내 문구만).
- **3장 「Naver 광고」**(2026-11-30 사용자 승인 「ㅇㅋ 브리핑 내용 승인」, `naver-card.mjs`): 금액은 **원(₩)** 이다. 어제·최근 7일
  카드 10칸(광고비 GFA/검색·노출·클릭·클릭률·클릭당·GFA 방문·방문당·접수와 첫 유입 기준), 일자별, GFA 흐름(노출→접수, 가장 크게
  빠진 칸), GFA 소재별(클릭률 순, 6줄까지), 검색광고 한 줄. 수치는 관리자 「Naver 광고」 화면과 같은 정의다.
  - 어제 브리프를 `&naver=1` 로 부르고 응답 최상위 `naver` 블록만 읽는다(형식은 `naver-card.mjs` 머리말). 블록이 없거나(옛 워커)
    날짜가 어제와 다르거나 3장 렌더가 실패하면 3장 없이 지금처럼 두 장(쪽 번호 1/2·2/2)이 나간다. 이유는 출력 JSON `naver.reason`.
  - 3장이 붙으면 쪽 번호가 1/3·2/3·3/3 이 되고 3장 조각은 1·2장 조각 뒤에 붙는다. 3장은 텔레그램 조각 2장 안에 들어가게 맞췄다
    (소재 표 6줄·검색 캠페인 2줄 상한). 묶음 거절 시 1장 대체 규칙은 그대로다.
  - `naver.gfaCollectedFor` 가 어제보다 앞이거나 없으면 어제 GFA 칸은 0 대신 「GFA 미집계」, 상단에 마지막 수집일을 적는다.
  - 전문가 분석(Meta, 달러)에는 naver 블록을 넘기지 않는다. 단위가 섞이지 않게 하기 위해서다.
- **특이사항 메모**(2026-11-04 추가): 아이맥 `notes/<보고 나가는 날>.txt`(예: 11/5 아침 보고 = `notes/2026-11-05.txt`)가
  있으면 묶음 바로 아래에 `📌 특이사항` 답글로 한 번 보내고 파일을 `.sent.txt` 로 바꾼다. 메모 발송이 실패해도
  보고는 성공으로 두고 파일을 남긴다(로그 `stage: send-notes`). 미리보기는 `--dry-run --date <집계일>` 로 `report/notes-YYYYMMDD.txt`.
  한글 메모는 SSH 로 직접 쓰지 말고 로컬에서 만든 파일을 scp 로 올린다(인코딩 깨짐).

**권고를 7일로 내는 이유**: 하루치는 리드가 한두 건이라 단가가 두 배씩 튄다. 그 숫자로
증액을 정하면 어제 운이 좋았던 캠페인에 돈을 더 붓게 된다. 그래서 목표 이내이고 리드가
3건 이상이면 증액, 목표의 2배를 넘으면 예산 대신 새 소재를 권하고, 리드 3건에 못 미치면
판단하지 않는다.

기준은 `.env` 로 바꾼다. 코드는 손대지 않는다.

| 키 | 기본값 | 뜻 |
| --- | --- | --- |
| `DAY1_TARGET_CPL` | `30` | 목표 리드단가(USD) |
| `DAY1_CPL_ALERT_MULT` | `2` | 목표의 몇 배부터 새 소재를 권하는가 |

### 텔레그램 전송만 curl 로 하는 이유

이 맥에서는 **node 의 `fetch` 가 텔레그램 주소로 못 나간다.** IPv4 는 `ETIMEDOUT`,
IPv6 는 `EHOSTUNREACH` 로 둘 다 막히는데(2026-09-03 실측) 같은 순간 `curl` 은 붙는다.
그래서 전송은 `curl --config -` 에 맡긴다. 토큰을 명령행 인자에 두면 `ps` 에 그대로
뜨므로 표준입력으로 넘겨 인자에는 남기지 않는다. 브리프 API 호출은 `fetch` 로 잘 나가서
그대로 둔다.

TLS 협상 실패(`curl 35`)는 1초·3초 간격으로 최대 3회 시도한다. 응답 유실이나
시간초과는 사진이 이미 접수됐을 수 있어 자동 재전송하지 않는다. `show-error`로
상세 오류를 남기되 봇 토큰을 가리고, 사용자 curl 설정의 영향을 받지 않도록
`--disable`을 첫 인자로 사용한다. 생성·전송 실패는 단계별로 로그에만 남기고,
텔레그램 오류 알림은 보내지 않는다. 정상 리포트 이미지 발송은 유지한다.

```bash
node daily-report.mjs                 # 만들어서 보낸다
node daily-report.mjs --no-send       # 이미지 + 실제 전문가 분석을 로컬 파일로만 생성, Telegram/D1/R2 저장 없음
node daily-report.mjs --dry-run       # 이미지 + fixture 전문가 분석만 생성, 외부 분석/전송/저장 없음
node daily-report.mjs --from-dir DIR  # DIR 의 brief_yday.json·brief_7d.json 으로 시험
```

## 주간·월간 브리핑 (2026-11-20 추가)

대표가 율강·청담·BAS·데이원 광고 보고를 일간·주간·월간 체계로 바꾸기로 하고 목업을 승인했다
(`F:\polarad_frontend\261120_report-hub-mockup.html` ④⑤). 디자인은 아침 보고 카드를 그대로 따른다.

- **언제**: `run_daily_report.sh` 가 일간 보고 뒤에 `period-report.mjs --auto` 를 부른다. 월요일이면 주간,
  매월 1일(주말이어도)이면 월간을 만든다. 1일이 월요일이면 주간을 먼저 보내고 월간을 보낸다. 일간이 실패해도 따로 시도한다.
  받는 방은 일간과 같다.
- **기간**: KST 날짜 문자열로만 계산한다(`period.mjs`). 주간 = 지난 월~일, 비교 = 그 전주. 월간 = 지난달 1일~말일,
  비교 = 그 전달. `REPORT_TODAY=YYYY-MM-DD` 가 오늘을 대신한다.
- **주간 2장**: ① 지난주 한눈에(지출·Meta 리드·광고 접수·접수 단가와 전주 대비, 노출·링크 클릭·클릭률·CPM,
  요일별, 최근 4주 접수 단가) ② 캠페인별 변화(전주 대비 리드단가)·접수 처리 상태·지난주에 바꾼 것·이번 주 계획.
- **월간 3장**: ① 월 합계·7일 단위 흐름·날짜별 광고 접수 달력 ② 캠페인별 전달 대비·Meta 리드 비중·리드 많았던 광고 3개·
  리드단가 높았던 광고 2개 ③ 노출 플랫폼·연령대·접수 금액별·Meta 리드 시간대·다음 달 제안.
- **광고 접수(adLeads)** = D1 접수 중 `Source=meta`(입력양식·랜딩). 아침 보고 2장 「그중 Meta 광고」와 같은 기준이다.
  인스타그램 오가닉(`instagram_mkt`)·홈페이지는 넣지 않는다. 접수 단가 = 지출 ÷ 광고 접수, 지출은 트래픽 캠페인을 포함한
  `ads.summary.spend`(일간 카드와 같다). 클릭률 = 링크 클릭 ÷ 노출, 보관함에는 0~1 비율(0.0344 = 3.44%)로 남긴다.
- **캠페인 단위는 Meta 리드**다. D1 접수의 Campaign 칸은 `lp-all`·광고 이름이 섞여 Meta 캠페인과 붙지 않는다.
  보관함 `segments[].adLeads` 는 null 로 두고 `cplBasis: "metaLeads"` 로 밝힌다.
- **요일별·7일 단위·달력은 하루 구간을 하나씩 받는다.** `ads.daily` 는 잠재고객 캠페인만 담아 지출이 모자라고(실측 11/09주
  $1,517 대 $1,794), `leads.daily` 는 경로를 나누지 않는다. 호출 사이 700ms 간격(`DAY1_BRIEF_GAP_MS`). 주간 11회·월간 33회 안팎.
- **메모**: `~/pola-reports/notes/day1/` 의 `changes.jsonl`(줄마다 `{"date","text"}`), `plan-weekly-<대상 주 월요일>.txt`,
  `plan-monthly-<YYYY-MM>.txt` 가 있을 때만 싣고 없으면 그 칸을 뺀다.
- **원화**: 아침 보고 카드가 원화를 싣지 않아 주간·월간 카드도 USD 만 쓴다. 환율은 네 고객사 공통 기준인 Frankfurter
  (ECB, `api.frankfurter.dev/v1/<기간 마지막 날>?from=USD&to=KRW`)로 받아 보관함 `data.json` 의 `fx` 에만 남기고,
  못 받으면 `fx: null` 이다. 고정 환율은 넣지 않는다.
- **중복 방지**: 보낸 뒤 `state/receipts/weekly-<월요일>.sent`·`monthly-<YYYY-MM>.sent` 를 남긴다. 시간 초과처럼 올라갔을 수 있는
  오류도 영수증을 남겨 두 번 가지 않게 한다(확인 후 지우고 다시 실행).
- **텔레그램 크기**: 사진 한 장의 가로+세로가 10,000px 를 넘으면 거절되므로 `report-kit.mjs` 의 `renderPng` 가 배율을 줄인다.

### 텔레그램에는 세로 2560px 이하 조각으로 보낸다 (2026-11-27)

텔레그램은 사진을 90·320·800·1280·2560 크기로 저장하고, 긴 변이 2560px 를 넘으면 비율대로 줄인다. 실측: 2160×7062 PNG 의
최대본은 783×2560, 채팅창 미리보기는 391×1280 이라 글자가 흐리다. 일간 1장(2200×5322)·2장(2200×3142), 주간 1장(2200×2826)이
모두 기준을 넘었다. 율강·BAS·세움 발송기도 같은 기준을 따른다. 일간·주간·월간 모두 아래 규칙이 같이 적용된다.

- 카드 전체 PNG(`daily-YYYYMMDD.png` 등)는 지금처럼 만들어 보관함(outbox `card-N.png`)·전문가 분석에 쓴다. 디자인·배율·가로폭은 그대로다.
- `renderPng` 가 같은 페이지에서 텔레그램용 조각 `<카드>-tg1.png`, `-tg2.png` … 을 따로 찍는다. 카드가 이미 2560px 이하이면 전체 PNG 하나를 그대로 쓴다.
- 자를 위치는 율강(`67.yoolganglaw/ops/daily-brief/imac/brief.mjs` 의 `splitPlan`·`collectCuts`)과 같은 규칙으로 고른다(`collectCuts`·`planSlices`).
  1. 글자를 담은 요소·막대·표 줄 사이 빈 띠의 가운데가 후보다. 소제목(`.sec`·`h2`)·표 머리·차트 머리 바로 아래 60px 안은 후보에서 뺀다.
  2. 조각 수는 최소로 둔다. 남은 부분을 나머지 조각 수 안에 담을 수 있는 후보만 고른다.
  3. 그 안에서 남은 높이를 조각 수로 똑같이 나눈 목표 위치에 가장 가까운 후보를 고른다. 마지막 조각이 짧게 남지 않는다.
  4. 우선순위는 소제목 바로 위, 칸(배경·테두리) 사이, 칸 안이다. 목표와의 거리에 상한의 0·0.12·0.3배를 각각 더해 정한다.
  후보가 없을 때(한 블록이 혼자 2560px 를 넘을 때)만 픽셀 위치에서 자른다. 율강과 다른 점은 표 줄 사이도 후보로 둔다는 것 하나다.
- 조각은 카드 순서대로 한 묶음(sendMediaGroup)으로 보내고 설명은 첫 사진에만 붙인다. 조각이 10장을 넘으면 예전처럼 카드 전체 사진을 보내고
  로그에 `stage: telegram-split` 경고를 남긴다. 자르기가 실패해도 그 카드는 전체 사진으로 보낸다.
- 보관함 `messageIds`·영수증은 실제로 보낸 사진 번호다(조각 수만큼). `cards` 는 카드 장수 그대로다. 재발송 금지·결과 불명 처리 규칙은 바뀌지 않았다.

### 대행 종료 스위치 (2026-11-20 대표 지시 「대행이 종료되면 다같이 세트로 종료되야되」)

- `run_daily_report.sh` 가 맨 앞에서 `client-switch.mjs` 로 `~/pola-reports/clients.json`(PC 보관함이 쓰고 여기서는 읽기만,
  `POLA_CLIENTS_FILE` 로 경로 변경)을 본다. `day1` 이 `active:false` 이거나 `endDate`(대행 마지막 날)가 오늘(KST)보다 앞이면
  일간·주간·월간·특이사항 메모를 모두 보내지 않고 종료 코드 0 으로 끝낸다. `daily-report.mjs`·`period-report.mjs` 도 시작할 때 같은
  판정을 해서 손으로 돌려도 보내지 않는다.
- 파일이 없거나 `day1` 항목이 없으면 지금처럼 보낸다. JSON 이 깨졌거나 `endDate` 형식이 틀리면 보내지 않는다.
- 건너뛴 첫날에만 공통 인프라봇(`~/.config/mac-hygiene/env` 의 `INFRA_TG_*`)에 `[데이원/report-switch]` 알림을 한 번 보낸다.
  표지 파일은 `state/client-switch-skip.json` 이고 다시 보낼 수 있게 되면 지운다. 발송 생략 실행은 판정만 하고 알리지 않는다.
- 소급 생성(`--backfill`)은 발송이 아니라 스위치와 상관없이 돈다. 상주 봇 `com.day1design.mkt-brief-bot` 은 이 스위치 범위가 아니다.

### 보관함 기록 (outbox)

일간·주간·월간 모두 보낼 때마다 `$POLA_REPORTS_ROOT/outbox/day1/<daily|weekly|monthly>/<periodKey>/`(기본 `~/pola-reports`)에
`card-N.png`·`data.json`·`raw.json` 을 임시 폴더에 쓴 뒤 이름 바꾸기로 한 번에 놓는다(`outbox.mjs`).
periodKey 는 일간 = 어제, 주간 = 대상 주 월요일, 월간 = `YYYY-MM`. chat id·토큰은 넣지 않고, `raw.json` 은 개인정보 키를 거른다.
`sent` 는 무엇도 덮지 못하고, `failed` 는 소급·시험이, 소급은 시험이 덮지 못한다. 발송 생략 실행은 `--write-outbox` 를 줄 때만
status test 로 남긴다. 일간의 비교(`compare`, label 「7일 평균」)는 카드의 「최근 7일」(어제 포함)이고 `compareTotals` 는 그 7일 합계다.

```bash
node period-report.mjs --auto                       # 월요일·1일에만 만든다(그 밖의 날은 호출 0회)
REPORT_TODAY=2026-11-23 node period-report.mjs --auto --no-send   # 주간 분기 시험
node period-report.mjs --kind monthly --no-send     # 지난달 하나만, 보내지 않는다
node period-report.mjs --backfill                   # 최근 12주·6개월을 status backfill 로 보관함에만(발송 없음)
```

## 배포

```bash
scp bot.mjs stats.mjs run_bot.sh pola@<아이맥>:/Users/pola/day1design-mkt-bot/
scp daily-report.mjs telegram-transport.mjs run_daily_report.sh pola@<아이맥>:/Users/pola/day1design-mkt-bot/
scp report-kit.mjs report-kit.test.mjs period.mjs outbox.mjs client-switch.mjs period-report.mjs period-report.test.mjs pola@<아이맥>:/Users/pola/day1design-mkt-bot/
scp naver-card.mjs naver-card.fixture.mjs naver-card.test.mjs daily-report.test.mjs pola@<아이맥>:/Users/pola/day1design-mkt-bot/
scp com.day1design.mkt-daily-report.plist pola@<아이맥>:/Users/pola/Library/LaunchAgents/
scp com.day1design.mkt-brief-bot.plist pola@<아이맥>:/Users/pola/Library/LaunchAgents/
ssh pola@<아이맥> 'bash -lc "cd ~/day1design-mkt-bot && node --check bot.mjs && node --check stats.mjs"'
ssh pola@<아이맥> 'bash -lc "launchctl kickstart -k gui/$(id -u)/com.day1design.mkt-brief-bot"'
```

문법 검사를 통과한 뒤에 재시작한다. 로그는 `logs/bot.out.log`, `logs/bot.err.log`.

## 테스트

```bash
node --test workers/imac-mkt-brief-bot/stats.test.mjs   # 통계 회귀 가드 17건
node --test workers/imac-mkt-brief-bot/telegram-transport.test.mjs # 네트워크/발송 없는 전송 회귀 검사
node --test workers/imac-mkt-brief-bot/period-report.test.mjs # 주간·월간 기간·보관함·발송 생략·발송 실패·대행 종료 스위치 24건(iMac 폴더에서도 그대로 돈다)
node --test workers/imac-mkt-brief-bot/report-kit.test.mjs    # 텔레그램 조각 9건: 조각 ≤2560px·빈틈 없음·최소 조각 수·고른 분할·가중치·10장 초과 대체·실제 카드 렌더(iMac 폴더에서도 돈다)
node --test workers/imac-mkt-brief-bot/naver-card.test.mjs    # 3장 Naver 8건: 블록 고르기·GFA 미집계·일자별 접수·소재 null/0·흐름·실제 렌더 조각 ≤2(iMac 폴더에서도 돈다)
node --test workers/imac-mkt-brief-bot/daily-report.test.mjs  # 아침 보고 CLI 8건: naver 없음(두 장·1/2)·있음(세 장·1/3~3/3)·날짜 불일치·미집계·3장 실패 시 두 장(저장소 루트에서)
node bot.mjs --selftest                                  # 게이트 18건 + 기간 파서 10건
```

통계 테스트가 깨지면 보고의 근거가 바뀐 것이므로, 테스트를 고치지 말고 원인을 되돌린다.
