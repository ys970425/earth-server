// 전자칠판 관전 모드 시험: headless Chrome으로 board.html?preview=1 (가짜 데이터)를 1920×1080으로 열어 확인한다
// 실행: node tests/war/board.test.mjs
// board.html은 읽기 전용(버튼 없음)이고, 데이터는 war_poll(학생 눈 미리보기) + state.json(가짜 데이터)만 읽어요.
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
const LONG = 120000;   // 미리보기 PGlite 초기 로딩(CDN + 5.7MB)은 오래 걸려요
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
  await page.setViewport({ width: 1920, height: 1080 });   // 전자칠판 크기
  const keepVisible = () => { try { Object.defineProperty(document, 'hidden', { get: () => false, configurable: true }); Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true }); } catch { } };
  await page.evaluateOnNewDocument(keepVisible);
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !m.text().includes('favicon')) errors.push('console: ' + m.text()); });
  page.on('console', m => { if (m.type() !== 'error') notes.push(m.type() + ': ' + m.text().slice(0, 120)); });
  page.on('response', r => { if (r.status() === 404 && !r.url().includes('favicon')) errors.push('404: ' + r.url().replace(BASE, '')); });

  await page.goto(`${BASE}/app/war/board.html?preview=1`, { waitUntil: 'domcontentloaded' });

  // 도달성 확인: 필요한 정적 파일이 이 주소에서 200인지
  const probe = await page.evaluate(async () => {
    const st = await fetch('preview/state.json').then(r => r.status).catch(e => 'ERR:' + e.message);
    const gz = await fetch('preview/db.tar.gz', { method: 'GET' }).then(r => r.status).catch(e => 'ERR:' + e.message);
    return { st, gz };
  });
  console.log('  (참고) state.json ' + probe.st + ' · db.tar.gz ' + probe.gz);
  // 진단 1: PGlite CDN import이 되는지 (60초 안에)
  const probePg = await page.evaluate(async () => {
    try {
      const t0 = Date.now();
      await Promise.race([
        import('https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.5.15/dist/index.js'),
        new Promise((_, rej) => setTimeout(() => rej(new Error('import 60초 초과')), 60000)),
      ]);
      return 'import ok ' + (Date.now() - t0) + 'ms';
    } catch (e) { return 'ERR ' + (e.message || e); }
  });
  console.log('  (참고) PGlite ' + probePg);
  // 진단 2: war_me가 60초 안에 답하는지 (미리보기 DB 초기화 포함)
  const probeRpc = await page.evaluate(async () => {
    try {
      const m = await import('./js/war-preview-db.js');
      return await Promise.race([
        m.rpc('war_me').then(() => 'war_me ok'),
        new Promise(r => setTimeout(() => r('war_me 60초 초과 — 초기화가 멈춤'), 60000)),
      ]);
    } catch (e) { return 'ERR ' + (e.code || e.message); }
  });
  console.log('  (참고) ' + probeRpc);

  // 1. 골격이 뜬다 (미리보기 DB 준비에 오래 걸려요)
  const shell = await until(() => page.evaluate(() => ({
    canvas: !!document.querySelector('.wb-map-canvas'),
    ov: !!document.querySelector('.wb-overlay'),
    top: !!document.querySelector('.wb-top'),
    cards: !!document.querySelector('.wb-cards'),
    ticker: !!document.querySelector('.wb-ticker'),
  })), LONG, 500);
  ok('골격', !!shell && shell.canvas && shell.ov && shell.top && shell.cards && shell.ticker,
    shell ? '' : '전자칠판 화면이 열리지 않았어요');

  // 2. 위 칸: 턴 번호와 남은 시간
  const top = await until(() => page.evaluate(() => {
    const t = document.querySelector('.wb-turn')?.textContent || '';
    const time = document.querySelector('.wb-time')?.textContent || '';
    return { t, time, m: t.match(/턴\s+\d+/), badge: document.querySelectorAll('.wb-badge').length };
  }), LONG, 500);
  ok('턴_표시', !!top.m, (top.t || '') + ' · 시간칸: ' + (top.time || ''));
  ok('상태_배지', top.badge === 3, `배지 ${top.badge}개 (일시정지·전투 잠금·전쟁)`);

  // 3. 나라별 카드 6장: 이름·도시 수·코인·동맹·미션·종합 점수
  const cards = await until(() => page.evaluate(() => {
    const list = [...document.querySelectorAll('.wb-card')];
    return { n: list.length, text: list.map(c => c.textContent) };
  }), LONG, 500);
  ok('카드_6장', cards.n === 6, `카드 ${cards.n}장`);
  ok('카드_항목', cards.n === 6 && cards.text.every(t => t.includes('도시') && t.includes('코인') && t.includes('동맹') && t.includes('미션') && t.includes('종합 점수')), '도시·코인·동맹·미션·종합 점수');
  // 종합 점수 공식이 카드에 적혀 있어요
  ok('점수_공식', cards.n === 6 && cards.text[0].includes('도시 + 코인÷10 + 동맹×3 + 미션'), '카드 아래 공식 문구');

  // 4. 지도가 실제로 그려졌나 (나라 색 픽셀이 충분히 있는지)
  const painted = await until(() => page.evaluate(() => {
    const cv = document.querySelector('.wb-map-canvas');
    if (!cv) return null;
    const ctx = cv.getContext('2d');
    const img = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let colored = 0, total = 0;
    for (let i = 0; i < img.length; i += 4 * 97) {
      total++;
      const R = img[i], G = img[i + 1], B = img[i + 2];
      const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
      if (mx - mn > 34 && mx > 60) colored++;
    }
    return { colored, total, ratio: colored / Math.max(1, total) };
  }), LONG, 500);
  ok('지도_그려짐', !!painted && painted.ratio > 0.04, `색 칸 비율 ${(painted ? painted.ratio : 0).toFixed(2)}`);

  // 5. 읽기 전용: 버튼이 하나도 없어야 해요
  const readOnly = await page.evaluate(() => ({
    buttons: document.querySelectorAll('button, input, select').length,
    names: (document.body.textContent || '').includes('학생'),
  }));
  ok('읽기전용', readOnly.buttons === 0, `버튼·입력칸 ${readOnly.buttons}개`);
  ok('실명없음', !readOnly.names, '화면 글자에 「학생」이 안 나와요 (나라 이름만)');

  // 6. 사건 띠: 조용한 안내라도 항상 보여요
  const ticker = await page.evaluate(() => {
    const box = document.querySelector('.wb-ticker');
    return { has: !!box, quiet: !!document.querySelector('.wb-ticker .quiet'), run: !!document.querySelector('.wb-ticker .run') };
  });
  ok('사건_띠', ticker.has && (ticker.quiet || ticker.run), ticker.quiet ? '아직 사건 없음 안내' : '사건 흐름');

  // 7. 1920×1080에서 가로 스크롤 없음 + 콘솔 오류 없음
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
