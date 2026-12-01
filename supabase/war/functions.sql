-- Lock war.game FOR SHARE, then countries FOR UPDATE in ascending id order.
-- Actions involving two countries must lock both only through act_start p_other.
drop function if exists war.act_start(text, boolean);
drop function if exists war.lock_countries(int, int);

-- 이번 전쟁에서 뺀 학생(war.excluded_students)을 다루는 공통 함수.
-- 무역 표(priv.students)는 그대로 두고, 전쟁판에서만 그 학생을 「없는 사람」으로 쳐요.
create or replace function war.is_excluded(p_student int) returns boolean
language sql stable as $$ select exists (select 1 from war.excluded_students where student = p_student) $$;
-- 모둠 인원: 뺀 학생은 세지 않아요 (4명 모둠 규칙 = 이 수가 4 이하일 때)
create or replace function war.group_size(p_country int) returns int
language sql stable as $$
  select count(*)::int from priv.students s
  where s.country_id = p_country and not exists (select 1 from war.excluded_students x where x.student = s.id) $$;
create or replace function war.need_in_war(p_student int) returns void
language plpgsql stable as $$
begin
  if war.is_excluded(p_student) then
    perform priv.err('NOT_IN_WAR', '이 자리는 이번 전쟁에 참여하지 않아요. 선생님께 물어보세요.');
  end if;
end $$;
revoke all on function war.is_excluded(int) from public;
revoke all on function war.group_size(int) from public;
revoke all on function war.need_in_war(int) from public;
-- 역할 도우미: 학생은 역할을 최대 2개까지 가져요. 합동참모의장(chief)은 모든 역할 일을 언제나 할 수 있어요.
create or replace function war.role_keys(p_student int) returns text[]
language sql stable as $$ select coalesce(array_agg(role order by slot, role), '{}'::text[]) from war.roles where student = p_student $$;
create or replace function war.can_act(p_student int, p_role text) returns boolean
language sql stable as $$ select exists (select 1 from war.roles where student = p_student and (role = p_role or role = 'chief')) $$;
-- 예산 지갑에 쓰는 역할: 지금 쓰는(active) 비-의장 역할, 없으면 첫 번째 비-의장 역할
create or replace function war.wallet_role_of(p_student int) returns text
language sql stable as $$ select role from war.roles where student = p_student and role <> 'chief' order by active desc, slot, role limit 1 $$;
revoke all on function war.role_keys(int) from public;
revoke all on function war.can_act(int, text) from public;
revoke all on function war.wallet_role_of(int) from public;

create or replace function war.act_start(p_role text, p_combat boolean default false, p_other int default null) returns jsonb
language plpgsql as $$
declare
  student priv.students;
  own_role text;
  role_name text;
  g war.game;
begin
  select * into student from priv.students where uid = auth.uid();
  if not found then
    perform priv.err('NO_AUTH', '접속 정보가 없어요. 새로고침해 주세요.');
  end if;
  perform war.need_in_war(student.id);

  select * into g from war.game where id = 1 for share;
  perform 1 from war.countries
    where id = student.country_id or id = p_other order by id for update;

  -- 학생이 가진 역할(최대 2개) 중 하나이거나 합동참모의장이면 통과 (의장은 다른 역할이 있든 없든 언제나)
  select (war.role_keys(student.id))[1] into own_role;
  select r->>'name' into role_name
    from jsonb_array_elements(war.cfg()->'ROLES') r where r->>'key' = p_role;
  if role_name is null or not war.can_act(student.id, p_role) then
    perform priv.err('ROLE_ONLY', '이 일은 ' || coalesce(role_name, p_role, '담당 역할') || '이(가) 해요');
  end if;
  if g.paused then
    perform priv.err('PAUSED', '지금은 잠깐 멈춘 시간이에요');
  end if;
  if p_combat and not g.combat_on then
    perform priv.err('NO_COMBAT', '지금은 싸울 수 없는 시간이에요');
  end if;
  return jsonb_build_object('student', student.id, 'country', student.country_id,
    'role', own_role, 'acting_as', case when not (p_role = any(war.role_keys(student.id))) then p_role end);
end $$;
revoke all on function war.act_start(text, boolean, int) from public;

-- schema의 war.versions에 설계 1-3의 영역만 기록한다. 호출한 행동과 같은 트랜잭션이다.
create or replace function war.bump(p_section text, p_country int default 0) returns void
language plpgsql as $$
begin
  if p_section is null or p_section not in
    ('game', 'map', 'units', 'cities', 'diplomacy', 'country', 'notice', 'markets') then
    perform priv.err('BAD_SECTION', '없는 영역이에요');
  end if;
  insert into war.versions(area, country, ver) values (p_section, p_country, 1)
    on conflict (area, country) do update set ver = war.versions.ver + 1;
end $$;
revoke all on function war.bump(text, int) from public;

-- 병력의 칸을 바꾸는 유일한 길. 이후 이동·생산·점령 함수는 칸을 바꿀 때 반드시 이 함수를 쓴다.
-- 한 칸 한 유닛 유일 조건에 걸리면(동시에 같은 칸으로 들어온 늦은 쪽) 쉬운 말로 알려 준다.
create or replace function war.place_unit(p_unit int, p_tile int) returns void
language plpgsql as $$
begin
  update war.units set tile_id = p_tile where id = p_unit;
  if not found then
    perform priv.err('NO_UNIT', '없는 병력이에요.');
  end if;
exception when unique_violation then
  perform priv.err('TILE_TAKEN', '먼저 온 병력이 있어요. 다른 칸을 골라 주세요.');
end $$;
revoke all on function war.place_unit(int, int) from public;

-- 병력의 남은 이동력 (설계 4-4): 노동자 2, 정찰병 5, 구축함·전투기는 전쟁 규칙, 나머지는 무역 규칙
create or replace function war.moves_left_full(p_kind text, cfg jsonb, wcfg jsonb) returns
  int language sql stable as $$
  select coalesce((wcfg->'UNITS'->p_kind->>'move')::int, 0)
$$;

-- 이동 (설계 4-4): 경로를 한 칸씩 검사하고 마지막 칸은 war.place_unit으로 놓는다 (한 칸 한 유닛은 DB가 최종 판정)
create or replace function public.war_move(p_unit int, p_path int[]) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  cfg jsonb := priv.cfg();
  wcfg jsonb := war.cfg();
  u war.units;
  t war.tiles;
  my_country int;
  sea boolean; air boolean;
  left_ int;
  i int; step int; prev int;
begin
  select * into u from war.units where id = p_unit;
  if not found then perform priv.err('NO_UNIT', '없는 병력이에요.'); end if;
  select country_id into my_country from priv.students where uid = auth.uid();
  if my_country is null then perform priv.err('NO_AUTH', '무역 앱에서 먼저 접속해 주세요.'); end if;
  if u.country <> my_country then perform priv.err('NOT_MINE', '우리 나라 병력이 아니에요.'); end if;
  -- 역할·결석 대행·일시정지 검사와 나라 잠금 (병력의 조종 역할로)
  perform war.act_start(u.commander);
  select * into u from war.units where id = p_unit for update;
  sea := coalesce((wcfg->'UNITS'->u.kind->>'sea')::boolean, false);
  air := coalesce(wcfg->'UNITS'->u.kind->>'branch', wcfg->'BRANCH'->>u.kind, '') = 'air';
  left_ := u.moves_left;
  if coalesce(array_length(p_path, 1), 0) = 0 then perform priv.err('BAD_PATH', '갈 칸을 골라 주세요.'); end if;
  if array_length(p_path, 1) > left_ then
    perform priv.err('NO_MOVES', '이동력이 모자라요 (남은 이동력 ' || left_ || ')');
  end if;
  prev := u.tile_id;
  for i in 1 .. array_length(p_path, 1) loop
    step := p_path[i];
    if step is null or prev is null or priv.tdist(prev, step) <> 1 then
      perform priv.err('BAD_PATH', '이어지지 않는 길이에요.');
    end if;
    select * into t from war.tiles where id = step;
    if not found then perform priv.err('BAD_PATH', '없는 칸이에요.'); end if;
    -- 모든 병력: 다른 나라 도시 칸과 시장 칸에는 들어갈 수 없음
    if exists (select 1 from war.cities c where c.tile_id = step and c.country is distinct from u.country) then
      perform priv.err('NO_ENTRY', '다른 나라 도시에는 들어갈 수 없어요.');
    end if;
    if exists (select 1 from war.markets m where m.tile_id = step) then
      perform priv.err('NO_ENTRY', '시장 섬에는 들어갈 수 없어요.');
    end if;
    if not air then
      if sea then
        -- 배: 바다·해안만 (출발 칸은 검사하지 않는다 — 점령한 도시에서 나갈 수 있게)
        if t.terrain not in ('ocean', 'coast') then perform priv.err('BAD_TILE', '배는 바다로만 다녀요.'); end if;
      else
        -- 땅 유닛: 바다·해안·산 금지
        if t.terrain in ('ocean', 'coast', 'mountain') then perform priv.err('BAD_TILE', '바다와 산은 지나갈 수 없어요.'); end if;
        -- 땅·바다 유닛: 다른 나라 병력(군사·민간)이 있는 칸을 지나갈 수 없음
        if exists (select 1 from war.units o where o.tile_id = step and o.country <> u.country) then
          perform priv.err('BLOCKED', '다른 나라 병력이 있는 칸은 지나갈 수 없어요.');
        end if;
      end if;
    end if;
    prev := step;
  end loop;
  -- 멈추는 칸: 공군은 바다·해안에 멈출 수 없음. 같은 종류 병력 유무는 place_unit의 유일 조건이 최종 판정
  if air and t.terrain in ('ocean', 'coast') then
    perform priv.err('BAD_STOP', '공군은 바다 위에 멈출 수 없어요. 땅으로 가요.');
  end if;
  perform war.place_unit(u.id, prev);
  update war.units set moves_left = left_ - array_length(p_path, 1) where id = u.id;
  perform war.bump('units');
  perform war.log_act(u.country, 'move', war.uname(u.kind) || ' 이동: 칸 ' || u.tile_id || ' → ' || prev);
  -- E10: 정찰병이 이동해 도착하면 그 나라의 첩보를 갱신 (정찰병이 아니면 건너뜀). 첩보 쪽 오류가 나도 이동은 성공해야 하므로 격리해서 부른다
  if u.kind = 'scout' then perform war.intel_refresh_safe(u.country); end if;
  return jsonb_build_object('ok', true, 'unit', u.id, 'kind', u.kind, 'tile', prev,
    'moves_left', left_ - array_length(p_path, 1));
end $$;
revoke all on function public.war_move(int, int[]) from public;

-- 지휘권 넘기기 (설계 4-3): 병력 종류·이동력은 그대로, 조종하는 참모총장만 바뀜
create or replace function public.war_transfer(p_unit int, p_to text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  u war.units;
  my_country int;
begin
  select * into u from war.units where id = p_unit;
  if not found then perform priv.err('NO_UNIT', '없는 병력이에요.'); end if;
  select country_id into my_country from priv.students where uid = auth.uid();
  if my_country is null then perform priv.err('NO_AUTH', '무역 앱에서 먼저 접속해 주세요.'); end if;
  if u.country <> my_country then perform priv.err('NOT_MINE', '우리 나라 병력이 아니에요.'); end if;
  perform war.act_start(u.commander);
  if u.kind in ('worker', 'scout') then
    perform priv.err('NOT_MILITARY', '노동자와 정찰병은 넘길 수 없어요.');
  end if;
  if p_to not in ('army', 'navy', 'air') then
    perform priv.err('BAD_BRANCH', '육·해·공 참모총장 중에 골라 주세요.');
  end if;
  if p_to = u.commander then
    perform priv.err('SAME_BRANCH', '이미 그 참모총장이 조종하고 있어요.');
  end if;
  update war.units set commander = p_to where id = u.id;
  perform war.bump('units');
  perform war.log_act(u.country, 'transfer', war.uname(u.kind) || ' 지휘권: ' || war.rname(u.commander) || ' → ' || war.rname(p_to));
  return jsonb_build_object('ok', true, 'unit', u.id, 'kind', u.kind, 'commander', p_to);
end $$;
revoke all on function public.war_transfer(int, text) from public;

-- ---------------------------------------------------------------------
-- E3 ①a: 미션 (완료는 서버에 학생별로 기록. 행동 자체의 성공은 서버가 확인하지 않는다)
-- ---------------------------------------------------------------------
-- 내 역할 + 대행 역할(결석·빈 역할 대행, 4명 모둠 합참의 공병) 목록
create or replace function war.my_roles(p_student int, p_country int) returns text[]
language plpgsql stable as $$
declare
  wcfg jsonb := war.cfg();
  mine text[] := war.role_keys(p_student);
begin
  if 'chief' = any(mine) then
    mine := mine || coalesce((select array_agg(def.value->>'key' order by ord)
      from jsonb_array_elements(wcfg->'ROLES') with ordinality def(value, ord)
      left join war.roles rr on rr.country = p_country and rr.role = def.value->>'key'
      where def.value->>'key' <> 'chief' and (rr.student is null or rr.absent)), '{}');
  end if;
  return mine;
end $$;

-- 미션 완료 기록: 내 미션이고 열려 있는 것만. 이미 했으면 그대로 성공
create or replace function public.war_mission_done(p_mission text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  s priv.students;
  wcfg jsonb := war.cfg();
  mdef jsonb;
  my_roles text[];
begin
  select * into s from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '무역 앱에서 먼저 접속해 주세요.'); end if;
  select mi into mdef from jsonb_array_elements(wcfg->'MISSIONS') mi where mi->>'key' = p_mission;
  if not found then perform priv.err('BAD_MISSION', '아직 열리지 않았거나 내 미션이 아니에요.'); end if;
  my_roles := war.my_roles(s.id, s.country_id);
  if not ((mdef->>'role') = any(my_roles))
    or not ((mdef->>'opens') = any(array(select jsonb_array_elements_text(wcfg->'OPEN_STAGES')))) then
    perform priv.err('BAD_MISSION', '아직 열리지 않았거나 내 미션이 아니에요.');
  end if;
  insert into war.mission_done(student, mission) values (s.id, p_mission)
    on conflict (student, mission) do nothing;
  perform war.bump('country', s.country_id);
  return jsonb_build_object('ok', true, 'mission', p_mission, 'done', true);
end $$;
revoke all on function public.war_mission_done(text) from public;

-- 내 미션 목록 (내 역할 + 대행 역할만)
create or replace function public.war_missions() returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  s priv.students;
  wcfg jsonb := war.cfg();
  my_roles text[];
begin
  select * into s from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '무역 앱에서 먼저 접속해 주세요.'); end if;
  my_roles := war.my_roles(s.id, s.country_id);
  return coalesce((select jsonb_agg(jsonb_build_object(
      'key', mi->>'key', 'role', mi->>'role', 'order', (mi->>'order')::int,
      'text', mi->>'text', 'opens', mi->>'opens',
      'open', (mi->>'opens') = any(array(select jsonb_array_elements_text(wcfg->'OPEN_STAGES'))),
      'done', exists (select 1 from war.mission_done md where md.student = s.id and md.mission = mi->>'key'))
    order by (mi->>'order')::int)
    from jsonb_array_elements(wcfg->'MISSIONS') mi
    where (mi->>'role') = any(my_roles)), '[]'::jsonb);
end $$;
revoke all on function public.war_missions() from public;

-- 교사용 미션 현황 (닉네임만, 실명 금지)
create or replace function public.war_admin_missions() returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  perform priv.need_admin();
  return jsonb_build_object('missions', (select coalesce(jsonb_agg(jsonb_build_object(
      'student', s.id, 'country', s.country_id, 'nick', coalesce(s.nickname, '친구' || s.id),
      'role', r.roles[1], 'roles', coalesce(to_jsonb(r.roles), '[]'::jsonb),
      'done', coalesce((select jsonb_agg(md.mission order by md.mission)
        from war.mission_done md where md.student = s.id), '[]'::jsonb),
      'total_open', (select count(*) from jsonb_array_elements(war.cfg()->'MISSIONS') mi
        where (mi->>'opens') = any(array(select jsonb_array_elements_text(war.cfg()->'OPEN_STAGES')))
          and (mi->>'role') = any(coalesce(r.roles, '{}'::text[])))
    ) order by s.country_id, s.no, s.id), '[]'::jsonb)
  from priv.students s
  left join lateral (select array_agg(role order by slot, role) roles from war.roles where student = s.id) r on true
  where not war.is_excluded(s.id)));
end $$;
revoke all on function public.war_admin_missions() from public;

