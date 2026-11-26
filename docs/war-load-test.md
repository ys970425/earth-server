# 시험장 부하 시험 (학생 50명 · 10분)

실제 수업 프로젝트(nation-server)와 **다른** Supabase 프로젝트(시험장, earth-server)에서만 해요. 도구가 실제 프로젝트 주소를 알아보고 멈춰요.

## 나에게 받아야 할 것 (비워 둔 자리)
파일 `tools/war/load-test.config.json` (깃에 안 올라가요. 견본: `load-test.config.example.json`)

| 칸 | 무엇 | 어디서 |
|---|---|---|
| `url` | 시험장 Project URL (`https://….supabase.co`) | Supabase → Project Settings → API |
| `key` | **공개 키만** (`sb_publishable_…` 또는 anon JWT). 서비스 키·비밀 키 금지 | 같은 화면 |
| `adminPassword` | 시험장 교사 비밀번호 (무역 설치 때 정한 것) | 직접 정한 값 |

채팅에 붙여 넣지 말고, 파일에 직접 적어 주세요. (환경변수 `LOAD_URL`·`LOAD_KEY`·`LOAD_ADMIN_PW` 도 돼요.)

## 시험장 준비 (한 번)
1. 시험장 SQL Editor에서 순서대로: 무역 설치(`supabase/trade_setup.sql`) → `dist/war-install/01-war-install.sql` → `02-postcheck.sql` (✅ 확인)
2. Authentication → Sign In / Providers → **Allow anonymous sign-ins 켜기**. 같은 화면(Rate Limits)에서 **Anonymous users 시간당 한도를 100 이상으로** 올려요 (기본 30/시간/IP라서 학생 50명이 한 PC에서 들어가면 막혀요).
3. 시험장 무역 게임을 지도가 만들어진 상태까지 진행해 두기(실제 수업 때처럼 `war_admin_import` 가 되는 상태).

## 실행
```
set LOAD_CONFIRM=시험장
node tools/war/load-test.mjs --seed          ← 가짜 학생 50명(시험학생1-1…) 등록 + 전쟁 가져오기. 시험장의 학생 명단을 지워요!
node tools/war/load-test.mjs --run           ← 50명 · 10분 (옵션: --students 50 --minutes 10)
```
미리 도구만 점검: `npm run test:war:load-test` (가짜 DB, 10초, 네트워크 안 씀)

## 무엇을 하나
- 학생 50명: 입장 → 역할 고르기 → **10초(±1초)마다 `war_poll`**(바뀐 번호만) + 평균 25초마다 행동(병력 이동·생산·예산 요청/취소·미션·내 정보)
- 교사 1명: 4초마다 `war_poll`, 가끔 역할·미션·`war_admin_board`
- 실제 Supabase 조건 그대로: 진짜 HTTP(PostgREST), pg_safeupdate, statement timeout, 인증·요청 한도 (429)
- 결과표: 호출별 횟수 · 성공 · **규칙 거절**(역할·이동력 등 게임 규칙, 정상) · **서버 오류**(429·5xx·시간 초과·`WHERE` 없는 DELETE·연결 부족) · p50/p95/최대 시간
- 통과: **서버 오류 0회 + 학생 폴링 p95 2초 미만**

## 결과 해석
- `서버오류`에 `HTTP429`: 인증/요청 한도. 2번(익명 로그인 한도)을 올렸는지 확인
- `57014`·`timeout`: 쿼리가 느림 → 알려 주세요 (인덱스 추가)
- `WHERE clause`: pg_safeupdate 에 걸린 문장이 있음 → `npm run test:war:safeupdate` 가 놓친 것이니 알려 주세요
- NANO 한계 확인용: `--students 50` 으로 통과하면 수업에서도 같은 조건이에요
