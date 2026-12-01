-- 전쟁 데이터는 무역 표와 독립적으로 보관한다.
create schema if not exists war;
revoke all on schema war from public;

create table if not exists war.game (
  id int primary key default 1 check (id = 1),
  turn int not null default 0,
  war_enabled boolean not null default false,
  imported_at timestamptz not null default now()
);
create table if not exists war.countries (
  id int primary key, type text not null, name text, flag_url text, emblem_url text,
  coin int not null, happy int not null, techs text[] not null,
  discovered int[] not null, explored int[] not null
);
create table if not exists war.inventory (
  country int not null, item text not null, qty int not null,
  primary key (country, item)
);
create table if not exists war.tiles (
  id int primary key, c int not null, r int not null, zone text,
  terrain text not null, res text, owner int, imp text
);
create table if not exists war.cities (
  id text primary key, tile_id int not null, kind text not null, type text not null,
  name text not null, def int not null, sea boolean not null, tech text, country int,
  buildings text[] not null, tier int not null, hp int not null, max_hp int not null,
  boss boolean not null default false, final boolean not null default false,
  rebel boolean not null default false
);
create table if not exists war.units (
  id int primary key, country int not null, kind text not null,
  tile_id int, hp int not null default 100,
  acted_turn int not null default -1, moves_turn int not null default -1,
  moves_left int not null default 0, attacked_turn int not null default -1
);
create table if not exists war.factories (
  country int not null, kind text not null, primary key (country, kind)
);
create table if not exists war.advanced (
  country int not null, kind text not null, primary key (country, kind)
);
revoke all on all tables in schema war from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on schema war from %I', role_name);
      execute format('revoke all on all tables in schema war from %I', role_name);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- E1 (H1): 역할·지갑·도시 시설·외교·시장·바뀜 번호 표
-- ---------------------------------------------------------------------
alter table war.game add column if not exists turn_seconds int not null default 180;
alter table war.game add column if not exists turn_end timestamptz;
alter table war.game add column if not exists import_turn int;   -- 가져온 순간의 턴 (이보다 턴이 올라가면 게임이 시작된 것)
alter table war.game add column if not exists paused boolean not null default false;
alter table war.game add column if not exists combat_on boolean not null default true;
alter table war.game add column if not exists paused_left int;   -- 일시정지 동안 맡아 둔 이번 턴의 남은 초 (재개하면 거기서부터 흘러요)

-- 역할: 학생 한 명이 최대 2개 (결석 대비). 한 나라에서 한 역할은 한 명 (결석 대행은 합동참모의장, 설계 2장)
-- slot: 고른 순서(1·2) · active: 지금 쓰는 역할(예산 지갑이 이 역할 것을 써요)
create table if not exists war.roles (
  student int not null,
  country int not null,
  role    text not null,
  absent  boolean not null default false,
  slot    int not null default 1,
  active  boolean not null default false,
  primary key (student, role),
  unique (country, role)
);
alter table war.roles add column if not exists slot int not null default 1;
alter table war.roles add column if not exists active boolean not null default false;
-- 예전 설치(학생당 한 줄)였다면 기본키를 (학생, 역할)로 바꿔요. 이미 고른 역할(행)은 그대로 남아요. 여러 번 실행해도 안전해요.
do $$
declare cname text;
begin
  select c.conname into cname from pg_constraint c
    where c.conrelid = 'war.roles'::regclass and c.contype = 'p'
      and array_length(c.conkey, 1) = 1;
  if cname is not null then
    execute format('alter table war.roles drop constraint %I', cname);
    alter table war.roles add primary key (student, role);
  end if;
  -- 기존 한 줄짜리 역할은 첫 번째(slot 1) · 지금 쓰는 역할로 둬요
  update war.roles set active = true
    where slot = 1 and not exists (select 1 from war.roles r2 where r2.student = war.roles.student and r2.active);
