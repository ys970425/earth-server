// 시험장 전용 SQL(dist/war-install/staging): 시드 → 교사 로그인 → 전쟁 가져오기가 되고, 진짜 학생 명단이면 멈추는지
// 실행: npm run test:war:staging  (staging SQL 을 먼저 새로 만들어요)
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createDb } from './helpers.mjs';

execFileSync(process.execPath, ['tools/war/build-staging-sql.mjs'], { stdio: 'ignore' });
const S = f => readFileSync(new URL('../../dist/war-install/staging/' + f, import.meta.url), 'utf8');
const ctx = await createDb();   // 무역 설치(시험장 10-staging-trade-install.sql 과 같은 내용)
const { db, rpc, ok, fail } = ctx;
ok(S('10-staging-trade-install.sql').endsWith(readFileSync(new URL('../../supabase/trade_setup.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n')), '10번 = 무역 설치 그대로 (+ 시험장 표시)');
ok(/시험장/.test(S('10-staging-trade-install.sql').slice(0, 200)) && /시험장/.test(S('20-staging-seed.sql').slice(0, 200)), '두 파일 모두 맨 위에 시험장 전용 표시');
for (const f of ['schema.sql', 'config.sql', 'functions.sql']) await db.exec(readFileSync(new URL('../../supabase/war/' + f, import.meta.url), 'utf8'));

await db.exec(S('20-staging-seed.sql'));
await db.exec(S('20-staging-seed.sql'));   // 두 번 실행해도 같아요
const n = (await db.query(`select count(*)::int n, count(distinct country_id)::int c from priv.students`)).rows[0];
ok(n.n === 30 && n.c === 6, '가짜 학생 30명 · 6개 나라 (' + JSON.stringify(n) + ')');
ok((await db.query(`select count(*)::int n from priv.students where name not like '시험학생%'`)).rows[0].n === 0, '이름이 전부 시험학생…');
const g = (await db.query(`select phase, turn from public.game where id = 1`)).rows[0];
ok(g.phase >= 1 && g.turn >= 1, '무역 1단계·1턴');

const A = randomUUID();
ok(await fail(rpc(A, 'admin_login', '틀린비번'), ''), '틀린 비밀번호는 거절');
await rpc(A, 'admin_login', 'loadtest-2026');
const r = await rpc(A, 'war_admin_import', '초기화');
ok(r.countries === 6 && r.units > 0, '교사 로그인 후 전쟁 가져오기: ' + JSON.stringify(r));

// 학생 입장 → 빈 자리 목록 (부하 시험 도구가 쓰는 길)
const L = await rpc(randomUUID(), 'war_entry_roster', 1);
ok(JSON.stringify(L).split('시험학생').length === 1 && JSON.stringify(L).includes('taken'), '나라 1 자리 목록이 오고 실명은 없어요: ' + JSON.stringify(L).slice(0, 90));

// 진짜 학생이 섞여 있으면 멈춤
await db.query(`insert into priv.students(country_id, no, name) values (1, 99, '홍길동')`);
ok(await fail(db.exec(S('20-staging-seed.sql')), '진짜 학생 명단'), '진짜 학생 명단이면 멈춰요');
ok((await db.query(`select count(*)::int n from priv.students`)).rows[0].n === 31, '멈춘 뒤 명단은 그대로 (31명)');
ctx.summary();
