// 합동참모의장은 우리 나라의 모든 역할 일(생산·이동·전투 행동 검사)을 할 수 있고, 다른 나라 병력·도시는 절대 안 된다.
// 학생이 고른 역할은 다시 눌러 해제할 수 있다.  실행: npm run test:war:chief-all
import { readFileSync } from 'node:fs';
import { createDb, seedTradeState } from './helpers.mjs';

const ctx = await createDb();
const { db, rpc, ok, fail } = ctx;
const seed = await seedTradeState(ctx);
for (const f of ['schema.sql', 'config.sql', 'functions.sql']) await db.exec(readFileSync(new URL('../../supabase/war/' + f, import.meta.url), 'utf8'));
await rpc(seed.ADMIN, 'war_admin_import', '초기화');
const q = async (sql, ...a) => (await db.query(sql, a)).rows;
const mem = c => seed.students.filter(s => s.country_id === c);
const [chief, army] = mem(1), [other] = mem(2);
await rpc(chief.uid, 'war_choose_role', 'chief');
await rpc(army.uid, 'war_choose_role', 'army');
await rpc(other.uid, 'war_choose_role', 'chief');
await db.query(`update war.cities set buildings = array['barracks','harbor'] where true`);
await db.query(`insert into war.wallets(country,role,item,qty) select c.country, r, i.key, 1000 from (select distinct country from war.cities where country is not null) c, unnest(array['army','navy','air','engineer']) r, jsonb_each(priv.cfg()->'ITEMS' || '{"coin":{}}'::jsonb) i on conflict(country,role,item) do update set qty = 1000`);

console.log('— 의장이 다른 역할 일을 한다 (육군 자리에 육군 학생이 있어도)');
const city = (await q('select * from war.cities where country = 1 order by id'))[0];
const made = await rpc(chief.uid, 'war_produce', city.id, 'spear');
ok(made.ok, '의장이 육군 병력 생산');
const u = (await q('select * from war.units where id = $1', made.unit_id))[0];
ok(u.commander === 'army' && u.country === 1, '만들어진 병력은 우리 나라 육군 병력');
await db.query('update war.units set moves_left = 3 where id = $1', [u.id]);
let moved = false;
for (const t of (await q(`select id from war.tiles order by id`)).map(r => r.id)) {
  if ((await q('select priv.tdist($1,$2) d', u.tile_id, t))[0].d !== 1) continue;
  try { await rpc(chief.uid, 'war_move', u.id, [t]); moved = true; break; } catch { }
}
ok(moved, '의장이 육군 병력을 이동');
ok((await q(`select (war.act_start('army', true)) r from (select set_config('request.uid', $1, false)) x`, chief.uid))[0].r.acting_as === 'army', '전투 행동 검사도 통과(육군)');

console.log('— 다른 나라 것은 절대 안 된다');
const foreignUnit = (await q('select id from war.units where country = 2 limit 1'))[0];
const foreignCity = (await q('select id from war.cities where country = 2 limit 1'))[0];
ok(await fail(rpc(chief.uid, 'war_move', foreignUnit.id, [1]), 'NOT_MINE'), '다른 나라 병력 이동 거절');
ok(await fail(rpc(chief.uid, 'war_produce', foreignCity.id, 'spear'), 'NOT_OWNER'), '다른 나라 도시에서 생산 거절');

console.log('— 역할 해제');
ok((await rpc(army.uid, 'war_release_role', 'army')).count === 0, '카드를 다시 누르면 해제');
ok((await q('select count(*)::int n from war.roles where student = $1', army.id))[0].n === 0, '표에서 사라짐');
ok(await fail(rpc(army.uid, 'war_release_role', 'army'), 'NOT_MY_ROLE'), '없는 역할 해제는 거절');
ok((await rpc(other.uid, 'war_choose_role', 'army')).count === 2, '다른 학생이 비운 역할을 다시 고를 수 있음');
await rpc(other.uid, 'war_release_role', 'chief');
const me = await rpc(other.uid, 'war_me');
ok(JSON.stringify(me.my_roles) === '["army"]' && me.role === 'army', '하나 남으면 그 역할이 지금 역할');
ctx.summary();