end $$;
-- 지갑: 공병사령관·참모총장 각자의 예산. 국고는 war.countries.coin + war.inventory (설계 2장)
create table if not exists war.wallets (
  country int not null,
  role    text not null,
  item    text not null,
  qty     int not null default 0,
  primary key (country, role, item)
);
-- 도시에 배치된 공장·고등 건물 (설계 3-2). 원래 나라: 특산 공장 수리 확인용
create table if not exists war.city_facilities (
  city           text not null,
  kind           text not null,
  class          text not null,          -- factory | advanced
  ruined         boolean not null default false,
  origin_country int,
  primary key (city, kind)
);
alter table war.tiles add column if not exists imp_ruined boolean not null default false;
-- 지도 바뀜 번호 (E2 규칙): 칸을 바꾸는 함수는 war.bump('map')을 부른 뒤, 바꾼 칸의 ver을 새 map 번호로 맞춘다.
-- (지금은 칸을 바꾸는 함수가 없고, 가져오기는 모든 칸 ver = 0)
alter table war.tiles add column if not exists ver int not null default 0;
alter table war.units add column if not exists commander text;   -- army | navy | air | engineer
alter table war.cities add column if not exists besieged boolean not null default false;
alter table war.countries add column if not exists shield_until int not null default 0;
alter table war.countries add column if not exists cities_lost int not null default 0;

-- 외교: 나라 쌍 (a < b). peace | war | ally
create table if not exists war.diplomacy (
  a            int not null,
  b            int not null,
  status       text not null default 'peace',
  changed_turn int not null default 0,
  no_war_until int not null default 0,
  primary key (a, b),
  check (a < b)
);
-- 제안: 동맹(ally)·평화(peace)·무역(trade)
create table if not exists war.offers (
  id     bigserial primary key,
  kind   text not null,
  from_c int not null,
  to_c   int not null,
  data   jsonb not null default '{}',
  status text not null default 'pending',
  turn   int not null
);
-- 도시국가 물물교환 시장 3곳 (설계 7장)
create table if not exists war.markets (
  id      int primary key check (id between 1 and 3),
  tile_id int not null,
  art     text not null,
  name    text not null
);
create table if not exists war.market_stock (
  market int not null,
  item   text not null,
  qty    int not null default 0,
  primary key (market, item)
);
-- 영역별 바뀜 번호 (화면이 「바뀐 것이 있는지」 묻을 때 씀, 설계 1-3). 번호를 올리는 함수는 별도 단계에서 만듦
create table if not exists war.versions (
  area    text not null,
  country int not null default 0,
  ver     bigint not null default 0,
  primary key (area, country)
);
-- 병과 최소 지급 결과 (설계 3-3, 관제실 지급 결과 표)
create table if not exists war.grants (
  country int not null,
  branch  text not null,
  kind    text not null,
  unit_id int,
  result  text not null,                 -- given | skipped
  reason  text,
  primary key (country, branch)
);

-- 역할 창고: 합참의장이 각 역할에 분배한 자원·코인 (설계 2-3)
create table if not exists war.role_wallets (
  country int  not null,
  role    text not null,
  item    text not null,     -- 'coin' | 자원 종류
  qty     int  not null default 0 check (qty >= 0),
  primary key (country, role, item)
);
-- 예산 요청: 역할 → 합참의장 (설계 2-3)
create table if not exists war.budget_requests (
  id         bigserial primary key,
  country    int  not null,
  role       text not null,   -- 요청 역할
  turn       int  not null,
  status     text not null default 'pending',  -- pending | approved | adjusted | rejected
  items      jsonb not null default '{}',      -- {item: qty, ...}
  note       text,
  created_at timestamptz not null default now()
);
-- 예산 분배 기록 (설계 2-3)
create table if not exists war.budget_log (
  id         bigserial primary key,
  country    int  not null,
  turn       int  not null,
  kind       text not null,   -- distribute | approve | adjust | reject | recall | return
  from_role  text,
  to_role    text,
  items      jsonb not null default '{}',
  note       text,
  created_at timestamptz not null default now()
);

revoke all on war.roles, war.wallets, war.role_wallets, war.budget_requests, war.budget_log,
  war.city_facilities, war.diplomacy, war.offers,
  war.markets, war.market_stock, war.versions, war.grants from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on war.roles, war.wallets, war.role_wallets, war.budget_requests, war.budget_log,
        war.city_facilities, war.diplomacy, war.offers,
        war.markets, war.market_stock, war.versions, war.grants from %I', role_name);
    end if;
  end loop;
end $$;

