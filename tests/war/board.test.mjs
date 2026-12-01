// 전자칠판 관전 모드 시험: headless Chrome으로 board.html?preview=1&admin=1 을 1920×1080으로 열어 확인한다
// 실행: node tests/war/board.test.mjs
// 확인: 화면 구성 · war_admin_board 사용 · 갱신을 여러 번 해도 확대/위치가 그대로 · 지도 판 요소가 다시 만들어지지 않음
//       · 「전체 보기」만 초기화 · 실패 표시 · 읽기 전용(버튼은 전체 보기 하나) · 실명 없음
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import puppeteer from 'puppeteer';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PORT = 5594;
const BASE = `http://localhost:${PORT}`;
const LONG = 120000;   // 미리보기 PGlite 초기 로딩(CDN + 덤프)은 오래 걸려요
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout, step = 500) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch { } await wait(step); }
  return null;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.css': 'text/css', '.png': 'image/png', '.gz': 'application/gzip', '.woff2': 'font/woff2' };
const nodeServer = createServer((req, res) => {
  const rel = normalize(decodeURIComponent(new URL(req.url, BASE).pathname)).replace(/^([/\\])+/, '');
  const f = join(ROOT, rel);
  if (!f.startsWith(ROOT) || !existsSync(f) || statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(f)] || 'application/octet-stream' });
  res.end(readFileSync(f));
});
nodeServer.listen(PORT);

const results = [];
const notes = [];
const ok = (name, pass, note = '') => {
  results.push(pass);
  console.log(`  ${pass ? '✔' : '✘'} ${name}${note ? ' — ' + note : ''}`);
};

