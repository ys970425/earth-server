// 시험장(earth-server 프로젝트) 전용 SQL 만들기 → dist/war-install/staging/
// 실행: node tools/war/build-staging-sql.mjs   (본 서버용 dist/war-install/*.sql 과 섞이지 않게 staging 폴더에만 써요)
// 1) 10-staging-trade-install.sql : 무역 설치(supabase/trade_setup.sql) 그대로 + 시험장 표시
// 2) 05-mark-staging.sql          : 이 프로젝트를 「시험장」으로 표시 (프로젝트 이름을 확인한 뒤에만 실행)
// 3) 15-staging-reset.sql         : 시험장 표시가 있을 때만 무역 학생·진행 기록과 전쟁 데이터를 지움 (표시가 없으면 아무것도 안 하고 멈춤)
// 4) 20-staging-seed.sql          : 교사 비밀번호 + 가짜 학생 25명(실제 반과 같게) + 무역 1턴 시작
// 05·10·15·20 은 맨 위 줄에 「지금 Supabase 주소창의 프로젝트 ref」를 넣어야 일하고, 본 서버 ref 이거나 본 서버 표시(priv.production_marker)가 있으면 무조건 멈춰요.
// 본 서버 표시 SQL: dist/war-install/production/00-mark-production.sql (본 서버에서 한 번)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const REAL_REF = 'yadpnluvrdvpxultdibw';   // 본 서버(nation-server) — 이 ref 에서는 시험장 SQL·부하 시험이 무조건 멈춰요

const ROOT = new URL('../../', import.meta.url);
const OUT = new URL('dist/war-install/staging/', ROOT);
mkdirSync(OUT, { recursive: true });

const trade = readFileSync(new URL('supabase/trade_setup.sql', ROOT), 'utf8').replace(/\r\n/g, '\n');
const banner = `-- ★ 시험장(earth-server 프로젝트) 전용 ★ 실제 수업 프로젝트(nation-server)에는 실행하지 마세요.
-- 무역 게임 설치 전체(supabase/trade_setup.sql 과 같은 내용). 여러 번 실행해도 안전해요.
-- node tools/war/build-staging-sql.mjs 로 만들어져요. 직접 고치지 마세요.
-- 본 서버 표시가 있거나 본 서버 ref 이면 맨 앞에서 멈춰요 (뒤의 설치도 실행되지 않아요).
`;

const PW = 'loadtest-2026';
const per = [5, 4, 4, 4, 4, 4];   // 실제 반과 같게: 5명 모둠 1개 + 4명 모둠 5개 = 25명
const values = [];
per.forEach((n, g) => { for (let i = 1; i <= n; i++) values.push(`(${g + 1}, ${i}, '시험학생${g + 1}-${i}')`); });
const D = '$' + '$';

// 맨 위 줄: 사용자가 지금 열린 Supabase 주소창(…/project/〈ref〉)의 ref 를 붙여 넣어요. 파일에는 늘 비워 둬요.
const refLine = `-- ① 아래 따옴표 안에 「지금 이 SQL Editor가 열린 Supabase 주소창」의 프로젝트 ref 를 붙여 넣고 Run 하세요.
--    주소 모양: https://supabase.com/dashboard/project/〈ref〉/sql/…   (비워 두면 멈춰요 · 본 서버 ref 이면 무조건 멈춰요)
select set_config('earth.project_ref', '', false);
`;
// do 블록 안에 넣는 공통 안전장치 (ref·본 서버 흔적 검사). 변수 ref text, hit boolean 필요
const guard = `  -- 안전장치 ⓪: 본 서버 표시(priv.production_marker, production/00-mark-production.sql)가 있으면 무조건 멈춰요
  if to_regclass('priv.production_marker') is not null then
    raise exception '본 서버 표시(priv.production_marker)가 있는 프로젝트예요! 시험장 SQL 은 여기서 실행할 수 없어요. 아무것도 바꾸지 않았어요.';
  end if;
  -- 안전장치 ①: 프로젝트 ref
  ref :=lower(trim(coalesce(current_setting('earth.project_ref', true), '')));
  if ref = '' then
    raise exception '맨 위 줄 따옴표 안에 지금 Supabase 주소창의 프로젝트 ref 를 넣고 다시 Run 하세요. 아무것도 바꾸지 않았어요.';
  end if;
  if position('${REAL_REF}' in ref) > 0 then
    raise exception '본 서버(nation-server, ${REAL_REF})예요! 시험장 SQL 은 여기서 실행할 수 없어요. 아무것도 바꾸지 않았어요.';
  end if;
  -- 안전장치 ②: 이 프로젝트 저장소에 본 서버 주소로 올린 국기·문장 그림이 있으면 본 서버예요
  if to_regclass('storage.objects') is not null and to_regclass('priv.countries') is not null then
    execute $q$select exists (select 1 from priv.countries c join storage.objects o on o.bucket_id = 'images'
        and (coalesce(c.flag_url, '') like '%' || o.name or coalesce(c.emblem_url, '') like '%' || o.name)
      where coalesce(c.flag_url, '') || coalesce(c.emblem_url, '') like '%${REAL_REF}%')$q$ into hit;
    if hit then
      raise exception '이 프로젝트에 본 서버(${REAL_REF}) 국기·문장 그림이 있어요. 본 서버로 보여서 멈춰요. 아무것도 바꾸지 않았어요.';
    end if;
  end if;
`;

