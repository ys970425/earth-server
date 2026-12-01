// 전쟁 버전 서버 연결 층 (E2 H4)
// - 서버 모드: 무역 앱과 같은 Supabase 설정·로그인(storageKey 'earth-trade-auth')을 그대로 이어받아요.
//   새로 익명 로그인을 만들지 않아요 (Q-A A). 교사도 같은 브라우저의 무역 관제실 로그인을 씁니다 (Q-B A).
// - 미리보기 모드(?preview=1 / ?preview=real): 브라우저 PGlite에서 진짜 SQL을 실행해요.
//   &as=나라번호:역할 (예 &as=1:chief) / &size=4 (4명 모둠 흉내)
// - WarAPI.rpc(이름, 인자객체), WarAPI.startPoll(받을 함수): 10초마다 war_poll, 실패하면 5·10·20초로 늘리고,
//   성공하면 10초로 돌아와요. 화면이 안 보이면(탭 뒤로) 멈춰요.
(function () {
  const R = window.RULES, W = window.WAR_RULES;
  const q = new URLSearchParams(location.search);
  const mode = q.has('preview') ? (q.get('preview') === 'real' ? 'real' : 'fake') : null;

  // ---------- 서버 모드 ----------
  let sb = null;
  if (!mode) {
    const cfg = window.APP_CONFIG;
    sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_KEY, {
      // 무역 앱 api.js와 똑같은 옵션: 같은 로그인 정보(스토리지 키)를 그대로 씀
      auth: { persistSession: true, autoRefreshToken: true, storageKey: 'earth-trade-auth', lock: async (name, timeout, fn) => await fn() },
      realtime: { params: { eventsPerSecond: 5 } }
    });
  }
  // 전쟁 앱 주소로 바로 들어와도 접속 정보(익명 로그인)를 만들어요. 무역 앱과 같은 저장 위치(earth-trade-auth)라서 이미 접속한 기기는 그대로 이어져요.
  const within = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  async function ensureSession() {
    if (mode || !sb) return;
    try {
      const { data, error } = await within(sb.auth.getSession(), 6000);
      if (!error && data && data.session) return;
    } catch (e) {
      try { localStorage.removeItem('earth-trade-auth'); } catch (x) { }
      try { await within(sb.auth.signOut({ scope: 'local' }), 3000); } catch (x) { }
    }
    const r = await within(sb.auth.signInAnonymously(), 12000);
    if (r.error) throw new Error('접속에 실패했어요. 인터넷 연결을 확인해 주세요.');
  }
  function cleanError(e) {
    const msg = (e && (e.message || e.details || e.hint)) || String(e);
    const m = msg.match(/^[A-Z_]+:\s*(.*)$/s);
    const err = new Error(m ? m[1] : msg);
    err.code = (msg.match(/^([A-Z_]+):/) || [])[1] || 'ERROR';
    return err;
  }
  let myCountry = null;

  // ---------- 미리보기 SQL DB (브라우저 메모리에서만) ----------
  let previewDb = null;
  // 렉 흉내 (미리보기 전용 시험): ?preview=1&slow=3000 이면 모든 요청이 3초 늦게 와요
  const SLOW = mode ? Math.min(10000, Math.max(0, Number(q.get('slow')) || 0)) : 0;
  async function rpc(name, args) {
    if (mode) {
      if (SLOW) await new Promise(r => setTimeout(r, SLOW));
      previewDb ||= import('./war-preview-db.js');
      const r = await (await previewDb).rpc(name, args);
      if (name === 'war_me' && r.country) myCountry = r.country.id;
      return r;
    }
    const { data, error } = await sb.rpc(name, args || {});
    if (error) throw cleanError(error);
    if (name === 'war_me' && data.country) myCountry = data.country.id;
    return data;
  }

  // ---------- 10초마다 바뀐 것만 받기 (서버 부담 줄이기) ----------
  // - 진짜 서버: 10초 간격(미리보기와 교사 관제실은 4초: 서버에 주는 부담이 거의 없어요). 탭이 안 보이면(document.hidden) 요청을 아예 안 보내요.
  // - 이전 요청이 아직 안 끝났으면 새 요청을 보내지 않아요 (서버가 느릴 때 요청이 쌓여 더 느려지는 걸 막아요).
  // - 실패하면 곧바로 다시 하지 않고 5→10→20초 간격으로 기다렸다가 다시 해요. 성공하면 10초로 돌아와요.
  // - 25명이 같은 순간에 몰리지 않게 간격에 ±1초 흔들림을 더해요.
  // - war_poll 은 번호(버전)를 비교해서 바뀐 것만 보내요: 지도 칸은 처음 한 번 전체, 그 뒤에는 바뀐 칸만.
  const BASE = mode || /[?&]admin=1|admin.html/.test(location.href) ? 4000 : 10000, RETRY = [5000, 10000, 20000];
  let known = {}, timer = 0, onPoll = null, fails = 0, busy = false, lastAt = 0, listening = false;
  // 렉 대비: 받기 요청마다 번호를 붙이고, 더 나중에 보낸 요청의 답이 이미 화면에 반영됐으면 늦게 도착한 옛 답은 버려요
  // (느린 서버에서 「옛 위치」가 「새 위치」를 덮어써 병사가 되돌아가 보이던 문제)
  let sent = 0, applied = 0;
  const fresh = n => { if (n < applied) return false; applied = n; return true; };
  const nextWait = () => fails ? RETRY[Math.min(fails, RETRY.length) - 1] : BASE + (mode ? 0 : Math.round((Math.random() * 2 - 1) * 1000));
  function schedule() { clearTimeout(timer); timer = 0; if (!onPoll || document.hidden) return; timer = setTimeout(tick, nextWait()); }
  async function tick() {
    clearTimeout(timer); timer = 0;
    if (!onPoll || document.hidden || busy) return;
    busy = true; lastAt = Date.now();
    const n = ++sent;
    try {
      const data = await rpc('war_poll', { p_known: known });
      fails = 0;
      if (!fresh(n)) return;
      if (data.versions) known = { ...data.versions, country: data.versions['country:' + myCountry] };
      if (onPoll) onPoll(data);
    } catch (e) { fails++; console.error('war_poll 실패 (' + nextWait() / 1000 + '초 뒤에 다시 해요):', e); }
    finally { busy = false; schedule(); }
  }
  function startPoll(cb) {
    onPoll = cb; fails = 0; known = {};
    tick();
    if (!listening) {
      listening = true;
      // 탭이 다시 보이면: 마지막 요청이 충분히 오래됐을 때만 바로 한 번 받아요 (실패 대기 중이면 기다린 시간을 지켜요)
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) { clearTimeout(timer); timer = 0; return; }
        if (Date.now() - lastAt >= (fails ? nextWait() : BASE / 2)) tick(); else schedule();
      });
    }
  }
  // 내가 뭔가 한 직후 바로 한 번 받기: 예전엔 「전부 새로 받기」(p_known={})라 지도 전체가 다시 왔는데, 이제는 마지막으로 안 번호를 같이 보내서 바뀐 것만 받아요.
  async function pollNow() {
    const n = ++sent;
    const data = await rpc('war_poll', { p_known: known });
    fails = 0;
    if (!fresh(n)) return {};   // 더 새 답이 이미 반영됐어요
    if (data.versions) known = { ...data.versions, country: data.versions['country:' + myCountry] };
    return data;
  }
  function stopPoll() { onPoll = null; clearTimeout(timer); timer = 0; }

  window.WarAPI = { mode, ensureSession, rpc, startPoll, stopPoll, pollNow, get country() { return myCountry; } };
})();
