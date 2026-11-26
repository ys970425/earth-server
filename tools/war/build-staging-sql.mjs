// 시험장(earth-server 프로젝트) 전용 SQL 만들기 → dist/war-install/staging/
// 실행: node tools/war/build-staging-sql.mjs   (본 서버용 dist/war-install/*.sql 과 섞이지 않게 staging 폴더에만 써요)
// 1) 10-staging-trade-install.sql : 무역 설치(supabase/trade_setup.sql) 그대로 + 시험장 표시
// 2) 20-staging-seed.sql          : 교사 비밀번호 + 가짜 학생 30명 + 무역 1턴 시작 (진짜 학생이 있으면 멈춰요)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url);
const OUT = new URL('dist/war-install/staging/', ROOT);
mkdirSync(OUT, { recursive: true });

const trade = readFileSync(new URL('supabase/trade_setup.sql', ROOT), 'utf8').replace(/\r\n/g, '\n');
const banner = `-- ★ 시험장(earth-server 프로젝트) 전용 ★ 실제 수업 프로젝트(nation-server)에는 실행하지 마세요.
-- 무역 게임 설치 전체(supabase/trade_setup.sql 과 같은 내용). 여러 번 실행해도 안전해요.
-- node tools/war/build-staging-sql.mjs 로 만들어져요. 직접 고치지 마세요.
`;
writeFileSync(new URL('10-staging-trade-install.sql', OUT), banner + trade);

const PW = 'loadtest-2026';
const per = [5, 5, 5, 5, 5, 5];
const values = [];
per.forEach((n, g) => { for (let i = 1; i <= n; i++) values.push(`(${g + 1}, ${i}, '시험학생${g + 1}-${i}')`); });
const D = '$' + '$';
const seed = `-- ★ 시험장(earth-server 프로젝트) 전용 ★ 학생 명단을 지우고 가짜 학생 30명으로 바꿔요.
-- 순서: 10-staging-trade-install.sql → 01-war-install.sql → 02-postcheck.sql → 이 파일 → (컴퓨터에서) load-test --import
-- 안전장치: 이름이 「시험학생」으로 시작하지 않는 학생이 있으면 (= 진짜 학생 명단이면) 아무것도 바꾸지 않고 멈춰요.

do ${D} begin
  if to_regclass('priv.students') is null then
    raise exception '무역 설치가 안 되어 있어요. 10-staging-trade-install.sql 을 먼저 실행하세요';
  end if;
  if exists (select 1 from priv.students where name not like '시험학생%') then
    raise exception '진짜 학생 명단이 있어요! 여기는 시험장이 아닌 것 같아요. 아무것도 바꾸지 않고 멈춰요.';
  end if;
end ${D};

-- 교사 비밀번호 (시험장 전용 임시 값. 바꾸고 싶으면 아래 글자만 바꾸고, load-test.config.json 의 adminPassword 도 같게)
select priv.set_admin_password('${PW}');

-- 가짜 학생 30명: 6개 나라 × 5명 (닉네임은 시험 도구가 입장하면서 정해요)
delete from priv.pairing_requests where true;
delete from priv.reflections where true;
delete from priv.students where true;
insert into priv.students(country_id, no, name) values
${values.join(',\n')};

-- 무역 게임 1단계 · 1턴 상태로 (전쟁 가져오기가 되는 상태)
update public.game set phase = greatest(phase, 1), turn = greatest(turn, 1) where id = 1;
select priv.bump_game();

select count(*) as 가짜_학생수, (select phase from public.game where id = 1) as 단계, (select turn from public.game where id = 1) as 턴 from priv.students;
`;
writeFileSync(new URL('20-staging-seed.sql', OUT), seed);
console.log(`dist/war-install/staging/ 저장: 10-staging-trade-install.sql ${(trade.length / 1024).toFixed(0)}KB · 20-staging-seed.sql (학생 ${values.length}명)`);
