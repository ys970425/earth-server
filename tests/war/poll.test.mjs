// 학생 화면 폴링 부하 시험 (서버 응답이 멈췄던 일 대응): war-api.js 를 가짜 시계·가짜 서버에서 돌려 봐요
// 10초 간격 · 탭이 안 보이면 요청 없음 · 요청이 안 끝났으면 새 요청 안 보냄 · 실패하면 5→10→20초 · 내 행동 직후는 「바뀐 것만」(p_known 에 번호 포함)
// 실행: npm run test:war:poll
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let fails = 0;
const ok = (c, m) => { console.log((c ? '  ✔ ' : '  ✘ ') + m); if (!c) fails++; };
const SRC = readFileSync(new URL('../../app/war/js/war-api.js', import.meta.url), 'utf8');

function world(search = '') {
  let now = 0, seq = 0; const timers = new Map();
  const calls = []; let behavior = () => ({ data: { versions: { game: 1, map: 5, 'country:1': 2 }, game: { turn: 1 } }, error: null });
  const listeners = {};
  const document = { hidden: false, addEventListener: (t, f) => (listeners[t] ||= []).push(f) };
  const win = {
    RULES: {}, WAR_RULES: {}, APP_CONFIG: { SUPABASE_URL: 'x', SUPABASE_KEY: 'y' },
    supabase: { createClient: () => ({ rpc: async (name, args) => { calls.push({ t: now, name, args }); return behavior(name, args); } }) },
  };
  win.window = win;
  const ctx = vm.createContext({
    window: win, document, location: { search, href: 'https://x/index.html' + search }, URLSearchParams, console: { error() { }, log() { } }, Date: { now: () => now },
    Math, Promise, Error, Object, String, Array, JSON, Set, Map,
    setTimeout: (f, ms) => { const id = ++seq; timers.set(id, { f, at: now + ms }); return id; },
    clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id), setInterval: () => 0,
  });
  vm.runInContext(SRC, ctx);
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      await settle();
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]); now = Math.max(now, due[1].at); due[1].f();
    }
    now = end; await settle();
  }
  return { api: win.WarAPI, calls, advance, document, listeners, setBehavior: f => { behavior = f; }, get now() { return now; } };
}
const polls = w => w.calls.filter(c => c.name === 'war_poll');

console.log('— 1. 학생 화면: 10초 간격');
{
  const w = world(); const got = [];
  w.api.startPoll(d => got.push(d));
  await w.advance(1);
  ok(polls(w).length === 1, '시작하자마자 한 번 받음');
  await w.advance(8000);
  ok(polls(w).length === 1, '8초 안에는 다시 안 받음 (예전엔 4초마다)');
  await w.advance(60000);
  const n = polls(w).length;
  ok(n >= 6 && n <= 8, `60초 동안 약 6~7번 (${n - 1}번 더 받음) — 4초 간격이면 15번이에요`);
  const gaps = polls(w).slice(1).map((c, i) => c.t - polls(w)[i].t);
  ok(gaps.every(g => g >= 9000 && g <= 11000), `간격 모두 9~11초 (${gaps.join(', ')}) — 25명이 한꺼번에 몰리지 않게 ±1초 흔들림`);
  ok(polls(w)[1].args.p_known && polls(w)[1].args.p_known.map === 5 && polls(w)[1].args.p_known.game === 1, '두 번째부터는 지금 번호를 같이 보냄 (바뀐 것만 받기)');
  ok(Object.keys(polls(w)[0].args.p_known).length === 0, '첫 접속 1회만 빈 번호(전체 받기)');
}

console.log('— 2. 탭이 안 보이면 요청 중지');
{
  const w = world(); w.api.startPoll(() => { });
  await w.advance(1);
  w.document.hidden = true; w.listeners.visibilitychange.forEach(f => f());
  const before = polls(w).length;
  await w.advance(120000);
  ok(polls(w).length === before, '2분 동안 숨겨 두면 요청 0번');
  w.document.hidden = false; w.listeners.visibilitychange.forEach(f => f());
  await w.advance(1);
  ok(polls(w).length === before + 1, '다시 보이면 바로 한 번 받음');
  await w.advance(11500);
  ok(polls(w).length === before + 2, '그 뒤 다시 10초 간격');
  w.api.startPoll(() => { });
  ok(w.listeners.visibilitychange.length === 1, 'startPoll 을 또 불러도 탭 감시는 하나만');
}

console.log('— 3. 요청이 안 끝났으면 쌓지 않음');
{
  const w = world(); let release;
  w.setBehavior(() => new Promise(r => { release = () => r({ data: { versions: { game: 1 } }, error: null }); }));
  w.api.startPoll(() => { });
  await w.advance(60000);
  ok(polls(w).length === 1, '서버가 60초 동안 대답이 없어도 요청은 1개뿐 (예전엔 15개가 쌓였어요)');
  release(); await w.advance(1);
  await w.advance(11500);
  ok(polls(w).length === 2, '대답이 오면 그 뒤 10초 뒤에 다음 요청');
}

console.log('— 4. 오류가 나면 5→10→20초로 늘려서 다시');
{
  const w = world(); w.setBehavior(() => ({ data: null, error: { message: 'timeout' } }));
  w.api.startPoll(() => { });
  await w.advance(100000);
  const ts = polls(w).map(c => c.t), gaps = ts.slice(1).map((t, i) => t - ts[i]);
  ok(gaps[0] === 5000 && gaps[1] === 10000 && gaps[2] === 20000 && gaps.slice(2).every(g => g === 20000), `간격 ${gaps.join('→')} (5→10→20, 그 뒤 20초 유지)`);
  ok(ts[1] - ts[0] >= 5000, '실패 직후 곧바로 다시 하지 않음');
  w.setBehavior(() => ({ data: { versions: { game: 1 } }, error: null }));
  await w.advance(21000);
  const t2 = polls(w).map(c => c.t), last = t2.length - 1;
  await w.advance(11000);
  ok(polls(w).length === t2.length + 1 && polls(w).at(-1).t - t2[last] >= 9000, '다시 성공하면 10초 간격으로 돌아옴');
}

console.log('— 5. 내 행동 직후 받기 (pollNow) · 교사 관제실 · 미리보기');
{
  const w = world(); w.api.startPoll(() => { });
  await w.advance(1);
  const r = await w.api.pollNow();
  const last = polls(w).at(-1);
  ok(last.args.p_known.map === 5 && last.args.p_known.game === 1, 'pollNow 는 「전부 새로」가 아니라 아는 번호를 같이 보냄 → 지도 전체를 다시 받지 않음');
  ok(r && r.versions, 'pollNow 는 받은 내용을 돌려줌');
  const adm = world('?admin=1'); adm.api.startPoll(() => { });
  await adm.advance(1); await adm.advance(5000);
  ok(polls(adm).length >= 2, '교사 관제실(?admin=1)은 4초 간격 유지 (1명뿐이라 부담 없음)');
  const pv = world('?preview=1'); pv.api.startPoll(() => { });
  ok(pv.api.mode === 'fake', '미리보기 모드는 그대로 동작');
}

ok(!/p_known:\s*\{\s*\}/.test(readFileSync(new URL('../../app/war/js/war-app.js', import.meta.url), 'utf8')), '학생 화면에 「전부 새로 받기」 요청(p_known: {})이 남아 있지 않음');
console.log(fails ? `실패 ${fails}개` : '전체 통과');
process.exit(fails ? 1 : 0);
