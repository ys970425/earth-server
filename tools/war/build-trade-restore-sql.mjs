// 무역 백업(관제실 「백업 받기」 JSON) → 본 서버 무역 데이터 복구 SQL
// 실행: node tools/war/build-trade-restore-sql.mjs "C:\...\지구서버-무역-백업-….json"
//   → dist/war-install/recovery/trade-restore.sql  (실명이 들어 있어요. dist/ 는 깃에 안 올라가요)
// 하는 일 (한 덩어리 do 블록이라 중간에 멈추면 아무것도 안 바뀌어요):
//   지도 확인(도시 칸 번호가 같아야 함) → 학생·진행 기록 지우기(가짜 학생 포함, WHERE true) → 백업 그대로 다시 넣기
//   → 나라·도시·게임 상태 덮어쓰기 → 땅 주인·개발 되돌리기 → 번호표(시퀀스) 맞추기 → 화면 새로고침 신호
// 복구 안 되는 것: 학생 기기 연결(백업에 없음 → 학생이 다시 자리를 골라 들어와요), 알림 목록, 전쟁 데이터(가져오기로 다시 만들어요)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const LISTS = ['students', 'units', 'inventory', 'factories', 'advanced', 'offers', 'trades', 'events', 'treaties', 'snapshots', 'reflections'];
const UPSERT = ['countries', 'cities'];