create or replace function war.admin_import(p_confirm text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  cfg jsonb;          -- 무역 규칙 (UNITS, CS_TIERS, W)
  wcfg jsonb;         -- 전쟁 규칙 (BRANCH, BUILDING_CLASS, MARKET, SPECIALTY_ITEM, TURN)
  u record; cr record; co record; mrow record;
  destination int;
  moved int := 0;
  converted int;
  cities_list text[];
  facs text[];
  i int; n int;
  br text;            -- 지급할 병과
  k text;             -- 지급할 병력 종류
  cap_tile int;
  dest_tile int; cand int;
  new_id int;
  reason text;
  granted int := 0;
begin
  perform priv.need_admin();
  if p_confirm is distinct from '초기화' then
    raise exception '「초기화」라고 입력해야 가져와요';
  end if;
  -- 같은 표를 동시에 초기화하는 요청도 순서대로 처리한다.
  lock table war.game in exclusive mode;
  cfg := priv.cfg();
  wcfg := war.cfg();
  if wcfg is null then raise exception 'war.config가 비어 있어요. config.sql을 먼저 실행해 주세요'; end if;
  truncate war.game, war.countries, war.inventory, war.tiles, war.cities,
    war.units, war.factories, war.advanced,
    war.roles, war.wallets, war.city_facilities, war.diplomacy, war.offers,
    war.markets, war.market_stock, war.grants, war.versions, war.mission_done,
    war.intel, war.reflections, war.activity_log;
  insert into war.game(id, turn, imported_at, import_turn)
    select id, turn, now(), turn from public.game;
  insert into war.countries
    select id, type, name, flag_url, emblem_url, coin, happy, techs, discovered, explored
    from priv.countries;
  insert into war.inventory select country, item, qty from priv.inventory;
  insert into war.tiles select id, c, r, zone, terrain, res, owner, imp from priv.tiles;
  insert into war.cities
    select id, tile_id, kind, type, name, def, sea, tech, country, buildings,
      tier, hp, max_hp, boss, final, rebel
    from priv.cities where not rebel and (not (boss or final) or country is not null);
  update war.cities set tier = least(tier, 4), boss = false, final = false,
    def = (cfg->'CS_TIERS'->least(tier, 4)->>'def')::int,
    max_hp = (cfg->'CS_TIERS'->least(tier, 4)->>'hp')::int,
    hp = (cfg->'CS_TIERS'->least(tier, 4)->>'hp')::int
    where boss or final;
  get diagnostics converted = row_count;
  update war.cities set def = (wcfg->'CAPITAL'->>'def')::int,
    hp = (wcfg->'CAPITAL'->>'hp')::int, max_hp = (wcfg->'CAPITAL'->>'hp')::int where kind = 'capital';
  insert into war.factories select country, kind from priv.factories;
  insert into war.advanced select country, kind from priv.advanced;
  -- 원래 칸의 첫 유닛만 제자리에, 나머지(겹친 것·맞지 않는 지형·다른 나라 도시 칸)는 칸을 비워서 넣는다.
  -- 기존 종류 → 새 종류 매핑 (병과 개편: 학생 유닛 개수·위치 유지)
  insert into war.units(id, country, kind, tile_id, hp)
  select s.id, s.country,
    coalesce(wcfg->'KIND_MAP'->>s.kind, s.kind),
    case when t.id is null then s.tile_id
         when x.n > 1 then null
         when coalesce((wcfg->'UNITS'->coalesce(wcfg->'KIND_MAP'->>s.kind,s.kind)->>'sea')::boolean, false)
           then case when t.terrain in ('ocean', 'coast') then s.tile_id else null end
         when t.terrain in ('ocean', 'coast', 'mountain') then null
         when exists (select 1 from war.cities c where c.tile_id = t.id and c.country is distinct from s.country) then null
         else s.tile_id end,
    100
  from priv.units s
  join (select id, row_number() over (
          partition by tile_id, (kind in ('worker', 'scout')) order by id) as n
        from priv.units) x on x.id = s.id
  left join war.tiles t on t.id = s.tile_id;
  for u in select w.*, s.tile_id as origin from war.units w
    join priv.units s on s.id = w.id where w.tile_id is null order by w.id loop
    select t.id into destination from war.tiles t
    where case when coalesce((cfg->'UNITS'->u.kind->>'sea')::boolean, false)
      then t.terrain in ('ocean', 'coast')
      else t.terrain not in ('ocean', 'coast', 'mountain') and not exists (
        select 1 from war.cities c where c.tile_id = t.id and c.country is distinct from u.country)
      end
      and not exists (select 1 from war.units occupied where occupied.tile_id = t.id
        and (occupied.kind in ('worker', 'scout')) = (u.kind in ('worker', 'scout')))
    order by priv.tdist(u.origin, t.id),
      case when t.owner = u.country then 0 else 1 end, t.id limit 1;
    if destination is null then
      raise exception '병력을 놓을 빈 칸이 없어요 (유닛 %)', u.id;
    end if;
    update war.units set tile_id = destination where id = u.id;
    moved := moved + 1;
  end loop;

  -- 병력 조종 역할: 군사 유닛은 병과, 노동자·정찰병은 공병사령관 (설계 2장, H3-3)
  update war.units set commander = case
    when kind in ('worker', 'scout') then 'engineer'
    else coalesce(wcfg->'UNITS'->kind->>'branch', wcfg->'BRANCH'->>kind) end
   where commander is null;

  -- 공장·고등 건물을 도시에 배치 (설계 3-2): 수도가 아닌 도시들에 골고루, 결정적 순서로
  for co in select id from war.countries order by id loop
    cities_list := (select array_agg(id order by id) from war.cities where country = co.id and kind <> 'capital');
    if cities_list is null then
      cities_list := (select array_agg(id order by id) from war.cities where country = co.id and kind = 'capital');
    end if;
    facs := coalesce((select array_agg('factory|' || kind order by kind) from priv.factories where country = co.id), '{}')
         || coalesce((select array_agg('advanced|' || kind order by kind) from priv.advanced where country = co.id), '{}');
    for i in 1 .. coalesce(array_length(facs, 1), 0) loop
      insert into war.city_facilities(city, kind, class, ruined, origin_country)
      values (cities_list[1 + (i - 1) % coalesce(array_length(cities_list, 1), 1)],
        split_part(facs[i], '|', 2), split_part(facs[i], '|', 1), false, co.id);
    end loop;
  end loop;

  -- 병과 최소 지급 (설계 3-3): 육군→창병, 해군→구축함, 공군→전투 헬기. 빈 칸 = 군사 유닛이 없는 칸
  for co in select id from war.countries order by id loop
    foreach br in array array['army', 'navy', 'air'] loop
      continue when exists (
        select 1 from war.units where country = co.id and coalesce(wcfg->'UNITS'->kind->>'branch', wcfg->'BRANCH'->>kind, '') = br);
      dest_tile := null; reason := null; k := null;
      if br = 'army' then
        k := 'spear';
        cap_tile := (select c.tile_id from war.cities c where c.country = co.id and c.kind = 'capital');
        -- 수도 칸이 비었으면 수도 칸, 아니면 수도에서 가장 가까운 빈 땅 칸 (우리 땅 우선, 바다·산·다른 나라 도시 제외)
        select t.id into dest_tile from war.tiles t
        where t.terrain not in ('ocean', 'coast', 'mountain')
          and not exists (select 1 from war.cities c where c.tile_id = t.id and c.country is distinct from co.id)
          and not exists (select 1 from war.units m where m.tile_id = t.id and m.kind not in ('worker', 'scout'))
        order by priv.tdist(cap_tile, t.id),
          case when t.owner = co.id then 0 else 1 end, t.id limit 1;
        if dest_tile is null then reason := '빈 땅 칸이 없어요'; end if;
      elsif br = 'navy' then
        k := 'destroyer';
        cap_tile := (select c.tile_id from war.cities c where c.country = co.id and c.kind = 'capital');
        -- 해안 도시(수도 먼저, 그다음 도시 번호순) 옆의 빈 바다·해안 칸
        for cr in select c.id, c.tile_id from war.cities c
          where c.country = co.id and exists (
            select 1 from war.tiles t where t.terrain in ('ocean', 'coast') and priv.tdist(t.id, c.tile_id) = 1)
          order by (c.kind = 'capital') desc, c.id loop
          select t.id into dest_tile from war.tiles t
          where t.terrain in ('ocean', 'coast')
            and priv.tdist(t.id, cr.tile_id) = 1
            and not exists (select 1 from war.units m where m.tile_id = t.id and m.kind not in ('worker', 'scout'))
          order by t.id limit 1;
          exit when dest_tile is not null;
        end loop;
        -- 해군 지급 A (E2 결정): 해안 도시가 없거나 옆이 다 차 있으면
        -- 수도에서 가장 가까운 빈 바다·해안 칸(군사 유닛 없음, 칸 번호순 동점)에 지급
        if dest_tile is null then
          select t.id into dest_tile from war.tiles t
          where t.terrain in ('ocean', 'coast')
            and not exists (select 1 from war.units m where m.tile_id = t.id and m.kind not in ('worker', 'scout'))
          order by priv.tdist(cap_tile, t.id), t.id limit 1;
        end if;
        if dest_tile is null then reason := '빈 바다 칸이 없어요'; end if;
      else
        k := 'helicopter';
        cap_tile := (select c.tile_id from war.cities c where c.country = co.id and c.kind = 'capital');
        -- 수도 옆 빈 땅 칸 (바다·산·다른 나라 도시 제외)
        select t.id into dest_tile from war.tiles t
        where t.terrain not in ('ocean', 'coast', 'mountain')
          and priv.tdist(t.id, cap_tile) = 1
          and not exists (select 1 from war.cities c where c.tile_id = t.id and c.country is distinct from co.id)
          and not exists (select 1 from war.units m where m.tile_id = t.id and m.kind not in ('worker', 'scout'))
        order by case when t.owner = co.id then 0 else 1 end, t.id limit 1;
        if dest_tile is null then reason := '수도 옆에 빈 땅 칸이 없어요'; end if;
      end if;
      if dest_tile is not null then
        select coalesce(max(id), 0) + 1 into new_id from war.units;
        insert into war.units(id, country, kind, tile_id, hp, commander)
          values (new_id, co.id, k, dest_tile, 100, br);
        insert into war.grants(country, branch, kind, unit_id, result)
          values (co.id, br, k, new_id, 'given');
        granted := granted + 1;
      else
        insert into war.grants(country, branch, kind, result, reason)
          values (co.id, br, k, 'skipped', reason);
      end if;
    end loop;
  end loop;

  -- 도시국가 물물교환 시장 3곳 (설계 7장): 후보 칸이 쓰이고 있으면 가장 가까운 빈 바다 칸으로 옮긴다
  i := 0;
  for mrow in select * from jsonb_to_recordset(wcfg->'MARKET'->'cities') as x(name text, c int, r int, art text) loop
    i := i + 1;
    cand := mrow.r * (cfg->>'W')::int + mrow.c;
    if exists (select 1 from war.cities c where c.tile_id = cand)
      or exists (select 1 from war.units uu where uu.tile_id = cand)
      or exists (select 1 from war.tiles t where t.id = cand and t.owner is not null) then
      select t.id into dest_tile from war.tiles t
      where t.terrain in ('ocean', 'coast') and t.owner is null
        and not exists (select 1 from war.cities c where c.tile_id = t.id)
        and not exists (select 1 from war.units uu where uu.tile_id = t.id)
      order by priv.tdist(cand, t.id), t.id limit 1;
      if dest_tile is null then raise exception '시장을 놓을 빈 바다 칸이 없어요'; end if;
    else
      dest_tile := cand;
    end if;
    update war.tiles set terrain = 'plains', owner = null where id = dest_tile;
    insert into war.markets(id, tile_id, art, name) values (i, dest_tile, mrow.art, mrow.name);
  end loop;
  -- 시장 창고: 여섯 나라 특산 4개씩
  insert into war.market_stock(market, item, qty)
    select m.id, s.value, (wcfg->'MARKET'->>'stock')::int
    from war.markets m, jsonb_each_text(wcfg->'SPECIALTY_ITEM') s;

  -- 외교: 여섯 나라 모든 쌍이 평화에서 시작 (설계 6장)
  insert into war.diplomacy(a, b, status)
    select a.id, b.id, 'peace' from war.countries a, war.countries b where a.id < b.id;

  -- 게임 기본값 (설계 1-2, 6장, 11장)
  update war.game set turn_seconds = (wcfg->'TURN'->>'seconds')::int,
    paused = false, combat_on = true, turn_end = null where id = 1;
  -- 모든 병력의 이동력을 채운다 (설계 4-4: 노동자 2, 정찰병 5, 나머지는 무역·전쟁 규칙). 턴마다 채우기는 E5
  update war.units set moves_left = war.moves_left_full(kind, cfg, wcfg) where true;
  -- 지도 영역 번호를 1로 시작 (칸 ver은 전부 0. 칸을 바꾸는 함수는 bump('map') 뒤 그 칸 ver을 새 번호로)
  perform war.bump('map');

  return jsonb_build_object(
    'countries', (select count(*) from war.countries),
    'tiles', (select count(*) from war.tiles),
    'cities', (select count(*) from war.cities),
    'units', (select count(*) from war.units),
    'moved_units', moved, 'converted_cities', converted,
    'grants', granted,
    'facilities', (select count(*) from war.city_facilities),
    'markets', (select count(*) from war.markets));
end $$;
revoke all on function war.admin_import(text) from public;

-- 지급 결과 표 (설계 3-3): 교사만
create or replace function war.admin_grants() returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  perform priv.need_admin();
  return jsonb_build_object('grants', (select coalesce(jsonb_agg(to_jsonb(g) order by g.country, g.branch), '[]')
    from war.grants g), 'started', war.game_started());
end $$;
revoke all on function war.admin_grants() from public;

-- 게임이 시작됐나: 가져온 뒤 턴이 올라갔거나, 학생이 역할을 골랐거나, 미션 기록이 있으면 시작된 것 (가져오기를 다시 하면 이 기록이 사라져요)
create or replace function war.game_started() returns boolean
language sql stable as $$
  select coalesce((select turn > coalesce(import_turn, turn) from war.game where id = 1), false)
    or exists (select 1 from war.roles) or exists (select 1 from war.mission_done)
$$;
revoke all on function war.game_started() from public;

-- 가져오기 (관제실 화면용): 게임이 시작된 뒤에는 「게임 지우기」를 한 번 더 입력해야 해요.
create or replace function public.war_admin_import(p_confirm text, p_erase text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  perform priv.need_admin();
  if war.game_started() and p_erase is distinct from '게임 지우기' then
    perform priv.err('NEED_ERASE', '게임이 이미 시작됐어요. 「게임 지우기」라고 한 번 더 입력해야 가져올 수 있어요');
  end if;
  return war.admin_import(p_confirm);
end $$;
revoke all on function public.war_admin_import(text, text) from public;

-- 교사 로그인: 무역 관제실 없이 전쟁 관제실에서 바로 비밀번호로 들어가기 (무역 admin_login 을 그대로 불러요)
create or replace function public.war_admin_login(p_pw text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  return public.admin_login(p_pw);
end $$;
revoke all on function public.war_admin_login(text) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_admin_import(text, text) to %I', r);
    execute format('grant execute on function public.war_admin_login(text) to %I', r);
  end if; end loop; end $$;

create or replace function public.war_admin_import(p_confirm text) returns jsonb
language sql security definer set search_path = war, priv, public as $$
  select war.admin_import(p_confirm)
$$;
create or replace function public.war_admin_grants() returns jsonb
language sql security definer set search_path = war, priv, public as $$
  select war.admin_grants()
$$;
revoke all on function public.war_admin_import(text) from public;
revoke all on function public.war_admin_grants() from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('grant execute on function public.war_admin_import(text) to %I', role_name);
      execute format('grant execute on function public.war_admin_grants() to %I', role_name);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- E2 (H1): 접속·역할 고르기·바뀐 것만 받기
-- ---------------------------------------------------------------------

-- 로그인한 학생: 나라(번호·이름·유형·색), 내 역할, 대행 역할 목록, 내가 볼 메뉴, 우리 나라 역할 현황
-- 역할 현황에는 닉네임만 넣는다 (실명 금지, 설계 2장·8장)
create or replace function public.war_me() returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  s priv.students;
  wcfg jsonb := war.cfg();
  co war.countries;
  size int;
  my_role text;
  mine text[];
  role_menus jsonb;
  roles jsonb;
  deputies jsonb;
  menus jsonb;
begin
  select * into s from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '무역 앱에서 먼저 접속해 주세요'); end if;
  perform war.need_in_war(s.id);
  select * into co from war.countries where id = s.country_id;
  size := war.group_size(co.id);   -- 이번 전쟁에서 뺀 학생은 세지 않아요 (4명 모둠 규칙)
  mine := war.role_keys(s.id);
  -- 지금 쓰는(active) 역할, 없으면 첫 번째로 고른 역할
  select role into my_role from war.roles where student = s.id order by active desc, slot, role limit 1;
  -- 우리 나라 역할 현황 (역할별 닉네임만)
  roles := coalesce((select jsonb_agg(jsonb_build_object(
      'key', def.value->>'key', 'name', def.value->>'name',
      'nick', (select coalesce(s2.nickname, '학생') from war.roles rr
        join priv.students s2 on s2.id = rr.student
        where rr.country = co.id and rr.role = def.value->>'key'),
      'absent', coalesce((select rr.absent from war.roles rr where rr.country = co.id and rr.role = def.value->>'key'), false),
      'mine', (def.value->>'key') = any(mine))
    order by ord)
    from jsonb_array_elements(wcfg->'ROLES') with ordinality def(value, ord)), '[]'::jsonb);
  -- 내 메뉴: 내 역할 메뉴. 4명 모둠 합동참모의장은 공병 메뉴까지 (menus4)
  if my_role is not null then
    select value->(case when my_role = 'chief' and size <= 4 then 'menus4' else 'menus' end) into menus
      from jsonb_array_elements(wcfg->'ROLES') value where value->>'key' = my_role;
  end if;
  -- 내 역할마다의 메뉴 (역할이 2개면 위쪽 역할 바에서 바로 바꿔 써요)
  role_menus := coalesce((select jsonb_object_agg(value->>'key',
      value->(case when value->>'key' = 'chief' and size <= 4 then 'menus4' else 'menus' end))
    from jsonb_array_elements(wcfg->'ROLES') value where (value->>'key') = any(mine)), '{}'::jsonb);
  -- 대행 역할 목록 (합동참모의장만): 모든 역할 (결석·빈 자리 표시는 absent·vacant)
  if 'chief' = any(mine) then
    deputies := coalesce((select jsonb_agg(jsonb_build_object(
        'key', def.value->>'key', 'name', def.value->>'name', 'menus', def.value->'menus',
        'absent', coalesce(rr.absent, false), 'vacant', rr.student is null) order by ord)
      from jsonb_array_elements(wcfg->'ROLES') with ordinality def(value, ord)
      left join war.roles rr on rr.country = co.id and rr.role = def.value->>'key'
      where def.value->>'key' <> 'chief'), '[]'::jsonb);
  else
    deputies := '[]'::jsonb;
  end if;
  return jsonb_build_object(
    'country', jsonb_build_object('id', co.id,
      'name', coalesce(co.name, (priv.cfg()->'TYPES'->co.type->>'name')),
      'type', co.type, 'color', (priv.cfg()->'TYPES'->co.type->>'color'), 'size', size),
    -- 여섯 나라의 공개 정보만 (번호·이름·유형). 창고·코인·지갑·시설은 넣지 않는다
    'countries', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', c.id, 'name', coalesce(c.name, (priv.cfg()->'TYPES'->c.type->>'name')), 'type', c.type)
      order by c.id), '[]'::jsonb) from war.countries c),
    'role', my_role, 'my_roles', to_jsonb(mine), 'role_menus', role_menus, 'menus', coalesce(menus, '[]'::jsonb),
    'deputy_roles', deputies, 'roles', roles);
end $$;
revoke all on function public.war_me() from public;

-- 역할 고르기: 학생 한 명이 최대 2개 (결석 대비). 4명 모둠은 engineer를 고를 수 없음. 고른 역할을 바꾸는 것은 교사만
create or replace function public.war_choose_role(p_role text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  s priv.students;
  size int;
  n int;
begin
  select * into s from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '무역 앱에서 먼저 접속해 주세요'); end if;
  perform war.need_in_war(s.id);
  perform pg_advisory_xact_lock(7770000 + s.id);   -- 같은 학생이 동시에 눌러도 2개를 넘지 않게
  select count(*) into n from war.roles where student = s.id;
  if exists (select 1 from war.roles where student = s.id and role = p_role) then
    perform priv.err('HAS_ROLE', '이미 내가 고른 역할이에요.');
  end if;
  if n >= 2 then
    perform priv.err('MAX_ROLES', '역할은 최대 2개까지 고를 수 있어요. 바꾸는 것은 선생님만 할 수 있어요.');
  end if;
  if not exists (select 1 from jsonb_array_elements(war.cfg()->'ROLES') r where r->>'key' = p_role) then
    perform priv.err('BAD_ROLE', '없는 역할이에요');
  end if;
  size := war.group_size(s.country_id);
  if p_role = 'engineer' and size <= 4 then
    perform priv.err('FOUR_GROUP', '4명 모둠은 공병사령관이 없어요. 합동참모의장이 함께 해요.');
  end if;
  begin
    insert into war.roles(student, country, role, slot, active) values (s.id, s.country_id, p_role, n + 1, n = 0);
  exception when unique_violation then
    perform priv.err('ROLE_TAKEN', '이미 다른 친구가 고른 역할이에요');
  end;
  perform war.bump('country', s.country_id);
  return jsonb_build_object('ok', true, 'role', p_role, 'count', n + 1);
