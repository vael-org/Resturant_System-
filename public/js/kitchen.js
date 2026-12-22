// Kitchen display screen (tablet).
const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'kitchenToken';
const state = { tab: 'active', active: [], completed: [], menu: [], notifications: [], newIds: new Set(), knownIds: null, socket: null };

function store(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* ignore */ } }
function read(k) { try { return localStorage.getItem(k); } catch { return null; } }

// ---------- login ----------
let pin = '';
function renderPin() {
  $('pin-dots').innerHTML = Array.from({ length: Math.max(6, pin.length) }, (_, i) => `<span class="${i < pin.length ? 'on' : ''}"></span>`).join('');
}
function showLogin() {
  state.socket?.disconnect();
  App.authToken = null;
  store(TOKEN_KEY, null);
  $('screen').classList.add('hidden');
  $('login').classList.remove('hidden');
  pin = '';
  renderPin();
}
$('pinpad').innerHTML = [1, 2, 3, 4, 5, 6, 7, 8, 9, 'del', 0, 'ok'].map((k) =>
  k === 'del' ? `<button data-k="del" aria-label="Delete">${icon('backspace', 22)}</button>`
    : k === 'ok' ? '<button data-k="ok" class="go">Enter</button>'
      : `<button data-k="${k}">${k}</button>`).join('');
$('pinpad').addEventListener('click', async (e) => {
  const k = e.target.closest('button')?.dataset.k;
  if (!k) return;
  Sound.unlock(); // the tap gives us permission to play alerts later
  if (k === 'del') pin = pin.slice(0, -1);
  else if (k === 'ok') return submitPin();
  else if (pin.length < 8) pin += k;
  renderPin();
});
document.addEventListener('keydown', (e) => {
  if ($('login').classList.contains('hidden')) return;
  if (/^\d$/.test(e.key) && pin.length < 8) { pin += e.key; renderPin(); }
  if (e.key === 'Backspace') { pin = pin.slice(0, -1); renderPin(); }
  if (e.key === 'Enter') submitPin();
});
async function submitPin() {
  try {
    const r = await api('/api/auth/kitchen', { method: 'POST', body: { secret: pin } });
    App.authToken = r.token;
    store(TOKEN_KEY, r.token);
    start();
  } catch (e) {
    toast(e.message, 'error');
    pin = ''; renderPin();
  }
}

// ---------- rendering ----------
function itemsHtml(o) {
  return `<ul>${o.items.map((it) => `
    <li class="${it.cancelled ? 'cancelled' : ''}"><span class="qty">${it.quantity}×</span><span>${esc(it.meal_name)}</span>
      ${it.note ? `<span class="k-note">${icon('note', 14)}${esc(it.note)}</span>` : ''}</li>`).join('')}</ul>`;
}

function lateClass(o) {
  const m = elapsed(o.created_at).minutes;
  return m >= 25 ? 'late-2' : m >= 15 ? 'late-1' : '';
}

function renderStats() {
  const pending = state.active.filter((o) => o.status === 'pending').length;
  const cooking = state.active.length - pending;
  const oldest = state.active[0];
  $('k-stats').classList.toggle('hidden', state.tab !== 'active');
  const stat = (ic, v, l, extra = '') => `<div class="k-stat"><span class="ic">${icon(ic, 22)}</span><div><div class="v" ${extra}>${v}</div><div class="l">${l}</div></div></div>`;
  $('k-stats').innerHTML =
    stat('receipt', pending, 'New / waiting') +
    stat('flame', cooking, 'In progress') +
    stat('timer', oldest ? elapsed(oldest.created_at).text : '–', 'Longest wait', oldest ? `data-timer="${oldest.created_at}"` : '') +
    stat('checkCircle', state.completed.length, 'Completed today');
}