export function buildRestoreSql(backup, label = '') {
  for (const k of ['game', 'countries', 'students', 'cities', 'tiles']) if (!backup[k]) throw new Error(`백업에 ${k} 가 없어요. 관제실 「백업 받기」 파일이 맞는지 확인하세요.`);
  const data = {};
  for (const k of ['game', 'tiles', ...LISTS, ...UPSERT]) data[k] = backup[k] ?? (k === 'game' ? {} : []);
  const json = JSON.stringify(data);
  let tag = 'bk'; while (json.includes('$' + tag + '$')) tag += 'x';
  const Q = `$${tag}$`, D = '$' + '$';
  return `-- ★ 본 서버 무역 데이터 복구 ★ 백업: ${label} (백업 시각 ${backup.exported_at || '?'})
-- 학생 ${data.students.length}명 · 무역 ${backup.game.phase}단계 ${backup.game.turn}턴 으로 되돌려요. 실명이 들어 있으니 이 파일은 공유하지 마세요.
-- 전부 한 덩어리라서 오류가 나면 아무것도 바뀌지 않아요. WHERE 없는 DELETE/UPDATE 없음.
do ${D}
declare
  d jsonb := ${Q}${json}${Q}::jsonb;
  t text; cols text; sets text; bad text; seq text;
begin
  -- 0) 지도 확인: 백업의 도시가 지금 지도와 같은 칸에 있어야 해요
  select string_agg(x->>'id', ',') into bad from jsonb_array_elements(d->'cities') x
   where not exists (select 1 from priv.cities c where c.id = x->>'id' and c.tile_id = (x->>'tile_id')::int);
  if bad is not null then raise exception '지도 버전이 달라요 (도시 %). 아무것도 바꾸지 않았어요.', bad; end if;
  select string_agg(x->>0, ',') into bad from jsonb_array_elements(d->'tiles') x
   where not exists (select 1 from priv.tiles t2 where t2.id = (x->>0)::int);
  if bad is not null then raise exception '지도 버전이 달라요 (칸 %). 아무것도 바꾸지 않았어요.', bad; end if;

  -- 1) 지우기 (가짜 시험학생 포함). 학생을 가리키는 표부터
  delete from priv.pairing_requests where true;
  delete from priv.reflections where true;
  delete from priv.students where true;
  delete from priv.units where true;
  delete from priv.inventory where true;
  delete from priv.factories where true;
  delete from priv.advanced where true;
  delete from priv.offers where true;
  delete from priv.trades where true;
  delete from priv.events where true;
  delete from priv.treaties where true;
  delete from priv.snapshots where true;

  -- 2) 백업 그대로 넣기 (백업에 있는 칸만. 나중에 생긴 칸은 기본값)
  foreach t in array array[${LISTS.map(x => `'${x}'`).join(', ')}] loop
    continue when jsonb_array_length(coalesce(d->t, '[]'::jsonb)) = 0;
    select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into cols from pg_attribute a
     where a.attrelid = ('priv.' || t)::regclass and a.attnum > 0 and not a.attisdropped and (d->t->0) ? a.attname;
    execute format('insert into priv.%I (%s) select %s from jsonb_populate_recordset(null::priv.%I, $1)', t, cols, cols, t) using d->t;
  end loop;

  -- 3) 나라·도시: 같은 번호는 백업 값으로 덮어써요
  foreach t in array array[${UPSERT.map(x => `'${x}'`).join(', ')}] loop
    continue when jsonb_array_length(coalesce(d->t, '[]'::jsonb)) = 0;
    select string_agg(quote_ident(a.attname), ', ' order by a.attnum),
           string_agg(format('%I = excluded.%I', a.attname, a.attname), ', ' order by a.attnum) filter (where a.attname <> 'id')
      into cols, sets from pg_attribute a
     where a.attrelid = ('priv.' || t)::regclass and a.attnum > 0 and not a.attisdropped and (d->t->0) ? a.attname;
    execute format('insert into priv.%I (%s) select %s from jsonb_populate_recordset(null::priv.%I, $1) on conflict (id) do update set %s', t, cols, cols, t, sets) using d->t;
  end loop;

  -- 4) 게임 상태 (번호 ver 는 그대로 두고 아래에서 올려요)
  select string_agg(format('%I = r.%I', a.attname, a.attname), ', ' order by a.attnum) into sets from pg_attribute a
   where a.attrelid = 'public.game'::regclass and a.attnum > 0 and not a.attisdropped and (d->'game') ? a.attname and a.attname not in ('id', 'ver');
  execute format('update public.game g set %s from jsonb_populate_record(null::public.game, $1) r where g.id = 1', sets) using d->'game';

  -- 5) 땅 주인·개발
  update priv.tiles set owner = null, imp = null where owner is not null or imp is not null;
  update priv.tiles t set owner = (x->>1)::int, imp = x->>2 from jsonb_array_elements(d->'tiles') x where t.id = (x->>0)::int;

  -- 6) 번호표(시퀀스)를 백업의 가장 큰 번호 뒤로
  foreach t in array array['students', 'units', 'offers', 'trades', 'events'] loop
    seq := pg_get_serial_sequence('priv.' || t, 'id');
    if seq is not null then execute format('select setval(%L, greatest(coalesce((select max(id) from priv.%I), 0), 1))', seq, t); end if;
  end loop;

  perform priv.bump_game(); perform priv.bump_all();
end ${D};
`;
}

export const COUNT_SQL = `select (select count(*) from priv.students) as 학생수,
  (select count(*) from priv.students where name like '시험학생%') as 가짜_시험학생,
  (select phase from public.game where id = 1) as 무역_단계, (select turn from public.game where id = 1) as 무역_턴,
  (select count(*) from priv.units) as 무역_병력;`;

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const file = process.argv[2];
  if (!file) { console.error('백업 파일 경로를 붙여 주세요: node tools/war/build-trade-restore-sql.mjs "C:\\...\\백업.json"'); process.exit(1); }
  const backup = JSON.parse(readFileSync(file, 'utf8'));
  const sql = buildRestoreSql(backup, String(file).split(/[\\/]/).pop());
  const out = new URL('../../dist/war-install/recovery/', import.meta.url);
  mkdirSync(out, { recursive: true });
  writeFileSync(new URL('trade-restore.sql', out), sql);
  writeFileSync(new URL('count-students.sql', out), COUNT_SQL + '\n');
  console.log(`dist/war-install/recovery/trade-restore.sql 저장 (${(sql.length / 1024).toFixed(0)}KB · 학생 ${backup.students.length}명 · ${backup.game.phase}단계 ${backup.game.turn}턴) + count-students.sql`);
}
