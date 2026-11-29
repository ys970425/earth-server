// 시험장 전용 SQL(dist/war-install/staging): 표시(05) → 초기화(15) → 시드(20) → 교사 로그인 → 전쟁 가져오기.
// 핵심 증명: 시험장 표시가 없는 DB에서는 15번이 아무것도 지우지 않아요 (본 서버 보호).
// 실행: npm run test:war:staging  (staging SQL 을 먼저 새로 만들어요)
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createDb } from './helpers.mjs';
import { findUnsafeDml } from '../../tools/war/find-unsafe-dml.mjs';

execFileSync(process.execPath, ['tools/war/build-staging-sql.mjs'], { stdio: 'ignore' });
const S = f => readFileSync(new URL('../../dist/war-install/staging/' + f, import.meta.url), 'utf8');
// 05·15·20 은 맨 위 줄에 프로젝트 ref 를 넣어야 일해요. 시험에서는 가짜 시험장 ref 를 넣어요
const REAL = 'yadpnluvrdvpxultdibw';
const BLANK = "set_config('earth.project_ref', '', false)";
const R = (f, ref = 'stagingtestref') => { const t = S(f); return t.includes(BLANK) ? t.split(BLANK).join(`set_config('earth.project_ref', '${ref}', false)`) : t; };
const ctx = await createDb();   // 무역 설치(시험장 10-staging-trade-install.sql 과 같은 내용)
const { db, rpc, ok, fail } = ctx;
ok(S('10-staging-trade-install.sql').endsWith(readFileSync(new URL('../../supabase/trade_setup.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n')), '10번 = 무역 설치 그대로 (+ 시험장 표시)');
ok(['05-mark-staging.sql', '10-staging-trade-install.sql', '15-staging-reset.sql', '20-staging-seed.sql'].every(f => /시험장/.test(S(f).slice(0, 200))), '네 파일 모두 맨 위에 시험장 전용 표시');
ok(['05-mark-staging.sql', '15-staging-reset.sql', '20-staging-seed.sql'].every(f => findUnsafeDml(S(f), f).length === 0), 'WHERE 없는 DELETE/UPDATE 없음 (pg_safeupdate)');
for (const f of ['schema.sql', 'config.sql', 'functions.sql']) await db.exec(readFileSync(new URL('../../supabase/war/' + f, import.meta.url), 'utf8'));

// 시드: 25명 (1번 나라 5명 + 나머지 4명씩)
await db.exec(R('20-staging-seed.sql'));
await db.exec(R('20-staging-seed.sql'));   // 두 번 실행해도 같아요
const per = (await db.query(`select country_id c, count(*)::int n from priv.students group by 1 order by 1`)).rows.map(r => r.n);
ok(per.join() === '5,4,4,4,4,4', '가짜 학생 25명: 1번 나라 5명 + 4명 모둠 5개 (' + per + ')');
ok((await db.query(`select count(*)::int n from priv.students where name not like '시험학생%'`)).rows[0].n === 0, '이름이 전부 시험학생…');
const g = (await db.query(`select phase, turn from public.game where id = 1`)).rows[0];
ok(g.phase >= 1 && g.turn >= 1, '무역 1단계·1턴');

const A = randomUUID();
ok(await fail(rpc(A, 'admin_login', '틀린비번'), ''), '틀린 비밀번호는 거절');
await rpc(A, 'admin_login', 'loadtest-2026');
const r = await rpc(A, 'war_admin_import', '초기화');
ok(r.countries === 6 && r.units > 0, '교사 로그인 후 전쟁 가져오기: ' + JSON.stringify(r));
const L = await rpc(randomUUID(), 'war_entry_roster', 1);
ok(L.length === 5 && !JSON.stringify(L).includes('시험학생'), '나라 1 자리 5개, 실명은 없어요');

// 진짜 학생 명단 흉내 + 진행 기록
await db.query(`insert into priv.students(country_id, no, name) values (1, 99, '홍길동')`);
const fp = async () => (await db.query(`select md5(concat_ws('|',
  (select string_agg(x::text, ',' order by x::text) from priv.students x),
  (select string_agg(x::text, ',' order by x::text) from priv.units x),
  (select string_agg(x::text, ',' order by x::text) from priv.tiles x),
  (select string_agg(x::text, ',' order by x::text) from priv.countries x),
  (select string_agg(x::text, ',' order by x::text) from public.game x),
  (select string_agg(x::text, ',' order by x::text) from war.game x),
  (select string_agg(x::text, ',' order by x::text) from war.units x),
  (select string_agg(x::text, ',' order by x::text) from war.tiles x),
  (select string_agg(x::text, ',' order by x::text) from war.cities x))) h`)).rows[0].h;
const counts = async () => (await db.query(`select (select count(*) from priv.students)::int s, (select count(*) from war.units)::int wu, (select count(*) from war.tiles)::int wt`)).rows[0];

// ★ 표시 없는 DB: 15번은 아무것도 지우지 않고 멈춘다
ok((await db.query(`select to_regclass('priv.staging_marker') is null as none`)).rows[0].none, '아직 시험장 표시가 없어요');
const F0 = await fp(), C0 = await counts();
ok(C0.s === 26 && C0.wu > 0 && C0.wt > 0, '지우기 전: 학생 26 · 전쟁 병력 ' + C0.wu + ' · 전쟁 칸 ' + C0.wt);
ok(await fail(db.exec(R('15-staging-reset.sql')), '시험장 표시가 없어요'), '표시 없으면 15번은 멈춰요');
ok(await fp() === F0, '표시 없으면 아무것도 안 지워요 (무역·전쟁 표 지문 그대로)');
ok(await fail(db.exec(R('20-staging-seed.sql')), '시험장 표시 없이 진짜 학생'), '표시 없이 진짜 학생 명단이면 시드도 멈춰요');
ok(await fp() === F0, '시드가 멈춘 뒤에도 그대로');
// 표시 표만 만들어 둔 빈 상태(행 없음)도 표시 없음으로 취급
await db.exec(`create table priv.staging_marker (id int primary key default 1 check (id = 1), marked_at timestamptz not null default now(), note text not null default 'x')`);
ok(await fail(db.exec(R('15-staging-reset.sql')), '시험장 표시가 없어요') && await fp() === F0, '표시 행이 비어 있어도 멈춰요');
await db.exec(`drop table priv.staging_marker`);

// ★ 본 서버 ref 안전장치 (05·15·20 모두)
const SQLS = ['05-mark-staging.sql', '15-staging-reset.sql', '20-staging-seed.sql'];
ok(SQLS.every(f => S(f).includes(BLANK)), '세 파일 모두 ref 칸이 비어 있는 채로 만들어져요');
const F2 = await fp();
for (const f of SQLS) {
  ok(await fail(db.exec(R(f, '')), '프로젝트 ref 를 넣고'), f + ': ref 를 비우면 멈춰요');
  ok(await fail(db.exec(R(f, REAL)), '본 서버'), f + ': 본 서버 ref 이면 멈춰요');
  ok(await fail(db.exec(R(f, 'https://supabase.com/dashboard/project/' + REAL.toUpperCase() + '/sql/new')), '본 서버'), f + ': 본 서버 주소 통째로 넣어도 멈춰요');
}
ok(await fp() === F2 && (await db.query(`select to_regclass('priv.staging_marker') is null as none`)).rows[0].none, '멈춘 뒤 아무것도 안 바뀌고 표시 표도 안 생겨요');
// 흔적 ②: 이 프로젝트 저장소에 본 서버 주소로 올린 국기 그림이 있으면 (ref 를 잘못 넣어도) 멈춤
await db.exec(`create schema storage; create table storage.objects (bucket_id text, name text);
  insert into storage.objects values ('images', 'flags/2-abc.png');
  update priv.countries set flag_url = 'https://${REAL}.supabase.co/storage/v1/object/public/images/flags/2-abc.png' where id = 2;`);
const F3 = await fp();
for (const f of SQLS) ok(await fail(db.exec(R(f)), '국기·문장 그림'), f + ': 본 서버 국기 그림이 있으면 멈춰요');
ok(await fp() === F3, '그때도 아무것도 안 바뀌어요');
await db.exec(`drop schema storage cascade; update priv.countries set flag_url = null where id = 2;`);
// 흔적 ③: 진짜 이름 학생이 전쟁 역할을 고른 프로젝트는 05 로 표시 못 해요
const fake = (await db.query(`select id from priv.students where country_id = 2 order by id limit 1`)).rows[0].id;
const U = randomUUID();
await rpc(U, 'join_student', fake, '별빛');
await rpc(U, 'war_choose_role', 'chief');
await db.query(`update priv.students set name = '김철수' where id = ${fake}`);
const F4 = await fp();
ok(await fail(db.exec(R('05-mark-staging.sql')), '전쟁 역할'), '05: 진짜 학생이 전쟁 역할을 고른 곳이면 멈춰요');
ok(await fp() === F4 && (await db.query(`select to_regclass('priv.staging_marker') is null as none`)).rows[0].none, '표시 표도 안 생겨요');
await db.query(`update priv.students set name = '시험학생2-1' where id = ${fake}`);

// 표시 후: 지운다
await db.exec(R('05-mark-staging.sql'));
await db.exec(R('05-mark-staging.sql'));   // 두 번 실행해도 안전
ok((await db.query(`select count(*)::int n, max(project_ref) r from priv.staging_marker`)).rows[0].n === 1, '시험장 표시 1줄');
ok((await db.query(`select project_ref from priv.staging_marker`)).rows[0].project_ref === 'stagingtestref', '표시에 넣은 ref 가 남아요');
await db.exec(R('15-staging-reset.sql'));
const C1 = await counts();
ok(C1.s === 0 && C1.wu === 0 && C1.wt === 0, '표시 후 15번: 학생·전쟁 데이터 비움 (' + JSON.stringify(C1) + ')');
ok((await db.query(`select count(*)::int n from war.config`)).rows[0].n === 1, '전쟁 규칙 숫자(war.config)는 남아요');
ok((await db.query(`select phase, turn from public.game where id = 1`)).rows[0].phase === 0, '무역은 0단계로 처음부터');
ok((await db.query(`select count(*)::int n from priv.units`)).rows[0].n > 0 && (await db.query(`select count(*)::int n from priv.tiles`)).rows[0].n > 100, '무역 지도·시작 병력은 다시 준비돼요');
await db.exec(R('15-staging-reset.sql'));   // 두 번 실행해도 안전

// 표시가 있으면 시드는 예전 실명 명단이 있어도 통과
await db.query(`insert into priv.students(country_id, no, name) values (1, 99, '홍길동')`);
await db.exec(R('20-staging-seed.sql'));
const per2 = (await db.query(`select country_id c, count(*)::int n from priv.students group by 1 order by 1`)).rows.map(r => r.n);
ok(per2.join() === '5,4,4,4,4,4', '표시 후 시드는 예전 명단을 25명 가짜로 바꿔요');
await rpc(A, 'admin_login', 'loadtest-2026');
const r2 = await rpc(A, 'war_admin_import', '초기화');
ok(r2.countries === 6 && r2.units > 0, '초기화 뒤에도 전쟁 가져오기 OK');
// 부하 시험 도구도 본 서버 주소·키면 아무것도 보내지 않고 멈춰요 (네트워크 쓰기 전에 멈춤)
const runTool = (env, ...args) => { try { execFileSync(process.execPath, ['tools/war/load-test.mjs', ...args], { env: { ...process.env, ...env }, stdio: 'pipe', timeout: 20000 }); return 'exit0'; } catch (e) { return String(e.stderr || '') + String(e.stdout || ''); } };
const isReal = out => out.includes('본 서버(nation-server');
const jwt = o => 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify(o)).toString('base64url') + '.x';
for (const mode of ['--run', '--import', '--seed']) {
  ok(isReal(runTool({ LOAD_URL: `https://${REAL}.supabase.co`, LOAD_KEY: 'sb_publishable_x', LOAD_ADMIN_PW: 'x', LOAD_CONFIRM: '시험장' }, mode)), 'load-test ' + mode + ': 본 서버 주소면 멈춰요');
}
ok(isReal(runTool({ LOAD_URL: 'https://stagingtestref.supabase.co', LOAD_KEY: jwt({ role: 'anon', ref: REAL }), LOAD_ADMIN_PW: 'x' }, '--run')), 'load-test: 본 서버 키(JWT ref)면 멈춰요');
ctx.summary();