// 10번(무역 설치)도 맨 앞에서 같은 안전장치로 멈춰요. Supabase SQL Editor 는 한 번에 보낸 글 전체가 한 덩어리라 여기서 멈추면 뒤도 실행되지 않아요.
writeFileSync(new URL('10-staging-trade-install.sql', OUT), banner + refLine + `do ${D}
declare ref text; hit boolean := false;
begin
${guard}end ${D};

` + trade);

// 본 서버 표시 (본 서버 SQL Editor 에서 한 번). 사고로 심어진 시험장 표시도 지워요.
mkdirSync(new URL('../production/', OUT), { recursive: true });
writeFileSync(new URL('../production/00-mark-production.sql', OUT), `-- ★ 본 서버(nation-server, ${REAL_REF}) 표시 ★ 본 서버 SQL Editor 에서만 실행하세요. 여러 번 실행해도 안전해요.
-- 이 표가 있으면 시험장 SQL(staging 05·10·15·20)과 부하 시험 도구가 무조건 멈춰요. 학생·게임 데이터는 건드리지 않아요.
drop table if exists priv.staging_marker;   -- 사고로 심어진 시험장 표시 지우기
create table if not exists priv.production_marker (
  id int primary key default 1 check (id = 1),
  project_ref text not null default '${REAL_REF}',
  marked_at timestamptz not null default now()
);
insert into priv.production_marker(id) values (1) on conflict do nothing;
revoke all on priv.production_marker from public;
-- 부하 시험 도구가 「본 서버인가요?」를 물어보는 함수 (참/거짓만 알려 줘요)
create or replace function public.war_is_production() returns boolean
language sql stable security definer set search_path = priv, public as ${D} select to_regclass('priv.production_marker') is not null ${D};
revoke all on function public.war_is_production() from public;
do ${D} declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then execute format('grant execute on function public.war_is_production() to %I', r); end if;
end loop; end ${D};
notify pgrst, 'reload schema';
select '본 서버로 표시했어요' as result, project_ref, marked_at, to_regclass('priv.staging_marker') is null as 시험장_표시_없음 from priv.production_marker;
`);

const mark = `-- ★ 시험장 표시 ★ 이 프로젝트가 「시험장(earth-server)」이 맞다고 Supabase 화면의 프로젝트 이름으로 확인한 뒤에만 실행하세요.
-- 실제 수업 프로젝트(nation-server)에는 절대 실행하지 마세요. 이 표가 있어야 15-staging-reset.sql 이 일해요.
-- 여러 번 실행해도 안전해요. 표시를 없애려면: drop table priv.staging_marker;
${refLine}
do ${D}
declare ref text; hit boolean := false; marked boolean := false;
begin
${guard}
  if to_regclass('priv.staging_marker') is not null then
    execute 'select exists (select 1 from priv.staging_marker where id = 1)' into marked;
  end if;
  -- 안전장치 ③: 진짜 학생이 전쟁 역할을 고른 프로젝트(수업 중인 본 서버)는 시험장으로 표시하지 않아요
  if not marked and to_regclass('war.roles') is not null then
    execute $q$select exists (select 1 from war.roles r join priv.students s on s.id = r.student where s.name not like '시험학생%')$q$ into hit;
    if hit then
      raise exception '진짜 학생이 전쟁 역할을 고른 프로젝트예요(수업 중인 본 서버로 보여요). 시험장으로 표시하지 않고 멈춰요.';
    end if;
  end if;
  execute $q$create table if not exists priv.staging_marker (
    id int primary key default 1 check (id = 1),
    marked_at timestamptz not null default now(),
    project_ref text,
    note text not null default '시험장(earth-server): 가짜 데이터만')$q$;
  execute 'alter table priv.staging_marker add column if not exists project_ref text';
  execute 'insert into priv.staging_marker(id, project_ref) values (1, $1) on conflict (id) do update set project_ref = excluded.project_ref' using ref;
  execute 'revoke all on priv.staging_marker from public';
end ${D};
select '시험장으로 표시했어요' as result, marked_at, project_ref from priv.staging_marker;
`;
writeFileSync(new URL('05-mark-staging.sql', OUT), mark);

