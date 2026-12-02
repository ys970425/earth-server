// 전쟁 관제실 「지원·기록」 탭 (2026-12-02)
// ① 교사 지원: 나라를 고르고 코인·자원·병력을 수량 버튼으로 주기/빼기 (서버 war_admin_support, 기록에 「교사 지원」으로 남아요)
// ② 나라별 금고·재고 표 (war_admin_ledger)
// ③ 학생 활동 기록: 시장 구매·나라 간 무역·예산 요청/승인·병력 이동·생산·공격·지휘권 (war_admin_log, 최신순, 나라별 거르기)
// 알림 창(alert) 없이 화면 안 안내만 써요. 버튼은 답이 올 때까지 잠가요(렉 때 두 번 지급 방지).
(function () {
  const R = window.RULES || {};
  const KIND_NAME = { market: '시장 구매', trade: '나라 간 무역', budget: '예산', move: '병력 이동', transfer: '지휘권',
    attack: '공격', produce: '생산', support: '교사 지원' };
  const BRANCH_NAME = { army: '육군', navy: '해군', air: '공군', civil: '공병' };
  const ROLE_NAME = { chief: '의장', engineer: '공병', army: '육군', navy: '해군', air: '공군' };
  let ui = null, visible = false, timer = 0, busy = false, logBusy = false;
  const st = { country: null, item: null, unit: null, logCountry: '', logKind: '', ledger: [] };

  function mount(el, ctx) {
    clearInterval(timer); timer = 0;
    ui = { el, ...ctx };
    el.innerHTML = '';
    const { h } = ui;
    el.append(
      h('div', { class: 'panel', id: 'support-panel' }),
      h('div', { class: 'panel', id: 'ledger-panel' }, h('div', { class: 'panel-title' }, '나라별 금고·재고'), h('p', { class: 'muted' }, '불러오는 중…')),
      h('div', { class: 'panel', id: 'log-panel' }));
    drawLogShell();
    if (visible) refreshAll();
  }
  function setVisible(on) {
    visible = on;
    clearInterval(timer); timer = 0;
    if (!on || !ui) return;
    refreshAll();
    // 탭이 보이는 동안만 10초마다 기록·금고를 새로 받아요 (탭이 뒤에 있으면 쉬어요)
    timer = setInterval(() => { if (!document.hidden) refreshAll(true); }, 10000);
  }
  async function refreshAll(quiet) {
    await Promise.all([loadLedger(quiet), loadLog(quiet)]);
  }

  // ---------- ① 교사 지원 ----------
  const itemName = k => k === 'coin' ? '코인' : (R.ITEMS && R.ITEMS[k] && R.ITEMS[k].name) || k;
  const unitName = k => ((ui.W.UNITS || {})[k] || {}).name || k;
  function drawSupport() {
    const { h } = ui, box = document.getElementById('support-panel'); if (!box) return;
    const cs = st.ledger;
    if (!cs.length) { box.replaceChildren(h('div', { class: 'panel-title' }, '교사 지원'), h('p', { class: 'muted' }, '전쟁 데이터가 없어요. 「연결 관리」에서 먼저 가져오기를 해요.')); return; }
    if (!cs.some(c => c.id === st.country)) st.country = cs[0].id;
    const items = Object.keys(R.ITEMS || {});
    if (!st.item || !items.includes(st.item)) st.item = items[0];
    const units = Object.entries(ui.W.UNITS || {}).filter(([, d]) => d && d.name);
    if (!st.unit || !(ui.W.UNITS || {})[st.unit]) st.unit = (units.find(([k]) => k === 'spear') || units[0] || [])[0];
    const c = cs.find(x => x.id === st.country);
    const btn = (label, item, qty, cls) => h('button', { class: 'small war-sup-btn ' + (cls || (qty > 0 ? 'plus' : 'minus')), 'data-item': item, 'data-qty': String(qty),
      disabled: busy ? '' : null, onclick: () => support(item, qty) }, label);
    const qtyRow = (item, list) => list.map(n => btn((n > 0 ? '+' : '−') + Math.abs(n), item, n));
    const itemSel = h('select', { id: 'sup-item', 'aria-label': '자원', onchange: e => { st.item = e.target.value; drawSupport(); } },
      items.map(k => h('option', { value: k, selected: k === st.item ? '' : null }, itemName(k))));
    const unitSel = h('select', { id: 'sup-unit', 'aria-label': '병력', onchange: e => { st.unit = e.target.value; drawSupport(); } },
      units.map(([k, d]) => h('option', { value: k, selected: k === st.unit ? '' : null },
        d.name + ' · ' + (BRANCH_NAME[d.branch] || BRANCH_NAME[(ui.W.BRANCH || {})[k]] || '공병'))));
    box.replaceChildren(
      h('div', { class: 'panel-title' }, '교사 지원', h('small', {}, '나라를 고르고 수량 버튼을 누르면 바로 주거나 빼요 · 기록에 「교사 지원」으로 남아요')),
      h('div', { class: 'row war-sup-countries' }, cs.map(x => h('button', {
        class: 'small' + (x.id === st.country ? ' primary' : ''), 'data-country': String(x.id),
        onclick: () => { st.country = x.id; drawSupport(); } }, x.id + '. ' + x.name))),
      h('div', { class: 'war-sup-grid' },
        h('div', { class: 'war-sup-row' }, h('b', {}, '코인'), h('span', { class: 'muted' }, '금고 ' + c.coin),
          h('div', { class: 'row' }, qtyRow('coin', [-100, -10, 10, 50, 100]))),
        h('div', { class: 'war-sup-row' }, h('b', {}, '자원'), itemSel, h('span', { class: 'muted' }, '금고 ' + ((c.inventory || {})[st.item] || 0)),
          h('div', { class: 'row' }, qtyRow(st.item, [-5, -1, 1, 5]))),
        h('div', { class: 'war-sup-row' }, h('b', {}, '병력'), unitSel, h('span', { class: 'muted' }, '지금 ' + ((c.units || {})[st.unit] || 0) + '부대'),
          h('div', { class: 'row' }, qtyRow(st.unit, [-1, 1, 2])))),
      h('div', { id: 'sup-note', role: 'status' }));
  }
  function supNote(msg, bad) {
    const el = document.getElementById('sup-note'); if (!el) return;
    el.textContent = msg || ''; el.className = msg ? 'war-note' + (bad ? ' bad' : '') : '';
  }
  async function support(item, qty) {
    if (busy) return;
    busy = true;
    document.querySelectorAll('.war-sup-btn').forEach(b => { b.disabled = true; });
    supNote('보내는 중…');
    const c = st.ledger.find(x => x.id === st.country) || {};
    const isUnit = !!(ui.W.UNITS || {})[item];
    let msg = '', bad = false;
    try {
      const r = await WarAPI.rpc('war_admin_support', { p_country: st.country, p_item: item, p_qty: qty });
      msg = c.name + ': ' + (isUnit ? unitName(item) : itemName(item)) + ' ' + (r.qty > 0 ? '+' : '−') + Math.abs(r.qty) + (isUnit ? '부대' : '') +
        ' (지금 ' + r.have + (isUnit ? '부대' : '') + ')' + (Math.abs(r.qty) < Math.abs(qty) ? ' · 있는 만큼만 뺐어요' : '');
    } catch (e) { msg = e.message; bad = true; }
    busy = false;
    await refreshAll(true);
    supNote(msg, bad);
  }

  // ---------- ② 금고·재고 표 ----------
  async function loadLedger(quiet) {
    try { st.ledger = (await WarAPI.rpc('war_admin_ledger')).countries || []; }
    catch (e) { if (!quiet) ui.onNote && ui.onNote(e.message, true); return; }
    if (!busy) { const note = document.getElementById('sup-note'); const keep = note && note.textContent; const cls = note && note.className; drawSupport(); if (keep) { const n = document.getElementById('sup-note'); n.textContent = keep; n.className = cls; } }
    drawLedger();
    drawLogFilters();
  }
  function drawLedger() {
    const { h } = ui, box = document.getElementById('ledger-panel'); if (!box) return;
    const chips = (obj, name) => Object.entries(obj || {}).filter(([, n]) => n).map(([k, n]) => h('span', { class: 'war-chip war-sup-chip' }, name(k) + ' ' + n));
    box.replaceChildren(h('div', { class: 'panel-title' }, '나라별 금고·재고', h('small', {}, '국고 = 의장이 나눠 주는 곳 · 역할 지갑 = 각 역할이 쓰는 곳')),
      h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'tbl war-table', id: 'ledger-table' },
        h('tr', {}, ['나라', '코인', '국고 창고', '역할 지갑', '병력'].map(t => h('th', {}, t))),
        st.ledger.map(c => h('tr', { 'data-country': String(c.id) },
          h('td', {}, c.id + '. ' + c.name),
          h('td', {}, h('b', {}, String(c.coin))),
          h('td', {}, chips(c.inventory, itemName)),
          h('td', {}, Object.entries(c.wallets || {}).map(([role, w]) => h('div', {}, h('small', { class: 'muted' }, (ROLE_NAME[role] || role) + ': '), chips(w, itemName)))),
          h('td', {}, chips(c.units, unitName)))))));
  }

  // ---------- ③ 활동 기록 ----------
  function drawLogShell() {
    const { h } = ui, box = document.getElementById('log-panel'); if (!box) return;
    box.replaceChildren(h('div', { class: 'panel-title' }, '학생 활동 기록', h('small', {}, '최신순 · 10초마다 새로 받아요')),
      h('div', { class: 'row', id: 'log-filters' }),
      h('div', { id: 'log-list' }, h('p', { class: 'muted' }, '불러오는 중…')));
    drawLogFilters();
  }
  function drawLogFilters() {
    const { h } = ui, row = document.getElementById('log-filters'); if (!row) return;
    row.replaceChildren(
      h('select', { id: 'log-country', 'aria-label': '나라 거르기', onchange: e => { st.logCountry = e.target.value; loadLog(); } },
        h('option', { value: '' }, '모든 나라'),
        st.ledger.map(c => h('option', { value: String(c.id), selected: String(c.id) === st.logCountry ? '' : null }, c.id + '. ' + c.name))),
      h('select', { id: 'log-kind', 'aria-label': '종류 거르기', onchange: e => { st.logKind = e.target.value; loadLog(); } },
        h('option', { value: '' }, '모든 종류'),
        Object.entries(KIND_NAME).map(([k, n]) => h('option', { value: k, selected: k === st.logKind ? '' : null }, n))),
      h('button', { class: 'small', onclick: () => refreshAll() }, '새로 고침'));
  }
  async function loadLog(quiet) {
    if (logBusy) return;
    logBusy = true;
    const { h } = ui;
    try {
      const r = await WarAPI.rpc('war_admin_log', { p_country: st.logCountry ? Number(st.logCountry) : null, p_kind: st.logKind || null, p_limit: 300 });
      const list = document.getElementById('log-list'); if (!list) return;
      const names = new Map(st.ledger.map(c => [c.id, c.name]));
      const rows = r.log || [];
      list.replaceChildren(rows.length ? h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'tbl war-table', id: 'log-table' },
        h('tr', {}, ['시각', '턴', '나라', '누가', '종류', '내용'].map(t => h('th', {}, t))),
        rows.map(l => h('tr', { class: 'log-' + l.kind },
          h('td', {}, l.at), h('td', {}, String(l.turn)), h('td', {}, l.country ? (names.get(l.country) || l.country + '번 나라') : '-'),
          h('td', {}, l.who || '-'), h('td', {}, KIND_NAME[l.kind] || l.kind), h('td', {}, l.text)))))
        : h('p', { class: 'muted' }, '아직 기록이 없어요.'));
    } catch (e) { if (!quiet) ui.onNote && ui.onNote(e.message, true); }
    finally { logBusy = false; }
  }

  window.WarAdminSupport = { mount, setVisible };
})();
