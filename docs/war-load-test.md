# 시험장 부하 시험 (학생 25명 · 10분)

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
1. 시험장 SQL Editor에서 순서대로 (파일은 `dist/war-install/` 아래): `staging/10-staging-trade-install.sql`(무역 설치) → `01-war-install.sql` → `02-postcheck.sql`(✅ 확인) → `staging/05-mark-staging.sql`(시험장 표시, **프로젝트 이름 확인 후에만**) → `staging/15-staging-reset.sql`(옛 명단·기록 지우기, 표시 없으면 멈춤) → `staging/20-staging-seed.sql`(교사 비밀번호 `loadtest-2026` + 가짜 학생 25명). 자세한 순서: `staging/README.txt`
   - 05·15·20 은 맨 위 `set_config('earth.project_ref', '', false)` 따옴표 안에 **지금 주소창의 프로젝트 ref**(…/project/〈ref〉)를 넣어야 일해요. 비우거나 본 서버 ref(`yadpnluvrdvpxultdibw`)이면 아무것도 안 바꾸고 멈춰요. 본 서버 국기 그림이 저장소에 있거나(15·20·05), 진짜 학생이 전쟁 역할을 고른 곳(05)이어도 멈춰요.
   - 부하 시험 도구도 본 서버 주소·키면 아무것도 보내지 않고 멈춰요.
   - 본 서버에는 `dist/war-install/production/00-mark-production.sql` 로 **본 서버 표시(priv.production_marker)** 를 심어 둬요. 이 표시가 있으면 staging 05·10·15·20 과 부하 시험 도구(`war_is_production()` 으로 물어봐요)가 무조건 멈춰요.
   - 사고 복구: `node tools/war/build-trade-restore-sql.mjs "백업.json"` → `dist/war-install/recovery/trade-restore.sql` (실명 포함, 깃 제외). 증명: `npm run test:war:recovery`
2. Authentication → Sign In / Providers → **Allow anonymous sign-ins 켜기**. 같은 화면(Rate Limits)에서 **Anonymous users 시간당 한도를 100 이상으로** 올려요 (기본 30/시간/IP라서 학생 25명이 한 PC에서 들어가면 막혀요).
3. (위 시드가 무역 1단계·1턴까지 해 줘요.) 컴퓨터에서 `node tools/war/load-test.mjs --import` 로 전쟁 가져오기.

## 실행
학생 25명으로 할 때(staging 시드): `--import` 한 번 → `--run --students 25` (13명 시험은 `--students 13`). 아래 `--seed` 는 학생 25명을 도구가 직접 넣는 다른 길이에요 (둘 중 하나만).

```
set LOAD_CONFIRM=시험장
node tools/war/load-test.mjs --seed          ← 가짜 학생 25명(시험학생1-1…) 등록 + 전쟁 가져오기. 시험장의 학생 명단을 지워요!
node tools/war/load-test.mjs --run           ← 25명 · 10분 (옵션: --students 13 --minutes 10)
```
미리 도구만 점검: `npm run test:war:load-test` (가짜 DB, 10초, 네트워크 안 씀)

## 무엇을 하나
- 학생 25명: 입장 → 역할 고르기 → **10초(±1초)마다 `war_poll`**(바뀐 번호만) + 평균 25초마다 행동(병력 이동·생산·예산 요청/취소·미션·내 정보)
- 교사 1명: 4초마다 `war_poll`, 가끔 역할·미션·`war_admin_board`
- 실제 Supabase 조건 그대로: 진짜 HTTP(PostgREST), pg_safeupdate, statement timeout, 인증·요청 한도 (429)
- 결과표: 호출별 횟수 · 성공 · **규칙 거절**(역할·이동력 등 게임 규칙, 정상) · **서버 오류**(429·5xx·시간 초과·`WHERE` 없는 DELETE·연결 부족) · p50/p95/최대 시간
- 통과: **서버 오류 0회 + 학생 폴링 p95 2초 미만**

## 결과 해석
- `서버오류`에 `HTTP429`: 인증/요청 한도. 2번(익명 로그인 한도)을 올렸는지 확인
- `57014`·`timeout`: 쿼리가 느림 → 알려 주세요 (인덱스 추가)
- `WHERE clause`: pg_safeupdate 에 걸린 문장이 있음 → `npm run test:war:safeupdate` 가 놓친 것이니 알려 주세요
- NANO 한계 확인용: `--students 25` 로 통과하면 수업에서도 같은 조건이에요
