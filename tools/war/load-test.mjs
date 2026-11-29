// 부하 시험 도구: 학생 25명이 10분 동안 폴링(10초)과 행동(역할 고르기·병력 이동·생산·예산 요청)을 섞어 부르고,
// 교사 관제실도 4초마다 폴링해요. 응답 시간·오류를 모아 「통과/실패」를 알려 줘요.
//
// 사용법 (자세한 순서는 docs/war-load-test.md):
//   node tools/war/load-test.mjs --seed                     시험장에 가짜 학생 25명을 넣고 전쟁 데이터로 가져오기 (시험장의 학생 명단을 지워요!)
//   node tools/war/load-test.mjs --import                   학생 명단은 두고 전쟁 가져오기만 (dist/war-install/staging/20-staging-seed.sql 실행 뒤)
//   node tools/war/load-test.mjs --run [--students 25] [--minutes 10]   (13명 같은 작은 시험도 돼요: --students 13)
//   node tools/war/load-test.mjs --self-test                가짜 DB(PGlite)로 도구 흐름만 점검 (네트워크 안 씀)
//
// 설정 (비워 둔 자리): tools/war/load-test.config.json  또는 환경변수 LOAD_URL · LOAD_KEY · LOAD_ADMIN_PW
//   { "url": "", "key": "", "adminPassword": "" }   ← url 은 시험장 Supabase 주소, key 는 공개 키(anon/publishable)만. 서비스 키 금지.
//
// 안전장치: 실제 수업 프로젝트(app/trade/js/config.js 의 주소)와 같은 주소면 멈춰요. --seed 는 LOAD_CONFIRM=시험장 을 요구해요.
import { readFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const has = f => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const SELF = has('--self-test');
const STUDENTS = Number(val('--students', SELF ? 24 : 25));
const MINUTES = Number(val('--minutes', SELF ? 0.12 : 10));
const POLL_MS = Number(val('--poll-ms', SELF ? 400 : 10000));     // 학생 화면과 같은 10초
const ACTION_MS = Number(val('--action-ms', SELF ? 900 : 25000)); // 학생 1명이 평균 25초에 한 번 행동
const ADMIN_POLL_MS = Number(val('--admin-poll-ms', SELF ? 250 : 4000));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jitter = ms => ms + Math.round((Math.random() * 2 - 1) * Math.min(1000, ms / 10));
const ROOT = new URL('../../', import.meta.url);

// ---------- 결과 모으기 ----------
const stats = new Map();   // 이름 → { n, ok, game, infra, ms: [] , errs: Map }
const GAME_OK = /^(ROLE_ONLY|ROLE_TAKEN|HAS_ROLE|MAX_ROLES|FOUR_GROUP|CITY_BUSY|NO_MOVES|BAD_PATH|BAD_TILE|TILE_TAKEN|NO_ENTRY|BLOCKED|NOT_MINE|NOT_OWNER|NO_BARRACKS|NO_HARBOR|NOT_CAPITAL|NO_BUDGET|NO_FUNDS|PAUSED|NO_COMBAT|BAD_ROLE|NO_UNIT|PENDING|BAD_KIND|NOT_ENOUGH|LACK|TECH|NO_TECH)\b/;
function record(name, kind, ms, err) {
  const s = stats.get(name) || { n: 0, ok: 0, game: 0, infra: 0, ms: [], errs: new Map() };
  s.n++; s[kind]++; s.ms.push(ms);
  if (err) s.errs.set(err, (s.errs.get(err) || 0) + 1);
  stats.set(name, s);
}
const pct = (a, p) => { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(b.length * p))]; };

