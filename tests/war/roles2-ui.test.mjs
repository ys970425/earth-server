// 역할 고르기 큰 카드 · 역할 2개 · 위쪽 역할 바 전환 · 합참의장은 모든 역할 (가짜 미리보기, 1366×768)
// 실행: npm run test:war:roles2-ui
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PORT = 5594, BASE = `http://localhost:${PORT}`;
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout, step = 250) { const end = Date.now() + timeout; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch { } await wait(step); } return null; }
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png', '.gz': 'application/gzip', '.woff2': 'font/woff2' };
const server = createServer((req, res) => {
  const rel = normalize(decodeURIComponent(new URL(req.url, BASE).pathname)).replace(/^([/\\])+/, '');
  const f = join(ROOT, rel);
  if (!f.startsWith(ROOT) || !existsSync(f) || statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(f)] || 'application/octet-stream' }); res.end(readFileSync(f));
}).listen(PORT);

let fails = 0;
const ok = (c, m, note = '') => { console.log(`  ${c ? '✔' : '✘'} ${m}${note ? ' — ' + note : ''}`); if (!c) fails++; };
const ROLE_KEY = { 육군: 'army', 해군: 'navy', 공군: 'air', 공병: 'engineer', 합동참모의장: 'chief' };
const browser = await puppeteer.launch({ channel: 'chrome', headless: true });
try {
  async function open(qs) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 768 });
    const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.evaluateOnNewDocument(() => { Object.defineProperty(document, 'hidden', { get: () => false, configurable: true }); });
    await page.goto(`${BASE}/app/war/index.html?${qs}`, { waitUntil: 'domcontentloaded' });
    return { page, errors };
  }
  const cards = page => page.$$eval('.war-pick-card', c => c.map(x => ({ role: x.dataset.role, off: x.disabled, mine: x.classList.contains('mine'), taken: x.classList.contains('taken'), text: x.textContent })));
  const barInfo = page => page.$$eval('.war-role-btn:not(.war-role-add)', b => b.map(x => ({ n: x.textContent.replace(/[^가-힣]/g, ''), off: x.disabled, on: x.classList.contains('on'), my: x.classList.contains('my') })));

  console.log('— 1. 역할이 없는 학생: 큰 카드로 고르기 (최대 2개)');
  {
    const { page, errors } = await open('preview=1&as=1');
    ok(!!await until(() => page.$('.war-pick-card'), 120000, 500), '역할 고르기 화면(큰 카드)이 뜸');
    let c = await cards(page);
    ok(c.length === 5, `카드 5개 (${c.map(x => x.role).join(',')})`);
    ok(/내 역할을 골라요 · 최대 2개/.test(await page.$eval('.war-picker h2', e => e.textContent)), '제목: 「내 역할을 골라요 · 최대 2개」');
    ok(await page.$eval('#war-role-bar', e => e.style.display === 'none'), '고르는 동안 위쪽 역할 바는 숨김');
    ok(!(await page.$('#war-start-btn')), '아직 하나도 안 골랐으면 「시작하기」 없음');
    const firstRole = c.find(x => !x.off && x.role !== 'chief').role;   // (의장은 모든 역할을 쓸 수 있어서, 여기서는 의장이 아닌 두 역할을 골라요)
    await page.click(`.war-pick-card[data-role="${firstRole}"]`);
    await until(async () => (await cards(page)).some(x => x.mine), 20000);
    c = await cards(page);
    const f = c.find(x => x.role === firstRole);
    ok(f.mine && /내가 골랐어요/.test(f.text) && !f.off, '고른 카드는 「✓ 내가 골랐어요」 · 다시 누르면 해제할 수 있게 눌림');
    ok(!!await page.$('#war-start-btn'), '하나 고르면 「시작하기」가 생김 (하나만 골라도 시작 가능)');
    ok(c.filter(x => !x.mine && !x.off).length >= 1, '아직 한 개 더 고를 수 있음');
    const second = c.find(x => !x.mine && !x.off && x.role !== 'chief' && x.role !== 'engineer').role;
    await page.click(`.war-pick-card[data-role="${second}"]`);
    ok(!!await until(async () => (await page.$('.war-pick-card')) === null && (await page.$$('.war-role-btn')).length >= 5, 30000), '2개를 다 고르면 바로 게임 화면(역할 바)으로 넘어감');
    const bar = await barInfo(page);
    ok(bar.filter(b => !b.off).length === 2, `역할 바에서 누를 수 있는 것은 내 두 역할뿐 (${bar.filter(b => !b.off).map(b => b.n).join('/')})`);
    ok(bar.filter(b => b.on).length === 1 && bar.filter(b => b.my).length === 1, '지금 쓰는 역할 1개(켜짐) + 다른 내 역할 1개');
    ok(!(await page.$('.war-role-add')), '2개 다 골랐으니 「역할 더」 버튼 없음');
    const before = bar.find(b => b.on).n;
    await page.evaluate(() => document.querySelector('.war-role-btn.my').click());
    await until(async () => (await barInfo(page)).find(b => b.on).n !== before, 8000);
    const after = await barInfo(page);
    ok(after.filter(b => b.on).length === 1 && after.find(b => b.on).n !== before, `다른 역할을 누르면 그 역할이 켜짐 (${before} → ${after.find(b => b.on).n})`);
    await wait(500);
    const me = await page.evaluate(async () => WarAPI.rpc('war_me'));
    ok(me.my_roles.length === 2 && me.role === ROLE_KEY[after.find(b => b.on).n], '서버에도 지금 쓰는 역할이 바뀌어 저장됨', me.role);
    ok(errors.length === 0, '콘솔 오류 없음', errors.slice(0, 2).join(' | '));
    await page.close();
  }

  console.log('— 2. 하나만 고르고 시작 → 나중에 「역할 더」로 두 번째');
  {
    const { page, errors } = await open('preview=1&as=2');
    await until(() => page.$('.war-pick-card'), 120000, 500);
    const c = await cards(page);
    const r = c.find(x => !x.off && x.role !== 'engineer').role;
    await page.click(`.war-pick-card[data-role="${r}"]`);
    await until(() => page.$('#war-start-btn'), 20000);
    await page.click('#war-start-btn');
    ok(!!await until(async () => (await page.$('.war-pick-card')) === null && !!(await page.$('.war-role-add')), 20000), '시작하기 → 게임 화면, 위쪽에 「역할 더」 버튼이 있음');
    await page.click('.war-role-add');
    ok(!!await until(() => page.$('.war-pick-card'), 10000), '「역할 더」를 누르면 다시 고르기 화면');
    const c2 = await cards(page);
    ok(c2.find(x => x.role === r).mine && c2.filter(x => x.mine).length === 1, '이미 고른 역할은 「내가 골랐어요」로 남아 있음');
    await page.click(`.war-pick-card[data-role="${r}"]`);
    ok(!!await until(async () => (await cards(page)).every(x => !x.mine) && !(await page.$('#war-start-btn')), 15000), '내가 고른 카드를 다시 누르면 해제됨 (시작하기도 사라짐)');
    ok(errors.length === 0, '콘솔 오류 없음', errors.slice(0, 2).join(' | '));
    await page.close();
  }

  console.log('— 3. 합동참모의장은 모든 역할 메뉴에 언제나 접근');
  {
    const { page, errors } = await open('preview=1&as=1:chief');
    ok(!!await until(() => page.$$('.war-role-btn').then(a => a.length >= 5), 120000, 500), '의장 화면(역할 바)이 뜸');
    const bar = await barInfo(page);
    ok(bar.length === 5 && bar.every(b => !b.off), '역할 바 5개 모두 눌러 볼 수 있음');
    await page.evaluate(() => [...document.querySelectorAll('.war-role-btn')].find(b => /공병/.test(b.textContent)).click());
    await wait(500);
    const nav = await page.$$eval('.war-nav-btn', b => b.map(x => x.textContent));
    ok(nav.includes('건설'), '공병을 누르면 공병 메뉴(건설)가 나옴: ' + nav.join(','));
    await page.evaluate(() => [...document.querySelectorAll('.war-role-btn')].find(b => /의장/.test(b.textContent)).click());
    await wait(400);
    ok((await page.$$eval('.war-nav-btn', b => b.map(x => x.textContent))).includes('예산'), '의장으로 돌아오면 예산 메뉴');
    ok(errors.length === 0, '콘솔 오류 없음', errors.slice(0, 2).join(' | '));
    await page.close();
  }
} finally { await browser.close(); server.close(); }
console.log(fails ? `실패 ${fails}개` : '전체 통과');
process.exit(fails ? 1 : 0);
