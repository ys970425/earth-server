// 전쟁 앱 주소로 바로 들어오기: 나라 → 자리(닉네임) → 연결 → 역할 고르기. 이미 연결된 학생은 그대로.
// 실행: npm run test:war:entry   (미리보기 DB가 필요해요: npm run war:preview)
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PORT = 5596, BASE = `http://localhost:${PORT}`;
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
const browser = await puppeteer.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 768 });
  const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.evaluateOnNewDocument(() => { Object.defineProperty(document, 'hidden', { get: () => false, configurable: true }); });
  await page.goto(`${BASE}/app/war/index.html?preview=1&entry=1`, { waitUntil: 'domcontentloaded' });
  console.log('— 무역 앱을 거치지 않고 전쟁 앱 주소로 바로 입장');
  ok(!!await until(() => page.$('.war-pick-btn[data-country]'), 120000, 500), '아직 연결 안 된 기기는 나라 고르기 화면이 뜸');
  ok((await page.$$('.war-pick-btn[data-country]')).length === 6, '나라 6개');
  await page.click('.war-pick-btn[data-country="1"]');
  ok(!!await until(() => page.$('.war-seat'), 15000), '나라를 누르면 자리 목록');
  const seats = await page.$$eval('.war-seat', b => b.map(x => ({ id: x.dataset.seat, off: x.disabled, text: x.textContent })));
  ok(seats.length >= 4 && seats.filter(s => !s.off).length >= 1, `자리 ${seats.length}개, 빈 자리 ${seats.filter(s => !s.off).length}개`);
  ok(seats.some(s => s.off && /들어와 있어요/.test(s.text)), '이미 들어온 친구 자리는 회색(눌러도 안 됨)');
  const free = seats.find(s => !s.off);
  await page.click(`.war-seat[data-seat="${free.id}"]`);
  const needNick = await until(() => page.$('#war-nick-in'), 4000, 200);
  if (needNick) {
    await page.type('#war-nick-in', '새싹이');
    await page.click('#war-nick-ok');
  }
  ok(!!await until(() => page.$('.war-pick-card'), 60000, 500), '자리를 고르면 바로 역할 고르기 화면으로 감');
  const me = await page.evaluate(async () => WarAPI.rpc('war_me'));
  ok(me.country && me.country.id === 1, '1번 나라 학생으로 연결됨');
  const again = await page.evaluate(async () => WarAPI.rpc('war_entry_me'));
  ok(again.status === 'joined', '연결 상태: joined');
  ok(errors.length === 0, '콘솔 오류 없음', errors.slice(0, 2).join(' | '));
} finally { await browser.close(); server.close(); }
console.log(fails ? `실패 ${fails}개` : '전체 통과');
process.exit(fails ? 1 : 0);