const markedCheck = `  if to_regclass('priv.staging_marker') is not null then
    execute 'select exists (select 1 from priv.staging_marker where id = 1)' into marked;
  end if;`;

const reset = `-- ★ 시험장(earth-server) 전용 초기화 ★ 05-mark-staging.sql 로 표시된 프로젝트에서만 일해요.
-- 지우는 것: 무역 학생 명단·역할·기기 연결·진행 기록(땅·병력·재료·거래·알림)과 전쟁 데이터 전부.
-- 지우지 않는 것: 표 구조·함수·규칙 숫자·교사 비밀번호.  표시가 없거나 본 서버 ref 이면 아무것도 안 하고 멈춰요.
-- 전부 한 덩어리(do) 라서 중간에 멈추면 아무것도 바뀌지 않아요.
${refLine}
do ${D}
declare t text; ref text; hit boolean := false; marked boolean := false;
begin
${guard}
${markedCheck}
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
-- 안전장치: 본 서버 ref 이면 무조건 멈춰요. 시험장 표시(05)가 없는데 이름이 「시험학생」이 아닌 학생이 있으면 (= 진짜 학생 명단일 수 있어요) 멈춰요.
-- 시험장 표시가 있으면 실명 검사는 통과해요 (예전 명단이 남아 있으면 먼저 15-staging-reset.sql 을 실행하는 게 깔끔해요).
-- 전부 한 덩어리(do) 라서 멈추면 아무것도 바뀌지 않아요.
${refLine}
do ${D}
declare ref text; hit boolean := false; marked boolean := false;
begin
  if to_regclass('priv.students') is null then
    raise exception '무역 설치가 안 되어 있어요. 10-staging-trade-install.sql 을 먼저 실행하세요';
  end if;
${guard}
${markedCheck}
  if not marked and exists (select 1 from priv.students where name not like '시험학생%') then
    raise exception '시험장 표시 없이 진짜 학생 명단이 있어요! 시험장이 맞다면 05-mark-staging.sql 후 15-staging-reset.sql 을 먼저 실행하세요. 아무것도 바꾸지 않고 멈춰요.';
  end if;

  -- 교사 비밀번호 (시험장 전용 임시 값. 바꾸고 싶으면 아래 글자만 바꾸고, load-test.config.json 의 adminPassword 도 같게)
  perform priv.set_admin_password('${PW}');

  -- 가짜 학생 25명: 1번 나라 5명 + 2~6번 나라 4명씩 (닉네임은 시험 도구가 입장하면서 정해요)
  delete from priv.pairing_requests where true;
  delete from priv.reflections where true;
  delete from priv.students where true;
  insert into priv.students(country_id, no, name) values
${values.map(v => '    ' + v).join(',\n')};

  -- 무역 게임 1단계 · 1턴 상태로 (전쟁 가져오기가 되는 상태)
  update public.game set phase = greatest(phase, 1), turn = greatest(turn, 1) where id = 1;
  perform priv.bump_game();
end ${D};
select count(*) as 가짜_학생수, (select phase from public.game where id = 1) as 단계, (select turn from public.game where id = 1) as 턴 from priv.students;
`;
writeFileSync(new URL('20-staging-seed.sql', OUT), seed);
writeFileSync(new URL('README.txt', OUT), `시험장(earth-server 프로젝트) 전용 폴더예요. 실제 수업 프로젝트(nation-server, ${REAL_REF})에는 쓰지 마세요.
node tools/war/build-staging-sql.mjs 로 다시 만들 수 있어요.
05·10·15·20 은 맨 위 set_config 줄의 따옴표 안에 「지금 주소창의 프로젝트 ref」를 넣어야 일해요. 본 서버 ref 이거나 본 서버 표시(priv.production_marker)가 있으면 무조건 멈춰요.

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
