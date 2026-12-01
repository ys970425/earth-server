// 「확인 후 정리」 SQL (본 서버 전용, 2026-12-02)
// 교사가 수요일 저녁 반영 뒤 집에서 크롬 일반 창·시크릿 창으로 실제 자리를 골라 확인 → 그 자리들의 기기 연결·닉네임·전쟁 역할을 확인 전으로 되돌려요.
//   40-check-before.sql  : 확인 「전에」 한 번. 고를 자리(학생 번호)의 닉네임·기기 연결 상태를 priv.check_snapshot 에 적어 둬요.
//   41-check-cleanup.sql : 확인 「뒤에」 한 번. 적어 둔 대로 되돌리고 그 자리의 전쟁 역할·미션 기록·연결 요청을 지워요.
// 두 파일 모두 맨 위 한 줄의 따옴표 안에 학생 번호만 바꿔 써요 (예 '3,17'). 같은 번호를 두 파일에 똑같이.
// 안전장치: 본 서버 표시(priv.production_marker)가 없거나 시험장 표시(priv.staging_marker)가 있으면 무조건 멈춰요.
// 실행: node tools/war/build-check-cleanup-sql.mjs → dist/war-install/production/40·41
import { writeFileSync, mkdirSync } from 'node:fs';

const OUT = new URL('../../dist/war-install/production/', import.meta.url);
mkdirSync(OUT, { recursive: true });
const D = '$' + '$';
const ids = `select set_config('earth.check_students', '', false);   -- ← 따옴표 안에 확인에 쓸 학생 번호 (예 '3,17'). 40·41 에 같은 번호!\n`;
const head = (title, when) => `-- ★ 본 서버(nation-server) 전용 · ${title} ★ ${when}
-- 맨 위 줄 따옴표 안의 학생 번호만 바꿔 쓰세요. 본 서버 표시가 없는 프로젝트(시험장 등)에서는 아무것도 안 하고 멈춰요.
-- 전부 한 덩어리라서 중간에 멈추면 아무것도 바뀌지 않아요. WHERE 없는 DELETE/UPDATE 없음.
`;
const guardAndParse = `  -- 안전장치: 본 서버에서만
  if to_regclass('priv.production_marker') is null then
    raise exception '본 서버 표시(priv.production_marker)가 없는 프로젝트예요. 이 SQL 은 본 서버 전용이라 아무것도 바꾸지 않았어요.';
  end if;
  if to_regclass('priv.staging_marker') is not null then
    raise exception '시험장 표시(priv.staging_marker)가 있어요. 본 서버가 맞는지 확인해 주세요. 아무것도 바꾸지 않았어요.';
  end if;
  -- 학생 번호 읽기
  raw := coalesce(current_setting('earth.check_students', true), '');
  if raw !~ '^[0-9 ,]*$' then raise exception '학생 번호는 숫자와 쉼표만 써요 (예 ''3,17''). 지금: %', raw; end if;
  select array_agg(distinct x::int order by x::int) into ids
    from unnest(string_to_array(replace(raw, ' ', ''), ',')) x where x <> '';
  if ids is null then raise exception '맨 위 줄 따옴표 안에 학생 번호를 써 주세요 (예 ''3,17''). 아무것도 바꾸지 않았어요.'; end if;
  if array_length(ids, 1) > 6 then raise exception '한 번에 6명까지만 돼요. 아무것도 바꾸지 않았어요.'; end if;
  select string_agg(i::text, ',') into bad from unnest(ids) i where not exists (select 1 from priv.students s where s.id = i);
  if bad is not null then raise exception '없는 학생 번호: %. 아무것도 바꾸지 않았어요.', bad; end if;
`;