// ---------- 연결 방식 두 가지: 진짜 Supabase(HTTP) / 가짜 DB(PGlite) ----------
function realBackend(url, key) {
  const base = url.replace(/\/$/, '');
  async function call(path, token, body, timeoutMs = 20000) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(base + path, { method: 'POST', signal: ctl.signal,
        headers: { apikey: key, Authorization: 'Bearer ' + (token || key), 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      let json = null; try { json = await res.json(); } catch { }
      return { status: res.status, json };
    } finally { clearTimeout(t); }
  }
  return {
    async signIn() {
      const r = await call('/auth/v1/signup', null, { data: {} });
      if (r.status !== 200 || !r.json?.access_token) { const e = new Error('로그인 실패 HTTP ' + r.status + ' ' + JSON.stringify(r.json).slice(0, 120)); e.infra = true; e.status = r.status; throw e; }
      return { token: r.json.access_token, uid: r.json.user?.id };
    },
    async rpc(sess, name, args) {
      let r;
      try { r = await call('/rest/v1/rpc/' + name, sess.token, args); }
      catch (e) { const x = new Error(e.name === 'AbortError' ? 'TIMEOUT: 20초 안에 답이 없어요' : 'NETWORK: ' + e.message); x.infra = true; throw x; }
      if (r.status >= 200 && r.status < 300) return r.json;
      const msg = (r.json && (r.json.message || r.json.details)) || 'HTTP ' + r.status;
      const e = new Error(msg); e.status = r.status; e.pgcode = r.json?.code;
      e.infra = r.status === 429 || r.status >= 500 || r.pgcode === '57014' || r.json?.code === '57014' || /WHERE clause|too many connections|timeout|JWT/i.test(msg);
      throw e;
    },
  };
}
async function fakeBackend() {
  const { createDb, seedTradeState } = await import('../../tests/war/helpers.mjs');
  const ctx = await createDb();
  const seed = await seedTradeState(ctx);
  for (const f of ['schema.sql', 'config.sql', 'functions.sql']) await ctx.db.exec(readFileSync(new URL('supabase/war/' + f, ROOT), 'utf8'));
  await ctx.rpc(seed.ADMIN, 'war_admin_import', '초기화');
  // 시험용: 가짜 DB 에 본 서버 표시를 심으면 도구가 멈추는지 (LOAD_SELFTEST_PRODUCTION=1)
  if (process.env.LOAD_SELFTEST_PRODUCTION === '1') await ctx.db.exec(readFileSync(new URL('dist/war-install/production/00-mark-production.sql', ROOT), 'utf8'));
  await ctx.db.query('update priv.students set uid = null, nickname = null where true');
  let chain = Promise.resolve();   // PGlite 는 연결이 하나라 줄을 세워요
  return {
    pw: 'test-pw',
    async signIn() { return { uid: randomUUID() }; },
    rpc(sess, name, args) {
      const run = async () => {
        await ctx.db.query(`select set_config('request.uid', $1, false)`, [sess.uid]);
        const entries = Object.entries(args || {});
        const named = entries.map(([k], i) => `${k} => $${i + 1}`).join(', ');
        const vals = entries.map(([, v]) => v !== null && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v);
        return (await ctx.db.query(`select public.${name}(${named}) as r`, vals)).rows[0].r;
      };
      const p = chain.then(run, run); chain = p.catch(() => { }); return p;
    },
  };
}

// ---------- 호출 한 번 (시간 재고 결과 분류) ----------
async function timed(be, sess, label, name, args) {
  const t0 = Date.now();
  try { const r = await be.rpc(sess, name, args); record(label, 'ok', Date.now() - t0); return r; }
  catch (e) {
    const code = (String(e.message).match(/^([A-Z_]+):/) || [])[1] || (e.status ? 'HTTP' + e.status : 'ERR');
    const kind = e.infra || !GAME_OK.test(String(e.message)) && !/^[A-Z_]+:/.test(String(e.message)) ? 'infra' : 'game';
    record(label, kind, Date.now() - t0, kind === 'infra' ? String(e.message).slice(0, 90) : code);
    throw e;
  }
}

// ---------- 가짜 학생 한 명 ----------
const ROLE_ORDER = ['chief', 'army', 'navy', 'air', 'engineer'];
async function student(be, idx, plan, stopAt) {
  const sess = await be.signIn();
  let me, seat = plan.seat;
  try {
    await timed(be, sess, '입장(war_entry_join)', 'war_entry_join', { p_student: seat.id, p_nick: seat.nick || ('시험' + String(idx + 1).padStart(2, '0')) });
    me = await timed(be, sess, 'war_me', 'war_me', {});
    const want = ROLE_ORDER[seat.order % ROLE_ORDER.length];
    try { await timed(be, sess, '역할 고르기', 'war_choose_role', { p_role: want }); } catch { }
    me = await timed(be, sess, 'war_me', 'war_me', {});
  } catch { return; }
  let known = {}, data = { units: [], cities: [] };
  const myCountry = me.country?.id;
  const mine = () => (me.my_roles || (me.role ? [me.role] : []));
  let nextPoll = Date.now() + Math.random() * POLL_MS, nextAct = Date.now() + Math.random() * ACTION_MS;
  while (Date.now() < stopAt) {
    const now = Date.now();
    if (now >= nextPoll) {
      nextPoll = now + jitter(POLL_MS);
      try {
        const d = await timed(be, sess, 'war_poll (학생 10초)', 'war_poll', { p_known: known });
        if (d.versions) known = { ...d.versions, country: d.versions['country:' + myCountry] };
        for (const k of ['units', 'cities']) if (d[k]) data[k] = d[k];
      } catch { }
    }
    if (Date.now() >= nextAct) {
      nextAct = Date.now() + jitter(ACTION_MS);
      const roles = mine();
      const pick = Math.random();
      try {
        const myUnits = data.units.filter(u => u.country === myCountry && roles.includes(u.commander) && u.moves_left > 0);
        if (pick < 0.45 && myUnits.length) {
          const u = myUnits[Math.floor(Math.random() * myUnits.length)];
          await timed(be, sess, '행동: 병력 이동(war_move)', 'war_move', { p_unit: u.id, p_path: [u.tile + (Math.random() < 0.5 ? 1 : -1)] });
        } else if (pick < 0.7) {
          const branchKind = { army: 'spear', navy: 'destroyer', air: 'fighter', engineer: 'worker' };
          const r = roles.find(x => branchKind[x]); const city = data.cities.find(c => c.country === myCountry);
          if (r && city) await timed(be, sess, '행동: 생산(war_produce)', 'war_produce', { p_city: String(city.id), p_kind: branchKind[r] });
        } else if (pick < 0.85) {
          const q = await timed(be, sess, '행동: 예산 요청(war_budget_request)', 'war_budget_request', { p_items: { wood: 1 } });
          if (q?.id) await timed(be, sess, '행동: 예산 요청 취소', 'war_budget_request_cancel', { p_id: q.id });
        } else if (pick < 0.93) {
          await timed(be, sess, 'war_missions', 'war_missions', {});
        } else {
          me = await timed(be, sess, 'war_me', 'war_me', {});
        }
      } catch { }
    }
    await sleep(Math.min(250, Math.max(20, POLL_MS / 20)));
  }
}

// ---------- 교사 관제실: 4초 폴링 + 가끔 목록 ----------
async function teacher(be, pw, stopAt) {
  const sess = await be.signIn();
  try { await timed(be, sess, '교사 로그인', 'war_admin_login', { p_pw: pw }); } catch { return; }
  let known = {}, last = 0;
  while (Date.now() < stopAt) {
    try { await timed(be, sess, 'war_poll (교사 4초)', 'war_poll', { p_known: known }); } catch { }
    if (Date.now() - last > Math.max(5000, ADMIN_POLL_MS * 8)) {
      last = Date.now();
      for (const f of ['war_admin_roles', 'war_admin_missions', 'war_admin_board']) { try { await timed(be, sess, f, f, {}); } catch { } }
    }
    await sleep(jitter(ADMIN_POLL_MS));
  }
}

// ---------- 시험장 준비 (--seed) ----------
async function seedTestProject(be, pw) {
  if (process.env.LOAD_CONFIRM !== '시험장') throw new Error('--seed 는 시험장의 학생 명단을 지워요. 시험장이 맞다면 LOAD_CONFIRM=시험장 을 붙여서 다시 실행해 주세요.');
  const sess = await be.signIn();
  await be.rpc(sess, 'admin_login', { p_pw: pw });
  const rows = []; const per = [5, 4, 4, 4, 4, 4];
  per.forEach((n, g) => { for (let i = 1; i <= n; i++) rows.push({ group: g + 1, no: String(i), name: `시험학생${g + 1}-${i}` }); });
  const r1 = await be.rpc(sess, 'admin_roster_import', { p_rows: rows });
  const r2 = await be.rpc(sess, 'war_admin_import', { p_confirm: '초기화' });
  console.log(`가짜 학생 ${r1.count}명 등록 · 전쟁 가져오기 완료 (나라 ${r2.countries}, 병력 ${r2.units})`);
}

// 학생 명단은 그대로 두고 전쟁 가져오기만 (staging/20-staging-seed.sql 을 실행한 뒤에 쓰세요)
async function importOnly(be, pw) {
  const sess = await be.signIn();
  await be.rpc(sess, 'admin_login', { p_pw: pw });
  const r = await be.rpc(sess, 'war_admin_import', { p_confirm: '초기화' });
  console.log(`전쟁 가져오기 완료 (나라 ${r.countries}, 병력 ${r.units})`);
}

// ---------- 실행 ----------
// 본 서버(nation-server) 프로젝트 ref — 이 주소·키로는 무조건 멈춰요 (config.js 비교와 별개로 한 번 더)
const REAL_REF = 'yadpnluvrdvpxultdibw';
function assertNotRealServer(url, key) {
  if (String(url || '').toLowerCase().includes(REAL_REF)) throw new Error(`본 서버(nation-server, ${REAL_REF}) 주소예요! 부하 시험은 시험장에서만 해요. 아무것도 보내지 않고 멈춰요.`);
  if (String(key || '').startsWith('eyJ')) {
    let ref = '';
    try { ref = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()).ref || ''; } catch { /* 모양 검사는 아래에서 */ }
    if (ref === REAL_REF) throw new Error(`이 키는 본 서버(nation-server, ${REAL_REF}) 키예요! 시험장 키를 넣어 주세요. 아무것도 보내지 않고 멈춰요.`);
  }
}

