// 사고 복구 증명: 시험장 SQL(05·15·20)이 본 서버에서 돌아 버린 상황 → 본 서버 표시(production) → 무역 백업 복구 SQL.
// 1) 복구 SQL 이 백업과 똑같이 되돌리고 가짜 학생을 없애는지  2) 본 서버 표시가 있으면 staging 05·10·15·20 과 부하 시험 도구가 무조건 멈추는지
// 실행: npm run test:war:recovery
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createDb, seedTradeState } from './helpers.mjs';
import { buildRestoreSql, COUNT_SQL } from '../../tools/war/build-trade-restore-sql.mjs';
import { findUnsafeDml } from '../../tools/war/find-unsafe-dml.mjs';

execFileSync(process.execPath, ['tools/war/build-staging-sql.mjs'], { stdio: 'ignore' });
const F = p => readFileSync(new URL('../../dist/war-install/' + p, import.meta.url), 'utf8');
const BLANK = "set_config('earth.project_ref', '', false)";
const R = (p, ref = 'stagingtestref') => F(p).split(BLANK).join(`set_config('earth.project_ref', '${ref}', false)`);
const PROD = F('production/00-mark-production.sql');

const ctx = await createDb();
const { db, rpc, ok, fail } = ctx;
const seed = await seedTradeState(ctx);
for (const f of ['schema.sql', 'config.sql', 'functions.sql']) await db.exec(readFileSync(new URL('../../supabase/war/' + f, import.meta.url), 'utf8'));
await rpc(seed.ADMIN, 'war_admin_import', '초기화');
await rpc(seed.students[0].uid, 'war_choose_role', 'chief');
await db.query(`update priv.students set nickname = '별' || id where true`);
const real = (await db.query(`select count(*)::int n from priv.students`)).rows[0].n;

// 관제실 「백업 받기」와 같은 파일
const backup = await rpc(seed.ADMIN, 'admin_export');
ok(backup.students.length === real && !('uid' in backup.students[0]), `백업: 학생 ${real}명 (기기 연결 uid 는 원래 백업에 없어요)`);

const TABLES = ['students', 'countries', 'cities', 'units', 'inventory', 'factories', 'advanced', 'offers', 'trades', 'events', 'treaties', 'snapshots', 'reflections'];
const tradeFp = async () => {
  const out = {};
  for (const t of TABLES) out[t] = (await db.query(`select md5(coalesce(string_agg((to_jsonb(x) - 'uid')::text, '|' order by (to_jsonb(x) - 'uid')::text), '')) h from priv.${t} x`)).rows[0].h;
  out.tiles = (await db.query(`select md5(string_agg(id || ':' || coalesce(owner::text, '-') || ':' || coalesce(imp, '-'), ',' order by id)) h from priv.tiles`)).rows[0].h;
  out.game = (await db.query(`select md5((to_jsonb(g) - 'ver' - 'updated_at')::text) h from public.game g`)).rows[0].h;
  return out;
};
const before = await tradeFp();
const count = async () => (await db.query(COUNT_SQL)).rows[0];
const c0 = await count();

// ---- 사고 재현: 시험장 SQL 이 본 서버에서 실행됨 (그때는 본 서버 표시가 없었어요)
ok(await fail(db.exec(R('staging/05-mark-staging.sql')), '전쟁 역할'), '지금의 05 는 진짜 학생이 역할을 고른 본 서버에서 멈춰요');
// 그때의 05 에는 이 검사가 없었으니 역할을 비운 상태로 재현해요
await db.query('delete from war.roles where true');
await db.exec(R('staging/05-mark-staging.sql'));
await db.exec(R('staging/15-staging-reset.sql'));
await db.exec(R('staging/20-staging-seed.sql'));
const c1 = await count();
ok(c1.학생수 === 25 && c1.가짜_시험학생 === 25 && (await db.query(`select count(*)::int n from war.roles`)).rows[0].n === 0, '사고 재현: 가짜 학생 25명 · 전쟁 역할 0 (' + JSON.stringify(c1) + ')');

// ---- 1) 본 서버 표시 (시험장 표시도 지워요)
await db.exec(PROD);
await db.exec(PROD);   // 두 번 실행해도 안전
const pm = (await db.query(`select (select count(*)::int from priv.production_marker) n, to_regclass('priv.staging_marker') is null as gone`)).rows[0];
ok(pm.n === 1 && pm.gone, '본 서버 표시 1줄 · 시험장 표시(priv.staging_marker) 지워짐');
ok(await rpc(randomUUID(), 'war_is_production') === true, 'war_is_production() = 참 (부하 시험 도구가 물어봐요)');

