// 시험장(earth-server 프로젝트) 전용 SQL 만들기 → dist/war-install/staging/
// 실행: node tools/war/build-staging-sql.mjs   (본 서버용 dist/war-install/*.sql 과 섞이지 않게 staging 폴더에만 써요)
// 1) 10-staging-trade-install.sql : 무역 설치(supabase/trade_setup.sql) 그대로 + 시험장 표시
// 2) 05-mark-staging.sql          : 이 프로젝트를 「시험장」으로 표시 (프로젝트 이름을 확인한 뒤에만 실행)
// 3) 15-staging-reset.sql         : 시험장 표시가 있을 때만 무역 학생·진행 기록과 전쟁 데이터를 지움 (표시가 없으면 아무것도 안 하고 멈춤)
// 4) 20-staging-seed.sql          : 교사 비밀번호 + 가짜 학생 25명(실제 반과 같게) + 무역 1턴 시작
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url);
const OUT = new URL('dist/war-install/staging/', ROOT);
mkdirSync(OUT, { recursive: true });

const trade = readFileSync(new URL('supabase/trade_setup.sql', ROOT), 'utf8').replace(/\r\n/g, '\n');
const banner = `-- ★ 시험장(earth-server 프로젝트) 전용 ★ 실제 수업 프로젝트(nation-server)에는 실행하지 마세요.
-- 무역 게임 설치 전체(supabase/trade_setup.sql 과 같은 내용). 여러 번 실행해도 안전해요.
-- node tools/war/build-staging-sql.mjs 로 만들어져요. 직접 고치지 마세요.
`;
writeFileSync(new URL('10-staging-trade-install.sql', OUT), banner + trade);

const PW = 'loadtest-2026';
const per = [5, 4, 4, 4, 4, 4];   // 실제 반과 같게: 5명 모둠 1개 + 4명 모둠 5개 = 25명
const values = [];
per.forEach((n, g) => { for (let i = 1; i <= n; i++) values.push(`(${g + 1}, ${i}, '시험학생${g + 1}-${i}')`); });
const D = '$' + '$';
const mark = `-- ★ 시험장 표시 ★ 이 프로젝트가 「시험장(earth-server)」이 맞다고 Supabase 화면의 프로젝트 이름으로 확인한 뒤에만 실행하세요.
-- 실제 수업 프로젝트(nation-server)에는 절대 실행하지 마세요. 이 표가 있어야 15-staging-reset.sql 이 일해요.
-- 여러 번 실행해도 안전해요. 표시를 없애려면: drop table priv.staging_marker;
create table if not exists priv.staging_marker (
  id int primary key default 1 check (id = 1),
  marked_at timestamptz not null default now(),
  note text not null default '시험장(earth-server): 가짜 데이터만'
);
insert into priv.staging_marker(id) values (1) on conflict do nothing;
revoke all on priv.staging_marker from public;
select '시험장으로 표시했어요' as result, marked_at from priv.staging_marker;
`;
writeFileSync(new URL('05-mark-staging.sql', OUT), mark);

