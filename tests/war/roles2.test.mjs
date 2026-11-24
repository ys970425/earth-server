// 1인 2역할(결석 대비) · 합동참모의장은 언제나 모든 역할 · 예전 설치(학생당 한 줄)에서 옮겨도 역할 유지
// 실행: npm run test:war:roles2
import { readFileSync } from 'node:fs';
import { createDb, seedTradeState } from './helpers.mjs';

const SQL = f => readFileSync(new URL(`../../supabase/war/${f}`, import.meta.url), 'utf8');
const ctx = await createDb();
const { db, rpc, ok, fail } = ctx;
const seed = await seedTradeState(ctx);
const q1 = async (sql, ...a) => (await db.query(sql, a)).rows[0];

// ---- 0. 예전 설치 흉내: 학생당 한 줄(기본키 student)인 war.roles 에 이미 고른 역할이 들어 있는 상태에서 설치해도 역할이 그대로
console.log('— 0. 예전 설치(학생당 한 줄)에서 옮기기');
await db.exec(`create schema if not exists war;
  create table war.roles (student int primary key, country int not null, role text not null, absent boolean not null default false, unique (country, role));`);
const mem = c => seed.students.filter(s => s.country_id === c);
const [old1, old2, old3] = mem(1);
await db.query(`insert into war.roles(student, country, role, absent) values ($1,1,'chief',false), ($2,1,'army',true), ($3,1,'navy',false)`, [old1.id, old2.id, old3.id]);
for (const f of ['schema.sql', 'config.sql', 'functions.sql']) await db.exec(SQL(f));
const pk = (await db.query(`select pg_get_constraintdef(c.oid) d from pg_constraint c where c.conrelid = 'war.roles'::regclass and c.contype = 'p'`)).rows[0].d;
ok(/PRIMARY KEY \(student, role\)/.test(pk), '기본키가 (학생, 역할)로 바뀜: ' + pk);
const kept = (await db.query(`select student, role, absent, slot, active from war.roles order by student`)).rows;
ok(kept.length === 3 && kept.every(r => r.slot === 1 && r.active === true), '이미 고른 역할 3개가 그대로 남고 첫 번째·사용 중으로 표시됨');
ok(kept.find(r => r.student === old2.id).absent === true, '결석 표시도 그대로');
for (const f of ['schema.sql', 'functions.sql']) await db.exec(SQL(f));   // 한 번 더 설치해도 안전
ok((await q1('select count(*)::int n from war.roles')).n === 3, '다시 설치해도 역할 3개 그대로');
ok(JSON.stringify((await q1('select war.role_keys($1) k', old3.id)).k) === '["navy"]', '옛 역할 학생의 역할 목록: [navy]');
await db.query('delete from war.roles');
await rpc(seed.ADMIN, 'war_admin_import', '초기화');

const [c1, c2, c3, c4, c5] = mem(1), [d1, d2, d3, d4] = mem(2);
const mine = async s => (await rpc(s.uid, 'war_me'));

// ---- 1. 역할 2개 고르기
console.log('— 1. 학생 1명이 역할을 최대 2개');
ok((await rpc(c2.uid, 'war_choose_role', 'army')).count === 1, '첫 번째 역할(육군) 고르기');
ok((await rpc(c2.uid, 'war_choose_role', 'navy')).count === 2, '두 번째 역할(해군)도 고를 수 있음');
ok(await fail(rpc(c2.uid, 'war_choose_role', 'air'), 'MAX_ROLES'), '세 번째는 거절 (MAX_ROLES)');
ok(await fail(rpc(c2.uid, 'war_choose_role', 'army'), 'HAS_ROLE'), '이미 내가 고른 역할은 HAS_ROLE');
ok(await fail(rpc(c3.uid, 'war_choose_role', 'navy'), 'ROLE_TAKEN'), '다른 친구가 고른 역할은 ROLE_TAKEN');
ok((await db.query(`select count(*)::int n from war.roles where student = $1`, [c2.id])).rows[0].n === 2, '표에 두 줄');
const me2 = await mine(c2);
ok(JSON.stringify(me2.my_roles) === '["army","navy"]' && me2.role === 'army', 'war_me: my_roles=[army,navy], role=army(처음 고른 것)');
ok(me2.role_menus.army?.length > 0 && me2.role_menus.navy?.length > 0 && !me2.role_menus.air, 'role_menus: 내 두 역할의 메뉴만');
const rolesInfo = me2.roles;
ok(rolesInfo.find(r => r.key === 'army').mine === true && rolesInfo.find(r => r.key === 'navy').mine === true && !rolesInfo.find(r => r.key === 'air').mine, '역할 현황의 mine 표시');
ok(rolesInfo.find(r => r.key === 'army').nick && rolesInfo.find(r => r.key === 'navy').nick === rolesInfo.find(r => r.key === 'army').nick, '같은 학생이 두 역할의 이름으로 보임 (같은 나라 안에서만)');
const other = await mine(c3);
ok(other.roles.find(r => r.key === 'army').nick && !other.roles.find(r => r.key === 'army').mine, '다른 친구 화면: 육군은 「누가 고름」, 내 것 아님');
ok(JSON.stringify((await mine(d1)).roles.map(r => r.nick)) === JSON.stringify(Array(5).fill(null)), '다른 나라 학생에게는 우리 나라 역할 정보가 안 보임(자기 나라만)');

