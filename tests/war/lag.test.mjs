// 렉 상황 점검 (2026-12-02 수업 전): 학생 행동이 전부 서버에서 되는지 + 같은 요청을 두 번 보내도 꼬이지 않는지
// + 교사 지원(코인·자원·병력 주기/빼기) + 활동 기록(시장·무역·예산·이동·생산·공격·지휘권·교사 지원)
// 실행: npm run test:war:lag
import { readFileSync } from 'node:fs';
import { createDb, seedTradeState } from './helpers.mjs';

const ctx = await createDb();
const { db, rpc, ok, fail } = ctx;
const q = async (sql, ...p) => (await db.query(sql, p)).rows[0];
const qa = async (sql, ...p) => (await db.query(sql, p)).rows;
try {
  const seed = await seedTradeState(ctx);
  for (const f of ['schema', 'config', 'functions']) await db.exec(readFileSync(new URL(`../../supabase/war/${f}.sql`, import.meta.url), 'utf8'));
  const imp = await rpc(seed.ADMIN, 'war_admin_import', '초기화');
  const ADMIN = seed.ADMIN;

  console.log('— 초기 병력 지원 (병과 최소 지급)');
  const br = await qa(`select c.id, array_agg(distinct coalesce(war.cfg()->'UNITS'->u.kind->>'branch', war.cfg()->'BRANCH'->>u.kind)) b
    from war.countries c join war.units u on u.country = c.id group by c.id order by c.id`);
  ok(br.length === 6 && br.every(r => ['army', 'navy', 'air'].every(b => r.b.includes(b))), '여섯 나라 모두 육·해·공 병력이 1부대 이상 (지급 ' + imp.grants + ')');
  const g = await q(`select count(*)::int n, count(*) filter (where result = 'given')::int given from war.grants`);
  ok(g.n > 0 && g.given === g.n && g.given === imp.grants, `지급 결과 표: 모자란 병과만 지급, 건너뜀 없음 (지급 ${g.given} · 건너뜀 ${g.n - g.given})`);

  // 1번 나라 5명: 의장·육군·해군·공군·공병
  const c1 = seed.students.filter(s => s.country_id === 1);
  const [chief, army, navy, air, eng] = c1;
  for (const [s, r] of [[chief, 'chief'], [army, 'army'], [navy, 'navy'], [air, 'air'], [eng, 'engineer']]) await rpc(s.uid, 'war_choose_role', r);
  ok(await fail(rpc(c1[1].uid, 'war_choose_role', 'chief'), 'ROLE_TAKEN'), '이미 다른 친구가 고른 역할은 서버가 거절 (화면은 조용히 다시 그려요)');
  const c4chief = seed.students.find(s => s.country_id === 4);
  await rpc(c4chief.uid, 'war_choose_role', 'chief');

  console.log('— 이동 (같은 요청 두 번 = 렉 중 중복 클릭)');
  const au = await q(`select u.id, u.tile_id from war.units u where u.country = 1 and u.commander = 'army' and u.kind not in ('worker','scout') order by u.id limit 1`);
  await db.query(`update war.units set moves_left = 2 where id = $1`, [au.id]);
  const dest = await q(`select t.id from war.tiles t where priv.tdist(t.id, $1) = 1 and t.terrain not in ('ocean','coast','mountain')
    and not exists (select 1 from war.units x where x.tile_id = t.id) and not exists (select 1 from war.cities c where c.tile_id = t.id)
    and not exists (select 1 from war.markets m where m.tile_id = t.id) order by t.id limit 1`, au.tile_id);
  const mv = await rpc(army.uid, 'war_move', au.id, [dest.id]);
  ok(mv.ok && mv.tile === dest.id && mv.moves_left === 1, '육군 이동 OK (남은 이동력 1)');
  ok(await fail(rpc(army.uid, 'war_move', au.id, [dest.id]), 'BAD_PATH'), '같은 이동을 한 번 더 보내도 거절되고 (이미 도착)');
  ok((await q(`select tile_id, moves_left from war.units where id = $1`, au.id)).moves_left === 1, '이동력이 두 번 깎이지 않아요');
  ok(await fail(rpc(navy.uid, 'war_move', au.id, [au.tile_id]), 'ROLE_ONLY'), '다른 병과 학생은 이 병력을 못 움직여요');

  console.log('— 지휘권 주기·받기');
  ok((await rpc(army.uid, 'war_transfer', au.id, 'navy')).commander === 'navy', '육군 → 해군에게 지휘권 주기');
  ok(await fail(rpc(army.uid, 'war_transfer', au.id, 'navy')), '같은 주기를 두 번 보내면 거절 (이미 넘어감)');
  ok((await rpc(navy.uid, 'war_transfer', au.id, 'army')).commander === 'army', '해군 → 육군으로 돌려주기 (받기)');

  console.log('— 교사 지원 (주기·빼기)');
  ok(await fail(rpc(chief.uid, 'war_admin_support', 1, 'coin', 100), 'NOT_ADMIN'), '학생은 교사 지원을 못 불러요');
  const coin0 = (await q(`select coin from war.countries where id = 1`)).coin;
  ok((await rpc(ADMIN, 'war_admin_support', 1, 'coin', 500)).have === coin0 + 500, '코인 +500');
  ok((await rpc(ADMIN, 'war_admin_support', 1, 'coin', -100)).have === coin0 + 400, '코인 −100');
  const item = (await q(`select key from jsonb_object_keys(priv.cfg()->'ITEMS') key order by key limit 1`)).key;
  const it0 = (await q(`select coalesce((select qty from war.inventory where country = 1 and item = $1), 0) n`, item)).n;
  await rpc(ADMIN, 'war_admin_support', 1, item, 5);
  const takeAll = await rpc(ADMIN, 'war_admin_support', 1, item, -(it0 + 50));
  ok(takeAll.qty === -(it0 + 5) && takeAll.have === 0, `자원 +5 뒤 많이 빼면 있는 만큼만 빼요 (${item})`);
  ok(await fail(rpc(ADMIN, 'war_admin_support', 1, item, -1), 'NOT_ENOUGH'), '없는 자원을 빼면 안내');
  const spear0 = (await q(`select count(*)::int n from war.units where country = 1 and kind = 'spear'`)).n;
  const sp = await rpc(ADMIN, 'war_admin_support', 1, 'spear', 2);
  ok(sp.qty === 2 && sp.have === spear0 + 2, '창병 +2부대 (수도 근처 빈 칸)');
  const des = await rpc(ADMIN, 'war_admin_support', 1, 'destroyer', 1);
  ok(des.qty === 1 && (await q(`select bool_and(t.terrain in ('ocean','coast')) s from war.units u join war.tiles t on t.id = u.tile_id where u.country = 1 and u.kind = 'destroyer'`)).s, '구축함 +1 (바다 칸에 놓여요)');
  ok((await rpc(ADMIN, 'war_admin_support', 1, 'spear', -1)).have === spear0 + 1, '창병 −1부대');
  ok(await fail(rpc(ADMIN, 'war_admin_support', 1, 'nothing', 1), 'BAD_ITEM'), '없는 항목 거절');
  const newSpear = await q(`select commander, moves_left from war.units where country = 1 and kind = 'spear' order by id desc limit 1`);
  ok(newSpear.commander === 'army' && newSpear.moves_left > 0, '지원한 병력은 육군이 조종 · 이동력 있음');

  console.log('— 생산 (예산 나눠 주기 → 생산 → 같은 도시 두 번 거절)');
  const kind = (await q(`select key from jsonb_each(war.cfg()->'UNITS') where value->>'branch' = 'army' and value->>'boss' is null
    and (value->>'tech' is null or priv.has_tech(1, value->>'tech')) order by key limit 1`)).key;
  const cap = await q(`select id, tile_id from war.cities where country = 1 and kind = 'capital'`);
  await db.query(`update war.cities set buildings = array_append(buildings, 'barracks'), produced_turn = -1 where id = $1 and not ('barracks' = any(buildings))`, [cap.id]);
  await rpc(chief.uid, 'war_budget_give', 'army', 'coin', 100);
  await db.query(`insert into war.wallets(country, role, item, qty) select 1, 'army', key, 50 from jsonb_each_text(war.cfg()->'UNITS'->$1->'cost') where key <> 'coin'
    on conflict (country, role, item) do update set qty = war.wallets.qty + 50`, [kind]);
  // 생산 칸(수도나 옆 칸)을 비워 둬요
  await db.query(`update war.units set tile_id = null where country <> 1 and priv.tdist(tile_id, $1) <= 1`, [cap.tile_id]);
  const pr = await rpc(army.uid, 'war_produce', cap.id, kind);
  ok(pr.ok && pr.unit_id > 0, `육군 생산 OK (${kind})`);
  ok(await fail(rpc(army.uid, 'war_produce', cap.id, kind), 'CITY_BUSY'), '같은 도시에서 한 번 더 누르면 거절 (중복 생산 없음)');

  console.log('— 공격 · 육군 점령 · 구축함 해안 도시 점령');
  await db.exec(`update war.countries set shield_until = 0, cities_lost = 0 where true;
    insert into war.diplomacy(a,b,status) values (1,2,'war'),(1,3,'war') on conflict (a,b) do update set status = 'war';
    update war.game set combat_on = true, paused = false where id = 1;`);
  const far = async (avoid) => (await q(`select t.id from war.tiles t where t.terrain not in ('ocean','coast','mountain')
    and not exists (select 1 from war.units u where u.tile_id is not null and priv.tdist(u.tile_id, t.id) <= 2)
    and not exists (select 1 from war.cities c where priv.tdist(c.tile_id, t.id) <= 2)
    and not exists (select 1 from war.markets m where priv.tdist(m.tile_id, t.id) <= 2)
    and ($1::int is null or priv.tdist(t.id, $1::int) > 4)
    and (select count(*) from war.tiles n where priv.tdist(n.id, t.id) = 1) = 6
    order by t.id limit 1`, avoid ?? null)).id;
  const T1 = await far(null);
  const A1 = (await q(`select id from war.tiles where priv.tdist(id, $1) = 1 order by id limit 1`, T1)).id;
  await db.query(`update war.tiles set terrain = 'plains' where id = any($1::int[])`, [[T1, A1]]);
  await db.query(`insert into war.cities(id,tile_id,kind,type,name,def,sea,country,buildings,tier,hp,max_hp) values ('LAG1',$1,'city','K','렉시험1',1,false,2,'{}',1,1,100)`, [T1]);
  await db.query(`insert into war.units(id,country,kind,tile_id,hp,commander,moves_left) values (9101,1,'spear',$1,100,'army',2)`, [A1]);
  const a1 = await rpc(army.uid, 'war_attack', 9101, T1);
  ok(a1.captured && (await q(`select country from war.cities where id = 'LAG1'`)).country === 1, '육군(창병) 도시 공격 → 점령');
  ok((await q(`select tile_id from war.units where id = 9101`)).tile_id === T1, '점령한 병력이 도시로 들어감');
  ok(await fail(rpc(army.uid, 'war_attack', 9101, T1)), '같은 공격을 한 번 더 보내도 거절 (이미 우리 도시)');
  const T2 = await far(T1);
  const B2 = (await q(`select id from war.tiles where priv.tdist(id, $1) = 1 order by id limit 1`, T2)).id;
  await db.query(`update war.tiles set terrain = 'plains' where id = $1`, [T2]);
  await db.query(`update war.tiles set terrain = 'coast' where id = $1`, [B2]);
  await db.query(`insert into war.cities(id,tile_id,kind,type,name,def,sea,country,buildings,tier,hp,max_hp) values ('LAG2',$1,'city','K','렉시험2',1,false,3,'{}',1,1,100)`, [T2]);
  await db.query(`insert into war.units(id,country,kind,tile_id,hp,commander,moves_left) values (9102,1,'destroyer',$1,100,'navy',4)`, [B2]);
  ok(await fail(rpc(army.uid, 'war_attack', 9102, T2), 'ROLE_ONLY'), '구축함은 육군 학생이 못 써요');
  const a2 = await rpc(navy.uid, 'war_attack', 9102, T2);
  ok(a2.captured && (await q(`select country from war.cities where id = 'LAG2'`)).country === 1, '구축함(해군) 해안 도시 공격 → 점령');

  console.log('— 시장 · 나라 간 무역 · 예산 요청/승인');
  const mk = await q(`select market, item from war.market_stock where market = 1 and qty > 0 order by item limit 1`);
  const coinB = (await q(`select coin from war.countries where id = 1`)).coin;
  ok((await rpc(chief.uid, 'war_market_buy', mk.market, mk.item)).ok && (await q(`select coin from war.countries where id = 1`)).coin < coinB, '시장 구매 OK');
  await db.query(`insert into war.wallets(country, role, item, qty) values (1,'chief',$1,5),(4,'chief',$1,5) on conflict (country, role, item) do update set qty = war.wallets.qty + 5`, [item]);
  const tp = await rpc(chief.uid, 'war_trade_propose', 4, { [item]: 1 }, { [item]: 2 });
  ok((await rpc(c4chief.uid, 'war_trade_accept', tp.offer_id)).ok, '나라 간 무역 제안 → 수락');
  ok(await fail(rpc(c4chief.uid, 'war_trade_accept', tp.offer_id), 'OFFER_DONE'), '수락을 두 번 눌러도 한 번만');
  const rq = await rpc(army.uid, 'war_budget_request', { coin: 5 }, '유닛 생산');
  ok((await rpc(chief.uid, 'war_budget_approve', rq.id, null)).ok, '예산 요청 → 승인');
  ok(await fail(rpc(chief.uid, 'war_budget_approve', rq.id, null), 'ALREADY_DONE'), '승인을 두 번 눌러도 한 번만');

  console.log('— 활동 기록 (관제실 「지원·기록」)');
  ok(await fail(rpc(chief.uid, 'war_admin_log', null, null, 300), 'NOT_ADMIN'), '학생은 기록을 못 봐요');
  const all = (await rpc(ADMIN, 'war_admin_log', null, null, 300)).log;
  const kinds = new Set(all.filter(l => l.country === 1).map(l => l.kind));
  const need = ['move', 'transfer', 'support', 'produce', 'attack', 'market', 'trade', 'budget'];
  ok(need.every(k => kinds.has(k)), '1번 나라 기록 종류: ' + [...kinds].join(','));
  ok(all.every((l, i) => i === 0 || all[i - 1].id > l.id), '최신순');
  ok(all.some(l => l.kind === 'support' && l.who === '교사' && /교사 지원: 코인 \+500/.test(l.text)), '교사 지원은 「교사 지원」으로 남아요');
  ok(all.some(l => l.kind === 'budget' && /예산 요청 승인/.test(l.text)) && all.some(l => l.kind === 'budget' && /예산 요청\(육군/.test(l.text)), '예산 요청·승인 둘 다 기록');
  ok(all.some(l => l.kind === 'move' && l.who === '별' + army.id && l.text.includes('이동')), '이동 기록에 닉네임(실명 아님)');
  ok(!all.some(l => /학생\d/.test(l.who + l.text)), '기록에 실명이 없어요');
  const only4 = (await rpc(ADMIN, 'war_admin_log', 4, null, 300)).log;
  ok(only4.length > 0 && only4.every(l => l.country === 4) && only4.some(l => l.kind === 'trade'), '나라별 거르기 (4번 나라: 무역 기록)');
  ok((await rpc(ADMIN, 'war_admin_log', 1, 'support', 300)).log.every(l => l.kind === 'support'), '종류별 거르기');
  const led = (await rpc(ADMIN, 'war_admin_ledger')).countries;
  const l1 = led.find(c => c.id === 1);
  ok(led.length === 6 && l1.coin === (await q(`select coin from war.countries where id = 1`)).coin && l1.units.spear >= 1 && l1.wallets.army, '나라별 금고·재고 표 (코인·창고·역할 지갑·병력)');

  console.log('— 가져오기를 다시 하면 기록도 새로 시작');
  await rpc(ADMIN, 'war_admin_import', '초기화', '게임 지우기');
  ok((await q(`select count(*)::int n from war.activity_log`)).n === 0, '기록 비워짐');
} catch (e) {
  ok(false, '예외: ' + (e.stack || e.message));
}
ctx.summary();
