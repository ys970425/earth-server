// 전자칠판용 교사 읽기 함수 war_admin_board: 교사만 · 읽기만 · 바뀐 것만 · 실명 없음
// 실행: npm run test:war:board-api
import { readFileSync } from 'node:fs';
import { createDb, seedTradeState } from './helpers.mjs';

const ctx = await createDb();
const { db, rpc, ok, fail } = ctx;
const seed = await seedTradeState(ctx);
for (const f of ['schema.sql', 'config.sql', 'functions.sql']) await db.exec(readFileSync(new URL('../../supabase/war/' + f, import.meta.url), 'utf8'));
await rpc(seed.ADMIN, 'war_admin_import', '초기화');
const stu = seed.students.filter(s => s.country_id === 1);
await rpc(stu[0].uid, 'war_choose_role', 'chief');
await rpc(stu[1].uid, 'war_choose_role', 'army');
await rpc(stu[1].uid, 'war_choose_role', 'navy');

ok(await fail(rpc(stu[0].uid, 'war_admin_board'), 'NOT_ADMIN'), '학생은 못 불러요');
const b = await rpc(seed.ADMIN, 'war_admin_board');
ok(b.game && typeof b.game.turn === 'number' && 'turn_end' in b.game && 'paused' in b.game && 'combat_on' in b.game, 'game: 턴·타이머·일시정지·전투');
ok(b.countries.length === 6 && b.countries.every(c => c.id && c.name && typeof c.coin === 'number' && typeof c.tiles === 'number' && typeof c.cities === 'number'), '나라 6개 요약');
const c1 = b.countries.find(c => c.id === 1);
ok(c1.units && Object.values(c1.units).reduce((a, n) => a + n, 0) > 0, '병과별 병력 수: ' + JSON.stringify(c1.units));
ok(c1.roles.length === 3 && c1.roles.filter(r => r.nick).length === 3, '역할 3줄 (한 학생 2역할은 두 줄)');
ok(c1.capital_max_hp > 0, '수도 체력');
ok(Array.isArray(b.units) && b.units.length > 0 && Array.isArray(b.cities) && Array.isArray(b.map) && b.map.length > 100 && Array.isArray(b.diplomacy) && Array.isArray(b.markets), 'units·cities·map·diplomacy·markets 전체');
const real = seed.students.map(s => s.name).filter(Boolean);
const text = JSON.stringify(b);
ok(!real.some(n => n.length > 1 && text.includes(n)), '실명이 들어 있지 않아요');

const b2 = await rpc(seed.ADMIN, 'war_admin_board', b.versions);
ok(!('units' in b2) && !('cities' in b2) && !('map' in b2) && !('diplomacy' in b2) && !('markets' in b2), '번호가 같으면 큰 부분은 안 와요');
ok(b2.countries.length === 6 && b2.game, '나라 요약·game 은 늘 와요');
await db.query(`update war.tiles set owner = 2, ver = 9 where id = (select min(id) from war.tiles)`);
await db.query(`select war.bump('map')`);
const b3 = await rpc(seed.ADMIN, 'war_admin_board', b.versions);
ok('map' in b3, '지도가 바뀌면 map 이 와요');
const fp = async () => (await db.query(`select md5(string_agg(x::text,'|' order by x::text)) h from war.units x`)).rows[0].h;
const before = await fp();
await rpc(seed.ADMIN, 'war_admin_board');
ok(before === await fp(), '읽기만 해요 (병력 표 그대로)');
ctx.summary();
