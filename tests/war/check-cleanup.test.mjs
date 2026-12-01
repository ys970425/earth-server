// 「확인 후 정리」 SQL 증명 (본 서버 전용 40·41)
// 복구 직후처럼 기기 연결이 없는 본 서버 → 40(확인 전 기록) → 교사가 일반 창·시크릿 창으로 자리 골라 닉네임 입력·역할 고르기·미션
// → 41(정리) → 그 자리들이 40 전과 똑같고 다른 학생·전쟁 데이터는 그대로인지. 본 서버 표시가 없으면 멈추는지.
// 실행: npm run test:war:check-cleanup
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createDb, seedTradeState } from './helpers.mjs';
import { findUnsafeDml } from '../../tools/war/find-unsafe-dml.mjs';

execFileSync(process.execPath, ['tools/war/build-staging-sql.mjs'], { stdio: 'ignore' });
execFileSync(process.execPath, ['tools/war/build-check-cleanup-sql.mjs'], { stdio: 'ignore' });
const F = p => readFileSync(new URL('../../dist/war-install/' + p, import.meta.url), 'utf8');
const BLANK = "set_config('earth.check_students', '', false)";
const W = (p, ids) => F(p).split(BLANK).join(`set_config('earth.check_students', '${ids}', false)`);
const PROD = F('production/00-mark-production.sql');

const ctx = await createDb();
const { db, rpc, ok, fail } = ctx;
try {
  const seed = await seedTradeState(ctx);
  for (const f of ['schema.sql', 'config.sql', 'functions.sql']) await db.exec(readFileSync(new URL('../../supabase/war/' + f, import.meta.url), 'utf8'));
  await rpc(seed.ADMIN, 'war_admin_import', '초기화');
  // 복구 직후 본 서버 흉내: 기기 연결 없음
  await db.query(`update priv.students set uid = null, bound_at = null, last_seen = null where true`);
  ok(F('production/40-check-before.sql').includes(BLANK) && F('production/41-check-cleanup.sql').includes(BLANK), '두 파일 모두 맨 위 번호 줄은 비어 있어요');
  ok(findUnsafeDml(F('production/40-check-before.sql'), '40').length === 0 && findUnsafeDml(F('production/41-check-cleanup.sql'), '41').length === 0, 'WHERE 없는 DELETE/UPDATE 없음');

  const st = (await db.query(`select id, country_id from priv.students order by id`)).rows;
  const a = st.find(s => s.country_id === 2), b = st.find(s => s.country_id === 3);
  const IDS = `${a.id}, ${b.id}`;
  const fpAll = async () => (await db.query(`select md5(concat_ws('#',
    (select string_agg(to_jsonb(s)::text, '|' order by s.id) from priv.students s),
    (select coalesce(string_agg(to_jsonb(r)::text, '|' order by r.student, r.role), '') from war.roles r),
    (select coalesce(string_agg(to_jsonb(m)::text, '|' order by m.student, m.mission), '') from war.mission_done m),
    (select string_agg(to_jsonb(u)::text, '|' order by u.id) from war.units u),
    (select string_agg(to_jsonb(c)::text, '|' order by c.id) from war.countries c))) h`)).rows[0].h;

  // 본 서버 표시가 없으면 멈춤
  const P0 = await fpAll();
  ok(await fail(db.exec(W('production/40-check-before.sql', IDS)), '본 서버 표시'), '40: 본 서버 표시가 없으면 멈춰요');
  ok(await fail(db.exec(W('production/41-check-cleanup.sql', IDS)), '본 서버 표시'), '41: 본 서버 표시가 없으면 멈춰요');
  ok(await fpAll() === P0, '아무것도 안 바뀜');
  await db.exec(PROD);
  await db.exec(`create table priv.staging_marker(id int)`);
  ok(await fail(db.exec(W('production/40-check-before.sql', IDS)), '시험장 표시'), '시험장 표시가 함께 있으면 멈춰요');
  await db.exec(`drop table priv.staging_marker`);
  ok(await fail(db.exec(W('production/40-check-before.sql', '')), '학생 번호를 써'), '번호를 비우면 멈춰요');
  ok(await fail(db.exec(W('production/40-check-before.sql', '9999')), '없는 학생 번호'), '없는 번호면 멈춰요');
  ok(await fail(db.exec(W('production/41-check-cleanup.sql', IDS)), '40-check-before'), '40 없이 41 을 먼저 실행하면 멈춰요');
  ok(await fpAll() === P0, '여기까지 아무것도 안 바뀜');

  // 40: 확인 전 기록
  await db.exec(W('production/40-check-before.sql', IDS));
  const P1 = await fpAll();
  ok(P1 === P0, '40 은 학생·전쟁 데이터를 바꾸지 않아요');

  // 교사의 확인: 일반 창(기기 1)·시크릿 창(기기 2)으로 자리 고르기 + 닉네임 + 역할 + 미션
  const u1 = randomUUID(), u2 = randomUUID();
  await rpc(u1, 'war_entry_join', a.id, '선생님확인1');
  await rpc(u2, 'war_entry_join', b.id, '선생님확인2');
  await rpc(u1, 'war_choose_role', 'chief');
  await rpc(u1, 'war_choose_role', 'army');
  await rpc(u2, 'war_choose_role', 'navy');
  await rpc(u1, 'war_mission_done', 'chief_info').catch(() => {});
  ok((await db.query(`select count(*)::int n from priv.students where id = any($1::int[]) and uid is not null`, [[a.id, b.id]])).rows[0].n === 2, '확인: 두 자리에 기기 연결됨');
  // 확인 중에 40을 또 실행해도 적어 둔 원래 값은 그대로 (이미 적은 자리는 통과)
  await db.exec(W('production/40-check-before.sql', IDS));
  const snap = (await db.query(`select nickname from priv.check_snapshot where student = $1`, [a.id])).rows[0];
  ok(snap && snap.nickname !== '선생님확인1', '확인 중에 40 을 다시 실행해도 원래 닉네임이 지켜져요');

  // 41: 정리
  await db.exec(W('production/41-check-cleanup.sql', IDS));
  ok(await fpAll() === P0, '41 뒤: 두 자리의 기기 연결·닉네임·역할·미션이 확인 전과 똑같고, 다른 학생·전쟁 데이터도 그대로');
  ok((await db.query(`select to_regclass('priv.check_snapshot') is null g`)).rows[0].g, '다 정리하면 기록 표도 지워져요');
  ok(await fail(db.exec(W('production/41-check-cleanup.sql', IDS)), '40-check-before'), '41 을 두 번 실행하면 멈추고 그대로');
  ok(await fpAll() === P0, '두 번째 41 도 아무것도 안 바꿈');
  // 정리 뒤 진짜 학생이 그 자리로 들어올 수 있어요
  await rpc(randomUUID(), 'war_entry_join', a.id, '진짜학생');
  ok((await db.query(`select uid is not null b from priv.students where id = $1`, [a.id])).rows[0].b, '정리한 자리에 학생이 다시 들어올 수 있어요');
  // 이미 진짜 학생 기기가 연결된 자리는 40 이 막아요
  ok(await fail(db.exec(W('production/40-check-before.sql', String(a.id))), '이미 기기 연결'), '이미 학생이 들어온 자리는 40 이 막아요');
} catch (e) {
  ok(false, '예외: ' + (e.stack || e.message));
}
ctx.summary();