-- 한 칸에 군사 유닛 하나, 민간 유닛(노동자·정찰병) 하나 (설계 4-4). 동시에 들어오면 늦은 쪽이 막힘
create unique index if not exists war_units_one_military on war.units (tile_id)
  where tile_id is not null and kind not in ('worker', 'scout');
create unique index if not exists war_units_one_civil on war.units (tile_id)
  where tile_id is not null and kind in ('worker', 'scout');

-- 미션 완료 기록 (2026-11-08 결정: 학생별로 서버에 기록). 가져올 때 비운다
create table if not exists war.mission_done (
  student int not null,
  mission text not null,
  done_at timestamptz not null default now(),
  primary key (student, mission)
);
revoke all on war.mission_done from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on war.mission_done from %I', role_name);
    end if;
  end loop;
end $$;
-- E7: 도시별 턴당 한 부대 생산
alter table war.cities add column if not exists produced_turn int not null default -1;

-- ---------------------------------------------------------------------
-- E10 첩보: 정찰병이 적 도시 바로 옆 칸에서 본 나라 정보 스냅샷 (설계 2-1)
-- data: {name, color, coin, inventory, wallets, cities:[{id, name, tile, facilities:[{kind, class, ruined}]}]}
create table if not exists war.intel (
  observer  int not null,      -- 본 나라 (우리)
  target    int not null,      -- 보인 나라
  seen_turn int not null,      -- ○턴에 본 정보
  data      jsonb not null default '{}',
  primary key (observer, target)
);
revoke all on war.intel from public;

-- 이번 전쟁에서 뺀 학생 (예: 시험용 계정). 무역 표(priv.students)는 그대로 두고, 전쟁판만 이 학생을 없는 사람으로 쳐요.
-- 모둠 인원 수(4명 모둠 규칙)·역할 고르기·교사 목록·접속 모두 이 표를 따라요. 다시 가져와도(초기화) 이 표는 지워지지 않아요.
create table if not exists war.excluded_students (
  student     int primary key,
  excluded_at timestamptz not null default now()
);
revoke all on war.excluded_students from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on war.intel from %I', role_name);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- E11 성찰 양식: 게임이 끝난 뒤 학생이 돌아보는 답 (설계 12-6). 이름은 저장하지 않는다
alter table war.game add column if not exists reflect_open boolean not null default false;
create table if not exists war.reflections (
  student    int primary key,           -- 학생 id만 (실명·기기 id 저장 금지)
  country    int not null,
  role       text not null,
  a1         int not null,              -- 문항 1 고른 버튼 번호 (1~4)
  a2         int not null,
  a3         int not null,
  free_text  text not null,
  created_at timestamptz not null default now()
);
revoke all on war.reflections, war.game from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on war.reflections, war.game from %I', role_name);
    end if;
  end loop;
end $$;

-- 서버 부하 줄이기: 학생 폴링(war_poll)·행동 함수가 자주 읽는 조건에 인덱스 (여러 번 실행해도 안전)
create index if not exists war_tiles_ver on war.tiles (ver);
create index if not exists war_units_country on war.units (country);
create index if not exists war_cities_country on war.cities (country);
create index if not exists war_cities_tile on war.cities (tile_id);
create index if not exists war_roles_country on war.roles (country);
create index if not exists war_offers_to_pending on war.offers (to_c) where status = 'pending';

-- 활동 기록 (2026-12-02): 학생의 시장 구매·나라 간 무역·예산 요청/승인·병력 이동·생산·공격과 교사 지원을 한 곳에 남겨요.
-- 관제실 「지원·기록」 탭이 최신순·나라별로 읽어요. 실명은 저장하지 않아요(닉네임만). 가져오기를 다시 하면 비워요.
create table if not exists war.activity_log (
  id         bigserial primary key,
  country    int,
  turn       int not null default 0,
  kind       text not null,     -- market | trade | budget | move | transfer | attack | produce | support
  who        text,              -- 닉네임 또는 '교사'
  text       text not null,
  items      jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists war_activity_log_country on war.activity_log (country, id desc);
revoke all on war.activity_log from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('revoke all on war.activity_log from %I', role_name);
      execute format('revoke all on sequence war.activity_log_id_seq from %I', role_name);
    end if;
  end loop;
end $$;
