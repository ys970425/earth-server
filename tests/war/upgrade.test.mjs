// 수요일 반영 증명: 지금 본 서버에 깔린 전쟁 SQL(태그 before-1202) 위에 새 SQL을 「게임 진행 중」에 설치해도
// 전쟁 진행 데이터가 하나도 안 바뀌고, 새 기능(교사 지원·활동 기록)이 바로 되는지. 새 SQL을 다시 설치해도 기록이 남는지.
// 실행: npm run test:war:upgrade
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createDb, seedTradeState, tradeFingerprint } from './helpers.mjs';

const ctx = await createDb();
const { db, rpc, ok, fail } = ctx;
const OLD_TAG = 'before-1202';
const old = f => execFileSync('git', ['show', `${OLD_TAG}:supabase/war/${f}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const cur = f => readFileSync(new URL(`../../supabase/war/${f}`, import.meta.url), 'utf8');
const FILES = ['schema.sql', 'config.sql', 'functions.sql'];
try {
  const seed = await seedTradeState(ctx);
  for (const f of FILES) await db.exec(old(f));
  ok(true, `옛 전쟁 SQL(${OLD_TAG}) 설치`);
  await rpc(seed.ADMIN, 'war_admin_import', '초기화');
  // 진행 중인 게임 흉내: 역할 고르기·이동·예산
  const c1 = seed.students.filter(s => s.country_id === 1);
  await rpc(c1[0].uid, 'war_choose_role', 'chief');
  await rpc(c1[1].uid, 'war_choose_role', 'army');
  await rpc(c1[1].uid, 'war_choose_role', 'navy');
  await rpc(c1[0].uid, 'war_budget_give', 'army', 'coin', 5);
  const au = (await db.query(`select id, tile_id from war.units where country = 1 and commander = 'army' and kind not in ('worker','scout') order by id limit 1`)).rows[0];
  await db.query(`update war.units set moves_left = 2 where id = $1`, [au.id]);
  const dest = (await db.query(`select t.id from war.tiles t where priv.tdist(t.id, $1) = 1 and t.terrain not in ('ocean','coast','mountain')
    and not exists (select 1 from war.units x where x.tile_id = t.id) and not exists (select 1 from war.cities c where c.tile_id = t.id)
    and not exists (select 1 from war.markets m where m.tile_id = t.id) order by t.id limit 1`, [au.tile_id])).rows[0];
  await rpc(c1[1].uid, 'war_move', au.id, [dest.id]);
  await db.exec(`update war.game set turn = turn + 3 where id = 1`);

  const tables = (await db.query(`select tablename from pg_tables where schemaname = 'war' order by 1`)).rows.map(r => r.tablename);
  const fp = async () => {
    const out = {};
    for (const t of tables) out[t] = (await db.query(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h from war.${t} x`)).rows[0].h;
    return out;
  };
  const before = await fp(), tradeBefore = await tradeFingerprint(db);

  for (const f of FILES) await db.exec(cur(f));
  const after = await fp();
  const diff = tables.filter(t => before[t] !== after[t]);
  ok(diff.length === 0, `새 SQL을 진행 중에 설치해도 전쟁 표 ${tables.length}개 데이터가 그대로` + (diff.length ? ' — 바뀜: ' + diff.join(',') : ''));
  ok(JSON.stringify(await tradeFingerprint(db)) === JSON.stringify(tradeBefore), '무역 데이터도 그대로');
  ok((await db.query(`select count(*)::int n from war.roles`)).rows[0].n === 3, '이미 고른 역할 3개(2역할 학생 포함) 그대로');
  ok((await db.query(`select tile_id from war.units where id = $1`, [au.id])).rows[0].tile_id === dest.id, '이동한 병력 위치 그대로');
  ok((await db.query(`select to_regclass('war.activity_log') is not null t`)).rows[0].t, '활동 기록 표가 새로 생김 (비어 있음)');

  // 새 기능이 바로 동작
  await rpc(seed.ADMIN, 'war_admin_support', 2, 'coin', 30);
  await rpc(c1[1].uid, 'war_move', au.id, [au.tile_id]);
  const log = (await rpc(seed.ADMIN, 'war_admin_log', null, null, 50)).log;
  ok(log.some(l => l.kind === 'support') && log.some(l => l.kind === 'move'), '설치 직후 교사 지원·이동이 기록됨');
  ok((await rpc(seed.ADMIN, 'war_admin_ledger')).countries.length === 6, '금고·재고 표 동작');
  ok(await fail(rpc(c1[0].uid, 'war_admin_support', 1, 'coin', 1), 'NOT_ADMIN'), '학생은 교사 지원 불가');

  // 새 SQL을 한 번 더 설치해도 기록 포함 전부 그대로
  const mid = await fp();
  for (const f of FILES) await db.exec(cur(f));
  const tables2 = (await db.query(`select tablename from pg_tables where schemaname = 'war' order by 1`)).rows.map(r => r.tablename);
  const after2 = {};
  for (const t of tables2) after2[t] = (await db.query(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h from war.${t} x`)).rows[0].h;
  const diff2 = tables.filter(t => mid[t] !== after2[t]);
  ok(diff2.length === 0 && (await db.query(`select count(*)::int n from war.activity_log`)).rows[0].n === 2, '다시 설치해도 기록 2줄 포함 그대로' + (diff2.length ? ' — ' + diff2.join(',') : ''));
  // 학생이 표를 직접 못 읽음 (anon 권한이 있는 환경에서만 확인)
  const hasAnon = (await db.query(`select count(*)::int n from pg_roles where rolname = 'anon'`)).rows[0].n;
  if (hasAnon) ok(!(await db.query(`select has_table_privilege('anon', 'war.activity_log', 'select') p`)).rows[0].p, '학생 권한으로 기록 표 직접 읽기 막힘');
} catch (e) {
  ok(false, '예외: ' + (e.stack || e.message));
}
ctx.summary();
