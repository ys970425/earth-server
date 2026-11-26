// 전자칠판 관전 모드 (읽기 전용): 지도 + 나라별 카드 + 사건 띠
// 데이터: war_poll(10초마다, 탭이 안 보이면 자동으로 멈춤) + WarData(미리보기 가짜 데이터)
//  + 있으면 war_admin_board(전자칠판 전용 서버 함수, docs/tasks/board-api.md) — 없으면 조용히 건너뛰어요.
// 교사용 화면이라 버튼이 없고, 학생 실명(닉네임)은 표시하지 않아요 (나라 이름만).
(function () {
  const R = window.RULES;
  const root = document.getElementById('wb-app');
  const S = {
    game: null, tiles: new Map(), cities: [], units: [], markets: [],
    dip: new Map(), prevDip: new Map(), prevCityCountry: new Map(),
    countries: new Map(),          // id → {name, color, type, coin, missions, flag_url}
    missionsByCountry: {},         // id → 완료 미션 수 (교사 함수에서만 와요)
    boardData: null, events: [], map: null, ov: null, ready: false, hasMap: false,
  };
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k === 'style') Object.assign(e.style, v);
      else if (v != null) e.setAttribute(k, v);
    }
    kids.flat().forEach(c => c != null && e.append(c));
    return e;
  }
  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));

  // ---------- 화면 골격 ----------
  let elTime, elTurn, elPause, elLock, elWar, cardBox, tickerRun, tickerQuiet;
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
    root.append(
      h('div', { class: 'wb-top' },
        h('div', { class: 'wb-title' }, '🗺 전쟁의 시간'),
        elTurn, elTime,
        h('div', { class: 'wb-badges' }, elPause, elLock, elWar)),
      h('div', { class: 'wb-map' },
        h('canvas', { class: 'wb-map-canvas' }),
        h('canvas', { class: 'wb-overlay' }),
        h('div', { class: 'wb-war-legend' }, '⚔ 전쟁 · 🤝 동맹 · 🏳 도시'),
        h('div', { class: 'wb-hint' }, '지도는 자동으로 전체가 보여요')),
      h('div', { class: 'wb-cards' }, h('h2', {}, '🏆 나라별 종합 점수'), cardBox),
      h('div', { class: 'wb-ticker' },
        h('div', { class: 'label' }, '📣 최근 사건'),
        h('div', { class: 'belt' }, tickerQuiet, tickerRun)));
  }

  // ---------- 데이터: 미리보기 가짜 데이터 + 관전 폴링 ----------
  async function loadInitialState() {
    // 미리보기면 state.json(가짜 데이터)에서 나라 색·코인·지도 첫 모양을 가져와요
    try {
      const st = await window.WarData.load();
      if (st) {
        S.tiles = new Map(st.tiles.map(t => [t[0], { terrain: t[1], res: t[2], owner: t[3], imp: t[4], imp_ruined: t[5] }]));
        S.cities = st.cities || []; S.units = st.units || []; S.markets = st.markets || [];
        for (const c of st.countries || []) {
          S.countries.set(c.id, { name: c.name, color: c.color, type: c.type, flag_url: c.flag_url || null,
            coin: c.coin, missions: null });
        }
        if (st.diplomacy) { S.dip = new Map(st.diplomacy.map(d => [d.a + ':' + d.b, d.status])); S.prevDip = new Map(S.dip); }
        for (const c of S.cities) S.prevCityCountry.set(c.id, c.country);
      }
    } catch (e) { console.warn('가짜 데이터 없음 (미리보기가 아니면 정상이에요):', e.message); }
    // 가짜 데이터만으로도 먼저 그린다 (미리보기 DB 초기화는 오래 걸릴 수 있어요)
    paintMap(); renderTop(); renderCards(); renderTicker(); drawOverlay();
    // war_me: 나라 목록(이름·유형) — 미리보기 학생 눈이면 성공, 교사 세션이면 NO_AUTH라 조용히 건너뛰어요
    try {
      const me = await WarAPI.rpc('war_me');
      for (const c of me.countries || []) {
        const have = S.countries.get(c.id) || {};
        S.countries.set(c.id, { ...have, name: c.name, type: c.type, color: have.color || (R.TYPES[c.type] || {}).color || '#888888' });
      }
    } catch (e) { /* 교사 세션에서는 war_poll의 countries로 이름만 와요 */ }
  }

  // 전자칠판 전용 함수가 서버에 있으면 쓰고, 없으면 조용히 건너뛰어요 (docs/tasks/board-api.md)
  async function tryBoardData() {
    try {
      const b = await WarAPI.rpc('war_admin_board');
      if (b && typeof b === 'object') {
        S.boardData = b;
        if (Array.isArray(b.countries)) {
          for (const c of b.countries) {
            const have = S.countries.get(c.id) || {};
            S.countries.set(c.id, { ...have, name: c.name ?? have.name, color: c.color ?? have.color,
              coin: c.coin ?? have.coin, missions: c.missions ?? have.missions ?? null });
          }
        }
        if (Array.isArray(b.tiles)) S.tiles = new Map(b.tiles.map(t => [t[0], { terrain: t[1], res: t[2], owner: t[3], imp: t[4], imp_ruined: t[5] }]));
        if (Array.isArray(b.cities)) S.cities = b.cities;
        if (Array.isArray(b.units)) S.units = b.units;
        if (Array.isArray(b.markets)) S.markets = b.markets;
        if (Array.isArray(b.diplomacy)) { const m = new Map(); for (const d of b.diplomacy) m.set(d.a + ':' + d.b, d.status); S.dip = m; }
        if (Array.isArray(b.events)) for (const ev of b.events.slice(0, 12)) pushEvent(ev.text || String(ev), ev.kind || '');
      }
    } catch (e) { /* 아직 서버에 함수가 없어요 — 폴백 데이터로 그려요 */ }
    // 교사 세션이면 관제실이 쓰는 미션 현황으로 완료 미션 수를 채워요 (학생 눈 미리보기는 NOT_ADMIN라 건너뛰어요)
    try {
      const ms = await WarAPI.rpc('war_admin_missions');
      const by = {};
      for (const m of (ms.missions || [])) by[m.country] = (by[m.country] || 0) + (m.done || []).length;
      S.missionsByCountry = by;
    } catch (e) { /* 학생 눈 미리보기에선 못 봐요 (report-board.md에 기록) */ }
  }

  // ---------- 폴링 적용 (war_poll) ----------
  function applyPoll(data) {
    if (data.game) S.game = data.game;
    if (data.diplomacy) {
      const next = new Map();
      for (const d of data.diplomacy) next.set(d.a + ':' + d.b, d.status);
      for (const [key, status] of next) {
        const was = S.prevDip.get(key);
        if (was && was !== status) dipEvent(key, was, status);
      }
      S.dip = next; S.prevDip = new Map(next);
    }
    if (data.map) {
      for (const t of data.map) S.tiles.set(t[0], { terrain: t[1], res: t[2], owner: t[3], imp: t[4], imp_ruined: t[5] });
      S.hasMap = true;
    }
    if (data.markets) S.markets = data.markets;
    if (data.cities) {
      for (const c of data.cities) {
        const was = S.prevCityCountry.get(c.id);
        if (was != null && c.country != null && c.country !== was && c.name) capEvent(c, was);
        S.prevCityCountry.set(c.id, c.country);
      }
      S.cities = data.cities;
      S.hasMap = true;
    }
    if (data.units) S.units = data.units;
    paintMap(); renderTop(); renderCards(); renderTicker();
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
    if (S.events[0] === text) return;
    S.events.unshift({ text, kind });
    S.events = S.events.slice(0, 12);
  }

  // ---------- 그리기 ----------
  function paintMap() {
    if (!S.map || !S.hasMap) return;
    const countries = {};
    for (const [id, c] of S.countries) countries[id] = { color: c.color, name: c.name };
    S.map.setData({ tiles: S.tiles, cities: S.cities, units: S.units, markets: S.markets,
      countries, all: true, me: null, sel: null });
    if (!S.ready) { S.ready = true; requestAnimationFrame(() => S.map.fitAll()); }
  }
  // 전쟁·동맹 표시: 수도 자리에 ⚔ / 🤝 배지를 얹어요 (지도 그림 위의 얇은 겹침 그림)
  function drawOverlay() {
    if (!S.ov || !S.map || !S.ready) return;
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
        const col = (S.countries.get(id) || {}).color || '#888';
        ctx.beginPath(); ctx.arc(x, y - 46, 17, 0, 7); ctx.fillStyle = 'rgba(10,12,18,.85)'; ctx.fill();
        ctx.lineWidth = 4; ctx.strokeStyle = status === 'war' ? '#FF6B5E' : '#7FC4FF'; ctx.stroke();
        ctx.font = '19px "Galmuri11", sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(status === 'war' ? '⚔' : '🤝', x, y - 45);
      }
    }
  }

  // ---------- 위 칸 · 카드 · 사건 띠 ----------
  let endAt = null;
  function renderTop() {
    const g = S.game || {};
    elTurn.textContent = '턴 ' + (g.turn ?? '–');
    endAt = g.turn_end || null;
    elTime.textContent = g.paused ? '⏸' : '--:--';
    elPause.classList.toggle('on-pause', !!g.paused);
    elLock.classList.toggle('on-lock', g.combat_on === false);
    elWar.classList.toggle('on-war', [...S.dip.values()].includes('war'));
  }
  setInterval(() => {
    const g = S.game || {};
    if (g.paused) return;   // renderTop이 ⏸로 표시해요
    if (!endAt) { elTime.textContent = '--:--'; return; }
    const sec = Math.max(0, Math.ceil((new Date(endAt).getTime() - Date.now()) / 1000));
    elTime.textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
    elTime.classList.toggle('warn', sec <= 30);
  }, 500);

  function statsOf(id) {
    const c = S.countries.get(id) || {};
    const cities = S.cities.length ? S.cities.filter(x => x.country === id).length : (c.cities ?? null);
    const coin = c.coin ?? null;
    const missions = c.missions ?? (S.missionsByCountry[id] ?? null);
    let allies = 0, wars = 0;
    for (const [key, status] of S.dip) {
      const [a, b] = key.split(':').map(Number);
      if (a !== id && b !== id) continue;
      if (status === 'ally') allies++; else if (status === 'war') wars++;
    }
    const known = cities != null && coin != null && missions != null;
    const score = (cities || 0) + (coin != null ? Math.floor(coin / 10) : 0) + allies * 3 + (missions || 0);
    return { cities, coin, missions, allies, wars, score, known };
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
        : `<div class="flag chip" style="--c:${esc(c.color || '#888')}">${id}</div>`;
      const note = s.known ? '' : '<small>※ 코인·미션 데이터는 전자칠판용 서버 함수(war_admin_board)가 생기면 채워져요</small>';
      return `<div class="wb-card" style="--c:${esc(c.color || '#888')}">
        ${flag}<div class="name">${esc(c.name || id + '번 나라')}</div>
        <div class="stats">🏙 도시 <b>${dash(s.cities)}</b> · ${coinHtml} · 🤝 동맹 <b>${s.allies}</b> · ${misHtml}${s.wars ? ` · ⚔ 전쟁 <b>${s.wars}</b>` : ''}</div>
        <div class="score">🏁 종합 점수 <b>${s.score}</b><small>도시 + 코인÷10 + 동맹×3 + 미션</small>${note}</div>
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
    tickerRun.innerHTML = one + one;   // 끊기지 않게 두 번 이어서 흘려요
    tickerRun.style.animationDuration = Math.max(18, S.events.length * 5) + 's';
  }

  // ---------- 시작 ----------
  async function start() {
    try {
      build();
      S.map = window.WarHexMap.create($('.wb-map-canvas'), {});
      S.ov = $('.wb-overlay');
      await loadInitialState();
      S.hasMap = S.tiles.size > 0;
      paintMap(); renderTop(); renderCards(); renderTicker(); drawOverlay();
      WarAPI.startPoll(applyPoll);
      setInterval(() => { if (document.hidden) return; tryBoardData().then(() => { paintMap(); renderTop(); renderCards(); renderTicker(); }); }, 10000);
      setInterval(drawOverlay, 700);
      window.addEventListener('resize', () => { if (S.ready) S.map.fitAll(); });
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (S.ready) S.map.fitAll(); });
    } catch (e) {
      console.error('전자칠판 시작 실패:', e);
      $('.wb-hint')?.replaceChildren('전자칠판을 여는 데 문제가 생겼어요: ' + (e.message || e));
    }
  }
  start();
})();
