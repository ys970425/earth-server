// 렉 흉내 화면 시험 (모든 요청 3초 지연, 가짜 미리보기 1366×768)
// ① 역할 고르기: 누르면 「고르는 중…」 잠금 · 중복 클릭 무시 · 다른 친구가 먼저 고르면 알림 없이 「다른 친구가 먼저 골랐어요」
// ② 지도 행동: 이동 중 다른 칸을 눌러도 한 번만 이동 · 지휘권 버튼 두 번 눌러도 한 번 · 실패하면 화면 안 짧은 안내
// ③ 관제실 「지원·기록」: 교사 지원(수량 버튼) → 금고 표·기록에 「교사 지원」 · 나라별 거르기 · 「전자칠판 열기」 버튼
// 어디에서도 알림 창(alert/confirm 등)이 뜨면 실패예요.
// 실행: npm run test:war:lag-ui   (먼저 npm run war:preview)
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PORT = 5597, BASE = `http://localhost:${PORT}`;
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout, step = 200) { const end = Date.now() + timeout; while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch { } await wait(step); } return null; }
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
let dialogs = 0;
async function open(path, qs) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 768 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { dialogs++; d.dismiss().catch(() => {}); });
  await page.evaluateOnNewDocument(() => { Object.defineProperty(document, 'hidden', { get: () => false, configurable: true }); });
  await page.goto(`${BASE}/app/war/${path}?${qs}`, { waitUntil: 'domcontentloaded' });
  return { page, errors };
}
const sql = (page, text, params = []) => page.evaluate(async (t, p) => (await import('/app/war/js/war-preview-db.js')).testSql(t, p), text, params);
const cards = page => page.$$eval('.war-pick-card', c => c.map(x => ({ role: x.dataset.role, off: x.disabled, mine: x.classList.contains('mine'), taken: x.classList.contains('taken'), busy: x.classList.contains('busy'), text: x.textContent })));