end $$;
-- 내 두 역할 중 지금 쓸 역할을 바꾸기 (예산 지갑은 이 역할 것을 써요. 메뉴 전환은 화면에서 바로 해요)
create or replace function public.war_set_active_role(p_role text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare s priv.students;
begin
  select * into s from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '무역 앱에서 먼저 접속해 주세요'); end if;
  perform war.need_in_war(s.id);
  if not exists (select 1 from war.roles where student = s.id and role = p_role) then
    perform priv.err('NOT_MY_ROLE', '내가 고른 역할이 아니에요');
  end if;
  update war.roles set active = (role = p_role) where student = s.id;
  return jsonb_build_object('ok', true, 'role', p_role);
end $$;
revoke all on function public.war_set_active_role(text) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_set_active_role(text) to %I', r);
  end if; end loop; end $$;
revoke all on function public.war_choose_role(text) from public;
-- 내가 고른 역할 해제 (카드를 다시 누르면). 지갑·대기 중인 요청은 역할에 붙어 있어서 그대로 남아요.
create or replace function public.war_release_role(p_role text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare s priv.students; n int;
begin
  select * into s from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '접속 정보가 없어요. 새로고침해 주세요.'); end if;
  perform war.need_in_war(s.id);
  perform pg_advisory_xact_lock(7770000 + s.id);
  delete from war.roles where student = s.id and role = p_role;
  if not found then perform priv.err('NOT_MY_ROLE', '내가 고른 역할이 아니에요'); end if;
  -- 남은 역할은 첫 번째로 당기고 지금 쓰는 역할로
  update war.roles set slot = 1, active = true where student = s.id;
  select count(*) into n from war.roles where student = s.id;
  perform war.bump('country', s.country_id);
  return jsonb_build_object('ok', true, 'count', n);
end $$;
revoke all on function public.war_release_role(text) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_release_role(text) to %I', r);
  end if; end loop; end $$;

-- 바뀐 것만 받기 (설계 1-3): p_known 예 {"game":3,"map":5,"units":2,"cities":1,"diplomacy":1,"country":4,"notice":0}
-- country는 우리 나라의 바뀜 번호. 값이 없거나 0이면 그 영역 전체를 돌려준다
create or replace function public.war_poll(p_known jsonb default null) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  s priv.students;
  known jsonb := coalesce(p_known, '{}'::jsonb);
  my_country int;
  out jsonb;
  vers jsonb;
  k bigint;
  v_game bigint; v_map bigint; v_units bigint; v_cities bigint; v_dip bigint; v_notice bigint; v_country bigint; v_markets bigint;
begin
  if priv.is_admin() then
    -- 교사: 외교·나라 목록 + 게임 상태(턴·타이머·일시정지·전투 잠금). game 이 없으면 관제실에 턴 패널(다음 턴·일시정지·자동 넘김·전투 잠금)이 안 떠요
    return jsonb_build_object('diplomacy', (select coalesce(jsonb_agg(d order by a,b), '[]'::jsonb) from war.diplomacy d),
      'countries', (select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name) order by id), '[]'::jsonb) from war.countries),
      'game', (select jsonb_build_object(
        'turn', turn, 'turn_seconds', turn_seconds, 'turn_end', turn_end, 'paused', paused, 'combat_on', combat_on,
        'reflect_open', coalesce(reflect_open, false)) from war.game where id = 1));
  end if;
  select * into s from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '무역 앱에서 먼저 접속해 주세요'); end if;
  perform war.need_in_war(s.id);
  my_country := s.country_id;
  -- 번호표는 한 번에 읽어요 (예전에는 영역마다 따로 8번 읽었어요: 학생 25명이 10초마다 부르는 함수라 읽기 횟수를 줄였어요)
  -- 아직 바뀐 적이 없는 영역도 0으로 넣어 화면이 기준 번호를 알게 한다. 다른 나라 country 번호는 빼고
  vers := coalesce((select jsonb_object_agg(area || case when country = 0 then '' else ':' || country end, ver)
    from war.versions where area <> 'country' or country = my_country), '{}'::jsonb);
  v_game := coalesce((vers->>'game')::bigint, 0);   v_map := coalesce((vers->>'map')::bigint, 0);
  v_units := coalesce((vers->>'units')::bigint, 0); v_cities := coalesce((vers->>'cities')::bigint, 0);
  v_dip := coalesce((vers->>'diplomacy')::bigint, 0); v_notice := coalesce((vers->>'notice')::bigint, 0);
  v_markets := coalesce((vers->>'markets')::bigint, 0); v_country := coalesce((vers->>('country:' || my_country))::bigint, 0);
  vers := vers || jsonb_build_object('game', v_game, 'map', v_map, 'units', v_units, 'cities', v_cities,
      'diplomacy', v_dip, 'notice', v_notice, 'markets', v_markets, 'country:' || my_country, v_country);
  out := jsonb_build_object('versions', vers, 'me', jsonb_build_object('country', my_country));
  -- game: 턴·남은 시각·일시정지·전투 켜짐
  k := (known->>'game')::bigint;
  if k is null or k is distinct from v_game then
    out := out || jsonb_build_object('game', (select jsonb_build_object(
      'turn', turn, 'turn_seconds', turn_seconds, 'turn_end', turn_end, 'paused', paused, 'combat_on', combat_on,
      'reflect_open', coalesce(reflect_open, false))
      from war.game where id = 1));
  end if;
  -- map: 바뀐 칸만 [id, terrain, res, owner, imp, imp_ruined]. 처음엔 전체. 시장 칸(공개 정보)도 함께
  k := (known->>'map')::bigint;
  if k is null or k is distinct from v_map then   -- (예전에는 k=0 도 전체를 다시 보냈어요: 지도가 한 번도 안 바뀐 동안 10초마다 1120칸이 계속 갔어요)
    out := out || jsonb_build_object('map', (select coalesce(jsonb_agg(
      jsonb_build_array(id, terrain, res, owner, imp, imp_ruined) order by id), '[]'::jsonb)
      from war.tiles where k is null or k = 0 or ver > k),
      'markets', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', m.id, 'tile', m.tile_id, 'art', m.art, 'name', m.name) order by m.id), '[]'::jsonb)
      from war.markets m));
  end if;
  k := (known->>'markets')::bigint;
  if k is null or k is distinct from v_markets then
    out := out || jsonb_build_object('market_stock', (
      select coalesce(jsonb_object_agg(market::text || ':' || item, qty), '{}'::jsonb)
      from war.market_stock));
  end if;
  -- units: 전체 목록 (번호·나라·종류·칸·체력·조종 역할)
  k := (known->>'units')::bigint;
  if k is null or k is distinct from v_units then
    out := out || jsonb_build_object('units', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', id, 'country', country, 'kind', kind, 'tile', tile_id, 'hp', hp, 'commander', commander, 'moves_left', moves_left) order by id), '[]'::jsonb)
      from war.units));
  end if;
  -- cities: 전체 목록 (번호·칸·주인·이름·체력·최대·포위)
  k := (known->>'cities')::bigint;
  if k is null or k is distinct from v_cities then
    out := out || jsonb_build_object('cities', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', id, 'tile', tile_id, 'kind', kind, 'country', country, 'name', name, 'hp', hp, 'max_hp', max_hp, 'besieged', besieged,
      'buildings', buildings, 'sea', sea, 'produced_turn', produced_turn) order by id), '[]'::jsonb)
      from war.cities));
  end if;
  -- diplomacy: 15쌍 전부
  k := (known->>'diplomacy')::bigint;
  if k is null or k is distinct from v_dip then
    out := out || jsonb_build_object('diplomacy', (select coalesce(jsonb_agg(jsonb_build_object(
      'a', a, 'b', b, 'status', status, 'no_war_until', no_war_until) order by a, b), '[]'::jsonb)
      from war.diplomacy));
    out := out || jsonb_build_object('offers', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', id, 'kind', kind, 'from_c', from_c, 'to_c', to_c, 'turn', turn) order by id), '[]'::jsonb)
      from war.offers where to_c = my_country and status = 'pending'));
  end if;
  -- country: 우리 나라만 (국고·창고·역할별 지갑·우리 도시의 시설·역할 현황). 다른 나라 데이터는 절대 넣지 않는다
  k := (known->>'country')::bigint;
  if k is null or k is distinct from v_country then
    out := out || jsonb_build_object('country', jsonb_build_object(
      'country', my_country, 'coin', (select coin from war.countries where id = my_country),
      'inventory', (select coalesce(jsonb_object_agg(item, qty), '{}'::jsonb)
        from war.inventory where country = my_country and qty <> 0),
      'wallets', (select coalesce(jsonb_object_agg(role, w), '{}'::jsonb)
        from (select role, jsonb_object_agg(item, qty) w from war.wallets where country = my_country group by role) x),
      'facilities', (select coalesce(jsonb_agg(jsonb_build_object(
        'city', f.city, 'kind', f.kind, 'class', f.class, 'ruined', f.ruined, 'origin_country', f.origin_country)
        order by f.city, f.kind), '[]'::jsonb)
      from war.city_facilities f join war.cities c on c.id = f.city where c.country = my_country),
      'intel', (select coalesce(jsonb_agg(jsonb_build_object(
        'target', i.target, 'seen_turn', i.seen_turn, 'name', i.data->>'name', 'color', i.data->>'color',
        'coin', i.data->>'coin', 'inventory', i.data->'inventory', 'wallets', i.data->'wallets',
        'cities', i.data->'cities') order by i.target), '[]'::jsonb)
      from war.intel i where i.observer = my_country),   -- E10: 우리 나라가 본 첩보만
      'roles', coalesce((select jsonb_agg(jsonb_build_object(
        'key', def.value->>'key', 'name', def.value->>'name',
        'nick', (select coalesce(s2.nickname, '학생') from war.roles rr
          join priv.students s2 on s2.id = rr.student
          where rr.country = my_country and rr.role = def.value->>'key'),
        'absent', coalesce((select rr.absent from war.roles rr where rr.country = my_country and rr.role = def.value->>'key'), false),
        'mine', (def.value->>'key') = any(war.role_keys(s.id)))
        order by ord)
      from jsonb_array_elements(war.cfg()->'ROLES') with ordinality def(value, ord)), '[]'::jsonb)));
  end if;
  -- notice: 이번 단계는 빈 목록
  k := (known->>'notice')::bigint;
  if k is null or k is distinct from v_notice then
    out := out || jsonb_build_object('notice', '[]'::jsonb);
  end if;
  return out;
end $$;
revoke all on function public.war_poll(jsonb) from public;

-- 교사용: 나라별 학생 닉네임·역할·결석 (실명 금지)
create or replace function public.war_admin_roles() returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  perform priv.need_admin();
  return jsonb_build_object('roles', (select coalesce(jsonb_agg(jsonb_build_object(
    'student', s.id, 'country', s.country_id, 'nick', coalesce(s.nickname, '학생'),
    'role', r.roles[1], 'roles', coalesce(to_jsonb(r.roles), '[]'::jsonb), 'absent', coalesce(r.absent, false))
    order by s.country_id, s.no, s.id), '[]'::jsonb)
  from priv.students s
  left join lateral (select array_agg(role order by slot, role) roles, bool_or(absent) absent from war.roles where student = s.id) r on true
  where not war.is_excluded(s.id)));   -- 이번 전쟁에서 뺀 학생은 목록에 안 나와요
end $$;
revoke all on function public.war_admin_roles() from public;

-- 교사 전용: 「무역 게임에서 가져오기」 때 뺄 학생을 고르는 목록 (모둠별 · 실명은 교사 브라우저 화면에만 보여 줘요)
-- 주의: 이 함수만 실명(name)을 돌려줘요. 학생 쪽 어디에도, 성찰 내보내기·AI 전달에도 쓰지 않아요.
create or replace function public.war_admin_students() returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  perform priv.need_admin();
  return jsonb_build_object('students', (select coalesce(jsonb_agg(jsonb_build_object(
    'id', s.id, 'country', s.country_id, 'no', s.no, 'name', s.name, 'nick', s.nickname,
    'excluded', war.is_excluded(s.id)) order by s.country_id, s.no, s.id), '[]'::jsonb)
  from priv.students s));
end $$;
revoke all on function public.war_admin_students() from public;

-- 교사 전용: 이번 전쟁에서 뺄 학생 목록을 통째로 저장 (빈 목록이면 모두 포함). 무역 표는 건드리지 않고 war.excluded_students 만 바꿔요.
-- 뺀 학생의 역할·미션 기록은 지워요. 모둠 인원이 줄어드는 모둠은 바뀐 인원으로 4명 모둠 규칙이 적용돼요. 가져오기(초기화) 전에 불러요.
create or replace function public.war_admin_set_excluded(p_students int[]) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare c int; sizes jsonb; affected int[];
begin
  perform priv.need_admin();
  -- 바뀌는 모둠(이전에 뺀 학생의 모둠 + 새로 뺄 학생의 모둠)은 화면에 다시 알려요
  affected := array(select distinct s.country_id from priv.students s
    where s.id = any(coalesce(p_students, '{}')) or war.is_excluded(s.id));
  delete from war.excluded_students where true;
  insert into war.excluded_students(student)
    select s.id from priv.students s where s.id = any(coalesce(p_students, '{}'));   -- 없는 번호는 조용히 무시
  delete from war.mission_done where student in (select student from war.excluded_students);
  delete from war.roles where student in (select student from war.excluded_students);
  foreach c in array affected loop perform war.bump('country', c); end loop;
  perform war.bump('game');
  select coalesce(jsonb_object_agg(co.id::text, war.group_size(co.id)), '{}'::jsonb) into sizes from priv.countries co;
  return jsonb_build_object('ok', true, 'excluded', (select count(*) from war.excluded_students), 'sizes', sizes);
end $$;
revoke all on function public.war_admin_set_excluded(int[]) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_admin_students() to %I', r);
    execute format('grant execute on function public.war_admin_set_excluded(int[]) to %I', r);
  end if; end loop; end $$;

create or replace function public.war_admin_set_absent(p_student int, p_absent boolean) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare c int;
begin
  perform priv.need_admin();
  select country into c from war.roles where student = p_student limit 1;
  update war.roles set absent = coalesce(p_absent, false) where student = p_student;
  if c is not null then perform war.bump('country', c); end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.war_admin_set_absent(int, boolean) from public;

-- 역할 지정: p_role이 null이면 역할 비우기. chief 지정도 가능. 4명 모둠은 engineer 지정 불가
create or replace function public.war_admin_set_role(p_student int, p_role text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare c int; n int;
begin
  perform priv.need_admin();
  if p_role is null then
    select country into c from war.roles where student = p_student limit 1;
    delete from war.roles where student = p_student;
  else
    if not exists (select 1 from jsonb_array_elements(war.cfg()->'ROLES') r where r->>'key' = p_role) then
      perform priv.err('BAD_ROLE', '없는 역할이에요');
    end if;
    select country_id into c from priv.students where id = p_student;
    if c is null then perform priv.err('NO_STUDENT', '학생을 찾을 수 없어요'); end if;
    if war.is_excluded(p_student) then
      perform priv.err('EXCLUDED', '이번 전쟁에서 뺀 학생이에요. 먼저 가져오기 목록에서 다시 넣어 주세요.');
    end if;
    n := war.group_size(c);
    if p_role = 'engineer' and n <= 4 then
      perform priv.err('FOUR_GROUP', '4명 모둠은 공병사령관이 없어요. 합동참모의장이 함께 해요.');
    end if;
    begin
      delete from war.roles where student = p_student;   -- 교사 지정: 그 학생의 역할을 이것 하나로 바꿔요 (2개 역할은 학생이 직접 골라요)
      insert into war.roles(student, country, role, slot, active) values (p_student, c, p_role, 1, true);
    exception when unique_violation then
      perform priv.err('ROLE_TAKEN', '이미 다른 친구가 고른 역할이에요');
    end;
  end if;
  if c is not null then perform war.bump('country', c); end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.war_admin_set_role(int, text) from public;

do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = role_name) then
      execute format('grant execute on function public.war_me() to %I', role_name);
      execute format('grant execute on function public.war_choose_role(text) to %I', role_name);
      execute format('grant execute on function public.war_poll(jsonb) to %I', role_name);
      execute format('grant execute on function public.war_admin_roles() to %I', role_name);
      execute format('grant execute on function public.war_admin_set_absent(int, boolean) to %I', role_name);
      execute format('grant execute on function public.war_admin_set_role(int, text) to %I', role_name);
      execute format('grant execute on function public.war_move(int, int[]) to %I', role_name);
      execute format('grant execute on function public.war_transfer(int, text) to %I', role_name);
      execute format('grant execute on function public.war_mission_done(text) to %I', role_name);
      execute format('grant execute on function public.war_missions() to %I', role_name);
      execute format('grant execute on function public.war_admin_missions() to %I', role_name);
    end if;
  end loop;
end $$;

-- Pointy-top odd-r, matching priv.hdist: odd rows shift right.
-- Width is explicit so this helper stays immutable; callers join existing tiles
-- to discard candidates beyond the bottom edge or missing from the map.
create or replace function war.neighbors(c int, r int, width int) returns int[]
language sql immutable strict as $$
  select array_agg(nr * width + nc)
  from (values (c-1,r),(c+1,r),
    (c-1+(r & 1),r-1),(c+(r & 1),r-1),
    (c-1+(r & 1),r+1),(c+(r & 1),r+1)) n(nc,nr)
  where nc >= 0 and nc < width and nr >= 0
$$;
revoke all on function war.neighbors(int,int,int) from public;

-- E4: one snapshot/layer; E5 also calls this at turn end.
create or replace function war.merge_empty_tiles() returns int language plpgsql as $$
declare ids int[]; owners int[]; n int; width int := (priv.cfg()->>'W')::int;
begin
  select array_agg(id order by id), array_agg(owner order by id) into ids, owners from (
    select t.id, nb.owner from war.tiles t join war.tiles nb on nb.id = any(war.neighbors(t.c,t.r,width))
    where t.owner is null and t.terrain not in ('ocean','coast') and nb.owner is not null
      and not exists(select 1 from war.cities where tile_id=t.id)
      and not exists(select 1 from war.markets where tile_id=t.id)
    group by t.id, nb.owner having count(*) >= 4
  ) s;
  n := coalesce(cardinality(ids),0);
  if n > 0 then
    perform war.bump('map');
    update war.tiles t set owner=s.owner, ver=(select ver from war.versions where area='map' and country=0)
      from unnest(ids,owners) s(id,owner) where t.id=s.id;
  end if;
  return n;
end $$;
revoke all on function war.merge_empty_tiles() from public;

