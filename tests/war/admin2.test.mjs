// 관제실 고침: 전쟁 관제실에서 바로 교사 로그인(무역 관제실 링크 404 없앰) · 병과 지급 기록 표시 · 시작된 게임은 「게임 지우기」를 한 번 더 입력해야 가져오기
// 실행: npm run test:war:admin2  (화면 부분은 미리보기 DB 필요: npm run war:preview)
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createDb, seedTradeState } from './helpers.mjs';

const ctx = await createDb();
const { db, rpc, ok, fail } = ctx;
const seed = await seedTradeState(ctx);
for (const f of ['schema.sql', 'config.sql', 'functions.sql']) await db.exec(readFileSync(new URL('../../supabase/war/' + f, import.meta.url), 'utf8'));

console.log('— 교사 로그인 (무역 관제실 없이)');
const T = randomUUID();
ok(await fail(rpc(T, 'war_admin_login', '틀린비번'), 'WRONG'), '틀린 비밀번호는 거절');
ok((await rpc(T, 'war_admin_login', 'test-pw')).ok === true, '맞는 비밀번호로 교사 로그인');
ok(Array.isArray((await rpc(T, 'war_admin_grants')).grants), '로그인한 기기는 관제실 함수를 쓸 수 있음');
ok(await fail(rpc(seed.students[0].uid, 'war_admin_grants'), 'NOT_ADMIN'), '학생 기기는 여전히 관제실 함수 거절');

console.log('— 시작된 게임은 「게임 지우기」 한 번 더');
await rpc(T, 'war_admin_import', '초기화');
const g0 = await rpc(T, 'war_admin_grants');
ok(g0.started === false, '가져온 직후(아무도 안 움직임)는 started=false');
ok(g0.grants.length >= 6, '병과 지급 기록이 서버에 있음: ' + g0.grants.length + '줄');
ok((await rpc(T, 'war_admin_import', '초기화', null)).countries > 0, '시작 전에는 「게임 지우기」 없이 가져오기 가능');
await rpc(seed.students[0].uid, 'war_choose_role', 'army');
ok((await rpc(T, 'war_admin_grants')).started === true, '학생이 역할을 고르면 started=true');
ok(await fail(rpc(T, 'war_admin_import', '초기화', null), 'NEED_ERASE'), '시작된 게임: 「게임 지우기」 없으면 거절');
ok(await fail(rpc(T, 'war_admin_import', '초기화', '초기화'), 'NEED_ERASE'), '엉뚱한 낱말도 거절');
ok((await db.query('select count(*)::int n from war.roles')).rows[0].n === 1, '거절됐으니 학생이 고른 역할은 그대로');
ok(!!(await rpc(T, 'war_admin_import', '초기화', '게임 지우기')).countries, '「게임 지우기」를 입력하면 가져오기');
ok((await db.query('select count(*)::int n from war.roles')).rows[0].n === 0, '가져온 뒤 역할 기록 초기화');
await db.query('update war.game set turn = turn + 1 where id = 1');
ok((await rpc(T, 'war_admin_grants')).started === true, '가져온 뒤 턴이 올라가면 started=true');

console.log('— 관제실 화면');
const puppeteer = (await import('puppeteer')).default;
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PORT = 5597, BASE = `http://localhost:${PORT}`;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png', '.gz': 'application/gzip', '.woff2': 'font/woff2' };
const server = createServer((req, res) => {
  const rel = normalize(decodeURIComponent(new URL(req.url, BASE).pathname)).replace(/^([/\\])+/, '');
  const f = join(ROOT, rel);
  if (!f.startsWith(ROOT) || !existsSync(f) || statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(f)] || 'application/octet-stream' }); res.end(readFileSync(f));
}).listen(PORT);
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout, step = 250) { const end = Date.now() + timeout; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch { } await wait(step); } return null; }
const browser = await puppeteer.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${BASE}/app/war/admin.html?preview=1`, { waitUntil: 'domcontentloaded' });
  ok(!!await until(() => page.$('.war-admin'), 120000, 500), '관제실 화면이 뜸');
  const rows = await page.$$eval('.war-admin table.war-table tr', r => r.length);
  const gtext = await page.evaluate(() => [...document.querySelectorAll('.war-admin .panel')].find(p => /병과 지급 결과/.test(p.textContent)).textContent);
  ok(!/기록이 없어요/.test(gtext) && /지급|건너뜀/.test(gtext), '「병과 지급 결과」 표에 지급 기록이 보임 (예전에는 늘 「기록이 없어요」)');
  const links = await page.$$eval('a', a => a.map(x => x.getAttribute('href')));
  ok(!links.some(h => /trade\/admin\.html/.test(h || '')), '「무역 관제실로」 링크가 없음 (배포본에서 404)');
  ok(errors.length === 0, '콘솔 오류 없음', errors.slice(0, 2).join(' | '));
} finally { await browser.close(); server.close(); }
ctx.summary();
