// 전자칠판 관전 모드 (읽기 전용): 지도 + 나라별 카드 + 사건 띠
// 데이터: 교사 로그인 상태에서 war_admin_board(p_known)만 사용 (docs/tasks/board-api.md)
//   → 바뀐 부분만 받아요. 실패하면 화면은 그대로 두고 구석에 「연결 확인 중」만 표시.
// 깜빡임 금지: 지도 캔버스는 한 번만 만들고, 갱신은 setData(바뀐 값)만 → 확대·이동 상태는 절대 초기화하지 않아요.
//   「전체 보기」 버튼을 눌렀을 때만 처음의 전체 보기로 돌아가요.
// 학생 실명·닉네임은 화면에 쓰지 않아요 (나라 이름만).
(function () {
  const R = window.RULES;
  const root = document.getElementById('wb-app');
  const S = {
    game: null, countries: new Map(), dip: new Map(), prevDip: new Map(),
    tiles: new Map(), cities: [], units: [], markets: [], missions: {},
    prevCityCountry: new Map(), known: null, events: [],
    map: null, ov: null, hasMap: false, fitDone: false, userMoved: false,
    online: true, busy: false, timer: 0, fails: 0, polled: 0, synthetic: false,
  };
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k === 'style') Object.assign(e.style, v);
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v != null) e.setAttribute(k, v);
    }
    kids.flat().forEach(c => c != null && e.append(c));
    return e;
  }
  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  const PALETTE = ['#3B6EA5', '#B5553B', '#3E7B4F', '#8A6D1F', '#6A4C93', '#2F7F86'];
  const colorOf = c => (c && c.color) || (c && R.TYPES[c.type] && R.TYPES[c.type].color) || PALETTE[((c && c.id) || 1) - 1] || '#888888';

  // ---------- 화면 골격 (한 번만 만듦) ----------
  let elTime, elTurn, elPause, elLock, elWar, cardBox, tickerRun, tickerQuiet, elNet;
  function build() {
    root.innerHTML = '';
    elTurn = h('div', { class: 'wb-turn' }, '턴 –');
    elTime = h('div', { class: 'wb-time' }, '--:--');
    elPause = h('div', { class: 'wb-badge' }, '⏸ 일시정지');
    elLock = h('div', { class: 'wb-badge' }, '🔒 전투 잠금');
    elWar = h('div', { class: 'wb-badge' }, '⚔ 전쟁 중');
    cardBox = h('div', { class: 'wb-card-list' });
    tickerRun = h('div', { class: 'run' });
    tickerQuiet = h('div', { class: 'quiet' }, '아직 사건이 없어요 — 선전포고·동맹·점령이 여기에 흘러요');
    elNet = h('div', { class: 'wb-net', hidden: 'hidden' }, '⟳ 연결 확인 중');
    root.append(
      h('div', { class: 'wb-top' },
        h('div', { class: 'wb-title' }, '🗺 전쟁의 시간'),
        elTurn, elTime,
        h('div', { class: 'wb-badges' }, elPause, elLock, elWar)),
      h('div', { class: 'wb-map' },
        h('canvas', { class: 'wb-map-canvas', 'data-wb-board': '1' }),
        h('canvas', { class: 'wb-overlay' }),
        h('div', { class: 'wb-war-legend' }, '⚔ 전쟁 · 🤝 동맹'),
        h('button', { class: 'wb-zoom', onclick: fitAll }, '⤢ 전체 보기'),
        elNet,
        h('div', { class: 'wb-hint' }, '휠·끌기로 확대·이동 · 두 손가락으로 확대')),
      h('div', { class: 'wb-cards' }, h('h2', {}, '🏆 나라별 종합 점수'), cardBox),
      h('div', { class: 'wb-ticker' },
        h('div', { class: 'label' }, '📣 최근 사건'),
        h('div', { class: 'belt' }, tickerQuiet, tickerRun)));
  }
  function fitAll() {
    if (!S.map) return;
    S.userMoved = false;
    S.map.fitAll();
  }

  // ---------- 지도 조작에서 「사용자가 움직였다」 표시 (자동 전체 보기가 덮어쓰지 않게) ----------
  function bindUserMove(canvas) {
    const touch = () => { S.userMoved = true; };
    canvas.addEventListener('pointerdown', touch, { passive: true });
    canvas.addEventListener('wheel', touch, { passive: true });
    // 손가락 두 개로 확대: 두 손가락 거리 비율만큼 확대·축소 (전자칠판 터치)
    let lastDist = 0;
    canvas.addEventListener('touchstart', e => {
      S.userMoved = true;
      if (e.touches.length === 2) lastDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    }, { passive: true });
    canvas.addEventListener('touchmove', e => {
      if (e.touches.length !== 2 || !lastDist) return;
      e.preventDefault();
      const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      if (d > 10 && lastDist > 10) S.map.zoom(d / lastDist);
      lastDist = d;
    }, { passive: false });
    canvas.addEventListener('touchend', () => { lastDist = 0; }, { passive: true });
  }

  // ---------- 데이터 적용 (바뀐 값만) ----------
  function apply(data) {
    let dirty = false;
    if (data.versions) S.known = data.versions;
    if (data.game) S.game = data.game;
    if (Array.isArray(data.countries)) {
      for (const c of data.countries) {
        const prev = S.countries.get(c.id) || {};
        S.countries.set(c.id, { ...prev, ...c, color: (R.TYPES[c.type] || {}).color || prev.color || PALETTE[(c.id - 1) % PALETTE.length],
          flag_url: c.flag_url || prev.flag_url || null });
        if (typeof c.missions === 'number') { S.missions[c.id] = c.missions; S.serverMissions = true; }   // 서버가 주는 완료 미션 수
      }
      dirty = true;
    }
    // 큰 사건 (무역 성사·점령·포위): 서버 기록에서 와요. 이미 띠에 있는 번호는 다시 넣지 않아요
    if (Array.isArray(data.events)) {
      S.seenEvents = S.seenEvents || new Set();
      for (const e of [...data.events].reverse()) {
        if (S.seenEvents.has(e.id)) continue;
        S.seenEvents.add(e.id);
        if (S.eventsPrimed) pushEvent((e.kind === 'trade' ? '📦 ' : '🏳 ') + e.text, e.kind === 'trade' ? 'ally' : 'cap');
        else S.events.unshift({ text: (e.kind === 'trade' ? '📦 ' : '🏳 ') + e.text, kind: e.kind === 'trade' ? 'ally' : 'cap' });
      }
      S.events = S.events.slice(0, 12);
      S.eventsPrimed = true;
    }
    if (Array.isArray(data.diplomacy)) {
      const next = new Map();
      for (const d of data.diplomacy) next.set(d.a + ':' + d.b, d.status);
      for (const [key, status] of next) {
        const was = S.prevDip.get(key);
        if (was && was !== status) dipEvent(key, was, status);
      }
      S.dip = next; S.prevDip = new Map(next);
      dirty = true;
    }
    if (Array.isArray(data.map)) {
      for (const t of data.map) S.tiles.set(t[0], { terrain: t[1], res: t[2], owner: t[3], imp: t[4], imp_ruined: t[5] });
      S.hasMap = true;
      dirty = true;
    }
    if (Array.isArray(data.markets)) { S.markets = data.markets; dirty = true; }
    if (Array.isArray(data.units)) { S.units = data.units; dirty = true; }
    if (Array.isArray(data.cities)) {
      for (const c of data.cities) {
        const was = S.prevCityCountry.get(c.id);
        if (was != null && c.country != null && c.country !== was && c.name) capEvent(c, was);
        S.prevCityCountry.set(c.id, c.country);
      }
      S.cities = data.cities;
      dirty = true;
    }
    renderTop(); renderCards(); renderTicker();
    // 바뀐 것이 없으면 지도를 다시 그리지 않아요 (확대·이동이 절대 흔들리지 않게)
    const sig = [
      [...S.countries.values()].map(c => [c.id, c.coin, c.cities, c.name, colorOf(c)].join(':')).join('|'),
      [...S.dip.entries()].map(d => d.join(':')).join('|'),
      S.units.map(u => u.id + ':' + u.tile + ':' + u.country + ':' + u.kind + ':' + u.hp).join('|'),
      S.cities.map(c => c.id + ':' + c.country + ':' + c.hp).join('|'),
      S.markets.map(m => m.id + ':' + m.tile).join('|'),
      ownerSig(),
    ].join('#');
    if (dirty && sig !== S.lastSig) { S.lastSig = sig; paint(); }
  }
  // 땅 주인(색)이 바뀌었는지만 빠르게 확인하는 작은 서명
  function ownerSig() {
    let n = 0, k = 0;
    for (const [id, t] of S.tiles) { if (t.owner) { n = (n + id * (t.owner + 7)) % 1000000007; k++; } }
    return n + '/' + k + '/' + S.tiles.size;
  }
  // 지도 판(캔버스)은 그대로 두고 값만 바꿔요 → 확대·이동 상태가 유지돼요
  function paint() {
    if (!S.map || !S.hasMap) return;
    const countries = {};
    for (const [id, c] of S.countries) countries[id] = { color: colorOf(c), name: c.name };
    S.map.setData({ tiles: S.tiles, cities: S.cities, units: S.units, markets: S.markets,
      countries, all: true, me: null, sel: null });
    if (!S.fitDone) { S.fitDone = true; requestAnimationFrame(fitAll); }
  }

  function dipEvent(key, was, status) {
    const [a, b] = key.split(':').map(Number);
    const name = id => (S.countries.get(id) || {}).name || id + '번 나라';
    if (status === 'war') pushEvent(`⚔ ${name(a)} ↔ ${name(b)} 전쟁 시작!`, 'war');
    else if (status === 'ally') pushEvent(`🤝 ${name(a)} ↔ ${name(b)} 동맹 체결!`, 'ally');
    else if (status === 'peace' && was === 'war') pushEvent(`🕊 ${name(a)} ↔ ${name(b)} 평화 조약`, '');
  }
  function capEvent(city, wasCountry) {
    const name = id => (S.countries.get(id) || {}).name || id + '번 나라';
    const from = S.countries.get(wasCountry), to = S.countries.get(city.country);
    if (!from || !to || from === to) return;
    pushEvent(`🏳 ${name(to.id)}가 ${city.name} 점령! (${name(from.id)} → ${name(to.id)})`, 'cap');
  }
  function pushEvent(text, kind) {
    if (S.events[0] && S.events[0].text === text) return;
    S.events.unshift({ text, kind });
    S.events = S.events.slice(0, 12);
  }

  // 전쟁·동맹 표시: 수도 자리에 ⚔ / 🤝 배지 (겹침 그림)
  function drawOverlay() {
    if (!S.ov || !S.map || !S.fitDone) return;
    const cv = S.ov, ctx = cv.getContext('2d');
    const r = cv.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cv.width !== Math.round(r.width * dpr) || cv.height !== Math.round(r.height * dpr)) {
      cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, r.width, r.height);
    const st = S.map.st, z = st.cam.z;
    const toScreen = id => { const [x, y] = S.map.center(id); return [(x - st.cam.x) * z, (y - st.cam.y) * z]; };
    const capOf = id => (S.cities.find(c => c.country === id && c.kind === 'capital') || S.cities.find(c => c.country === id) || {}).tile;
    const seen = new Set();
    for (const [key, status] of S.dip) {
      if (status !== 'war' && status !== 'ally') continue;
      const [a, b] = key.split(':').map(Number);
      for (const id of (status === 'war' ? [a, b] : [a])) {
        const tag = id + ':' + status;
        if (seen.has(tag)) continue; seen.add(tag);
        const tile = capOf(id); if (tile == null) continue;
        const [x, y] = toScreen(tile);
        if (x < -40 || y < -40 || x > r.width + 40 || y > r.height + 40) continue;
        ctx.beginPath(); ctx.arc(x, y - 46, 17, 0, 7); ctx.fillStyle = 'rgba(10,12,18,.85)'; ctx.fill();
        ctx.lineWidth = 4; ctx.strokeStyle = status === 'war' ? '#FF6B5E' : '#7FC4FF'; ctx.stroke();
        ctx.font = '19px "Galmuri11", sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(status === 'war' ? '⚔' : '🤝', x, y - 45);
      }
    }
  }

  // ---------- 위 칸 · 카드 · 사건 띠 ----------
  function renderTop() {
    const g = S.game || {};
    elTurn.textContent = '턴 ' + (g.turn ?? '–');
    if (g.paused) elTime.textContent = '⏸';
    elPause.classList.toggle('on-pause', !!g.paused);
    elLock.classList.toggle('on-lock', g.combat_on === false);
    elWar.classList.toggle('on-war', [...S.dip.values()].includes('war'));
  }
  setInterval(() => {
    const g = S.game || {};
    if (g.paused) return;
    if (!g.turn_end) { elTime.textContent = '--:--'; return; }
    const sec = Math.max(0, Math.ceil((new Date(g.turn_end).getTime() - Date.now()) / 1000));
    elTime.textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
    elTime.classList.toggle('warn', sec <= 30);
  }, 500);

  function statsOf(id) {
    const c = S.countries.get(id) || {};
    const cities = c.cities != null ? c.cities : (S.cities.length ? S.cities.filter(x => x.country === id).length : null);
    const coin = c.coin ?? null;
    const missions = S.missions[id] ?? null;
    let allies = 0, wars = 0;
    for (const [key, status] of S.dip) {
      const [a, b] = key.split(':').map(Number);
      if (a !== id && b !== id) continue;
      if (status === 'ally') allies++; else if (status === 'war') wars++;
    }
    const score = (cities || 0) + (coin != null ? Math.floor(coin / 10) : 0) + allies * 3 + (missions || 0);
    return { cities, coin, missions, allies, wars, score };
  }
  function renderCards() {
    const ids = [...S.countries.keys()].sort((a, b) => a - b);
    if (!ids.length) return;
    const rows = ids.map(id => {
      const c = S.countries.get(id), s = statsOf(id);
      const dash = v => (v == null ? '—' : v);
      const coinHtml = s.coin == null ? '<span class="miss">🪙 코인 —</span>' : `🪙 코인 <b>${s.coin}</b>`;
      const misHtml = s.missions == null ? '<span class="miss">🚩 미션 —</span>' : `🚩 미션 <b>${s.missions}</b>`;
      const flag = c.flag_url
        ? `<img class="flag" src="${esc(c.flag_url)}" alt="">`
        : `<div class="flag chip" style="--c:${esc(colorOf(c))}">${id}</div>`;
      return `<div class="wb-card" style="--c:${esc(colorOf(c))}">
        ${flag}<div class="name">${esc(c.name || id + '번 나라')}</div>
        <div class="stats">🏙 도시 <b>${dash(s.cities)}</b> · ${coinHtml} · 🤝 동맹 <b>${s.allies}</b> · ${misHtml}${s.wars ? ` · ⚔ 전쟁 <b>${s.wars}</b>` : ''}</div>
        <div class="score">🏁 종합 점수 <b>${s.score}</b><small>도시 + 코인÷10 + 동맹×3 + 미션</small></div>
      </div>`;
    }).join('');
    if (cardBox.innerHTML !== rows) cardBox.innerHTML = rows;
  }
  function renderTicker() {
    const has = S.events.length > 0;
    tickerQuiet.style.display = has ? 'none' : '';
    tickerRun.style.display = has ? '' : 'none';
    if (!has) return;
    const one = S.events.map(e => `<span class="${e.kind}">${esc(e.text)}</span>`).join('');
    tickerRun.innerHTML = one + one;
    tickerRun.style.animationDuration = Math.max(18, S.events.length * 5) + 's';
  }
  function setOnline(ok) {
    S.online = ok;
    elNet.hidden = ok;
  }

  // ---------- 갱신 (10초 · 탭이 안 보이면 멈춤 · 실패해도 화면 유지) ----------
  const RETRY = [5000, 10000, 20000];
  function schedule(ms) {
    clearTimeout(S.timer);
    if (document.hidden) { S.timer = 0; return; }
    S.timer = setTimeout(pollNow, ms);
  }
  async function pollNow() {
    if (S.busy) return;
    if (document.hidden) { S.timer = 0; return; }
    S.busy = true;
    try {
      const data = await WarAPI.rpc('war_admin_board', S.known ? { p_known: S.known } : {});
      S.fails = 0; setOnline(true); elNet.textContent = '⟳ 연결 확인 중';
      if (data && typeof data === 'object') apply(data);
      // 완료 미션 수는 관제실 함수에서 (지시서가 허용한 기존 함수 읽기)
      if (!S.serverMissions && S.polled % 3 === 0) refreshMissions();   // 옛 서버(미션 수 없음)일 때만 보충
      S.polled++;
    } catch (e) {
      S.fails++;
      setOnline(false);          // 화면은 그대로 두고 구석 표시만
      if (e && e.code === 'NOT_ADMIN') elNet.textContent = '관제실에서 교사 로그인 뒤 이 탭을 새로 고쳐 주세요';
    } finally {
      S.busy = false;
      schedule(S.fails ? RETRY[Math.min(S.fails, RETRY.length) - 1] : 10000);
    }
  }
  async function refreshMissions() {
    try {
      const ms = await WarAPI.rpc('war_admin_missions');
      const by = {};
      for (const m of (ms.missions || [])) by[m.country] = (by[m.country] || 0) + (m.done || []).length;
      S.missions = by;
      renderCards();
    } catch (e) { /* 교사 세션이 아니거나 아직 없음 */ }
  }

  // ---------- 시작 ----------
  // 미리보기(?preview=1)면 가짜 데이터로 먼저 채워요 — 미리보기 DB 덤프에 war_admin_board가 아직 없어도 화면이 보이게
  async function seedFromPreview() {
    if (!window.WarData || !window.WarData.mode()) return;
    try {
      const st = await window.WarData.load();
      if (!st) return;
      S.synthetic = true;
      for (const c of st.countries || []) {
        S.countries.set(c.id, { id: c.id, name: c.name, type: c.type, coin: c.coin, cities: c.cities,
          color: c.color, flag_url: c.flag_url || null });
      }
      apply({ game: st.game, diplomacy: st.diplomacy,
        countries: (st.countries || []).map(c => ({ id: c.id, name: c.name, type: c.type, coin: c.coin, cities: c.cities })),
        map: st.tiles, cities: st.cities, units: st.units, markets: st.markets });
    } catch (e) { /* 가짜 데이터가 없으면 서버 데이터만 써요 */ }
  }
  async function start() {
    try {
      build();
      const canvas = $('.wb-map-canvas');
      S.map = window.WarHexMap.create(canvas, {});   // 지도 판은 이 한 번만 만들어요
      S.ov = $('.wb-overlay');
      bindUserMove(canvas);
      renderTop(); renderCards(); renderTicker();
      await seedFromPreview();
      await pollNow();
      setInterval(drawOverlay, 700);
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) { clearTimeout(S.timer); S.timer = 0; return; }
        if (!S.timer) schedule(0);   // 다시 보이면 바로 한 번 받아요
      });
    } catch (e) {
      console.error('전자칠판 시작 실패:', e);
      $('.wb-hint')?.replaceChildren('전자칠판을 여는 데 문제가 생겼어요: ' + (e.message || e));
    }
  }
  // 시험용 손잡이: 갱신을 직접 한 번 돌리고, 지도 상태(확대·위치)를 읽어요
  window.WarBoard = { refresh: pollNow, state: S, cam: () => (S.map ? { x: S.map.st.cam.x, y: S.map.st.cam.y, z: S.map.st.cam.z } : null) };
  start();
})();