const before = head('확인 전 기록 (40)', '확인하러 자리를 고르기 「전에」 한 번 실행하세요.') + ids + `do ${D}
declare raw text; ids int[]; bad text;
begin
${guardAndParse}
  execute 'create table if not exists priv.check_snapshot (
    student int primary key, nickname text, uid uuid, bound_at timestamptz, last_seen timestamptz,
    taken_at timestamptz not null default now())';
  execute 'revoke all on priv.check_snapshot from public';
  -- 이미 기기가 연결된 자리(진짜 학생이 들어온 자리)나 전쟁 역할을 고른 자리는 쓰지 않아요 (이미 적어 둔 자리는 통과: 확인 중에 다시 실행해도 돼요)
  execute $q$select string_agg(s.id::text, ',') from priv.students s
     where s.id = any($1) and not exists (select 1 from priv.check_snapshot c where c.student = s.id)
       and (s.uid is not null or exists (select 1 from war.roles r where r.student = s.id))$q$ into bad using ids;
  if bad is not null then raise exception '이미 기기 연결이나 전쟁 역할이 있는 자리예요: %. 다른 학생 번호를 골라 주세요. 아무것도 바꾸지 않았어요.', bad; end if;
  -- 이미 적어 둔 자리는 덮어쓰지 않아요 (확인 뒤에 40을 또 실행해도 원래 값이 지켜져요)
  execute $q$insert into priv.check_snapshot(student, nickname, uid, bound_at, last_seen)
    select id, nickname, uid, bound_at, last_seen from priv.students where id = any($1)
    on conflict (student) do nothing$q$ using ids;
end ${D};
select c.student as 학생번호, s.country_id as 나라, c.nickname as 적어둔_닉네임, c.uid is null as 기기연결_없음, c.taken_at as 적은_시각
  from priv.check_snapshot c join priv.students s on s.id = c.student order by c.student;
`;

const cleanup = head('확인 후 정리 (41)', '확인을 다 마친 「뒤에」 한 번 실행하세요. 40 과 같은 번호를 쓰세요.') + ids + `do ${D}
declare raw text; ids int[]; bad text; c int;
begin
${guardAndParse}
  if to_regclass('priv.check_snapshot') is null then
    raise exception '확인 전 기록이 없어요. 40-check-before.sql 을 먼저 실행했어야 해요. 아무것도 바꾸지 않았어요.';
  end if;
  execute $q$select string_agg(i::text, ',') from unnest($1) i where not exists (select 1 from priv.check_snapshot c where c.student = i)$q$ into bad using ids;
  if bad is not null then raise exception '40 에 적어 두지 않은 번호예요: %. (이미 정리했거나 40 과 번호가 달라요) 아무것도 바꾸지 않았어요.', bad; end if;
  -- 전쟁 역할 · 미션 기록 · 기기 연결 요청 지우기
  delete from war.roles where student = any(ids);
  delete from war.mission_done where student = any(ids);
  delete from priv.pairing_requests where student_id = any(ids);
  -- 기기 연결·닉네임을 확인 전으로
  execute $q$update priv.students s set uid = c.uid, nickname = c.nickname, bound_at = c.bound_at, last_seen = c.last_seen
    from priv.check_snapshot c where c.student = s.id and s.id = any($1)$q$ using ids;
  execute 'delete from priv.check_snapshot where student = any($1)' using ids;
  execute 'select count(*) from priv.check_snapshot' into c;
  if c = 0 then execute 'drop table priv.check_snapshot'; end if;
  -- 화면 새로고침 신호
  for c in select distinct country_id from priv.students where id = any(ids) loop
    perform war.bump('country', c);
    perform priv.bump(c);
  end loop;
end ${D};
select s.id as 학생번호, s.country_id as 나라, s.nickname as 닉네임, s.uid is null as 기기연결_없음,
  (select count(*) from war.roles r where r.student = s.id) as 전쟁역할_수
  from priv.students s where s.id = any(string_to_array(nullif(replace(current_setting('earth.check_students', true), ' ', ''), ''), ',')::int[]) order by s.id;
`;

writeFileSync(new URL('40-check-before.sql', OUT), before);
writeFileSync(new URL('41-check-cleanup.sql', OUT), cleanup);
console.log('dist/war-install/production/40-check-before.sql · 41-check-cleanup.sql 저장');