// ---- 2. 행동 권한: 내 역할 중 하나 / 의장은 언제나
console.log('— 2. 행동 권한');
const act = (s, role) => ctx.db.transaction(async tx => {
  await tx.query(`select set_config('request.uid', $1, true)`, [s.uid]);
  return (await tx.query(`select war.act_start($1) r`, [role])).rows[0].r;
});
ok((await act(c2, 'army')).acting_as === null && (await act(c2, 'navy')).acting_as === null, '두 역할 모두 내 역할로 행동 가능');
ok(await fail(act(c2, 'air'), 'ROLE_ONLY'), '내 역할이 아닌 공군은 거절');
ok(await fail(act(c2, 'chief'), 'ROLE_ONLY'), '의장 일도 내 역할이 아니면 거절');
await rpc(c1.uid, 'war_choose_role', 'chief');
await rpc(c3.uid, 'war_choose_role', 'air');
await rpc(c4.uid, 'war_choose_role', 'engineer');
for (const r of ['army', 'navy', 'air', 'engineer']) {
  const x = await act(c1, r);
  ok(x.acting_as === r, `합참의장은 ${r} 자리에 사람이 있어도 언제나 그 일을 할 수 있음`);
}
ok(await fail(act(c3, 'army'), 'ROLE_ONLY'), '의장이 아닌 학생은 남의 역할을 못 함');
const me1 = await mine(c1);
ok(me1.deputy_roles.length === 4 && me1.deputy_roles.every(d => d.vacant === false), '의장 화면: 대행 목록에 모든 역할 4개(빈 자리 표시 vacant=false)');
ok((await mine(c3)).deputy_roles.length === 0, '의장이 아니면 대행 목록 없음');

// ---- 3. 지금 쓰는 역할(예산 지갑)
console.log('— 3. 지금 쓰는 역할 바꾸기 (예산 지갑)');
ok((await q1('select war.wallet_role_of($1) r', c2.id)).r === 'army', '처음에는 첫 번째 역할(육군)의 지갑');
ok(await fail(rpc(c2.uid, 'war_set_active_role', 'air'), 'NOT_MY_ROLE'), '내 역할이 아닌 것으로는 못 바꿈');
ok((await rpc(c2.uid, 'war_set_active_role', 'navy')).ok, '해군으로 바꿈');
ok((await q1('select war.wallet_role_of($1) r', c2.id)).r === 'navy' && (await mine(c2)).role === 'navy', '지갑 역할·war_me.role 모두 해군');
const rq = await rpc(c2.uid, 'war_budget_request', { wood: 1 });
ok((await q1(`select role from war.budget_requests order by id desc limit 1`)).role === 'navy', '예산 요청이 지금 쓰는 역할(해군) 이름으로 들어감');
await rpc(c2.uid, 'war_set_active_role', 'army');
await rpc(c2.uid, 'war_budget_request', { wood: 1 });
ok(true, '육군 이름으로는 따로 요청할 수 있음 (역할별 대기 1건)');
ok((await q1(`select count(*)::int n from war.budget_requests where status='pending'`)).n === 2, '대기 요청 2건 (해군·육군)');
const armyReq = (await q1(`select id from war.budget_requests where role = 'army' and status = 'pending' order by id desc limit 1`)).id;
await rpc(c2.uid, 'war_budget_request_cancel', armyReq);
ok((await q1('select status from war.budget_requests where id = $1', armyReq)).status !== 'pending', '지금 쓰는 역할(육군)의 요청을 취소할 수 있음');
ok(await fail(rpc(c1.uid, 'war_budget_request', { wood: 1 }), 'BAD_ROLE'), '의장만 있는 학생은 예산 요청 불가(그대로)');