const reset = `-- ★ 시험장(earth-server) 전용 초기화 ★ 05-mark-staging.sql 로 표시된 프로젝트에서만 일해요.
-- 지우는 것: 무역 학생 명단·역할·기기 연결·진행 기록(땅·병력·재료·거래·알림)과 전쟁 데이터 전부.
-- 지우지 않는 것: 표 구조·함수·규칙 숫자·교사 비밀번호.  표시가 없으면 아무것도 안 하고 멈춰요.
-- 전부 한 덩어리(do) 라서 중간에 멈추면 아무것도 바뀌지 않아요.
do ${D}
declare t text; marked boolean := false;
begin
  -- 표시 표가 아예 없는 DB 에서도 깔끔히 멈추도록 execute 로 읽어요
  if to_regclass('priv.staging_marker') is not null then
    execute 'select exists (select 1 from priv.staging_marker where id = 1)' into marked;
  end if;
  if not marked then
    raise exception '시험장 표시가 없어요. 이 프로젝트가 시험장이 맞는지 이름을 확인한 뒤 05-mark-staging.sql 을 먼저 실행하세요. 아무것도 지우지 않았어요.';
  end if;

  -- 전쟁 데이터 (규칙 표 war.config 는 남겨요)
  select string_agg(format('war.%I', tablename), ', ') into t from pg_tables where schemaname = 'war' and tablename <> 'config';
  if t is not null then execute 'truncate table ' || t || ' cascade'; end if;

  -- 무역 진행 기록 + 학생
  delete from priv.pairing_requests where true;
  delete from priv.reflections where true;
  delete from priv.snapshots where true;
  delete from priv.trade_fails where true;
  delete from priv.expert_notes where true;
  delete from public.notices where true;
  update priv.students set uid = null, bound_at = null where true;
  delete from priv.students where true;
  perform priv.init_world();   -- 지도·땅·병력·재료·거래를 처음 상태로 (0단계·0턴)
  update priv.countries set name = null, flag_url = null, emblem_url = null, title = null where true;
end ${D};
select '시험장 초기화 완료' as result, (select count(*) from priv.students) as 학생수, (select phase from public.game where id = 1) as 단계;
`;
writeFileSync(new URL('15-staging-reset.sql', OUT), reset);
const seed = `-- ★ 시험장(earth-server 프로젝트) 전용 ★ 학생 명단을 지우고 가짜 학생 25명으로 바꿔요.
-- 순서: 10 → 01-war-install → 02-postcheck → 05-mark-staging → 15-staging-reset → 이 파일 → (컴퓨터에서) load-test --import
-- 안전장치: 시험장 표시(05-mark-staging.sql)가 없는데 이름이 「시험학생」이 아닌 학생이 있으면 (= 진짜 학생 명단일 수 있어요) 아무것도 바꾸지 않고 멈춰요.
-- 시험장 표시가 있으면 그 검사는 통과해요 (예전 명단이 남아 있으면 먼저 15-staging-reset.sql 을 실행하는 게 깔끔해요).

do ${D}
declare marked boolean := false;
begin
  if to_regclass('priv.staging_marker') is not null then
    execute 'select exists (select 1 from priv.staging_marker where id = 1)' into marked;
  end if;
  if to_regclass('priv.students') is null then
    raise exception '무역 설치가 안 되어 있어요. 10-staging-trade-install.sql 을 먼저 실행하세요';
  end if;
  if not marked and exists (select 1 from priv.students where name not like '시험학생%') then
    raise exception '시험장 표시 없이 진짜 학생 명단이 있어요! 시험장이 맞다면 05-mark-staging.sql 후 15-staging-reset.sql 을 먼저 실행하세요. 아무것도 바꾸지 않고 멈춰요.';
  end if;
end ${D};

-- 교사 비밀번호 (시험장 전용 임시 값. 바꾸고 싶으면 아래 글자만 바꾸고, load-test.config.json 의 adminPassword 도 같게)
select priv.set_admin_password('${PW}');

-- 가짜 학생 25명: 1번 나라 5명 + 2~6번 나라 4명씩 (닉네임은 시험 도구가 입장하면서 정해요)
delete from priv.pairing_requests where true;
delete from priv.reflections where true;
delete from priv.students where true;
insert into priv.students(country_id, no, name) values
${values.join(',\n')};

-- 무역 게임 1단계 · 1턴 상태로 (전쟁 가져오기가 되는 상태)
update public.game set phase = greatest(phase, 1), turn = greatest(turn, 1) where id = 1;
select priv.bump_game();

select count(*) as 가짜_학생수, (select phase from public.game where id = 1) as 단계, (select turn from public.game where id = 1) as 턴 from priv.students;
`;
writeFileSync(new URL('20-staging-seed.sql', OUT), seed);
writeFileSync(new URL('README.txt', OUT), `시험장(earth-server 프로젝트) 전용 폴더예요. 실제 수업 프로젝트(nation-server)에는 쓰지 마세요.
node tools/war/build-staging-sql.mjs 로 다시 만들 수 있어요.

시험장 SQL Editor에서 순서대로 (전체 붙여넣고 Run):
1) staging/10-staging-trade-install.sql   무역 설치 (함수·표·지도)
2) ../01-war-install.sql                  전쟁 설치
3) ../02-postcheck.sql                    ✅ 확인 (❌ 「직접 읽을 수 있음」이면 03-fix-grants.sql 후 다시)
4) staging/05-mark-staging.sql            이 프로젝트를 「시험장」으로 표시 — Supabase 화면에서 프로젝트 이름이 시험장(earth-server)인 것을 눈으로 확인한 뒤에만!
5) staging/15-staging-reset.sql           옛 학생 명단·진행 기록·전쟁 데이터 지우기 (표시가 없으면 아무것도 안 지우고 멈춰요)
6) staging/20-staging-seed.sql            교사 비밀번호(${PW}) + 가짜 학생 25명
그다음 컴퓨터에서: node tools/war/load-test.mjs --import  →  --run --students 25 --minutes 10  (13명 시험은 --students 13)
`);
console.log(`dist/war-install/staging/ 저장: 05·10·15·20 (학생 ${values.length}명)`);