create or replace function war.combat_calc(a numeric, ah int, d numeric, dh int, terrain text, city boolean, boss boolean, distance int)
returns jsonb language plpgsql stable as $$
declare cb jsonb := priv.cfg()->'COMBAT'; ratio numeric; damage int; counter int;
begin
  ratio := greatest(0.01,a*(0.5+0.5*ah/100.0)) / greatest(1,d * case when city then 1 else
    (0.5+0.5*dh/100.0)*case when terrain in ('hills','forest','jungle') then 1.25 else 1 end end);
  damage := greatest((cb->>'min')::int,least((cb->>'max')::int,round((cb->>'base')::numeric*ratio)::int));
  if boss then damage := least(damage,(war.cfg()->'BOSS'->>'damageMax')::int); end if;
  counter := greatest(1,least((cb->>'max')::int,round((cb->>'base')::numeric*(cb->>'counter')::numeric/ratio)::int));
  if distance > 1 then counter := round(counter*(cb->>'rangedCounter')::numeric); end if;
  return jsonb_build_object('damage',damage,'counter',counter);
end $$;
revoke all on function war.combat_calc(numeric,int,numeric,int,text,boolean,boolean,int) from public;

-- game SHARE -> both countries ascending via act_start -> units ascending -> cities ascending.
-- Preview uses the identical checks/calculation and only reads (including row locks).
create or replace function war.attack_core(p_unit int,p_tile int,p_apply boolean) returns jsonb
language plpgsql as $$
declare u war.units; v war.units; c war.cities; cfg jsonb:=priv.cfg(); w jsonb:=war.cfg();
  ud jsonb; vd jsonb; other int; mine int; turn_ int; shield int; lost int; dist int;
  calc jsonb; damage int; counter int; ah int; dh int; cap boolean:=false; siege boolean:=false; need boolean:=false; ids int[]; neighbor_ids int[];
begin
  select * into u from war.units where id=p_unit;
  if not found then perform priv.err('NO_UNIT','없는 병력이에요'); end if;
  select country_id into mine from priv.students where uid=auth.uid();
  if mine is null then perform priv.err('NO_AUTH','먼저 접속해 주세요'); end if;
  if u.country<>mine then perform priv.err('NOT_MINE','우리 나라 병력이 아니에요'); end if;
  if u.kind in ('worker','scout') then perform priv.err('NOT_MILITARY','군사 병력만 공격할 수 있어요'); end if;
  select * into c from war.cities where tile_id=p_tile;
  select * into v from war.units where tile_id=p_tile and country<>mine and kind not in ('worker','scout');
  if exists(select 1 from war.markets where tile_id=p_tile) or
    (c.id is not null and (c.country is null or c.country=mine)) then
    perform priv.err('NO_TARGET','공격할 수 있는 상대가 없어요');
  end if;
  other := case when c.id is not null then c.country else v.country end;
  if other is null then perform priv.err('NO_TARGET','공격할 수 있는 상대가 없어요'); end if;
  perform war.act_start(u.commander,true,other);
  perform 1 from war.units where id in (u.id,v.id) order by id for update;
  perform 1 from war.cities where id=c.id order by id for update;
  select * into u from war.units where id=p_unit;
  select * into c from war.cities where tile_id=p_tile;
  select * into v from war.units where tile_id=p_tile and country<>mine and kind not in ('worker','scout');
  if u.id is null or u.country<>mine or (c.id is not null and c.country is distinct from other)
    or (c.id is null and v.country is distinct from other) then perform priv.err('NO_TARGET','상대가 바뀌었어요. 다시 골라 주세요'); end if;
  select turn into turn_ from war.game where id=1;
  if exists(select 1 from war.diplomacy where a=least(mine,other) and b=greatest(mine,other) and status='ally') then
    perform priv.err('ALLY','동맹 나라를 공격할 수 없어요'); end if;
  if not exists(select 1 from war.diplomacy where a=least(mine,other) and b=greatest(mine,other) and status='war') then
    perform priv.err('NOT_AT_WAR','전쟁 중인 나라만 공격할 수 있어요'); end if;
  select shield_until,cities_lost into shield,lost from war.countries where id=other;
  if shield>=turn_ then perform priv.err('SHIELD','보호막이 있어요 ('||(shield-turn_)||'턴 남음)'); end if;
  if u.attacked_turn=turn_ then perform priv.err('ATTACKED','이번 턴에는 이미 공격했어요'); end if;
  ud:=coalesce(w->'UNITS'->u.kind,cfg->'UNITS'->u.kind);
  vd:=coalesce(w->'UNITS'->v.kind,cfg->'UNITS'->v.kind);
  dist:=priv.tdist(u.tile_id,p_tile);
  if dist is null or dist<1 or dist>coalesce((ud->>'range')::int,1) then perform priv.err('TOO_FAR','공격하기에 너무 멀어요'); end if;
  calc:=war.combat_calc(coalesce((ud->>'atk')::numeric,(ud->>'str')::numeric,1),
    u.hp,case when c.id is not null then c.def else coalesce((vd->>'def')::numeric,(vd->>'str')::numeric,1) end,
    v.hp,(select terrain from war.tiles where id=p_tile),c.id is not null,(ud ? 'boss'),dist);
  if not p_apply then return calc||jsonb_build_object('can_attack',true,'reason',null); end if;
  damage:=(calc->>'damage')::int; counter:=(calc->>'counter')::int; ah:=greatest(0,u.hp-counter);
  dh:=greatest(case when c.id is not null and lost >= (w->>'MAX_CITY_LOSS')::int then 1 else 0 end,coalesce(c.hp,v.hp)-damage);
  -- 유도미사일(oneTime): 쏘면 사라짐
  if coalesce((ud->>'oneTime')::boolean,false) then ah:=0; end if;
  if ah=0 then delete from war.units where id=u.id;
  else update war.units set hp=ah,moves_left=0,attacked_turn=turn_ where id=u.id; end if;
  if c.id is null then
    if dh=0 then delete from war.units where id=v.id; else update war.units set hp=dh where id=v.id; end if;
  else
    siege:=dh=0 and c.kind='capital';
    if dh=0 and c.kind<>'capital' then
      neighbor_ids:=war.neighbors(p_tile % (cfg->>'W')::int,p_tile / (cfg->>'W')::int,(cfg->>'W')::int);
      cap:=ah>0 and dist=1 and coalesce((ud->>'range')::int,1)=1 and coalesce(w->'UNITS'->u.kind->>'branch', w->'BRANCH'->>u.kind,'')<>'air'
        and (not coalesce((ud->>'sea')::boolean,false) or exists(select 1 from war.tiles where id=any(neighbor_ids) and terrain in ('ocean','coast')))
        and v.id is null;
      need:=not cap;
    end if;
    update war.cities set hp=dh,besieged=siege where id=c.id;
    if cap then
      perform war.place_unit(u.id,p_tile);
      update war.cities set country=mine,hp=max_hp/2,besieged=false where id=c.id;
      update war.city_facilities set ruined=true where city=c.id;
      select array_agg(id) into ids from war.tiles t where id=p_tile or
        (id=any(neighbor_ids) and terrain not in ('ocean','coast')
        and not exists(select 1 from war.cities where tile_id=t.id) and not exists(select 1 from war.markets where tile_id=t.id));
      perform war.bump('map');
      update war.tiles set owner=mine,imp_ruined=imp_ruined or coalesce(w->'TILE_IMP'->'destroy' ? imp,false),
        ver=(select ver from war.versions where area='map' and country=0) where id=any(ids);
      update war.countries set cities_lost=cities_lost+1,shield_until=turn_+(w->>'SHIELD_TURNS')::int where id=other;
      perform war.merge_empty_tiles();
    end if;
    perform war.bump('cities');
  end if;
  perform war.bump('units'); perform war.bump('country',mine); perform war.bump('country',other);
  perform war.log_act(mine, 'attack', war.uname(u.kind) || ' 공격: ' || coalesce(c.name || ' 도시', war.uname(v.kind)) || ' (칸 ' || p_tile || ') 피해 ' || damage
    || case when cap then ' · 점령!' when siege then ' · 수도 포위' when c.id is null and dh=0 then ' · 처치' else '' end);
  return calc||jsonb_build_object('attacker_hp',ah,'defender_hp',dh,'killed',c.id is null and dh=0,
    'attacker_killed',ah=0,'besieged',siege,'captured',cap,'need_melee',need);
end $$;
revoke all on function war.attack_core(int,int,boolean) from public;
create or replace function public.war_attack(p_unit int,p_tile int) returns jsonb
language sql security definer set search_path=war,priv,public as $$ select war.attack_core(p_unit,p_tile,true) $$;
create or replace function public.war_attack_preview(p_unit int,p_tile int) returns jsonb
language plpgsql security definer set search_path=war,priv,public as $$
begin return war.attack_core(p_unit,p_tile,false);
exception when raise_exception then return jsonb_build_object('damage',0,'counter',0,'can_attack',false,'reason',regexp_replace(sqlerrm,'^[A-Z_]+: ', '')); end $$;
revoke all on function public.war_attack(int,int), public.war_attack_preview(int,int) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then execute format('grant execute on function public.war_attack(int,int), public.war_attack_preview(int,int) to %I',r); end if;
end loop; end $$;

create or replace function public.war_declare(p_other int) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; pair_a int; pair_b int;
begin
  perform war.act_start('chief', false, p_other);
  select country_id into me from priv.students where uid = auth.uid();
  select turn into turn_ from war.game where id = 1;
  if me = p_other then perform priv.err('BAD_TARGET', '자기 나라에는 선전포고할 수 없어요'); end if;
  if not exists (select 1 from war.countries where id = p_other) then
    perform priv.err('NO_COUNTRY', '없는 나라예요'); end if;
  pair_a := least(me, p_other); pair_b := greatest(me, p_other);
  if not exists (select 1 from war.diplomacy where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b) then
    perform priv.err('NO_DIPLO', '외교 관계가 없어요'); end if;
  if exists (select 1 from war.diplomacy where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b and status = 'war') then
    perform priv.err('ALREADY_AT_WAR', '이미 전쟁 중이에요'); end if;
  if exists (select 1 from war.diplomacy where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b and no_war_until > turn_) then
    perform priv.err('NO_WAR_BAN', '평화 조약 뒤 3턴이 지나지 않았어요'); end if;
  -- 동맹이면 바로 깨고 전쟁
  update war.diplomacy set status = 'war', changed_turn = turn_ where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b;
  -- 기존 pending 평화 제안 취소
  update war.offers set status = 'cancelled' where kind = 'peace' and status = 'pending'
    and ((from_c = me and to_c = p_other) or (from_c = p_other and to_c = me));
  perform war.bump('diplomacy');
  return jsonb_build_object('ok', true, 'status', 'war');
end $$;
revoke all on function public.war_declare(int) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_declare(int) to %I', r);
  end if; end loop; end $$;


create or replace function public.war_propose(p_other int, p_kind text default 'peace') returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; pair_a int; pair_b int; oid bigint;
begin
  if p_kind is null or p_kind not in ('peace','ally') then perform priv.err('BAD_KIND', '지원하지 않는 제안 종류예요'); end if;
  perform war.act_start('chief', false, p_other);
  select country_id into me from priv.students where uid = auth.uid();
  select turn into turn_ from war.game where id = 1;
  if me = p_other then perform priv.err('BAD_TARGET', '자기 나라에 제안할 수 없어요'); end if;
  if not exists (select 1 from war.countries where id = p_other) then
    perform priv.err('NO_COUNTRY', '없는 나라예요'); end if;
  pair_a := least(me, p_other); pair_b := greatest(me, p_other);
  -- 평화 제안: 전쟁 중이어야 함
  if p_kind = 'peace' and not exists (
    select 1 from war.diplomacy where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b and status = 'war') then
    perform priv.err('NOT_AT_WAR', '전쟁 중인 나라에만 평화를 제안할 수 있어요'); end if;
  -- 동맹 제안: 전쟁 중이면 안 됨, 이미 동맹이면 안 됨
  if p_kind = 'ally' and exists (
    select 1 from war.diplomacy
    where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b
      and status in ('war','ally')) then
    if exists (select 1 from war.diplomacy
      where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b and status = 'war') then
      perform priv.err('AT_WAR', '전쟁 중인 나라에는 동맹을 제안할 수 없어요');
    else
      perform priv.err('ALREADY_ALLY', '이미 동맹이에요');
    end if;
  end if;
  -- 이미 같은 종류의 pending 제안이 있으면 취소
  update war.offers set status = 'cancelled'
    where kind = p_kind and status = 'pending'
      and ((from_c = me and to_c = p_other) or (from_c = p_other and to_c = me));
  insert into war.offers(kind, from_c, to_c, turn) values (p_kind, me, p_other, turn_) returning id into oid;
  perform war.bump('diplomacy');
  return jsonb_build_object('ok', true, 'offer_id', oid);
end $$;
revoke all on function public.war_propose(int, text) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_propose(int, text) to %I', r);
  end if; end loop; end $$;


create or replace function public.war_accept_offer(p_offer bigint) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; o war.offers; pair_a int; pair_b int;
begin
  select * into o from war.offers where id = p_offer;
  perform war.act_start('chief', false, o.from_c);
  select country_id into me from priv.students where uid = auth.uid();
  select * into o from war.offers where id = p_offer for update;
  if not found then perform priv.err('NO_OFFER', '없는 제안이에요'); end if;
  if o.to_c <> me then perform priv.err('NOT_FOR_ME', '이 제안은 우리 나라에 온 게 아니에요'); end if;
  if o.status <> 'pending' then perform priv.err('OFFER_DONE', '이미 처리된 제안이에요'); end if;
  select turn into turn_ from war.game where id = 1;
  pair_a := least(me, o.from_c); pair_b := greatest(me, o.from_c);
  if o.kind = 'peace' then
    if not exists (select 1 from war.diplomacy where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b and status = 'war') then
      perform priv.err('NOT_AT_WAR', '전쟁 중이 아니에요'); end if;
    update war.diplomacy set status = 'peace', no_war_until = turn_ + 3, changed_turn = turn_
      where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b;
    -- 관련 pending 제안 모두 취소
    update war.offers set status = 'cancelled'
      where kind = 'peace' and status = 'pending'
        and ((from_c = me and to_c = o.from_c) or (from_c = o.from_c and to_c = me));
  end if;
  if o.kind = 'ally' then
    if exists (select 1 from war.diplomacy
      where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b and status = 'war') then
      perform priv.err('AT_WAR', '전쟁 중엔 동맹을 맺을 수 없어요'); end if;
    update war.diplomacy set status = 'ally', changed_turn = turn_
      where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b;
    update war.offers set status = 'cancelled'
      where kind = 'ally' and status = 'pending'
        and ((from_c = me and to_c = o.from_c) or (from_c = o.from_c and to_c = me));
  end if;
  update war.offers set status = 'accepted' where id = p_offer;
  perform war.bump('diplomacy');
  return jsonb_build_object('ok', true, 'status', case when o.kind='peace' then 'peace' else 'ally' end,
    'no_war_until', case when o.kind='peace' then turn_ + 3 else null end);
end $$;
revoke all on function public.war_accept_offer(bigint) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_accept_offer(bigint) to %I', r);
  end if; end loop; end $$;


create or replace function public.war_admin_ceasefire(p_a int, p_b int default null) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  turn_ int; cnt int; cancelled int;
begin
  perform priv.need_admin();
  select turn into turn_ from war.game where id = 1 for share;
  perform 1 from war.countries
    where p_b is null or id in (p_a, p_b) order by id for update;
  if p_b is null then
    -- 그 나라가 포함된 전쟁 모두 휴전
    update war.diplomacy set status = 'peace', no_war_until = turn_ + 3, changed_turn = turn_
      where status = 'war' and (a = p_a or b = p_a);
  else
    -- 특정 쌍 휴전
    update war.diplomacy set status = 'peace', no_war_until = turn_ + 3, changed_turn = turn_
      where status = 'war' and a = least(p_a, p_b) and b = greatest(p_a, p_b);
  end if;
  get diagnostics cnt = row_count;
  update war.offers set status = 'cancelled'
    where kind in ('peace') and status = 'pending'
      and ((p_b is null and (from_c = p_a or to_c = p_a))
        or (least(from_c, to_c) = least(p_a, p_b) and greatest(from_c, to_c) = greatest(p_a, p_b)));
  get diagnostics cancelled = row_count;
  if cnt > 0 or cancelled > 0 then perform war.bump('diplomacy'); end if;
  return jsonb_build_object('ok', true, 'ceasefire_count', cnt);
end $$;
revoke all on function public.war_admin_ceasefire(int, int) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_admin_ceasefire(int, int) to %I', r);
  end if; end loop; end $$;


create or replace function public.war_next_turn(p_turn int) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  g war.game;
  cfg jsonb; wcfg jsonb;
begin
  perform priv.need_admin();
  select * into g from war.game where id = 1 for update;
  if g.turn <> p_turn then
    return jsonb_build_object('ok', false, 'reason', '이미 다음 턴으로 넘어갔어요');
  end if;
  cfg := priv.cfg(); wcfg := war.cfg();
  update war.units set
    moves_left = war.moves_left_full(kind, cfg, wcfg),
    attacked_turn = -1
  where true;
  update war.cities set hp = 20, besieged = false where kind = 'capital' and besieged = true;
  perform war.merge_empty_tiles();
  -- 일시정지 중에 다음 턴을 눌러도 시간은 흐르지 않는다: 새 턴의 시간을 통째로 맡아 두었다가(paused_left) 재개하면 그때부터 흘러요
  update war.game set
    turn = turn + 1,
    turn_end = case when paused then null when turn_seconds > 0 then now() + (turn_seconds || ' seconds')::interval else null end,
    paused_left = case when paused and turn_seconds > 0 then turn_seconds else null end
  where id = 1;
  perform war.bump('game');
  perform war.bump('map');
  perform war.bump('units');
  perform war.bump('cities');
  perform war.intel_refresh_safe();   -- E10: 다음 턴 시작 — 가만히 서 있어도 첩보 스냅샷을 갱신 (오류가 나도 턴 넘김은 성공해야 하므로 격리)
  return jsonb_build_object('ok', true, 'turn', g.turn + 1);
end $$;
revoke all on function public.war_next_turn(int) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_next_turn(int) to %I', r);
  end if; end loop; end $$;

create or replace function public.war_pause(p_pause boolean) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare g war.game;
begin
  perform priv.need_admin();
  select * into g from war.game where id = 1 for update;
  if p_pause and not g.paused then
    -- 멈추는 순간 남은 시간을 맡아 두고 타이머를 멈춘다 (자동 넘김이 멈춘 동안 시간이 흐른 것으로 착각하지 않게)
    update war.game set paused = true, turn_end = null,
      paused_left = case when g.turn_end is null then null
        else greatest(0, ceil(extract(epoch from (g.turn_end - now())))::int) end
    where id = 1;
  elsif not p_pause and g.paused then
    -- 재개하면 맡아 둔 남은 시간부터 다시 흐른다 (쉰 시간만큼 턴이 늘어나요)
    update war.game set paused = false, paused_left = null,
      turn_end = case when g.paused_left is null then g.turn_end else now() + (g.paused_left || ' seconds')::interval end
    where id = 1;
  else
    update war.game set paused = coalesce(p_pause, false) where id = 1;
  end if;
  perform war.bump('game');
  return jsonb_build_object('ok', true, 'paused', coalesce(p_pause, false));
end $$;
revoke all on function public.war_pause(boolean) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_pause(boolean) to %I', r);
  end if; end loop; end $$;