// ---- 4. 결석·교사 지정·관제실 표시
console.log('— 4. 관제실');
const ar = (await rpc(seed.ADMIN, 'war_admin_roles')).roles;
const row2 = ar.find(r => r.student === c2.id);
ok(JSON.stringify(row2.roles) === '["army","navy"]' && row2.role === 'army', '역할 현황: 한 학생에 roles=[army,navy]');
ok(ar.filter(r => r.student === c2.id).length === 1, '학생은 표에 한 줄만 (2역할이어도 중복 없음)');
const ms = Object.values(await rpc(seed.ADMIN, 'war_admin_missions')).find(Array.isArray) || [];
ok(ms.filter(m => m.student === c2.id).length === 1 && JSON.stringify(ms.find(m => m.student === c2.id).roles) === '["army","navy"]', '미션 현황에도 한 줄만, roles=[army,navy]');
await rpc(seed.ADMIN, 'war_admin_set_absent', c2.id, true);
ok((await db.query(`select bool_and(absent) a from war.roles where student = $1`, [c2.id])).rows[0].a === true, '결석 표시는 그 학생의 두 역할 모두에 적용');
ok(await fail(rpc(c2.uid, 'war_budget_request', { wood: 1 }), 'ROLE_ONLY'), '결석 표시된 학생은 예산 요청 불가(그대로)');
await rpc(seed.ADMIN, 'war_admin_set_absent', c2.id, false);
await rpc(seed.ADMIN, 'war_admin_set_role', c2.id, 'army');
ok(JSON.stringify((await mine(c2)).my_roles) === '["army"]', '교사가 역할을 지정하면 그 학생의 역할이 하나로 바뀜');
await rpc(seed.ADMIN, 'war_admin_set_role', c2.id, null);
ok((await mine(c2)).my_roles.length === 0, '교사가 비우면 역할 없음');
ok((await rpc(c2.uid, 'war_choose_role', 'army')).ok, '비운 뒤 다시 고를 수 있음');

// ---- 5. 4명 모둠 규칙은 그대로
console.log('— 5. 4명 모둠 규칙');
await rpc(d1.uid, 'war_choose_role', 'chief');
const m4 = await mine(d1);
const cfg = (await q1(`select war.cfg()->'ROLES' r`)).r.find(r => r.key === 'chief');
ok(JSON.stringify(m4.menus) === JSON.stringify(cfg.menus4), '4명 모둠 의장은 공병 메뉴까지(menus4)');
ok(JSON.stringify(m4.role_menus.chief) === JSON.stringify(cfg.menus4), 'role_menus.chief 도 menus4');
ok(await fail(rpc(d2.uid, 'war_choose_role', 'engineer'), 'FOUR_GROUP'), '4명 모둠은 공병을 못 고름');
ok((await rpc(d2.uid, 'war_choose_role', 'army')).ok && (await rpc(d2.uid, 'war_choose_role', 'navy')).ok, '4명 모둠에서도 한 학생이 두 역할(육군·해군)');

// ---- 6. 무역 데이터는 그대로
console.log('— 6. 무역 데이터');
const fp = async () => (await q1(`select md5(string_agg(x::text, '|' order by x::text)) h from priv.students x`)).h;
const before = await fp();
await rpc(d3.uid, 'war_choose_role', 'air'); await rpc(d3.uid, 'war_set_active_role', 'air');
ok(before === await fp(), '역할 고르기·바꾸기는 무역 학생 표를 바꾸지 않음');

ctx.summary();