// 서버에 「본 서버인가요?」를 물어봐요 (dist/war-install/production/00-mark-production.sql 이 만든 war_is_production).
// 참이면 멈추고, 함수가 없으면(시험장) 계속해요. 다른 오류는 확인할 수 없으니 멈춰요.
async function assertNotProductionDb(be) {
  let r;
  try { r = await be.rpc(await be.signIn(), 'war_is_production', {}); }
  catch (e) {
    const m = String(e.message || e) + ' ' + String(e.json?.code || '') + ' ' + String(e.status || '');
    if (/war_is_production|PGRST202|42883|404|does not exist|Could not find/i.test(m)) return;
    throw new Error('본 서버인지 확인하지 못해서 멈춰요: ' + m.slice(0, 160));
  }
  if (r === true) throw new Error(`본 서버 표시(priv.production_marker)가 있는 프로젝트예요! 부하 시험은 시험장에서만 해요. 멈춰요.`);
}

function readConfig() {
  let cfg = {};
  const f = new URL('tools/war/load-test.config.json', ROOT);
  if (existsSync(f)) { try { cfg = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { throw new Error('load-test.config.json 을 읽을 수 없어요: ' + e.message); } }
  const url = process.env.LOAD_URL || cfg.url || '', key = process.env.LOAD_KEY || cfg.key || '', pw = process.env.LOAD_ADMIN_PW || cfg.adminPassword || '';
  assertNotRealServer(url, key);   // 본 서버면 다른 검사보다 먼저 멈춰요
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/.test(url)) throw new Error('시험장 주소(url)가 비어 있거나 https://〈프로젝트〉.supabase.co 모양이 아니에요. docs/war-load-test.md 를 보세요.');
  if (!key) throw new Error('공개 키(key)가 비어 있어요. 시험장 프로젝트의 anon/publishable 키를 넣어 주세요.');
  if (!(key.startsWith('sb_publishable_') || key.startsWith('eyJ'))) throw new Error('공개 키 모양이 아니에요 (sb_publishable_… 또는 anon JWT).');
  if (key.startsWith('eyJ')) { try { if (JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()).role !== 'anon') throw 0; } catch { throw new Error('이 키는 anon 키가 아니에요. 서비스 키는 절대 쓰지 마세요.'); } }
  const real = (readFileSync(new URL('app/trade/js/config.js', ROOT), 'utf8').match(/SUPABASE_URL\s*:\s*['"]([^'"]+)['"]/) || [])[1];
  if (real && real.replace(/\/$/, '') === url.replace(/\/$/, '')) throw new Error('이 주소는 실제 수업 프로젝트예요! 시험장 주소를 넣어 주세요. (실제 학생 데이터 보호)');
  return { url, key, pw };
}