-- 교사: 전투 잠금 켜기/풀기 (false = 잠금: 공격·점령이 「싸울 수 없는 시간이에요」로 막혀요. 이동·생산·예산은 그대로)
-- dist/war-install/ops/combat-off.sql · combat-on.sql 과 같은 효과예요.
create or replace function public.war_admin_set_combat(p_on boolean) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  perform priv.need_admin();
  if p_on is null then perform priv.err('BAD_ARGS', '켤지 끌지 알려 주세요'); end if;
  update war.game set combat_on = p_on where id = 1;
  perform war.bump('game');
  return jsonb_build_object('ok', true, 'combat_on', p_on);
end $$;
revoke all on function public.war_admin_set_combat(boolean) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_admin_set_combat(boolean) to %I', r);
  end if; end loop; end $$;

create or replace function public.war_set_turn_time(p_seconds int) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  perform priv.need_admin();
  if p_seconds < 60 or p_seconds > 600 then
    perform priv.err('BAD_TIME', '턴 시간은 60~600초 사이여야 해요');
  end if;
  update war.game set turn_seconds = p_seconds where id = 1;
  perform war.bump('game');
  return jsonb_build_object('ok', true, 'turn_seconds', p_seconds);
end $$;
revoke all on function public.war_set_turn_time(int) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_set_turn_time(int) to %I', r);
  end if; end loop; end $$;

-- E6
create or replace function public.war_budget_give(p_to_role text, p_item text, p_qty int) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare me priv.students; my_country int; my_roles text[]; stock int;
begin
  select * into me from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '접속해 주세요'); end if;
  my_country := me.country_id;
  my_roles := war.my_roles(me.id, my_country);
  perform 1 from war.countries where id=my_country for update;
  if not ('chief'=any(my_roles)) then perform priv.err('ROLE_ONLY', '이 역할로는 할 수 없어요'); end if;
  if p_to_role is null or p_to_role not in ('engineer','army','navy','air') then perform priv.err('BAD_ROLE', '역할이 올바르지 않아요'); end if;
  if p_qty is null or p_qty<=0 then perform priv.err('BAD_QTY', '양이 0보다 커야 해요'); end if;
  if p_item is null or (p_item <> 'coin' and not (priv.cfg()->'ITEMS' ? p_item)) then perform priv.err('BAD_ITEM', '알 수 없는 항목이에요'); end if;
  if p_item='coin' then select coin into stock from war.countries where id=my_country;
  else perform 1 from war.inventory where country=my_country and item=p_item for update;
    select coalesce((select qty from war.inventory where country=my_country and item=p_item),0) into stock; end if;
  if stock<p_qty then perform priv.err('NOT_ENOUGH','국고가 부족해요'); end if;
  if p_item='coin' then update war.countries set coin=coin-p_qty where id=my_country;
  else update war.inventory set qty=qty-p_qty where country=my_country and item=p_item; end if;
  insert into war.wallets(country,role,item,qty) values(my_country,p_to_role,p_item,p_qty)
    on conflict(country,role,item) do update set qty=war.wallets.qty+p_qty;
  perform war.bump('country',my_country);
  perform war.log_act(my_country, 'budget', '예산 나눠 주기 → ' || war.rname(p_to_role) || ': ' || war.iname(p_item) || ' ' || p_qty, jsonb_build_object(p_item, p_qty));
  return jsonb_build_object('ok',true);
end $$;
create or replace function public.war_budget_take(p_from_role text, p_item text, p_qty int) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare me priv.students; my_country int; my_roles text[]; stock int;
begin
  select * into me from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '접속해 주세요'); end if;
  my_country := me.country_id;
  my_roles := war.my_roles(me.id, my_country);
  perform 1 from war.countries where id=my_country for update;
  if not ('chief'=any(my_roles)) then perform priv.err('ROLE_ONLY', '이 역할로는 할 수 없어요'); end if;
  if p_from_role is null or p_from_role not in ('engineer','army','navy','air') then perform priv.err('BAD_ROLE', '역할이 올바르지 않아요'); end if;
  if p_qty is null or p_qty<=0 then perform priv.err('BAD_QTY', '양이 0보다 커야 해요'); end if;
  if p_item is null or (p_item <> 'coin' and not (priv.cfg()->'ITEMS' ? p_item)) then perform priv.err('BAD_ITEM', '알 수 없는 항목이에요'); end if;
  perform 1 from war.wallets where country=my_country and role=p_from_role and item=p_item for update;
  select coalesce((select qty from war.wallets where country=my_country and role=p_from_role and item=p_item),0) into stock;
  if stock<p_qty then perform priv.err('NOT_ENOUGH', '예산이 부족해요'); end if;
  update war.wallets set qty=qty-p_qty where country=my_country and role=p_from_role and item=p_item;
  if p_item='coin' then update war.countries set coin=coin+p_qty where id=my_country;
  else insert into war.inventory(country,item,qty) values(my_country,p_item,p_qty)
    on conflict(country,item) do update set qty=war.inventory.qty+p_qty; end if;
  perform war.bump('country',my_country);
  perform war.log_act(my_country, 'budget', '예산 돌려받기 ← ' || war.rname(p_from_role) || ': ' || war.iname(p_item) || ' ' || p_qty, jsonb_build_object(p_item, p_qty));
  return jsonb_build_object('ok',true);
end $$;
create or replace function public.war_city_build(p_city text, p_kind text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare me priv.students; my_country int; my_roles text[]; wallet_role text; cfg jsonb;
  city_rec war.cities; def jsonb; cost jsonb; category text; item_key text; item_qty int; stock int; country_type text;
begin
  select * into me from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '접속해 주세요'); end if;
  my_country := me.country_id;
  my_roles := war.my_roles(me.id, my_country);
  perform 1 from war.countries where id=my_country for update;
  if not war.can_act(me.id, 'engineer') then perform priv.err('ROLE_ONLY', '이 역할로는 할 수 없어요'); end if;
  wallet_role := case when 'engineer' = any(war.role_keys(me.id)) then 'engineer' when 'chief' = any(war.role_keys(me.id)) then null else 'engineer' end;
  if (select paused from war.game where id=1) then perform priv.err('PAUSED', '지금은 일시정지 중이에요'); end if;
  -- 전쟁 SPECIALTY는 문자열, 무역 SPECIALTY는 객체이므로 비용 계산에는 무역 정의를 우선한다.
  cfg := war.cfg() || priv.cfg();
  select * into city_rec from war.cities where id=p_city for update;
  if not found then perform priv.err('BAD_CITY', '도시를 찾을 수 없어요'); end if;
  if city_rec.country is distinct from my_country then perform priv.err('NOT_OWNER', '우리 나라 소유가 아니에요'); end if;
  if cfg->'BUILDINGS' ? p_kind then category:='basic'; def:=cfg->'BUILDINGS'->p_kind;
  elsif cfg->'FACTORIES' ? p_kind then category:='factory'; def:=cfg->'FACTORIES'->p_kind;
  elsif cfg->'ADVANCED' ? p_kind then category:='advanced'; def:=cfg->'ADVANCED'->p_kind;
  else perform priv.err('BAD_ITEM', '알 수 없는 항목이에요'); end if;
  if p_kind=any(city_rec.buildings) or exists(select 1 from war.city_facilities where city=p_city and kind=p_kind) then
    perform priv.err('ALREADY_BUILT', '이미 있는 건물이에요'); end if;
  if p_kind='harbor' and not city_rec.sea then perform priv.err('NOT_COASTAL', '항구는 해안 도시에만 지을 수 있어요'); end if;
  if def->>'tech' is not null and not coalesce(priv.has_tech(my_country,def->>'tech'),false) then
    perform priv.err('NEED_TECH', '먼저 기술을 배워야 해요'); end if;
  select type into country_type from war.countries where id=my_country;
  cost:=case when category='factory' then def->'build' else def->'cost' end;
  if category='factory' and cfg->'SPECIALTY'->country_type->>'factory'=p_kind then cost:=cfg->'SPECIALTY_BUILD'; end if;
  for item_key, item_qty in select key, value::int from jsonb_each_text(cost) order by key loop
    if wallet_role is not null then
      perform 1 from war.wallets w where w.country=my_country and w.role=wallet_role and w.item=item_key for update;
      select coalesce((select w.qty from war.wallets w where w.country=my_country and w.role=wallet_role and w.item=item_key),0) into stock;
    elsif item_key='coin' then
      select c.coin into stock from war.countries c where c.id=my_country;
    else
      perform 1 from war.inventory i where i.country=my_country and i.item=item_key for update;
      select coalesce((select i.qty from war.inventory i where i.country=my_country and i.item=item_key),0) into stock;
    end if;
    if stock < item_qty then perform priv.err('NOT_ENOUGH', '예산이 부족해요' || item_key); end if;
  end loop;
  for item_key, item_qty in select key, value::int from jsonb_each_text(cost) loop
    if wallet_role is not null then
      update war.wallets w set qty=w.qty-item_qty where w.country=my_country and w.role=wallet_role and w.item=item_key;
    elsif item_key='coin' then
      update war.countries c set coin=c.coin-item_qty where c.id=my_country;
    else
      update war.inventory i set qty=i.qty-item_qty where i.country=my_country and i.item=item_key;
    end if;
  end loop;
  if category='basic' then update war.cities set buildings=array_append(buildings,p_kind) where id=p_city;
  else insert into war.city_facilities(city,kind,class,ruined,origin_country) values(p_city,p_kind,category,false,my_country); end if;
  perform war.bump('cities'); perform war.bump('country',my_country);
  return jsonb_build_object('ok',true,'city',p_city,'kind',p_kind);
end $$;
create or replace function public.war_repair(p_unit int, p_target text, p_target_tile int default null) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare me priv.students; my_country int; my_roles text[]; wallet_role text; cfg jsonb;
  u war.units; t war.tiles; c war.cities; f war.city_facilities; parts text[];
  cost jsonb; item_key text; item_qty int; stock int; specialty_type text; extra text;
begin
  select * into me from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '접속해 주세요'); end if;
  my_country := me.country_id;
  my_roles := war.my_roles(me.id, my_country);
  perform 1 from war.countries where id=my_country for update;
  if not war.can_act(me.id, 'engineer') then perform priv.err('ROLE_ONLY', '이 역할로는 할 수 없어요'); end if;
  wallet_role := case when 'engineer' = any(war.role_keys(me.id)) then 'engineer' when 'chief' = any(war.role_keys(me.id)) then null else 'engineer' end;
  if (select paused from war.game where id=1) then perform priv.err('PAUSED', '지금은 일시정지 중이에요'); end if;
  -- 전쟁 SPECIALTY는 문자열, 무역 SPECIALTY는 객체이므로 비용 계산에는 무역 정의를 우선한다.
  cfg := war.cfg() || priv.cfg();
  select * into u from war.units where id=p_unit and country=my_country for update;
  if not found then perform priv.err('NO_UNIT', '병력을 찾을 수 없어요'); end if;
  if u.kind<>'worker' then perform priv.err('NOT_WORKER', '노동자만 수리할 수 있어요'); end if;
  if u.commander is distinct from 'engineer' then perform priv.err('ROLE_ONLY', '이 역할로는 할 수 없어요'); end if;
  if u.moves_left<=0 then perform priv.err('NO_MOVES', '이번 턴에 이미 행동했어요'); end if;
  parts:=string_to_array(p_target,':');
  if parts[1]='tile' and array_length(parts,1)=2 and parts[2] ~ '^[0-9]{1,9}$' then
    select * into t from war.tiles where id=parts[2]::int for update;
    if not found or t.imp is null then perform priv.err('NO_IMP', '시설이 없어요'); end if;
    if t.owner is distinct from my_country then perform priv.err('NOT_OWNER', '우리 나라 소유가 아니에요'); end if;
    if u.tile_id is distinct from t.id then perform priv.err('NOT_ON_TILE', '노동자가 그 칸에 없어요'); end if;
    if not t.imp_ruined then perform priv.err('NOT_RUINED', '파괴되지 않은 시설이에요'); end if;
    cost:=case t.imp when 'farm' then '{"coin":5}'::jsonb when 'quarry' then '{"coin":5}'::jsonb
      when 'lumber' then '{"coin":5}'::jsonb when 'mine' then '{"coin":8}'::jsonb
      when 'oilwell' then '{"coin":8}'::jsonb when 'plantation' then '{"coin":10}'::jsonb else null end;
    if cost is null then perform priv.err('BAD_ITEM', '알 수 없는 항목이에요'); end if;
  elsif parts[1]='city' and array_length(parts,1)=3 then
    select * into c from war.cities where id=parts[2] for update;
    if not found then perform priv.err('BAD_CITY', '도시를 찾을 수 없어요'); end if;
    if c.country is distinct from my_country then perform priv.err('NOT_OWNER', '우리 나라 소유가 아니에요'); end if;
    if u.tile_id is distinct from c.tile_id then perform priv.err('NOT_ON_TILE', '노동자가 그 칸에 없어요'); end if;
    select * into f from war.city_facilities where city=c.id and kind=parts[3] for update;
    if not found then perform priv.err('NO_FACILITY', '시설을 찾을 수 없어요'); end if;
    if not f.ruined then perform priv.err('NOT_RUINED', '파괴되지 않은 시설이에요'); end if;
    select type into specialty_type from war.countries where id=f.origin_country;
    if f.class='factory' and cfg->'SPECIALTY'->specialty_type->>'factory'=f.kind then
      cost:=cfg->'SPECIALTY_BUILD'; extra:=cfg->'STRAT_OF'->>specialty_type;
    elsif f.class='factory' then cost:=cfg->'FACTORIES'->f.kind->'build';
    else cost:=cfg->'ADVANCED'->f.kind->'cost'; end if;
    if cost is null then perform priv.err('BAD_ITEM', '알 수 없는 항목이에요'); end if;
    select jsonb_object_agg(key,floor(value::numeric/2)::int) into cost from jsonb_each_text(cost);
    if extra is not null then cost:=cost || jsonb_build_object(extra,coalesce((cost->>extra)::int,0)+1); end if;
  else perform priv.err('BAD_TARGET', '수리 대상 형식이 올바르지 않아요'); end if;
  for item_key, item_qty in select key, value::int from jsonb_each_text(cost) order by key loop
    if wallet_role is not null then
      perform 1 from war.wallets w where w.country=my_country and w.role=wallet_role and w.item=item_key for update;
      select coalesce((select w.qty from war.wallets w where w.country=my_country and w.role=wallet_role and w.item=item_key),0) into stock;
    elsif item_key='coin' then
      select c.coin into stock from war.countries c where c.id=my_country;
    else
      perform 1 from war.inventory i where i.country=my_country and i.item=item_key for update;
      select coalesce((select i.qty from war.inventory i where i.country=my_country and i.item=item_key),0) into stock;
    end if;
    if stock < item_qty then perform priv.err('NOT_ENOUGH', '예산이 부족해요' || item_key); end if;
  end loop;
  for item_key, item_qty in select key, value::int from jsonb_each_text(cost) loop
    if wallet_role is not null then
      update war.wallets w set qty=w.qty-item_qty where w.country=my_country and w.role=wallet_role and w.item=item_key;
    elsif item_key='coin' then
      update war.countries c set coin=c.coin-item_qty where c.id=my_country;
    else
      update war.inventory i set qty=i.qty-item_qty where i.country=my_country and i.item=item_key;
    end if;
  end loop;
  update war.units set moves_left=0 where id=p_unit;
  if parts[1]='tile' then
    perform war.bump('map');
    update war.tiles set imp_ruined=false, ver=(select ver from war.versions where area='map' and country=0) where id=t.id;
  else update war.city_facilities set ruined=false where city=f.city and kind=f.kind; perform war.bump('cities'); end if;
  perform war.bump('units'); perform war.bump('country',my_country);
  return jsonb_build_object('ok',true);
end $$;
revoke all on function public.war_budget_give(text,text,int) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then execute format('grant execute on function public.war_budget_give(text,text,int) to %I',r); end if;
end loop; end $$;
revoke all on function public.war_budget_take(text,text,int) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then execute format('grant execute on function public.war_budget_take(text,text,int) to %I',r); end if;
end loop; end $$;
revoke all on function public.war_city_build(text,text) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then execute format('grant execute on function public.war_city_build(text,text) to %I',r); end if;
end loop; end $$;
revoke all on function public.war_repair(int,text,int) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then execute format('grant execute on function public.war_repair(int,text,int) to %I',r); end if;
end loop; end $$;

-- E4: 기존 설치에도 E4 미션(attack_preview)을 연다.
update war.config set data=jsonb_set(data,'{OPEN_STAGES}',coalesce(data->'OPEN_STAGES','[]'::jsonb) || '["E4"]'::jsonb)
where not coalesce(data->'OPEN_STAGES' ? 'E4',false);

-- E6
update war.config set data=jsonb_set(data,'{OPEN_STAGES}',coalesce(data->'OPEN_STAGES','[]'::jsonb) || '["E6"]'::jsonb) where not coalesce(data->'OPEN_STAGES' ? 'E6',false);