try {
  console.log('— 1. 역할 고르기 (요청마다 3초 지연)');
  {
    const { page, errors } = await open('index.html', 'preview=1&as=1&slow=3000');
    ok(!!await until(() => page.$('.war-pick-card'), 150000, 500), '역할 카드가 뜸');
    const others = await sql(page, `select s.id from priv.students s where s.country_id = 1 and s.uid is distinct from current_setting('request.uid')::uuid order by s.id`);
    // (a) 다른 친구가 이미 고른 역할은 처음부터 회색: 공군을 다른 친구가 고른 뒤 화면이 받아 오면 눌러지지 않아요
    await sql(page, `insert into war.roles(student, country, role, slot, active) values ($1, 1, 'air', 1, true)`, [others[0].id]);
    ok(!!await until(async () => (await cards(page)).find(c => c.role === 'air')?.off, 30000), '다른 친구가 고른 역할(공군)은 회색 · 누를 수 없음');
    // (b) 누르면 답이 올 때까지 「고르는 중…」 잠금 + 중복 클릭 무시
    await page.click('.war-pick-card[data-role="army"]');
    await wait(300);
    let c = await cards(page);
    const army = c.find(x => x.role === 'army');
    ok(army.busy && /고르는 중/.test(army.text), '누른 카드: 「고르는 중…」');
    ok(c.every(x => x.off), '답을 기다리는 동안 모든 카드 잠금 (중복 클릭 막기)');
    await page.$eval('.war-pick-card[data-role="army"]', b => b.click());
    await page.$eval('.war-pick-card[data-role="navy"]', b => b.click());
    ok(!!await until(async () => (await cards(page)).find(x => x.role === 'army')?.mine, 20000), '3초 뒤 육군이 내 역할이 됨');
    await wait(4000);
    const mine = await sql(page, `select r.role from war.roles r join priv.students s on s.id = r.student where s.uid = current_setting('request.uid')::uuid order by r.role`);
    ok(mine.map(r => r.role).join(',') === 'army', '잠금 중에 누른 카드(육군 한 번 더·해군)는 서버로 가지 않았어요 (' + mine.map(r => r.role).join(',') + ')');
    // (c) 거의 동시에: 내 화면은 아직 모르는데 다른 친구가 해군을 먼저 고름 → 알림 없이 조용히 고치고 카드 위에 작은 안내
    await sql(page, `insert into war.roles(student, country, role, slot, active) values ($1, 1, 'navy', 1, true)`, [others[1].id]);
    await page.$eval('.war-pick-card[data-role="navy"]', b => b.click());
    ok(!!await until(() => page.$eval('.war-pick-card[data-role="navy"]', b => (b.querySelector('.pc-lost')?.textContent || '')).then(t => t.includes('다른 친구가 먼저 골랐어요')), 20000),
      '서버가 거절하면 해군 카드 위에 「다른 친구가 먼저 골랐어요」');
    c = await cards(page);
    ok(c.find(x => x.role === 'navy').off && c.find(x => x.role === 'navy').taken, '해군 카드는 바로 회색(최신 상태로 다시 그림)');
    ok(!(await page.$('.war-picker .war-msg')), '빨간 오류 상자도 없어요');
    ok(dialogs === 0, '알림 창 0번');
    ok(!errors.length, '스크립트 오류 없음', errors.join(' | '));
    await page.close();
  }

  console.log('— 2. 지도 행동 (요청마다 3초 지연)');
  {
    const { page, errors } = await open('index.html', 'preview=1&as=1:army&slow=3000');
    ok(!!await until(() => page.$('.war-units-list .war-unit-row'), 150000, 500), '지도와 내 병력 목록이 뜸');
    await sql(page, `update war.units set moves_left = 3 where country = 1 and commander = 'army'`);
    await sql(page, `update war.game set paused = false, combat_on = true where id = 1`);
    // 병력 고르기 → 갈 수 있는 칸 두 곳을 연달아 누르기 (렉 때 학생이 여러 번 누르는 상황)
    const unitsOf = () => sql(page, `select id, tile_id, moves_left, commander from war.units where country = 1 and commander = 'army' and kind not in ('worker','scout') order by id`);
    const before = await unitsOf();
    await page.evaluate(() => document.querySelector('.war-units-list .war-unit-row').click());
    const pts = await until(() => page.evaluate(() => {
      const m = WarTest.map(), S = WarTest.state(); if (!m || !S.selUnit) return null;
      const ids = [...m.st.hint]; if (ids.length < 2) return null;
      const r = document.querySelector('canvas.hexmap').getBoundingClientRect();
      const out = [];
      for (const id of ids) {
        const [wx, wy] = m.center(id), x = r.left + (wx - m.st.cam.x) * m.st.cam.z, y = r.top + (wy - m.st.cam.y) * m.st.cam.z;
        if (x > r.left + 20 && x < r.right - 20 && y > r.top + 20 && y < r.bottom - 20) out.push({ id, x, y });
      }
      return out.length >= 2 ? { unit: S.selUnit, pts: out } : null;
    }), 20000);
    ok(!!pts, '갈 수 있는 칸 표시를 찾음');
    if (pts) {
      const [p1, p2] = pts.pts;
      await page.mouse.click(p1.x, p1.y);
      await wait(250);
      ok(!!await page.$('#war-busy'), '누르면 「처리하는 중…」 표시');
      await page.mouse.click(p2.x, p2.y);   // 답을 기다리는 중 두 번째 칸 누르기
      await until(async () => !(await page.$('#war-busy')), 20000);
      await wait(500);
      const after = await unitsOf();
      const u0 = before.find(u => u.id === pts.unit), u1 = after.find(u => u.id === pts.unit);
      ok(u1.tile_id === p1.id, '첫 번째로 누른 칸으로 한 번만 이동 (두 번째 누름은 무시)', `칸 ${u0.tile_id}→${u1.tile_id} (기대 ${p1.id})`);
      ok(after.filter(u => u.id !== pts.unit).every(u => before.find(b => b.id === u.id).tile_id === u.tile_id), '다른 병력은 그대로');
      const shown = await page.evaluate(id => WarTest.state().units.find(u => u.id === id)?.tile, pts.unit);
      ok(shown === p1.id, '화면의 병력 위치 = 서버 위치 (늦게 온 옛 답이 덮어쓰지 않음)');
      await wait(8000);   // 받기(4초+3초 지연)가 한두 번 더 돌아도
      ok((await page.evaluate(id => WarTest.state().units.find(u => u.id === id)?.tile, pts.unit)) === p1.id, '몇 초 뒤에도 병력이 되돌아가지 않아요');
    }
    // 지휘권 넘기기 버튼을 연달아 두 번
    const target = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.war-unit-row')].find(r => r.querySelector('.row button'));
      const b = row && [...row.querySelectorAll('.row button')].find(x => x.textContent === '해군');
      if (!b) return null; b.click(); b.click(); return true;
    });
    ok(!!target, '지휘권 「해군」 버튼을 두 번 연달아 누름');
    await until(async () => !(await page.$('#war-busy')), 20000);
    await wait(500);
    const navyNow = await sql(page, `select count(*)::int n from war.units where country = 1 and commander = 'navy' and kind not in ('worker','scout')`);
    const navyBefore = before.length;   // (육군 병력 수 — 해군으로 넘어간 건 1부대여야 해요)
    const armyNow = (await unitsOf()).length;
    ok(armyNow === navyBefore - 1, '지휘권은 한 번만 넘어감 (육군 ' + navyBefore + '→' + armyNow + ', 해군 ' + navyNow[0].n + ')');
    ok(!(await page.$('#side .war-msg')), '중복 누름으로 오류 안내가 생기지 않음');
    // 실패하면 알림 창 없이 화면 안에 짧은 안내: 일시정지 중에 이동해 보기
    await sql(page, `update war.game set paused = true where id = 1`);
    await page.evaluate(() => document.querySelector('.war-units-list .war-unit-row').click());
    const p3 = await until(() => page.evaluate(() => {
      const m = WarTest.map(), S = WarTest.state(); if (!m || !S.selUnit) return null;
      const r = document.querySelector('canvas.hexmap').getBoundingClientRect();
      for (const id of m.st.hint) {
        const [wx, wy] = m.center(id), x = r.left + (wx - m.st.cam.x) * m.st.cam.z, y = r.top + (wy - m.st.cam.y) * m.st.cam.z;
        if (x > r.left + 20 && x < r.right - 20 && y > r.top + 20 && y < r.bottom - 20) return { x, y };
      }
      return null;
    }), 20000);
    if (p3) {
      await page.mouse.click(p3.x, p3.y);
      ok(!!await until(() => page.$eval('#side .war-msg', e => e.textContent).then(t => t.includes('멈춘')), 20000), '실패하면 화면 안에 「지금은 잠깐 멈춘 시간이에요」');
    } else ok(false, '일시정지 시험용 칸을 찾지 못함');
    await sql(page, `update war.game set paused = false where id = 1`);
    ok(dialogs === 0, '알림 창 0번');
    ok(!errors.length, '스크립트 오류 없음', errors.join(' | '));
    await page.close();
  }

  console.log('— 3. 관제실 「지원·기록」 탭');
  {
    const { page, errors } = await open('admin.html', 'preview=1&slow=1500');
    ok(!!await until(() => page.$('#tab-support'), 150000, 500), '탭 2개: 「연결 관리」·「지원·기록」');
    ok(await page.$eval('#tab-conn', e => e.textContent) === '연결 관리', '「연결 관리」 탭');
    ok(!!await page.$('#admin-conn #open-board'), '「연결 관리」에 「전자칠판 열기」 버튼');
    ok(!!await until(() => page.$('#admin-conn #admin-turn'), 20000), '「연결 관리」에 턴·일시정지·전투 잠금·자동 넘김');
    ok(!!await page.$('#admin-conn #import-students') && !!(await page.$$('#admin-conn .war-role-sel')).length, '「연결 관리」에 가져오기·학생·역할');
    const opened = new Promise(r => browser.once('targetcreated', t => r(t)));
    await page.click('#open-board');
    const target = await Promise.race([opened, wait(5000).then(() => null)]);
    ok(!!target && /board\.html\?preview=1/.test(target.url()), '전자칠판이 새 탭으로 열림', target ? target.url() : '');
    try { const bp = target && await target.page(); if (bp) await bp.close(); } catch { }   // 시험 PC 메모리를 아끼려고 바로 닫아요
    await page.bringToFront();
    await page.click('#tab-support');
    ok(await page.$eval('#admin-support', e => e.style.display !== 'none') && await page.$eval('#admin-conn', e => e.style.display === 'none'), '「지원·기록」을 누르면 그 탭만 보임');
    ok(!!await until(async () => (await page.$$('#ledger-table tr[data-country]')).length === 6, 20000), '나라별 금고·재고 표 6나라');
    const coin = async c => Number(await page.$eval(`#ledger-table tr[data-country="${c}"] td:nth-child(2)`, e => e.textContent));
    await page.click('.war-sup-countries button[data-country="2"]');
    const c0 = await coin(2);
    await page.click('.war-sup-btn[data-item="coin"][data-qty="100"]');
    await page.$eval('.war-sup-btn[data-item="coin"][data-qty="100"]', b => b.click());   // 잠긴 동안 한 번 더
    ok(!!await until(async () => (await coin(2)) === c0 + 100, 20000), '코인 +100 (두 번 눌러도 한 번만)', `${c0}→${await coin(2)}`);
    ok(/\+100/.test(await page.$eval('#sup-note', e => e.textContent)), '화면 안 안내: 「+100」');
    await page.select('#sup-unit', 'spear');
    await page.click('.war-sup-btn[data-item="spear"][data-qty="1"]');
    ok(!!await until(() => page.$eval('#sup-note', e => e.textContent).then(t => /창병 \+1부대/.test(t)), 20000), '창병 +1부대');
    await page.click('.war-sup-btn[data-item="coin"][data-qty="-10"]');
    ok(!!await until(async () => (await coin(2)) === c0 + 90, 20000), '코인 −10');
    ok(!!await until(async () => (await page.$$eval('#log-table tr.log-support', r => r.length)) >= 3, 20000), '기록 목록에 「교사 지원」 3줄');
    await page.select('#log-country', '2');
    await wait(4000);
    const cs = await page.$$eval('#log-table tr:not(:first-child) td:nth-child(3)', t => [...new Set(t.map(x => x.textContent))]);
    ok(cs.length === 1, '나라별 거르기: 한 나라만 (' + cs.join(',') + ')');
    await page.select('#log-kind', 'support');
    await wait(4000);
    ok(await page.$$eval('#log-table tr:not(:first-child)', r => r.every(x => x.classList.contains('log-support'))), '종류별 거르기: 교사 지원만');
    ok(dialogs === 0, '알림 창 0번');
    ok(!errors.length, '스크립트 오류 없음', errors.join(' | '));
  }
} catch (e) {
  ok(false, '예외: ' + (e.stack || e.message));
} finally {
  await browser.close(); server.close();
}
console.log(fails ? `실패 ${fails}개` : '전체 통과');
process.exit(fails ? 1 : 0);