// ---- 2) 무역 백업 복구
const sql = buildRestoreSql(backup, 'test.json');
ok(findUnsafeDml(sql, 'restore').length === 0 && findUnsafeDml(PROD, 'prod').length === 0, '복구·본 서버 표시 SQL 에 WHERE 없는 DELETE/UPDATE 없음');
// 지도가 다른 백업이면 아무것도 안 바꾸고 멈춤
const fpBad = await tradeFp();
const wrong = JSON.parse(JSON.stringify(backup)); wrong.cities[0].tile_id = wrong.cities[0].tile_id + 1;
ok(await fail(db.exec(buildRestoreSql(wrong)), '지도 버전이 달라요') && JSON.stringify(await tradeFp()) === JSON.stringify(fpBad), '지도가 다른 백업이면 멈추고 그대로');
await db.exec(sql);
const after = await tradeFp();
const diff = Object.keys(before).filter(k => before[k] !== after[k]);
ok(diff.length === 0, '복구 후 무역 표 13개·땅·게임 상태가 백업과 똑같아요' + (diff.length ? ' (다름: ' + diff.join(',') + ')' : ''));
const c2 = await count();
ok(c2.학생수 === c0.학생수 && c2.가짜_시험학생 === 0 && c2.무역_단계 === c0.무역_단계 && c2.무역_턴 === c0.무역_턴, '학생 수 · 가짜 0 · 단계·턴 원래대로 (' + JSON.stringify(c2) + ')');
await db.exec(sql);   // 두 번 실행해도 같아요
ok(JSON.stringify(await tradeFp()) === JSON.stringify(before), '복구를 두 번 해도 같아요');
// 새 학생·병력 번호가 겹치지 않아요 (번호표 맞춤)
await db.query(`insert into priv.students(country_id, name) values (1, '번호확인')`);
await db.query(`delete from priv.students where name = '번호확인'`);
ok(true, '복구 뒤 새 학생 번호가 겹치지 않아요');

// 학생이 전쟁 앱으로 다시 들어와서(기기 연결은 백업에 없어요) 전쟁 가져오기
const ADMIN2 = randomUUID();
await db.query(`select priv.set_admin_password('원래비번')`);
await rpc(ADMIN2, 'admin_login', '원래비번');
const s1 = backup.students[1];
const U = randomUUID();
await rpc(U, 'war_entry_join', s1.id, s1.nickname);
ok((await rpc(U, 'war_me')) !== null, '학생이 자리를 골라 다시 들어올 수 있어요');
const imp = await rpc(ADMIN2, 'war_admin_import', '초기화', '게임 지우기');
ok(imp.countries === 6 && imp.units > 0, '전쟁 다시 가져오기 OK: ' + JSON.stringify(imp));

// ---- 3) 본 서버 표시가 있으면 시험장 SQL 은 무조건 멈춰요 (ref 를 시험장 것으로 넣어도)
const fpAll = async () => (await db.query(`select md5(concat_ws('|', (select string_agg(x::text, ',' order by x::text) from priv.students x),
  (select string_agg(x::text, ',' order by x::text) from war.units x), (select string_agg(x::text, ',' order by x::text) from public.game x),
  (select string_agg(x::text, ',' order by x::text) from priv.cities x))) h`)).rows[0].h;
const P0 = await fpAll();
for (const f of ['staging/05-mark-staging.sql', 'staging/10-staging-trade-install.sql', 'staging/15-staging-reset.sql', 'staging/20-staging-seed.sql']) {
  ok(await fail(db.exec(R(f)), '본 서버 표시'), f + ': 본 서버 표시가 있으면 멈춰요');
}
ok(await fpAll() === P0 && (await db.query(`select to_regclass('priv.staging_marker') is null as gone`)).rows[0].gone, '아무것도 안 바뀌고 시험장 표시도 안 생겨요');

// ---- 4) 부하 시험 도구: 가짜 DB 에 본 서버 표시를 심으면 아무것도 안 하고 멈춰요
let out = '';
try { execFileSync(process.execPath, ['tools/war/load-test.mjs', '--self-test'], { env: { ...process.env, LOAD_SELFTEST_PRODUCTION: '1' }, stdio: 'pipe', timeout: 180000 }); out = 'exit0'; }
catch (e) { out = String(e.stderr || '') + String(e.stdout || ''); }
ok(out.includes('본 서버 표시(priv.production_marker)') && !out.includes('부하 시험 시작'), 'load-test: 본 서버 표시가 있는 DB 면 시작 전에 멈춰요');
ctx.summary();