-- E7: 참모총장·공병사령관의 병력 생산.
create or replace function public.war_produce(p_city text, p_kind text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me priv.students; my_country int; city_rec war.cities;
  cfg jsonb := priv.cfg(); wcfg jsonb := war.cfg(); def jsonb;
  branch text; required_role text; wallet_role text; own_role text;
  cost jsonb; item_key text; item_qty int; stock int; current_turn int;
  nation_tag text; tech_needed text; tile_id_out int; new_unit_id int;
begin
  select * into me from priv.students where uid=auth.uid();
  if not found then perform priv.err('NO_AUTH', '접속해 주세요'); end if;
  my_country := me.country_id;
  def := coalesce(wcfg->'UNITS'->p_kind, cfg->'UNITS'->p_kind);
  if p_kind='worker' then def := wcfg->'UNITS'->'worker'; end if;
  branch := coalesce(def->>'branch', wcfg->'BRANCH'->>p_kind);
  if def is null or branch is null or (branch='civil' and p_kind<>'worker') then
    perform priv.err('BAD_KIND', '이 병력은 만들 수 없어요'); end if;
  required_role := case when branch='civil' then 'engineer' else branch end;
  perform war.act_start(required_role);
  select turn into current_turn from war.game where id=1;
  select role into own_role from war.roles where student=me.id and country=my_country;
  wallet_role := case when branch='civil' and not (required_role = any(war.role_keys(me.id))) and 'chief' = any(war.role_keys(me.id)) then null else required_role end;
  select * into city_rec from war.cities where id=p_city for update;
  if not found then perform priv.err('BAD_CITY', '도시를 찾을 수 없어요'); end if;
  if city_rec.country is distinct from my_country then perform priv.err('NOT_OWNER', '우리 도시가 아니에요'); end if;
  if city_rec.produced_turn=current_turn then perform priv.err('CITY_BUSY', '이 도시에서 이번 턴에 이미 병력을 만들었어요'); end if;
  if branch='army' and not ('barracks'=any(city_rec.buildings)) then
    perform priv.err('NO_BARRACKS', '병영이 없는 도시에서는 육군을 만들 수 없어요'); end if;
  if branch='navy' and not ('harbor'=any(city_rec.buildings)) then
    perform priv.err('NO_HARBOR', '항구가 없는 도시에서는 해군을 만들 수 없어요'); end if;
  if branch='air' and city_rec.kind<>'capital' then
    perform priv.err('NOT_CAPITAL', '공군은 수도에서만 만들 수 있어요'); end if;
  -- 실제 무역 스키마는 priv.countries.techs와 priv.has_tech를 사용한다.
  tech_needed := def->>'tech';
  if tech_needed is not null and not coalesce(priv.has_tech(my_country,tech_needed),false) then
    perform priv.err('NEED_TECH', '기술이 부족해요: ' || tech_needed); end if;
  if def->>'boss' is not null then
    select type into nation_tag from priv.countries where id=my_country;
    if (cfg->'BOSS_UNIT'->nation_tag->>'unit') is distinct from p_kind then
      perform priv.err('NO_BOSS', '이 나라는 이 특수 부대를 만들 수 없어요'); end if;
    for item_key in select jsonb_array_elements_text(cfg->'BOSS_UNIT'->nation_tag->'needs') loop
      if coalesce((select qty from war.inventory where country=my_country and item=item_key),0)<1 then
        perform priv.err('NEED_RESOURCE', '자원이 부족해요: ' || item_key); end if;
    end loop;
  end if;
  cost := case when p_kind='worker' then cfg->'HIRE_WORKER' else def->'cost' end;
  for item_key, item_qty in select key,value::int from jsonb_each_text(cost) order by key loop
    if wallet_role is not null then
      perform 1 from war.wallets where country=my_country and role=wallet_role and item=item_key for update;
      stock := coalesce((select qty from war.wallets where country=my_country and role=wallet_role and item=item_key),0);
    elsif item_key='coin' then
      select coin into stock from war.countries where id=my_country;
    else
      perform 1 from war.inventory where country=my_country and item=item_key for update;
      stock := coalesce((select qty from war.inventory where country=my_country and item=item_key),0);
    end if;
    if stock<item_qty then perform priv.err('NOT_ENOUGH', '예산이 부족해요: ' || item_key); end if;
  end loop;
  -- 도시 칸 우선. 민간·군사 슬롯을 각각 검사하고 인접 칸은 병과 지형을 따른다.
  select t.id into tile_id_out from war.tiles t
  where (t.id=city_rec.tile_id or t.id=any(war.neighbors(
    (select c from war.tiles where id=city_rec.tile_id),
    (select r from war.tiles where id=city_rec.tile_id), (select max(c)+1 from war.tiles))))
    and not exists(select 1 from war.units u where u.tile_id=t.id
      and ((u.kind in ('worker','scout'))=(branch='civil')))
    and (t.id=city_rec.tile_id or (
      not exists(select 1 from war.markets m where m.tile_id=t.id)
      and case when branch='navy' then t.terrain in ('ocean','coast')
        when branch='air' then t.terrain not in ('ocean','coast')
        else t.terrain not in ('ocean','coast','mountain') end))
  order by (t.id=city_rec.tile_id) desc,t.id limit 1;
  if tile_id_out is null then perform priv.err('NO_SPACE', '병력을 놓을 빈 칸이 없어요'); end if;
  for item_key,item_qty in select key,value::int from jsonb_each_text(cost) loop
    if wallet_role is not null then
      update war.wallets set qty=qty-item_qty where country=my_country and role=wallet_role and item=item_key;
    elsif item_key='coin' then
      update war.countries set coin=coin-item_qty where id=my_country;
    else
      update war.inventory set qty=qty-item_qty where country=my_country and item=item_key;
    end if;
  end loop;
  -- 서로 다른 나라의 동시 생산에서도 max(id)+1 충돌을 막는다.
  perform pg_advisory_xact_lock(707,7);
  select coalesce(max(id),0)+1 into new_unit_id from war.units;
  insert into war.units(id,country,kind,hp,moves_left,commander,moves_turn)
    values(new_unit_id,my_country,p_kind,100,war.moves_left_full(p_kind,cfg,wcfg)/2,required_role,current_turn);
  perform war.place_unit(new_unit_id,tile_id_out);
  update war.cities set produced_turn=current_turn where id=p_city;
  perform war.bump('units'); perform war.bump('cities'); perform war.bump('country',my_country);
  perform war.log_act(my_country, 'produce', war.uname(p_kind) || ' 생산: ' || city_rec.name, cost);
  return jsonb_build_object('ok',true,'unit_id',new_unit_id,'tile',tile_id_out);
end $$;
revoke all on function public.war_produce(text,text) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_produce(text,text) to %I',r);
  end if; end loop; end $$;

-- 이미 설치된 config에서도 E7 미션을 연다.
update war.config set data=jsonb_set(data,'{OPEN_STAGES}',coalesce(data->'OPEN_STAGES','[]'::jsonb) || '["E7"]'::jsonb)
where not coalesce(data->'OPEN_STAGES' ? 'E7',false);

-- E9 시장: 나라 잠금 후 시장 잠금으로 구매를 직렬화한다.
create or replace function public.war_market_buy(p_market int, p_item text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  wcfg jsonb := war.cfg();
  s priv.students;
  my_country int;
  my_specialty text;
  has_specialty boolean;
  ref_price int;
  tariff int;
  cost int;
  coins int;
begin
  select * into s from priv.students where uid=auth.uid();
  if not found then perform priv.err('NO_AUTH', '먼저 접속해 주세요'); end if;
  my_country := s.country_id;
  if not ('chief'=any(war.my_roles(s.id,my_country))) then
    perform priv.err('ROLE_ONLY', '합동참모의장만 구매할 수 있어요');
  end if;
  perform 1 from war.game where id=1 for share;
  select coin into coins from war.countries where id=my_country for update;
  perform 1 from war.markets where id=p_market for update;
  if not found then perform priv.err('NO_MARKET', '없는 시장이에요'); end if;
  perform 1 from war.market_stock where market=p_market and item=p_item and qty>0 for update;
  if not found then perform priv.err('OUT_OF_STOCK', '시장 재고가 없어요'); end if;
  my_specialty := wcfg->'SPECIALTY_ITEM'->>(my_country::text);
  perform 1 from war.inventory where country=my_country and item=my_specialty and qty>=1 for update;
  has_specialty := found;
  ref_price := (wcfg->'ITEMS'->p_item->>'ref')::int;
  if ref_price is null or ref_price<0 then perform priv.err('BAD_ITEM', '가격이 없는 품목이에요'); end if;
  tariff := floor(ref_price * 0.5)::int;
  cost := tariff * case when has_specialty then 1 else 2 end;
  if coins is null or coins<cost then perform priv.err('NOT_ENOUGH', '코인이 부족해요'); end if;
  if has_specialty then
    update war.inventory set qty=qty-1 where country=my_country and item=my_specialty;
    insert into war.market_stock(market,item,qty) values(p_market,my_specialty,1)
      on conflict(market,item) do update set qty=war.market_stock.qty+1;
  end if;
  update war.countries set coin=coin-cost where id=my_country;
  update war.market_stock set qty=qty-1 where market=p_market and item=p_item;
  insert into war.inventory(country,item,qty) values(my_country,p_item,1)
    on conflict(country,item) do update set qty=war.inventory.qty+1;
  perform war.bump('country',my_country);
  perform war.bump('markets',0);
  perform war.log_act(my_country, 'market', '시장 구매: ' || war.iname(p_item) || ' 1개 (코인 ' || cost
    || case when has_specialty then ', ' || war.iname(my_specialty) || ' 1개' else '' end || ')',
    jsonb_build_object(p_item, 1, 'coin', -cost));
  return jsonb_build_object('ok',true,'item',p_item,'spent_specialty',has_specialty,'tariff',tariff);
end $$;
revoke all on function public.war_market_buy(int,text) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_market_buy(int,text) to %I',r);
  end if;
end loop; end $$;

-- 기존 설치에도 E9와 품목 가격을 반영한다.
update war.config set data=jsonb_set(data,'{ITEMS}',priv.cfg()->'ITEMS') where true;
update war.config set data=jsonb_set(data,'{SPECIALTY_ITEM}',
  (select jsonb_object_agg(id::text, priv.cfg()->'STRAT_OF'->type) from priv.countries)) where true;
update war.config set data=jsonb_set(data,'{OPEN_STAGES}',coalesce(data->'OPEN_STAGES','[]'::jsonb) || '["E9"]'::jsonb)
where not coalesce(data->'OPEN_STAGES' ? 'E9',false);

-- E8: 기존 설치에도 E8 미션(chief_ally)을 연다.
update war.config set data=jsonb_set(data,'{OPEN_STAGES}',coalesce(data->'OPEN_STAGES','[]'::jsonb) || '["E8"]'::jsonb)
where not coalesce(data->'OPEN_STAGES' ? 'E8',false);

-- ---------------------------------------------------------------------
-- E8 나머지: 나라 간 무역 (합동참모의장만, 전쟁 중 불가)
-- ---------------------------------------------------------------------
-- 무역 제안: 내 지갑(chief)에서 줄 것을 확인하고 pending 제안을 만든다
create or replace function public.war_trade_propose(
  p_other int, p_give jsonb, p_want jsonb) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; pair_a int; pair_b int; oid bigint;
  itm text; v int;
begin
  perform war.act_start('chief', false, p_other);
  select country_id into me from priv.students where uid = auth.uid();
  select turn into turn_ from war.game where id = 1;
  if me = p_other then perform priv.err('BAD_TARGET', '자기 나라에 무역을 제안할 수 없어요'); end if;
  if not exists (select 1 from war.countries where id = p_other) then
    perform priv.err('NO_COUNTRY', '없는 나라예요'); end if;
  pair_a := least(me, p_other); pair_b := greatest(me, p_other);
  -- 전쟁 중이면 무역 불가
  if exists (select 1 from war.diplomacy
    where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b and status = 'war') then
    perform priv.err('AT_WAR', '전쟁 중인 나라와는 무역할 수 없어요'); end if;
  -- give 항목이 내 창고(지갑)에 있는지 확인
  for itm, v in select key, (value::text)::int from jsonb_each_text(p_give) loop
    if coalesce((select w.qty from war.wallets w where w.country = me and w.role = 'chief' and w.item = itm), 0) < v then
      perform priv.err('NO_ITEM', itm || '이 부족해요'); end if;
  end loop;
  -- 기존 pending 무역 제안 취소
  update war.offers set status = 'cancelled'
    where kind = 'trade' and status = 'pending'
      and ((from_c = me and to_c = p_other) or (from_c = p_other and to_c = me));
  insert into war.offers(kind, from_c, to_c, data, turn)
    values ('trade', me, p_other, jsonb_build_object('give', p_give, 'want', p_want), turn_)
    returning id into oid;
  perform war.bump('diplomacy');
  perform war.log_act(me, 'trade', '무역 제안 → ' || priv.cname(p_other) || ': ' || war.items_text(p_give) || ' 주고 ' || war.items_text(p_want) || ' 받기', jsonb_build_object('give', p_give, 'want', p_want));
  return jsonb_build_object('ok', true, 'offer_id', oid);
end $$;
revoke all on function public.war_trade_propose(int, jsonb, jsonb) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_trade_propose(int, jsonb, jsonb) to %I', r);
  end if; end loop; end $$;

-- 무역 수락: 창고(지갑)를 서로 이전한다
create or replace function public.war_trade_accept(p_offer bigint) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; o war.offers; pair_a int; pair_b int;
  itm text; v int;
begin
  select * into o from war.offers where id = p_offer;
  perform war.act_start('chief', false, o.from_c);
  select country_id into me from priv.students where uid = auth.uid();
  select * into o from war.offers where id = p_offer for update;
  if not found or o.kind <> 'trade' then perform priv.err('NO_OFFER', '없는 무역 제안이에요'); end if;
  if o.to_c <> me then perform priv.err('NOT_FOR_ME', '이 제안은 우리 나라에 온 게 아니에요'); end if;
  if o.status <> 'pending' then perform priv.err('OFFER_DONE', '이미 처리된 제안이에요'); end if;
  select turn into turn_ from war.game where id = 1;
  pair_a := least(me, o.from_c); pair_b := greatest(me, o.from_c);
  if exists (select 1 from war.diplomacy
    where war.diplomacy.a = pair_a and war.diplomacy.b = pair_b and status = 'war') then
    perform priv.err('AT_WAR', '전쟁 중엔 무역할 수 없어요'); end if;
  -- 수락자(me)가 want 항목을 갖고 있는지 확인 (제안자의 want = 수락자가 줄 것)
  for itm, v in select key, (value::text)::int from jsonb_each_text(o.data->'want') loop
    if coalesce((select w.qty from war.wallets w where w.country = me and w.role = 'chief' and w.item = itm), 0) < v then
      perform priv.err('NO_ITEM', itm || '이 부족해요'); end if;
  end loop;
  -- give: 제안자 → 수락자
  for itm, v in select key, (value::text)::int from jsonb_each_text(o.data->'give') loop
    update war.wallets w set qty = w.qty - v where w.country = o.from_c and w.role = 'chief' and w.item = itm;
    insert into war.wallets(country, role, item, qty) values (me, 'chief', itm, v)
      on conflict (country, role, item) do update set qty = war.wallets.qty + excluded.qty;
  end loop;
  -- want: 수락자 → 제안자
  for itm, v in select key, (value::text)::int from jsonb_each_text(o.data->'want') loop
    update war.wallets w set qty = w.qty - v where w.country = me and w.role = 'chief' and w.item = itm;
    insert into war.wallets(country, role, item, qty) values (o.from_c, 'chief', itm, v)
      on conflict (country, role, item) do update set qty = war.wallets.qty + excluded.qty;
  end loop;
  update war.offers set status = 'accepted' where id = p_offer;
  perform war.bump('diplomacy');
  perform war.bump('country', me); perform war.bump('country', o.from_c);
  perform war.log_act(me, 'trade', '무역 수락: ' || priv.cname(o.from_c) || '에서 ' || war.items_text(o.data->'give') || ' 받고 ' || war.items_text(o.data->'want') || ' 줌', o.data);
  perform war.log_act(o.from_c, 'trade', '무역 성사: ' || priv.cname(me) || '에 ' || war.items_text(o.data->'give') || ' 주고 ' || war.items_text(o.data->'want') || ' 받음', o.data, '상대 나라 수락');
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.war_trade_accept(bigint) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists (select 1 from pg_roles where rolname = r) then
    execute format('grant execute on function public.war_trade_accept(bigint) to %I', r);
  end if; end loop; end $$;

-- ---------------------------------------------------------------------
-- E10: 역할별 창고·예산 요청·승인·회수·반납 (설계 2-3)
-- ---------------------------------------------------------------------

-- 국고(코인·창고)와 역할 지갑(war.wallets)을 오가는 작은 도우미. 부족하면 NOT_ENOUGH로 멈춘다.
-- 생산·화면의 「내 재고」가 읽는 곳은 war.wallets(역할)이므로, 요청 승인·분배는 국고 → 역할 지갑으로 옮긴다.
create or replace function war.treasury_take(c int, itm text, v int) returns void
language plpgsql as $$
begin
  if itm <> 'coin' and not (priv.cfg()->'ITEMS' ? itm) then perform priv.err('BAD_ITEM','알 수 없는 항목이에요: '||itm); end if;
  if itm = 'coin' then
    update war.countries set coin = coin - v where id = c and coin >= v;
  else
    update war.inventory set qty = qty - v where country = c and item = itm and qty >= v;
  end if;
  if not found then perform priv.err('NOT_ENOUGH','국고에 '||itm||'이(가) 부족해요.'); end if;
end $$;
create or replace function war.treasury_put(c int, itm text, v int) returns void
language plpgsql as $$
begin
  if itm = 'coin' then update war.countries set coin = coin + v where id = c;
  else
    insert into war.inventory(country, item, qty) values (c, itm, v)
      on conflict (country, item) do update set qty = war.inventory.qty + excluded.qty;
  end if;
end $$;
create or replace function war.wallet_take(c int, r text, itm text, v int) returns void
language plpgsql as $$
begin
  update war.wallets set qty = qty - v where country = c and role = r and item = itm and qty >= v;
  if not found then perform priv.err('NOT_ENOUGH',r||' 창고에 '||itm||'이(가) 부족해요.'); end if;
end $$;
create or replace function war.wallet_put(c int, r text, itm text, v int) returns void
language plpgsql as $$
begin
  insert into war.wallets(country, role, item, qty) values (c, r, itm, v)
    on conflict (country, role, item) do update set qty = war.wallets.qty + excluded.qty;
end $$;

-- 합참의장 → 역할 분배: 국고에서 꺼내 역할 지갑에 넣는다
create or replace function public.war_budget_distribute(
  p_role text, p_items jsonb) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; itm text; v int;
begin
  perform war.act_start('chief');
  select country_id, (select turn from war.game where id=1)
    into me, turn_
    from priv.students where uid = auth.uid();
  -- 역할이 존재하는지 확인
  if not exists (select 1 from jsonb_array_elements(war.cfg()->'ROLES') r where r->>'key' = p_role) then
    perform priv.err('BAD_ROLE','없는 역할이에요.');
  end if;
  for itm, v in select key, (value::text)::int from jsonb_each_text(p_items) loop
    if v <= 0 then continue; end if;
    perform war.treasury_take(me, itm, v);
    perform war.wallet_put(me, p_role, itm, v);
  end loop;
  insert into war.budget_log(country, turn, kind, from_role, to_role, items)
    values (me, turn_, 'distribute', 'chief', p_role, p_items);
  perform war.bump('country', me);
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.war_budget_distribute(text, jsonb) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_budget_distribute(text,jsonb) to %I',r);
  end if; end loop; end $$;

-- 역할 → 합참의장 요청 (pending 1건 제한)
create or replace function public.war_budget_request(
  p_items jsonb, p_note text default null) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; role_ text; req_id bigint;
begin
  select country_id, (select turn from war.game where id=1)
    into me, turn_
    from priv.students where uid = auth.uid();
  role_ := war.wallet_role_of((select id from priv.students where uid=auth.uid()));
  if role_ is null or role_ = 'chief' then
    perform priv.err('BAD_ROLE','합참의장은 요청하지 않아요. 역할이 없으면 요청할 수 없어요.');
  end if;
  if exists (select 1 from war.roles
    where war.roles.student = (select id from priv.students where uid=auth.uid())
      and country = me and role = role_ and absent) then
    perform priv.err('ROLE_ONLY','결석한 역할은 요청할 수 없어요.');
  end if;
  if exists (select 1 from war.budget_requests where country=me and role=role_ and status='pending') then
    perform priv.err('ALREADY_PENDING','이미 대기 중인 요청이 있어요. 먼저 취소해 주세요.');
  end if;
  insert into war.budget_requests(country, role, turn, items, note)
    values (me, role_, turn_, p_items, p_note) returning id into req_id;
  perform war.bump('country', me);
  perform war.log_act(me, 'budget', '예산 요청(' || war.rname(role_) || '): ' || war.items_text(p_items) || coalesce(' · ' || p_note, ''), p_items);
  return jsonb_build_object('ok', true, 'id', req_id);
end $$;
revoke all on function public.war_budget_request(jsonb, text) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_budget_request(jsonb,text) to %I',r);
  end if; end loop; end $$;

-- 역할이 자기 pending 요청 취소
create or replace function public.war_budget_request_cancel(
  p_id bigint) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; role_ text; req war.budget_requests;
begin
  select country_id into me from priv.students where uid = auth.uid();
  role_ := war.wallet_role_of((select id from priv.students where uid=auth.uid()));
  select * into req from war.budget_requests where id = p_id;
  if not found then perform priv.err('NOT_FOUND','요청을 찾을 수 없어요.'); end if;
  if req.country != me or req.role != role_ then
    perform priv.err('NO_AUTH','내 요청만 취소할 수 있어요.');
  end if;
  if req.status != 'pending' then
    perform priv.err('ALREADY_DONE','이미 처리된 요청이에요.');
  end if;
  update war.budget_requests set status='cancelled' where id=p_id;
  perform war.bump('country', me);
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.war_budget_request_cancel(bigint) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_budget_request_cancel(bigint) to %I',r);
  end if; end loop; end $$;

-- 합참의장: 요청 승인 (p_items null이면 그대로, 값 있으면 조정)
create or replace function public.war_budget_approve(
  p_id bigint, p_items jsonb default null) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; req war.budget_requests; actual_items jsonb; itm text; v int;
begin
  perform war.act_start('chief');
  select country_id, (select turn from war.game where id=1)
    into me, turn_
    from priv.students where uid = auth.uid();
  select * into req from war.budget_requests where id = p_id;
  if not found then perform priv.err('NOT_FOUND','요청을 찾을 수 없어요.'); end if;
  if req.country != me then perform priv.err('NO_AUTH','같은 나라 요청만 처리해요.'); end if;
  if req.status != 'pending' then perform priv.err('ALREADY_DONE','이미 처리된 요청이에요.'); end if;
  actual_items := coalesce(p_items, req.items);
  -- 국고 → 역할 지갑 (국고가 모자라면 NOT_ENOUGH로 멈추고 요청은 그대로 남아요)
  for itm, v in select key, (value::text)::int from jsonb_each_text(actual_items) loop
    if v <= 0 then continue; end if;
    perform war.treasury_take(me, itm, v);
    perform war.wallet_put(me, req.role, itm, v);
  end loop;
  update war.budget_requests set status = case when p_items is null then 'approved' else 'adjusted' end,
    items = actual_items where id = p_id;
  insert into war.budget_log(country, turn, kind, from_role, to_role, items)
    values (me, turn_, case when p_items is null then 'approve' else 'adjust' end, 'chief', req.role, actual_items);
  perform war.bump('country', me);
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.war_budget_approve(bigint, jsonb) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_budget_approve(bigint,jsonb) to %I',r);
  end if; end loop; end $$;

-- 합참의장: 요청 거절
create or replace function public.war_budget_reject(
  p_id bigint, p_note text default null) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; req war.budget_requests;
begin
  perform war.act_start('chief');
  select country_id, (select turn from war.game where id=1) into me, turn_
    from priv.students where uid = auth.uid();
  select * into req from war.budget_requests where id = p_id;
  if not found then perform priv.err('NOT_FOUND','요청을 찾을 수 없어요.'); end if;
  if req.country != me then perform priv.err('NO_AUTH','같은 나라 요청만 처리해요.'); end if;
  if req.status != 'pending' then perform priv.err('ALREADY_DONE','이미 처리된 요청이에요.'); end if;
  update war.budget_requests set status='rejected', note=coalesce(p_note, note) where id=p_id;
  insert into war.budget_log(country, turn, kind, from_role, to_role, items, note)
    values (me, turn_, 'reject', 'chief', req.role, req.items, p_note);
  perform war.bump('country', me);
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.war_budget_reject(bigint, text) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_budget_reject(bigint,text) to %I',r);
  end if; end loop; end $$;

-- 합참의장: 역할 창고에서 회수
create or replace function public.war_budget_recall(
  p_role text, p_items jsonb) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; itm text; v int;
begin
  perform war.act_start('chief');
  select country_id, (select turn from war.game where id=1) into me, turn_
    from priv.students where uid = auth.uid();
  for itm, v in select key, (value::text)::int from jsonb_each_text(p_items) loop
    if v <= 0 then continue; end if;
    perform war.wallet_take(me, p_role, itm, v);
    perform war.treasury_put(me, itm, v);
  end loop;
  insert into war.budget_log(country, turn, kind, from_role, to_role, items)
    values (me, turn_, 'recall', p_role, 'chief', p_items);
  perform war.bump('country', me);
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.war_budget_recall(text, jsonb) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_budget_recall(text,jsonb) to %I',r);
  end if; end loop; end $$;

-- 역할: 자기 창고에서 chief에게 반납
create or replace function public.war_budget_return(
  p_items jsonb) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; turn_ int; role_ text; itm text; v int;
begin
  select country_id, (select turn from war.game where id=1) into me, turn_
    from priv.students where uid = auth.uid();
  role_ := war.wallet_role_of((select id from priv.students where uid=auth.uid()));
  if role_ is null or role_ = 'chief' then
    perform priv.err('BAD_ROLE','합참의장은 반납하지 않아요.');
  end if;
  for itm, v in select key, (value::text)::int from jsonb_each_text(p_items) loop
    if v <= 0 then continue; end if;
    perform war.wallet_take(me, role_, itm, v);
    perform war.treasury_put(me, itm, v);
  end loop;
  insert into war.budget_log(country, turn, kind, from_role, to_role, items)
    values (me, turn_, 'return', role_, 'chief', p_items);
  perform war.bump('country', me);
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.war_budget_return(jsonb) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_budget_return(jsonb) to %I',r);
  end if; end loop; end $$;

-- 역할 창고·요청·기록 조회 (학생: 자기 나라만)
create or replace function public.war_budget_state(
  p_country int default null) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  me int; c int;
begin
  select country_id into me from priv.students where uid = auth.uid();
  c := coalesce(p_country, me);
  if c != me then
    perform priv.err('NO_AUTH','자기 나라만 볼 수 있어요.');
  end if;
  return jsonb_build_object(
    'role_wallets', (select jsonb_agg(row_to_json(rw)) from war.wallets rw where rw.country=c and rw.role <> 'chief' and rw.qty <> 0),
    'requests', (select jsonb_agg(row_to_json(r) order by r.id desc) from war.budget_requests r where r.country=c and r.status='pending'),
    'log', (select jsonb_agg(row_to_json(l) order by l.id desc) from war.budget_log l where l.country=c limit 50)
  );
end $$;
revoke all on function public.war_budget_state(int) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_budget_state(int) to %I',r);
  end if; end loop; end $$;

-- E10 첩보: 정찰병이 적 도시 바로 옆 칸(거리 1)에 있으면 그 나라 정보 스냅샷을 저장한다 (설계 2-1)
-- 동맹 나라는 대상이 아니고, 우리 나라도 아니다. 도시 칸 위에 서 있는 경우는 그 칸 자체를 보지 않는다(이웃 도시만).
-- 스냅샷은 그때의 국고·역할 지갑·공장·고등 건물이 있는 도시 목록. 떠나도 남고, 다시 옆에 가면 새 스냅샷으로 바뀐다.
create or replace function war.intel_snapshot(p_target int, p_turn int) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  return jsonb_build_object(
    'target', p_target,
    'seen_turn', p_turn,
    'name', (select coalesce(c.name, (priv.cfg()->'TYPES'->c.type->>'name')) from war.countries c where c.id = p_target),
    'color', (select priv.cfg()->'TYPES'->c.type->>'color' from war.countries c where c.id = p_target),
    'coin', (select coin from war.countries where id = p_target),
    'inventory', (select coalesce(jsonb_object_agg(item, qty), '{}'::jsonb)
      from war.inventory where country = p_target and qty <> 0),
    'wallets', (select coalesce(jsonb_object_agg(role, w), '{}'::jsonb)
      from (select role, jsonb_object_agg(item, qty) w from war.wallets where country = p_target group by role) x),
    'cities', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', c.id, 'name', c.name, 'tile', c.tile_id, 'facilities', fac.f)), '[]'::jsonb)
      from war.cities c
      left join lateral (select coalesce(jsonb_agg(jsonb_build_object(
        'kind', f.kind, 'class', f.class, 'ruined', f.ruined) order by f.kind), '[]'::jsonb) f
        from war.city_facilities f where f.city = c.id) fac on true
      where c.country = p_target and fac.f <> '[]'::jsonb));
end $$;
revoke all on function war.intel_snapshot(int, int) from public;

create or replace function war.intel_refresh(p_country int default null) returns void
language plpgsql security definer set search_path = war, priv, public as $$
declare
  width int := (priv.cfg()->>'W')::int;
  turn_ int;
  row record;
  snap jsonb;
begin
  select turn into turn_ from war.game where id = 1;
  for row in
    select distinct u.country observer, c.country target
    from war.units u
    join war.tiles ut on ut.id = u.tile_id
    cross join lateral unnest(war.neighbors(ut.c, ut.r, width)) as nid
    join war.tiles nt on nt.id = nid
    join war.cities c on c.tile_id = nt.id
    where u.kind = 'scout'
      and (p_country is null or u.country = p_country)
      and c.country is not null and c.country <> u.country
      and not exists (select 1 from war.diplomacy d
        where (d.a = u.country and d.b = c.country or d.a = c.country and d.b = u.country)
          and d.status = 'ally')
  loop
    snap := war.intel_snapshot(row.target, turn_);
    -- 같은 내용이면 다시 쓰지 않는다 (poll이 다시 내려가는 것을 막는다)
    if not exists (select 1 from war.intel i
      where i.observer = row.observer and i.target = row.target
        and i.seen_turn = turn_ and i.data is not distinct from snap) then
      insert into war.intel(observer, target, seen_turn, data)
        values (row.observer, row.target, turn_, snap)
        on conflict (observer, target) do update set seen_turn = excluded.seen_turn, data = excluded.data;
      perform war.bump('country', row.observer);
    end if;
  end loop;
end $$;
revoke all on function war.intel_refresh(int) from public;

-- 첩보 갱신을 이동·턴 넘김 안에서 안전하게 부르는 껍데기: 안에서 어떤 오류가 나도 삼키고(경고만 남김),
-- 그 갱신이 한 일만 되돌려요(하위 트랜잭션). 이동·턴 넘김은 첩보와 상관없이 반드시 성공해야 해요.
create or replace function war.intel_refresh_safe(p_country int default null) returns void
language plpgsql security definer set search_path = war, priv, public as $$
begin
  begin
    perform war.intel_refresh(p_country);
  exception when others then
    raise warning 'intel_refresh 실패(무시하고 계속): %', sqlerrm;
  end;
end $$;
revoke all on function war.intel_refresh_safe(int) from public;

-- E11 성찰: 게임이 끝난 뒤 학생이 돌아보는 양식 (설계 12-6). 학생은 한 번만, 이름은 저장하지 않는다
create or replace function public.war_reflect_submit(p_a1 int, p_a2 int, p_a3 int, p_text text) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  s priv.students; my_role text;
begin
  select * into s from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '무역 앱에서 먼저 접속해 주세요'); end if;
  if not (select coalesce(reflect_open, false) from war.game where id = 1) then
    perform priv.err('REFLECT_CLOSED', '지금은 돌아보기 시간이 아니에요');
  end if;
  select role into my_role from war.roles where student = s.id;
  if my_role is null then perform priv.err('NO_ROLE', '역할이 있는 학생만 보낼 수 있어요'); end if;
  if exists (select 1 from war.reflections where student = s.id) then
    perform priv.err('ALREADY_DONE', '이미 보냈어요. 고마워요!');
  end if;
  if p_a1 is null or p_a1 < 1 or p_a1 > 4 or p_a2 is null or p_a2 < 1 or p_a2 > 4
    or p_a3 is null or p_a3 < 1 or p_a3 > 4 then
    perform priv.err('BAD_ANSWER', '고른 답이 이상해요. 다시 골라 주세요');
  end if;
  if p_text is null or length(trim(p_text)) = 0 then
    perform priv.err('BAD_TEXT', '글을 한 줄이라도 써 주세요');
  end if;
  if length(p_text) > 200 then
    perform priv.err('BAD_TEXT', '글은 200자까지 쓸 수 있어요');
  end if;
  insert into war.reflections(student, country, role, a1, a2, a3, free_text)
    values (s.id, s.country_id, my_role, p_a1, p_a2, p_a3, trim(p_text));
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.war_reflect_submit(int, int, int, text) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_reflect_submit(int,int,int,text) to %I',r);
  end if; end loop; end $$;