async function main() {
  let be, pw;
  if (SELF) { be = await fakeBackend(); pw = be.pw; await assertNotProductionDb(be); }
  else { const c = readConfig(); be = realBackend(c.url, c.key); pw = c.pw; }
  await assertNotProductionDb(be);   // 본 서버 표시(priv.production_marker)가 있는 DB 면 무조건 멈춰요
  if (has('--seed')) { await seedTestProject(be, pw); return 0; }
  if (has('--import')) { await importOnly(be, pw); return 0; }
  if (!has('--run') && !SELF) { console.log('--seed · --import · --run · --self-test 중 하나를 골라 주세요. (맨 위 설명 참고)'); return 1; }

  const stopAt = Date.now() + MINUTES * 60000;
  console.log(`부하 시험 시작: 학생 ${STUDENTS}명 · ${MINUTES}분 · 폴링 ${POLL_MS / 1000}초 · 행동 평균 ${ACTION_MS / 1000}초${SELF ? ' (가짜 DB, 빠르게)' : ''}`);
  // 자리 배정: 나라마다 빈 자리를 받아서 학생 수만큼 나눠요
  const admin = await be.signIn();
  const seatsAll = [];
  for (let c = 1; c <= 6; c++) {
    const list = await be.rpc(admin, 'war_entry_roster', { p_country: c });
    list.filter(s => !s.taken).forEach((s, i) => seatsAll.push({ ...s, country: c, order: i }));
  }
  if (seatsAll.length < STUDENTS) console.log(`⚠ 빈 자리가 ${seatsAll.length}개뿐이라 학생 ${seatsAll.length}명으로 줄여요 (--seed 를 먼저 하세요)`);
  seatsAll.sort((a, b) => a.order - b.order || a.country - b.country);   // 적은 인원이어도 6개 나라에 고르게
  const plans = seatsAll.slice(0, STUDENTS);
  const startSpread = SELF ? 600 : 30000;   // 로그인이 한꺼번에 몰리지 않게 30초에 걸쳐 시작
  const jobs = plans.map((seat, i) => sleep(Math.random() * startSpread).then(() => student(be, i, { seat }, stopAt)));
  jobs.push(teacher(be, pw, stopAt));
  await Promise.all(jobs.map(p => p.catch(e => console.error('학생 하나가 멈췄어요:', e.message))));
  return report();
}