function renderActive() {
  if (!state.active.length) return `<div class="k-empty"><div class="ic">${icon('checkCircle', 26)}</div><h2>All caught up</h2>New orders will appear here automatically.</div>`;
  return `<div class="k-grid">${state.active.map((o) => `
    <div class="k-card st-${o.status} ${lateClass(o)} ${state.newIds.has(o.id) ? 'is-new' : ''}" data-order="${o.id}">
      <div class="k-head">
        <span class="k-table">${o.table_number}</span>
        <div class="k-meta">Order #${o.id} · ${fmtTime(o.created_at)}${state.newIds.has(o.id) ? '<span class="k-new-tag">NEW</span>' : ''}<br>
          <span class="badge ${o.status}"><span class="dot"></span>${o.status === 'pending' ? 'Waiting' : 'In progress'}</span></div>
        <span class="k-timer" data-timer="${o.created_at}">${elapsed(o.created_at).text}</span>
      </div>
      ${itemsHtml(o)}
      <div class="k-actions">
        ${o.status === 'pending'
          ? `<button class="btn primary" data-status="cooking" data-id="${o.id}">${icon('flame', 18)}Start cooking</button>`
          : `<button class="btn icon" data-status="pending" data-id="${o.id}" title="Move back to waiting">${icon('undo', 18)}</button>
             <button class="btn ok" data-status="finished" data-id="${o.id}">${icon('check', 18)}Mark finished</button>`}
      </div>
    </div>`).join('')}</div>`;
}

function renderCompleted() {
  if (!state.completed.length) return `<div class="k-empty"><div class="ic">${icon('receipt', 26)}</div><h2>Nothing completed yet</h2>Finished orders from today are listed here.</div>`;
  return `<div class="k-grid">${state.completed.map((o) => `
    <div class="k-card st-finished">
      <div class="k-head">
        <span class="k-table">${o.table_number}</span>
        <div class="k-meta">Order #${o.id} · ${fmtTime(o.created_at)} → ${fmtTime(o.finished_at)}<br>
          <span class="badge finished"><span class="dot"></span>Done in ${Math.max(1, Math.round((new Date(o.finished_at) - new Date(o.created_at)) / 60000))} min</span></div>
      </div>
      ${itemsHtml(o)}
      ${o.payment_status === 'paid'
        ? '<div class="k-actions"><span class="badge finished">Paid</span></div>'
        : `<div class="k-actions"><button class="btn sm" data-status="cooking" data-id="${o.id}">${icon('undo', 15)}Reopen</button></div>`}
    </div>`).join('')}</div>`;
}

function renderStock() {
  if (!state.menu.length) return `<div class="k-empty"><div class="ic">${icon('book', 26)}</div><h2>No menu today</h2>The owner has not set today's menu yet.</div>`;
  return `<div class="stock-list">
    <p style="color:var(--k-muted);margin:0 0 .4rem">Switch an item off to show it as sold out to customers immediately. The owner is notified.</p>
    ${state.menu.map((m) => `
    <div class="stock-row">
      <img src="${esc(m.photo || '/img/placeholder.svg')}" alt="">
      <div style="flex:1;min-width:0">
        <div style="font-weight:600">${esc(m.name)}</div>
        <div class="xs" style="color:var(--k-muted)">${esc(m.category)} · sold ${m.sold_count_today}${m.daily_limit ? ` of ${m.daily_limit}` : ''}${m.sold_out && !m.manual_sold_out ? ' · limit reached' : ''}</div>
      </div>
      <span class="state" style="color:${m.sold_out ? '#f87171' : '#4ade80'}">${m.sold_out ? 'Sold out' : 'Available'}</span>
      <label class="switch"><input type="checkbox" data-stock="${m.id}" ${m.manual_sold_out ? '' : 'checked'} aria-label="${esc(m.name)} in stock"><span class="slider"></span></label>
    </div>`).join('')}</div>`;
}

function render() {
  document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  $('c-active').textContent = state.active.length;
  $('c-done').textContent = state.completed.length;
  renderStats();
  $('view').innerHTML = state.tab === 'active' ? renderActive() : state.tab === 'completed' ? renderCompleted() : renderStock();
}

function renderBanners() {
  $('banners').innerHTML = state.notifications.filter((n) => n.type !== 'soldout').map((n) => `
    <div class="k-banner ${n.type === 'bill' ? 'bill' : ''}">
      ${icon(n.type === 'waiter' ? 'concierge' : 'receipt', 20)}
      <span style="flex:1">${esc(n.message)} <span style="opacity:.6">· ${fmtTime(n.created_at)}</span></span>
      <button data-ack="${n.id}">Acknowledge</button>
    </div>`).join('');
}

function tick() {
  $('clock').textContent = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: App.settings.timezone });
  document.querySelectorAll('[data-timer]').forEach((el) => {
    el.textContent = elapsed(el.dataset.timer).text;
    const card = el.closest('.k-card');
    if (!card) return;
    const m = elapsed(el.dataset.timer).minutes;
    card.classList.toggle('late-1', m >= 15 && m < 25);
    card.classList.toggle('late-2', m >= 25);
  });
}