-- 학생: 지금 돌아보기가 열렸는지, 내가 이미 보냈는지
create or replace function public.war_reflect_state() returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  s priv.students;
begin
  select * into s from priv.students where uid = auth.uid();
  if not found then perform priv.err('NO_AUTH', '무역 앱에서 먼저 접속해 주세요'); end if;
  return jsonb_build_object(
    'open', coalesce((select reflect_open from war.game where id = 1), false),
    'submitted', exists (select 1 from war.reflections where student = s.id));
end $$;
revoke all on function public.war_reflect_state() from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_reflect_state() to %I',r);
  end if; end loop; end $$;

-- 교사: 성찰 열기 / 닫기 (기본은 닫힘)
create or replace function public.war_admin_reflect_set(p_open boolean) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  perform priv.need_admin();
  update war.game set reflect_open = coalesce(p_open, false) where id = 1;
  perform war.bump('game');
  return jsonb_build_object('ok', true, 'open', coalesce(p_open, false));
end $$;
revoke all on function public.war_admin_reflect_set(boolean) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_admin_reflect_set(boolean) to %I',r);
  end if; end loop; end $$;

-- 글 속의 학생 이름을 「○○」로 가린다. 아이들은 성을 빼고 이름만 쓰는 일이 많아서(예: 「민수가 도와줬어요」)
-- 명단의 전체 이름뿐 아니라 「성을 뺀 이름」과 「뒤 두 글자」도 함께 가린다 (긴 것부터). 가끔 일반 낱말이 가려져도 이름 노출보다 나아요.
create or replace function war.mask_names(p_text text) returns text
language plpgsql stable security definer set search_path = war, priv, public as $$
declare t text := coalesce(p_text, ''); nm record;
begin
  for nm in
    select n from (
      select distinct n from (
        select btrim(name) n from priv.students where name is not null
        union all select substring(btrim(name) from 2) from priv.students where name is not null and length(btrim(name)) >= 3
        union all select right(btrim(name), 2) from priv.students where name is not null and length(btrim(name)) >= 3
      ) a where length(n) >= 2) b
    order by length(n) desc, n
  loop
    t := replace(t, nm.n, '○○');
  end loop;
  return t;
end $$;
revoke all on function war.mask_names(text) from public;

-- 교사: 성찰 응답 목록 + 문항별 선택 수. 학생 이름·id는 돌려주지 않는다
create or replace function public.war_admin_reflect_list() returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  res jsonb;
begin
  perform priv.need_admin();
  res := jsonb_build_object(
    'ok', true,
    'open', coalesce((select reflect_open from war.game where id = 1), false),
    'submitted', (select count(*) from war.reflections),
    'total', (select count(distinct student) from war.roles),
    'counts', jsonb_build_array(
      (select coalesce(jsonb_object_agg(a1::text, n), '{}'::jsonb) from
        (select a1, count(*) n from war.reflections group by a1) x),
      (select coalesce(jsonb_object_agg(a2::text, n), '{}'::jsonb) from
        (select a2, count(*) n from war.reflections group by a2) x),
      (select coalesce(jsonb_object_agg(a3::text, n), '{}'::jsonb) from
        (select a3, count(*) n from war.reflections group by a3) x)),
      'responses', (select coalesce(jsonb_agg(jsonb_build_object(
      'country', r.country, 'role', r.role, 'a1', r.a1, 'a2', r.a2, 'a3', r.a3,
      'text', r.free_text, 'at', to_char(r.created_at, 'MM-DD HH24:MI')) order by r.created_at), '[]'::jsonb)
      from war.reflections r));
  -- 응답 글 속에 명단의 실명이 섞여 있으면 교사 화면에도 「○○」로 바꾼다 (학생 이름 노출 금지)
  declare resp jsonb := '[]'::jsonb; itm jsonb; txt text; nm record;
  begin
    for itm in select * from jsonb_array_elements(res->'responses') loop
      txt := war.mask_names(coalesce(itm->>'text', ''));
      resp := resp || jsonb_set(itm, '{text}', to_jsonb(txt));
    end loop;
    res := jsonb_set(res, '{responses}', resp);
  end;
  return res;
end $$;
revoke all on function public.war_admin_reflect_list() from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_admin_reflect_list() to %I',r);
  end if; end loop; end $$;

-- 교사: AI에게 넘길 마크다운. 명단(priv.students)의 실명이 글에 섞여 있으면 「○○」로 바꾸고 바꾼 개수를 맨 위에 적는다
-- 학생 이름·번호·id·기기 id는 애초에 표에 없고(학생 id만), 글 속의 실명만 여기서 지운다
create or replace function public.war_admin_reflect_export() returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  body text; out text; rep int := 0; nm record; resp record; list text; n int; i int; cnt int;
begin
  perform priv.need_admin();
  -- 문항별 선택 수
  list := '';
  for n in 1..3 loop
    list := list || chr(10) || '- 문항 ' || n || ': ';
    for i in 1..4 loop
      select count(*) into cnt from war.reflections where
        (n = 1 and a1 = i) or (n = 2 and a2 = i) or (n = 3 and a3 = i);
      list := list || i || '번 ' || cnt || '명 · ';
    end loop;
    list := left(list, length(list) - 2);
  end loop;
  -- 응답 목록 (글 속의 실명은 「○○」로)
  list := list || chr(10) || chr(10) || '## 응답';
  for resp in select country, role, a1, a2, a3, free_text, created_at from war.reflections order by created_at loop
    body := war.mask_names(coalesce(resp.free_text, ''));
    if body is distinct from coalesce(resp.free_text, '') then rep := rep + 1; end if;
    list := list || chr(10) || '- [' || resp.country || '번 나라 · ' || resp.role || '] 답 ' || resp.a1 || '-' || resp.a2 || '-' || resp.a3
      || ' · ' || to_char(resp.created_at, 'MM-DD HH24:MI')
      || chr(10) || '  > ' || body;
  end loop;
  out := '# 성찰 응답 (지구 서버: 전쟁의 시간)' || chr(10)
    || '제출 ' || (select count(*) from war.reflections) || '건 · 글 속 실명 「○○」로 바꾼 곳 ' || rep || '곳' || chr(10)
    || '## 문항별 선택 수' || list;
  return jsonb_build_object('ok', true, 'markdown', out, 'replaced', rep);
end $$;
revoke all on function public.war_admin_reflect_export() from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_admin_reflect_export() to %I',r);
  end if; end loop; end $$;