function report() {
  let infra = 0, totalN = 0;
  console.log('\n호출 이름                                   횟수   성공  규칙거절  서버오류   p50ms  p95ms  최대ms');
  for (const [name, s] of [...stats].sort()) {
    infra += s.infra; totalN += s.n;
    console.log(name.padEnd(40) + String(s.n).padStart(7) + String(s.ok).padStart(7) + String(s.game).padStart(9) + String(s.infra).padStart(9) +
      String(pct(s.ms, 0.5)).padStart(8) + String(pct(s.ms, 0.95)).padStart(7) + String(Math.max(0, ...s.ms)).padStart(8));
    if (s.infra) for (const [e, n] of s.errs) if (!GAME_OK.test(e)) console.log('    서버오류 ' + n + '회: ' + e);
  }
  const poll = stats.get('war_poll (학생 10초)');
  const p95 = poll ? pct(poll.ms, 0.95) : 0;
  const pass = infra === 0 && p95 < 2000 && totalN > 0;
  console.log(`\n전체 ${totalN}회 · 서버 오류 ${infra}회 · 학생 폴링 p95 ${p95}ms`);
  console.log(pass ? '✅ 통과: 서버 오류 0회, 학생 폴링 p95 2초 미만' : '❌ 실패: 서버 오류가 있거나 학생 폴링이 느려요 (위 표 참고)');
  return pass ? 0 : 1;
}

main().then(c => process.exit(c), e => { console.error('❌ ' + e.message); process.exit(2); });