try {
  const up = await until(async () => (await fetch(`${BASE}/app/war/board.html`)).ok, 10000, 300);
  const browser = up ? await puppeteer.launch({ channel: 'chrome', headless: true }) : null;
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080 });
  const keepVisible = () => { try { Object.defineProperty(document, 'hidden', { get: () => false, configurable: true }); Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true }); } catch { } };
  await page.evaluateOnNewDocument(keepVisible);
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !m.text().includes('favicon')) errors.push('console: ' + m.text()); });
  page.on('console', m => { if (m.type() !== 'error') notes.push(m.type() + ': ' + m.text().slice(0, 120)); });
  page.on('response', r => { if (r.status() === 404 && !r.url().includes('favicon')) errors.push('404: ' + r.url().replace(BASE, '')); });

  await page.goto(`${BASE}/app/war/board.html?preview=1&admin=1`, { waitUntil: 'domcontentloaded' });

  // 진단: war_admin_board가 이 미리보기 DB에서 호출되는지 (없어도 가짜 데이터로 화면은 떠요)
  const probeBoard = await page.evaluate(async () => {
    try {
      const r = await Promise.race([
        window.WarAPI.rpc('war_admin_board', {}).then(d => d && d.countries ? 'ok · 나라 ' + d.countries.length : 'ok(모양 다름)'),
        new Promise(res => setTimeout(() => res('60초 초과'), 60000)),
      ]);
      return r;
    } catch (e) { return 'ERR ' + (e.code || e.message); }
  });
  console.log('  (참고) war_admin_board: ' + probeBoard);

  // 1. 골격
  const shell = await until(() => page.evaluate(() => ({
    canvas: !!document.querySelector('.wb-map-canvas'),
    ov: !!document.querySelector('.wb-overlay'),
    top: !!document.querySelector('.wb-top'), cards: !!document.querySelector('.wb-cards'),
    ticker: !!document.querySelector('.wb-ticker'), zoom: !!document.querySelector('.wb-zoom'),
    net: !!document.querySelector('.wb-net'),
  })), LONG, 500);
  ok('골격', !!shell && shell.canvas && shell.ov && shell.top && shell.cards && shell.ticker && shell.zoom && shell.net,
    shell ? '' : '전자칠판 화면이 열리지 않았어요');

  // 2. 위 칸
  const top = await until(() => page.evaluate(() => {
    const t = document.querySelector('.wb-turn')?.textContent || '';
    return { t, m: t.match(/턴\s+\d+/), badge: document.querySelectorAll('.wb-badge').length,
      time: document.querySelector('.wb-time')?.textContent || '' };
  }), LONG, 500);
  ok('턴_표시', !!top.m, (top.t || '') + ' · 시간칸 ' + (top.time || ''));
  ok('상태_배지', top.badge === 3, `배지 ${top.badge}개 (일시정지·전투 잠금·전쟁)`);

  // 3. 카드 6장
  const cards = await until(() => page.evaluate(() => {
    const list = [...document.querySelectorAll('.wb-card')];
    return { n: list.length, text: list.map(c => c.textContent) };
  }), LONG, 500);
  ok('카드_6장', cards.n === 6, `카드 ${cards.n}장`);
  ok('카드_항목', cards.n === 6 && cards.text.every(t => t.includes('도시') && t.includes('코인') && t.includes('동맹') && t.includes('미션') && t.includes('종합 점수')));
  ok('점수_공식', cards.n === 6 && cards.text[0].includes('도시 + 코인÷10 + 동맹×3 + 미션'));

  // 4. 지도 그려짐
  const painted = await until(() => page.evaluate(() => {
    const cv = document.querySelector('.wb-map-canvas');
    const ctx = cv.getContext('2d');
    const img = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let colored = 0, total = 0;
    for (let i = 0; i < img.length; i += 4 * 97) {
      total++;
      const R = img[i], G = img[i + 1], B = img[i + 2];
      if (Math.max(R, G, B) - Math.min(R, G, B) > 34 && Math.max(R, G, B) > 60) colored++;
    }
    return colored / Math.max(1, total);
  }), LONG, 500);
  ok('지도_그려짐', painted > 0.04, `색 칸 비율 ${(painted || 0).toFixed(2)}`);

  // 5. 핵심: 확대한 뒤 갱신을 여러 번 해도 확대·위치가 그대로이고, 지도 판 요소가 다시 만들어지지 않아요
  const marker = await page.evaluate(() => {
    const cv = document.querySelector('.wb-map-canvas');
    cv.__wbMark = 'KEEP';                       // 같은 요소인지 표시
    const r = cv.getBoundingClientRect();
    cv.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: r.left + r.width * 0.6, clientY: r.top + r.height * 0.5, bubbles: true, cancelable: true }));
    return { mark: cv.__wbMark, r: { l: r.left, t: r.top, w: r.width, h: r.height } };
  });
  await wait(300);
  const zoomed = await page.evaluate(() => window.WarBoard.cam());
  ok('휠_확대', !!zoomed && zoomed.z > 0, `확대 z=${zoomed ? zoomed.z.toFixed(3) : '-'}`);
  const drag = await page.evaluate(async m => {
    const cv = document.querySelector('.wb-map-canvas');
    const x = m.r.l + m.r.w * 0.5, y = m.r.t + m.r.h * 0.5;
    cv.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: x, clientY: y, bubbles: true }));
    cv.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: x - 120, clientY: y - 60, bubbles: true }));
    cv.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: x - 120, clientY: y - 60, bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    return window.WarBoard.cam();
  }, marker);
  ok('끌기_이동', !!drag, `위치 x=${drag ? drag.x.toFixed(1) : '-'} y=${drag ? drag.y.toFixed(1) : '-'}`);

  const before = await page.evaluate(() => window.WarBoard.cam());
  for (let i = 0; i < 3; i++) { await page.evaluate(() => window.WarBoard.refresh()); await wait(700); }
  const after = await page.evaluate(() => ({
    cam: window.WarBoard.cam(),
    mark: document.querySelector('.wb-map-canvas').__wbMark,
    boards: document.querySelectorAll('.wb-map-canvas').length,
    attr: document.querySelector('.wb-map-canvas').getAttribute('data-wb-board'),
    mapKids: document.querySelectorAll('.wb-map canvas').length,
  }));
  const same = before && after.cam && Math.abs(before.z - after.cam.z) < 1e-9 && Math.abs(before.x - after.cam.x) < 1e-6 && Math.abs(before.y - after.cam.y) < 1e-6;
  ok('갱신_3회_확대위치_유지', same, `전 z=${before ? before.z.toFixed(3) : '-'} / 후 z=${after.cam ? after.cam.z.toFixed(3) : '-'}`);
  ok('지도판_요소_그대로', after.mark === 'KEEP' && after.boards === 1 && after.attr === '1' && after.mapKids === 2,
    `표시 ${after.mark} · 캔버스 ${after.boards}장 · 겹침 포함 ${after.mapKids}장`);

  // 6. 「전체 보기」를 눌렀을 때만 원래대로
  await page.evaluate(() => document.querySelector('.wb-zoom').click());
  await wait(400);
  const fitted = await page.evaluate(() => window.WarBoard.cam());
  ok('전체보기_버튼', !!fitted && Math.abs(fitted.z - (after.cam ? after.cam.z : 0)) > 1e-6,
    `전체 보기 z=${fitted ? fitted.z.toFixed(3) : '-'} (확대 전 z=${after.cam ? after.cam.z.toFixed(3) : '-'})`);

  // 7. 읽기 전용(전체 보기 버튼 하나) · 실명 없음 · 연결 표시 숨김
  const ui = await page.evaluate(() => ({
    buttons: document.querySelectorAll('button, input, select').length,
    realname: /별\d/.test(document.body.textContent || ''),
    netHidden: document.querySelector('.wb-net')?.hidden === true,
  }));
  ok('읽기전용', ui.buttons === 1, `버튼 ${ui.buttons}개 (전체 보기만)`);
  ok('실명없음', !ui.realname, '닉네임·실명이 화면에 없어요');
  ok('연결표시_숨김', ui.netHidden, '정상일 때 「연결 확인 중」이 숨겨져 있어요');

  // 8. 화면 맞춤 · 오류 없음
  const fit = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  ok('가로스크롤_없음', fit.sw <= fit.iw + 1, `문서 가로 ${fit.sw}px (화면 ${fit.iw}px)`);
  ok('오류_없음', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();
} catch (e) {
  ok('실행', false, (e.stack || e.message).split('\n')[0]);
} finally {
  nodeServer.close();
}
const fails = results.filter(p => !p).length;
if (fails || notes.length) for (const n of notes.slice(0, 12)) console.log('  (참고) ' + n);
console.log(fails ? `실패 ${fails}개` : '전체 통과');
process.exit(fails ? 1 : 0);