// ---------- data ----------
async function loadOrders() {
  const [active, completed] = await Promise.all([api('/api/staff/orders'), api('/api/staff/orders?scope=completed')]);
  if (state.knownIds) {
    for (const o of active) if (!state.knownIds.has(o.id) && o.status === 'pending') state.newIds.add(o.id);
  }
  state.knownIds = new Set([...active, ...completed].map((o) => o.id));
  state.active = active;
  state.completed = completed;
  render();
}
async function loadMenu() { state.menu = await api('/api/staff/menu'); if (state.tab === 'stock') render(); }
async function loadNotifications() { state.notifications = await api('/api/staff/notifications'); renderBanners(); }

function newOrderAlert() {
  Sound.play();
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  const prev = document.title;
  document.title = 'New order';
  setTimeout(() => { document.title = prev; }, 4000);
  setTimeout(() => { state.newIds.clear(); render(); }, 15000);
}

function updateSoundBtn() {
  const on = Sound.ctx && Sound.ctx.state === 'running';
  $('sound-btn').innerHTML = on ? `${icon('volume', 15)}<span>Sound on</span>` : `${icon('mute', 15)}<span>Enable sound</span>`;
  $('sound-btn').classList.toggle('warn', !on);
}

// ---------- events ----------
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.tab) { state.tab = b.dataset.tab; render(); if (b.dataset.tab === 'stock') loadMenu(); return; }
  if (b.dataset.status) {
    b.disabled = true;
    try { await api(`/api/staff/orders/${b.dataset.id}/status`, { method: 'POST', body: { status: b.dataset.status } }); }
    catch (err) { toast(err.message, 'error'); b.disabled = false; }
    return;
  }
  if (b.dataset.ack) { await api(`/api/staff/notifications/${b.dataset.ack}/ack`, { method: 'POST', body: {} }).catch(() => {}); return; }
  if (b.id === 'sound-btn') { Sound.unlock(); setTimeout(updateSoundBtn, 100); Sound.play([660]); return; }
  if (b.id === 'logout') { await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {}); showLogin(); }
});
document.addEventListener('change', async (e) => {
  const id = e.target.dataset.stock;
  if (!id) return;
  const outOfStock = !e.target.checked;
  if (outOfStock && !(await confirmSheet('Mark as sold out?', 'Customers will see this item as <b>Sold out</b> and the owner will be notified.', { okText: 'Mark sold out', danger: true }))) {
    e.target.checked = true; return;
  }
  try { await api(`/api/staff/meals/${id}/soldout`, { method: 'POST', body: { sold_out: outOfStock } }); toast(outOfStock ? 'Marked as sold out' : 'Available again', 'ok'); }
  catch (err) { toast(err.message, 'error'); }
});

// ---------- start ----------
function start() {
  $('login').classList.add('hidden');
  $('screen').classList.remove('hidden');
  $('rname').textContent = App.settings.restaurant_name;
  updateSoundBtn();
  Promise.all([loadOrders(), loadMenu(), loadNotifications()]).catch(() => {});

  const socket = state.socket = io({ auth: { role: 'kitchen', token: App.authToken } });
  socket.on('connect', () => { loadOrders().catch(() => {}); loadNotifications().catch(() => {}); });
  socket.on('order:new', () => { loadOrders().then(newOrderAlert).catch(() => {}); });
  socket.on('orders:changed', debounce(() => loadOrders().catch(() => {}), 150));
  socket.on('menu:changed', debounce(() => loadMenu().catch(() => {}), 200));
  socket.on('notification', (n) => {
    if (n.type !== 'soldout') { Sound.play([988, 784]); toast(n.message); }
    loadNotifications().catch(() => {});
  });
  socket.on('notifications:changed', () => loadNotifications().catch(() => {}));
  socket.on('day:changed', () => loadOrders().catch(() => {}));
  socket.on('session:expired', () => { toast('Please log in again', 'error'); showLogin(); });
  socket.on('setup:required', () => { toast('The owner must finish the first-time setup first.', 'error'); showLogin(); });
}

App.onUnauthorized = showLogin;
setInterval(tick, 1000);
(async function init() {
  await loadSettings().catch(() => {});
  App.authToken = read(TOKEN_KEY);
  const me = App.authToken ? await api('/api/auth/me').catch(() => ({})) : {};
  if (me.role === 'kitchen' || me.role === 'owner') start(); else showLogin();
})();