-- 전쟁 앱 주소로 바로 들어오기: 무역 앱을 거치지 않고 나라 → 자리(닉네임) 고르기. 접속 연결은 무역 앱과 똑같이 priv.students.uid 에 해요.
-- (무역 함수 join_student / get_me 를 그대로 불러요. 이미 연결된 학생은 war_me 가 바로 통과해서 이 함수들을 안 써요.)
create or replace function public.war_entry_countries() returns jsonb
language sql stable security definer set search_path = war, priv, public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', priv.cname(c.id), 'type', c.type) order by c.id), '[]'::jsonb)
  from priv.countries c
$$;
create or replace function public.war_entry_roster(p_country int) returns jsonb
language sql stable security definer set search_path = war, priv, public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'nick', s.nickname, 'taken', s.uid is not null) order by s.no, s.id), '[]'::jsonb)
  from priv.students s where s.country_id = p_country and not war.is_excluded(s.id)
$$;
create or replace function public.war_entry_join(p_student int, p_nick text default null) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  if auth.uid() is null then perform priv.err('NO_AUTH', '접속 정보가 없어요. 새로고침해 주세요.'); end if;
  if war.is_excluded(p_student) then perform priv.err('NO_STUDENT', '자리를 찾을 수 없어요.'); end if;
  return public.join_student(p_student, p_nick);
end $$;
create or replace function public.war_entry_me() returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
begin
  return public.get_me();
end $$;
revoke all on function public.war_entry_countries() from public;
revoke all on function public.war_entry_roster(int) from public;
revoke all on function public.war_entry_join(int, text) from public;
revoke all on function public.war_entry_me() from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_entry_countries() to %I', r);
    execute format('grant execute on function public.war_entry_roster(int) to %I', r);
    execute format('grant execute on function public.war_entry_join(int, text) to %I', r);
    execute format('grant execute on function public.war_entry_me() to %I', r);
  end if; end loop; end $$;

-- 전자칠판용 교사 읽기 함수. 아무것도 바꾸지 않아요 (읽기만). 이름·모양은 docs/tasks/board-api.md
-- p_known: 칠판이 이미 가진 번호 예 {"map":5,"units":2,"cities":1}. 번호가 같으면 그 부분은 안 보내요(지도 칸은 바뀐 칸만). 없으면 전부.
-- 실명은 없어요 (닉네임만).
create or replace function public.war_admin_board(p_known jsonb default null) returns jsonb
language plpgsql stable security definer set search_path = war, priv, public as $$
declare
  known jsonb := coalesce(p_known, '{}'::jsonb);
  wcfg jsonb := war.cfg();
  vers jsonb;
  v_map bigint; v_units bigint; v_cities bigint; v_dip bigint; v_markets bigint;
  k bigint;
  out jsonb;
begin
  perform priv.need_admin();
  vers := coalesce((select jsonb_object_agg(area, ver) from war.versions where country = 0), '{}'::jsonb);
  v_map := coalesce((vers->>'map')::bigint, 0); v_units := coalesce((vers->>'units')::bigint, 0);
  v_cities := coalesce((vers->>'cities')::bigint, 0); v_dip := coalesce((vers->>'diplomacy')::bigint, 0);
  v_markets := coalesce((vers->>'markets')::bigint, 0);
  out := jsonb_build_object('versions', vers || jsonb_build_object('map', v_map, 'units', v_units, 'cities', v_cities, 'diplomacy', v_dip, 'markets', v_markets));
  out := out || jsonb_build_object(
    'game', (select jsonb_build_object('turn', turn, 'turn_seconds', turn_seconds, 'turn_end', turn_end,
      'paused', paused, 'combat_on', combat_on, 'started', war.game_started()) from war.game where id = 1),
    -- 나라 요약: 코인·땅·도시·병력(병과별)·역할 채움 (한 번에 작아서 늘 보내요)
    'countries', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', c.id, 'name', coalesce(c.name, priv.cname(c.id)), 'type', c.type, 'coin', c.coin, 'flag_url', c.flag_url,
        -- 완료 미션 수 (나라 학생들 합계, 2026-12-02 전자칠판 요청)
        'missions', (select count(*) from war.mission_done m join priv.students s on s.id = m.student where s.country_id = c.id),
        'tiles', (select count(*) from war.tiles t where t.owner = c.id),
        'cities', (select count(*) from war.cities x where x.country = c.id),
        'capital_hp', (select x.hp from war.cities x where x.country = c.id and x.kind = 'capital' limit 1),
        'capital_max_hp', (select x.max_hp from war.cities x where x.country = c.id and x.kind = 'capital' limit 1),
        'capital_besieged', coalesce((select x.besieged from war.cities x where x.country = c.id and x.kind = 'capital' limit 1), false),
        'units', (select coalesce(jsonb_object_agg(br, n), '{}'::jsonb) from (
            select coalesce(wcfg->'UNITS'->u.kind->>'branch', wcfg->'BRANCH'->>u.kind, 'civil') br, count(*) n
            from war.units u where u.country = c.id group by 1) b),
        'group_size', war.group_size(c.id),
        'roles', (select coalesce(jsonb_agg(jsonb_build_object('role', r.role, 'nick', coalesce(s.nickname, '학생'), 'absent', r.absent) order by r.slot, r.role), '[]'::jsonb)
            from war.roles r join priv.students s on s.id = r.student where r.country = c.id)
      ) order by c.id), '[]'::jsonb) from war.countries c),
    -- 최근 큰 사건 (무역 성사·도시 점령·수도 포위): 나라 이름만, 학생 이름·닉네임 없음. 최신 12개
    'events', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'kind', e.kind, 'turn', e.turn,
        'text', coalesce((select coalesce(x.name, priv.cname(x.id)) from war.countries x where x.id = e.country), e.country || '번 나라') || ' · ' || e.text)
        order by e.id desc), '[]'::jsonb)
      from (select * from war.activity_log a
        where (a.kind = 'trade' and a.text like '무역 수락%') or (a.kind = 'attack' and (a.text like '%점령!%' or a.text like '%수도 포위%'))
        order by a.id desc limit 12) e));
  k := (known->>'diplomacy')::bigint;
  if k is null or k is distinct from v_dip then
    out := out || jsonb_build_object('diplomacy', (select coalesce(jsonb_agg(jsonb_build_object(
      'a', d.a, 'b', d.b, 'status', d.status, 'no_war_until', d.no_war_until) order by d.a, d.b), '[]'::jsonb) from war.diplomacy d));
  end if;
  k := (known->>'units')::bigint;
  if k is null or k is distinct from v_units then
    out := out || jsonb_build_object('units', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', u.id, 'country', u.country, 'kind', u.kind, 'tile', u.tile_id, 'hp', u.hp, 'commander', u.commander) order by u.id), '[]'::jsonb) from war.units u));
  end if;
  k := (known->>'cities')::bigint;
  if k is null or k is distinct from v_cities then
    out := out || jsonb_build_object('cities', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', x.id, 'tile', x.tile_id, 'kind', x.kind, 'country', x.country, 'name', x.name, 'hp', x.hp, 'max_hp', x.max_hp,
      'besieged', x.besieged, 'buildings', x.buildings) order by x.id), '[]'::jsonb) from war.cities x));
  end if;
  k := (known->>'map')::bigint;
  if k is null or k is distinct from v_map then   -- (예전에는 k=0 도 전체를 다시 보냈어요: 지도가 한 번도 안 바뀐 동안 10초마다 1120칸이 계속 갔어요)
    out := out || jsonb_build_object('map', (select coalesce(jsonb_agg(
      jsonb_build_array(t.id, t.terrain, t.res, t.owner, t.imp, t.imp_ruined) order by t.id), '[]'::jsonb)
      from war.tiles t where k is null or k = 0 or t.ver > k));
  end if;
  k := (known->>'markets')::bigint;
  if k is null or k is distinct from v_markets then
    out := out || jsonb_build_object('markets', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id, 'tile', m.tile_id, 'art', m.art, 'name', m.name) order by m.id), '[]'::jsonb) from war.markets m));
  end if;
  return out;
end $$;
revoke all on function public.war_admin_board(jsonb) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_admin_board(jsonb) to %I', r);
  end if; end loop; end $$;

-- ---------------------------------------------------------------------
-- 2026-12-02: 활동 기록 · 교사 지원 (관제실 「지원·기록」 탭)
-- ---------------------------------------------------------------------
-- 이름표 도우미 (기록 글에 영어 키 대신 한글 이름)
create or replace function war.iname(k text) returns text language sql stable as $$
  select case when k = 'coin' then '코인' else coalesce(priv.cfg()->'ITEMS'->k->>'name', war.cfg()->'ITEMS'->k->>'name', k) end
$$;
create or replace function war.uname(k text) returns text language sql stable as $$
  select coalesce(war.cfg()->'UNITS'->k->>'name', priv.cfg()->'UNITS'->k->>'name', k)
$$;
create or replace function war.rname(k text) returns text language sql stable as $$
  select coalesce((select r->>'name' from jsonb_array_elements(war.cfg()->'ROLES') r where r->>'key' = k), k)
$$;
create or replace function war.items_text(p jsonb) returns text language sql stable as $$
  select coalesce((select string_agg(war.iname(key) || ' ' || value, ', ' order by key)
    from jsonb_each_text(case when jsonb_typeof(p) = 'object' then p else '{}'::jsonb end)), '없음')
$$;
revoke all on function war.iname(text), war.uname(text), war.rname(text), war.items_text(jsonb) from public;

-- 기록 한 줄 남기기. 기록이 실패해도 학생 행동은 성공해야 하므로 오류는 삼켜요.
create or replace function war.log_act(p_country int, p_kind text, p_text text,
  p_items jsonb default '{}'::jsonb, p_who text default null) returns void
language plpgsql as $$
begin
  begin
    insert into war.activity_log(country, turn, kind, who, text, items)
    values (p_country, coalesce((select turn from war.game where id = 1), 0), p_kind,
      coalesce(p_who, (select coalesce(nickname, '학생') from priv.students where uid = auth.uid()), '교사'),
      coalesce(p_text, ''), coalesce(p_items, '{}'::jsonb));
  exception when others then
    raise warning 'activity_log 실패: %', sqlerrm;
  end;
end $$;
revoke all on function war.log_act(int, text, text, jsonb, text) from public;

-- 예산 승인·거절·분배·회수·반납은 이미 war.budget_log 에 남아요 → 같은 줄을 활동 기록에도
create or replace function war.budget_log_to_activity() returns trigger
language plpgsql as $$
begin
  perform war.log_act(new.country, 'budget',
    case new.kind when 'distribute' then '예산 나눠 주기' when 'approve' then '예산 요청 승인' when 'adjust' then '예산 요청 조정 승인'
      when 'reject' then '예산 요청 거절' when 'recall' then '예산 회수' when 'return' then '예산 반납' else '예산 ' || new.kind end
    || ' (' || coalesce(war.rname(new.from_role), '-') || ' → ' || coalesce(war.rname(new.to_role), '-') || '): ' || war.items_text(new.items),
    new.items);
  return new;
end $$;
revoke all on function war.budget_log_to_activity() from public;
create or replace trigger war_budget_log_activity after insert on war.budget_log
  for each row execute function war.budget_log_to_activity();

-- 교사 지원: 나라 금고에 코인·자원을 주거나 빼고, 병력을 주거나 빼요 (p_qty 양수 = 주기, 음수 = 빼기)
create or replace function public.war_admin_support(p_country int, p_item text, p_qty int) returns jsonb
language plpgsql security definer set search_path = war, priv, public as $$
declare
  cfg jsonb := priv.cfg(); wcfg jsonb := war.cfg(); def jsonb;
  is_unit boolean; have int; n int; done int := 0; i int;
  br text; civil boolean; sea boolean; cap int; dest int; new_id int; uid_ int;
begin
  perform priv.need_admin();
  if not exists (select 1 from war.countries where id = p_country) then perform priv.err('BAD_COUNTRY', '없는 나라예요'); end if;
  if p_qty is null or p_qty = 0 then perform priv.err('BAD_QTY', '수량을 골라 주세요'); end if;
  is_unit := coalesce(wcfg->'UNITS' ? p_item, false);
  if not is_unit and p_item is distinct from 'coin' and not coalesce(cfg->'ITEMS' ? p_item, false) then
    perform priv.err('BAD_ITEM', '알 수 없는 항목이에요'); end if;
  if abs(p_qty) > (case when is_unit then 10 else 10000 end) then perform priv.err('BAD_QTY', '한 번에 너무 많아요'); end if;
  perform 1 from war.game where id = 1 for share;
  perform 1 from war.countries where id = p_country for update;
  n := abs(p_qty);
  if not is_unit then
    if p_qty > 0 then
      perform war.treasury_put(p_country, p_item, n); done := n;
    else
      have := case when p_item = 'coin' then (select coin from war.countries where id = p_country)
        else coalesce((select qty from war.inventory where country = p_country and item = p_item), 0) end;
      done := least(n, greatest(have, 0));
      if done = 0 then perform priv.err('NOT_ENOUGH', '금고에 ' || war.iname(p_item) || '이(가) 없어요'); end if;
      perform war.treasury_take(p_country, p_item, done);
    end if;
    perform war.bump('country', p_country);
    perform war.log_act(p_country, 'support', '교사 지원: ' || war.iname(p_item) || ' ' || case when p_qty > 0 then '+' else '−' end || done,
      jsonb_build_object(p_item, sign(p_qty)::int * done), '교사');
    return jsonb_build_object('ok', true, 'item', p_item, 'qty', sign(p_qty)::int * done,
      'have', case when p_item = 'coin' then (select coin from war.countries where id = p_country)
        else coalesce((select qty from war.inventory where country = p_country and item = p_item), 0) end);
  end if;
  -- 병력
  def := wcfg->'UNITS'->p_item;
  br := coalesce(def->>'branch', wcfg->'BRANCH'->>p_item, 'civil');
  civil := p_item in ('worker', 'scout');
  sea := coalesce((def->>'sea')::boolean, false);
  if p_qty < 0 then
    for uid_ in select id from war.units where country = p_country and kind = p_item order by id desc limit n loop
      delete from war.units where id = uid_; done := done + 1;
    end loop;
    if done = 0 then perform priv.err('NOT_ENOUGH', '그 나라에 ' || war.uname(p_item) || '이(가) 없어요'); end if;
  else
    select tile_id into cap from war.cities where country = p_country order by (kind = 'capital') desc, id limit 1;
    if cap is null then perform priv.err('NO_CITY', '도시가 없는 나라라 병력을 놓을 곳이 없어요'); end if;
    perform pg_advisory_xact_lock(707, 7);
    for i in 1 .. n loop
      select t.id into dest from war.tiles t
      where (case when sea then t.terrain in ('ocean', 'coast') else t.terrain not in ('ocean', 'coast', 'mountain') end)
        and not exists (select 1 from war.markets m where m.tile_id = t.id)
        and not exists (select 1 from war.cities c where c.tile_id = t.id and c.country is distinct from p_country)
        and not exists (select 1 from war.units x where x.tile_id = t.id and (x.kind in ('worker', 'scout')) = civil)
        and not exists (select 1 from war.units x where x.tile_id = t.id and x.country <> p_country)
      order by priv.tdist(cap, t.id), t.id limit 1;
      exit when dest is null;
      select coalesce(max(id), 0) + 1 into new_id from war.units;
      insert into war.units(id, country, kind, tile_id, hp, moves_left, commander)
        values (new_id, p_country, p_item, dest, 100, war.moves_left_full(p_item, cfg, wcfg),
          case when br in ('army', 'navy', 'air') then br else 'engineer' end);
      done := done + 1;
    end loop;
    if done = 0 then perform priv.err('NO_SPACE', '수도 근처에 병력을 놓을 빈 칸이 없어요'); end if;
  end if;
  perform war.bump('units'); perform war.bump('country', p_country);
  perform war.log_act(p_country, 'support', '교사 지원: ' || war.uname(p_item) || ' ' || case when p_qty > 0 then '+' else '−' end || done || '부대',
    jsonb_build_object(p_item, sign(p_qty)::int * done), '교사');
  return jsonb_build_object('ok', true, 'item', p_item, 'qty', sign(p_qty)::int * done,
    'have', (select count(*) from war.units where country = p_country and kind = p_item));
end $$;
revoke all on function public.war_admin_support(int, text, int) from public;

-- 나라별 금고·재고 표: 국고 코인·창고, 역할 지갑, 병력 종류별 수
create or replace function public.war_admin_ledger() returns jsonb
language plpgsql stable security definer set search_path = war, priv, public as $$
begin
  perform priv.need_admin();
  return jsonb_build_object('countries', (select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id, 'name', coalesce(c.name, priv.cname(c.id)), 'type', c.type, 'coin', c.coin,
    'inventory', (select coalesce(jsonb_object_agg(i.item, i.qty order by i.item), '{}'::jsonb) from war.inventory i where i.country = c.id and i.qty <> 0),
    'wallets', (select coalesce(jsonb_object_agg(w.role, w.items), '{}'::jsonb) from (
        select role, jsonb_object_agg(item, qty order by item) items from war.wallets where country = c.id and qty <> 0 group by role) w),
    'units', (select coalesce(jsonb_object_agg(u.kind, u.n), '{}'::jsonb) from (
        select kind, count(*) n from war.units where country = c.id group by kind) u)
  ) order by c.id), '[]'::jsonb) from war.countries c));
end $$;
revoke all on function public.war_admin_ledger() from public;

-- 활동 기록 목록 (최신순, 나라별·종류별 거르기)
create or replace function public.war_admin_log(p_country int default null, p_kind text default null, p_limit int default 300) returns jsonb
language plpgsql stable security definer set search_path = war, priv, public as $$
begin
  perform priv.need_admin();
  return jsonb_build_object('log', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', l.id, 'country', l.country, 'turn', l.turn, 'kind', l.kind, 'who', l.who, 'text', l.text,
      'at', to_char(l.created_at at time zone 'Asia/Seoul', 'HH24:MI:SS')) order by l.id desc), '[]'::jsonb)
    from (select * from war.activity_log a
      where (p_country is null or a.country = p_country) and (p_kind is null or a.kind = p_kind)
      order by a.id desc limit least(greatest(coalesce(p_limit, 300), 1), 1000)) l));
end $$;
revoke all on function public.war_admin_log(int, text, int) from public;
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('grant execute on function public.war_admin_support(int, text, int) to %I', r);
    execute format('grant execute on function public.war_admin_ledger() to %I', r);
    execute format('grant execute on function public.war_admin_log(int, text, int) to %I', r);
  end if; end loop; end $$;

-- war 표는 학생(anon·authenticated)이 직접 읽거나 쓰지 못해요. 모든 게임 함수가 security definer 라서 함수만 통해 접근해요.
-- (예전에는 여기서 role_wallets·budget_requests·budget_log 에 grant 를 줬는데, 그게 남아 점검에 걸렸어요. 이제는 반대로 모두 회수해요.)
-- 파일 맨 끝에 있어야 해요: 뒤에 어떤 grant 가 와도 마지막에 전부 회수해요. 여러 번 실행해도 안전해요.
do $$ declare r text; begin foreach r in array array['anon','authenticated'] loop
  if exists(select 1 from pg_roles where rolname=r) then
    execute format('revoke all on all tables in schema war from %I', r);
    execute format('revoke all on all sequences in schema war from %I', r);
    execute format('revoke all on schema war from %I', r);
  end if; end loop; end $$;
