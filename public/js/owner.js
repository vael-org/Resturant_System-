// Shop owner dashboard.
const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'ownerToken';
const STATUS_LABEL = { empty: 'Available', ordering: 'Ordering', waiting: 'Waiting for food', eating: 'Dining', bill_requested: 'Bill requested' };
const ORDER_LABEL = { pending: 'Pending', cooking: 'Cooking', finished: 'Served', cancelled: 'Cancelled' };
const PAY_LABEL = { cash: 'Cash', qr: 'QR transfer', card: 'Card' };
const PAY_ICON = { cash: 'cash', qr: 'qr', card: 'card' };
const state = { view: 'overview', notifications: [], socket: null, filters: null, openBill: null, meals: [], mealCats: [] };

function store(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* ignore */ } }
function read(k) { try { return localStorage.getItem(k); } catch { return null; } }
const all = (sel) => document.querySelectorAll(sel);

// ---------- auth ----------
function showLogin() {
  state.socket?.disconnect();
  App.authToken = null;
  store(TOKEN_KEY, null);
  $('screen').classList.add('hidden');
  $('setup').classList.add('hidden');
  $('login').classList.remove('hidden');
  setTimeout(() => $('pw').focus(), 50);
}
function showSetup() {
  $('screen').classList.add('hidden');
  $('login').classList.add('hidden');
  $('setup').classList.remove('hidden');
  setTimeout(() => $('setup-pw').focus(), 50);
}
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  Sound.unlock();
  try {
    const r = await api('/api/auth/owner', { method: 'POST', body: { secret: $('pw').value } });
    App.authToken = r.token;
    store(TOKEN_KEY, r.token);
    $('pw').value = '';
    if (r.setup_required) showSetup(); else start();
  } catch (err) { toast(err.message, 'error'); }
});
$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  if (f.password !== f.password2) {
    toast('The two passwords are different', 'error');
    e.target.password2.focus();
    e.target.password2.select();
    return;
  }
  const btn = e.target.querySelector('[type=submit]');
  btn.disabled = true;
  try {
    await api('/api/owner/setup', { method: 'POST', body: { password: f.password, pin: f.pin } });
    e.target.reset();
    toast('Saved. Use the new PIN on the kitchen display.', 'ok');
    $('setup').classList.add('hidden');
    start();
  } catch (err) {
    if (err.status === 409) { $('setup').classList.add('hidden'); start(); return; } // done in another tab
    toast(err.message, 'error');
  } finally { btn.disabled = false; }
});
$('setup-signout').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
  showLogin();
});

// ---------- navigation ----------
const views = { overview: renderOverview, menu: renderMenu, billing: renderBilling, history: renderHistory, settings: renderSettings };
function go(view) {
  state.view = view;
  all('[data-nav]').forEach((b) => b.classList.toggle('active', b.dataset.nav === view));
  window.scrollTo({ top: 0 });
  refresh();
}
const refresh = debounce(() => views[state.view]().catch((e) => toast(e.message, 'error')), 120);

const pageHead = (title, sub = '', actions = '') => `
  <div class="page-head"><div class="titles"><h1>${title}</h1>${sub ? `<p>${sub}</p>` : ''}</div>${actions}</div>`;
const emptyState = (ic, title, text = '') => `
  <div class="empty"><div class="empty-ic">${icon(ic, 22)}</div><h3>${title}</h3>${text ? `<div class="small">${text}</div>` : ''}</div>`;
const statusBadge = (s) => `<span class="badge ${s}"><span class="dot"></span>${ORDER_LABEL[s]}</span>`;
const payBadge = (o) => o.status === 'cancelled' ? ''
  : `<span class="badge ${o.payment_status}">${o.payment_status === 'paid' ? `Paid · ${PAY_LABEL[o.payment_method] || ''}` : 'Unpaid'}</span>`;

// ---------- overview ----------
function orderBlock(o, { actions = true } = {}) {
  const editable = actions && o.status === 'pending' && o.payment_status !== 'paid';
  return `
    <div class="o-order">
      <div class="row wrap">
        <span class="strong">#${o.id}</span><span class="muted small">${fmtTime(o.created_at)}</span>
        ${statusBadge(o.status)} ${payBadge(o)}
        <span class="spacer"></span><span class="strong num">${money(o.subtotal)}</span>
      </div>
      <ul>${o.items.map((it) => `
        <li class="${it.cancelled || o.status === 'cancelled' ? 'cancelled' : ''}">
          <span class="q">${it.quantity}×</span><span style="flex:1">${esc(it.meal_name)} <span class="muted xs">@ ${money(it.unit_price_at_order_time)}</span></span>
          ${editable && !it.cancelled ? `<button class="btn danger-ghost sm" style="min-height:26px;padding:0 .4rem" data-cancel-item="${it.id}">Cancel</button>` : ''}
          ${it.note ? `<span class="note">Note: ${esc(it.note)}</span>` : ''}
          ${it.cancel_reason ? `<span class="note" style="color:var(--ink-3)">Cancelled: ${esc(it.cancel_reason)}</span>` : ''}
        </li>`).join('')}</ul>
      ${o.status === 'cancelled' && o.cancel_reason ? `<div class="xs muted" style="margin-top:.3rem">Reason: ${esc(o.cancel_reason)}</div>` : ''}
      ${editable ? `<button class="btn sm" style="margin-top:.5rem" data-cancel-order="${o.id}">${icon('x', 14)}Cancel order</button>` : ''}
    </div>`;
}

function tableTiles(tables) {
  return `<div class="table-grid">${tables.map((t) => `
    <button class="t-tile ${t.status}" data-table-tile="${t.id}" data-visit="${t.visit_id || ''}">
      <div class="tn">Table ${t.table_number}</div>
      <div class="ts"><span class="dot"></span>${STATUS_LABEL[t.status]}</div>
      ${t.visit_id ? `<div class="tt">${money(t.total)}</div>` : `<div class="tt muted">${t.status === 'ordering' ? 'Browsing menu' : 'No open bill'}</div>`}
      ${t.waiter_called_at ? `<div class="flag">${icon('concierge', 13)}Calling waiter</div>` : ''}
    </button>`).join('')}</div>`;
}

function kpi(label, ic, value, sub = '', cls = '') {
  return `<div class="kpi ${cls}"><div class="k-label">${icon(ic, 15)}${label}</div><div class="k-value">${value}</div>${sub ? `<div class="k-sub">${sub}</div>` : ''}</div>`;
}

async function renderOverview() {
  const d = await api('/api/owner/overview');
  if (state.view !== 'overview') return;
  const busy = d.tables.filter((t) => t.status !== 'empty').length;
  $('view').innerHTML = `
    ${pageHead('Overview', `${fmtDate(d.business_date)} · updates live`)}
    <div class="kpis">
      ${kpi('Revenue today', 'wallet', money(d.revenue), 'Paid bills only', 'primary')}
      ${kpi('Unpaid', 'receipt', money(d.unpaid), 'Open table bills')}
      ${kpi('Orders', 'bag', d.orders_count, 'Excluding cancelled')}
      ${kpi('Items sold', 'package', d.items_sold, `${busy} of ${d.tables.length} tables occupied`)}
    </div>

    <div class="section">
      <div class="section-head"><h2>Floor</h2>
        <div class="legend">
          <span><span class="dot" style="background:var(--surface-3)"></span>Available</span>
          <span><span class="dot" style="background:var(--info)"></span>Ordering</span>
          <span><span class="dot" style="background:#f59e0b"></span>Waiting</span>
          <span><span class="dot" style="background:#22c55e"></span>Dining</span>
          <span><span class="dot" style="background:var(--danger)"></span>Bill requested</span>
        </div>
      </div>
      ${tableTiles(d.tables)}
    </div>

    <div class="section">
      <div class="section-head"><h2>Today's orders by table</h2></div>
      <div class="two-col">
        ${d.by_table.map((t) => `
          <div class="card">
            <div class="tbl-head"><span class="tbl-num">${t.table_number}</span>
              <div style="flex:1"><div class="strong">Table ${t.table_number}</div><div class="xs muted">${t.orders.length} order${t.orders.length === 1 ? '' : 's'}</div></div>
              <span class="strong num">${money(t.subtotal)}</span></div>
            ${t.orders.length ? t.orders.map((o) => orderBlock(o)).join('') : '<div class="small muted" style="margin-top:.6rem">No orders yet today.</div>'}
          </div>`).join('')}
      </div>
    </div>`;
}

// ---------- menu management ----------
async function renderMenu() {
  const meals = await api('/api/owner/meals');
  if (state.view !== 'menu') return;
  const onToday = meals.filter((m) => m.is_available_today).length;
  const cats = [...new Set(meals.map((m) => m.category))].sort();
  state.meals = meals;
  state.mealCats = cats;
  $('view').innerHTML = `
    ${pageHead('Menu', `${onToday} of ${meals.length} items available today`, `
      <div class="row wrap">
        <button class="btn" id="copy-yesterday">${icon('copy', 16)}Copy yesterday's menu</button>
        <button class="btn primary" id="add-meal">${icon('plus', 16)}Add item</button>
      </div>`)}
    ${meals.length ? `<div class="list">${cats.map((c) => {
      const items = meals.filter((m) => m.category === c);
      return `
        <div class="list-group-title"><span>${esc(c)}</span><span>${items.filter((m) => m.is_available_today).length} / ${items.length} on today</span></div>
        ${items.map((m) => `
          <div class="meal-row ${m.is_available_today ? '' : 'off'}">
            <div class="mr-main">
              <img src="${esc(m.photo || '/img/placeholder.svg')}" alt="">
              <div class="mr-info">
                <div class="mname">${esc(m.name)}${m.name_local ? ` <span class="muted small" style="font-weight:400">${esc(m.name_local)}</span>` : ''}</div>
                <div class="mmeta"><span class="strong num" style="color:var(--ink)">${money(m.price)}</span>
                  <span>Sold ${m.sold_count_today}${m.daily_limit ? ` / ${m.daily_limit}` : ''}</span>
                  ${m.sold_out && m.is_available_today ? `<span class="badge cancelled">${m.manual_sold_out ? 'Out of stock' : 'Limit reached'}</span>` : ''}</div>
              </div>
            </div>
            <div class="mr-actions">
              ${m.manual_sold_out ? `<button class="btn ghost sm" data-restock="${m.id}" title="Back in stock">${icon('refresh', 15)}<span class="lbl">Restock</span></button>` : ''}
              <button class="btn ghost icon sm" data-edit="${m.id}" aria-label="Edit">${icon('edit', 15)}</button>
              <button class="btn ghost icon sm" style="color:var(--danger)" data-delete="${m.id}" aria-label="Delete">${icon('trash', 15)}</button>
            </div>
            <div class="avail"><label class="switch"><input type="checkbox" data-avail="${m.id}" ${m.is_available_today ? 'checked' : ''} aria-label="Available today"><span class="slider"></span></label><span>Today</span></div>
          </div>`).join('')}`;
    }).join('')}</div>` : `<div class="card">${emptyState('book', 'No menu items yet', 'Add your first item to get started.')}</div>`}`;
  $('add-meal').onclick = () => mealForm(null, cats);
  $('copy-yesterday').onclick = async () => {
    try {
      const r = await api('/api/owner/menu/copy-yesterday', { method: 'POST', body: {} });
      toast(`Copied ${r.added} item(s) from ${fmtDate(r.copied_from)}`, 'ok');
      refresh();
    } catch (e) { toast(e.message, 'error'); }
  };
}

function mealForm(meal, cats) {
  const m = meal || { name: '', name_local: '', price: '', category: '', description: '', description_local: '', photo: '', daily_limit: '' };
  const lang = esc(App.settings.local_language_name || 'local');
  const s = openSheet(`
    <div class="sheet-head"><h2>${meal ? 'Edit item' : 'New menu item'}</h2><button class="btn ghost icon sm" data-close aria-label="Close">${icon('x', 18)}</button></div>
    <form id="meal-form" class="stack">
      <div class="photo-pick">
        <img id="mf-img" src="${esc(m.photo || '/img/placeholder.svg')}" alt="">
        <div><label class="btn sm">${icon('image', 15)}Upload photo<input type="file" accept="image/*" id="mf-file" hidden></label>
          <div class="hint">JPG or PNG, resized automatically.</div></div>
      </div>
      <div class="grid-2">
        <label class="field"><span>Name (English)</span><input type="text" name="name" required value="${esc(m.name)}"></label>
        <label class="field"><span>Name (${lang})</span><input type="text" name="name_local" value="${esc(m.name_local || '')}"></label>
        <label class="field"><span>Price (${esc(App.settings.currency_symbol)})</span><input type="number" name="price" min="0" step="0.01" required value="${m.price}"></label>
        <label class="field"><span>Category</span><input type="text" name="category" list="cat-list" required value="${esc(m.category)}" placeholder="e.g. Rice, Noodles, Drinks"></label>
      </div>
      <datalist id="cat-list">${[...new Set(['Rice', 'Noodles', 'Drinks', 'Desserts', ...cats])].map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
      <label class="field"><span>Description (English)</span><textarea name="description" maxlength="200">${esc(m.description || '')}</textarea></label>
      <label class="field"><span>Description (${lang})</span><textarea name="description_local" maxlength="200">${esc(m.description_local || '')}</textarea></label>
      <label class="field"><span>Daily quantity limit</span><input type="number" name="daily_limit" min="0" step="1" value="${m.daily_limit ?? ''}" placeholder="Unlimited">
        <div class="hint">Automatically shows as sold out once this many are ordered today.</div></label>
      ${meal ? '' : '<label class="row small"><input type="checkbox" name="is_available_today" checked style="width:18px;height:18px;accent-color:var(--brand)"> Available today</label>'}
      <div class="sheet-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" type="submit">Save item</button></div>
    </form>`);
  let photo = m.photo || '';
  s.el.querySelector('#mf-file').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const data = await resizeImage(file);
      s.el.querySelector('#mf-img').src = data;
      photo = (await api('/api/owner/upload', { method: 'POST', body: { data } })).url;
    } catch (err) { toast(err.message || 'Could not read image', 'error'); }
  };
  s.el.querySelector('#meal-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    f.photo = photo;
    f.is_available_today = !!f.is_available_today;
    try {
      await api(meal ? `/api/owner/meals/${meal.id}` : '/api/owner/meals', { method: meal ? 'PUT' : 'POST', body: f });
      toast('Item saved', 'ok');
      s.close();
      refresh();
    } catch (err) { toast(err.message, 'error'); }
  };
}

// ---------- billing ----------
function billLines(v, { editable }) {
  return v.orders.map((o) => `
    <div style="margin-bottom:.6rem">
      <div class="row small muted" style="margin-bottom:.2rem"><span>Order #${o.id} · ${fmtTime(o.created_at)}</span>${statusBadge(o.status)}
        <span class="spacer"></span>${editable && o.status === 'pending' ? `<button class="btn danger-ghost sm" style="min-height:28px" data-cancel-order="${o.id}">Cancel order</button>` : ''}</div>
      ${o.items.map((it) => {
        const off = it.cancelled || o.status === 'cancelled';
        return `<div class="bill-line ${off ? 'off' : ''}">
          <span class="num" style="min-width:1.8em">${it.quantity}×</span>
          <span class="grow">${esc(it.meal_name)}${it.note ? `<br><span class="xs" style="color:var(--warn)">${esc(it.note)}</span>` : ''}</span>
          <span class="num">${money(it.quantity * it.unit_price_at_order_time)}</span>
          ${editable && o.status === 'pending' && !it.cancelled ? `<button class="btn ghost icon sm" style="color:var(--danger);width:28px;min-height:28px" data-cancel-item="${it.id}" aria-label="Cancel item">${icon('x', 14)}</button>` : ''}
        </div>`;
      }).join('')}
    </div>`).join('');
}

function totalsBlock(v) {
  return `
    <div class="sum-row"><span>Subtotal</span><span class="num">${money(v.subtotal)}</span></div>
    ${v.service_charge ? `<div class="sum-row"><span>Service charge${v.service_percent ? ` (${v.service_percent}%)` : ''}</span><span class="num">${money(v.service_charge)}</span></div>` : ''}
    ${v.tax ? `<div class="sum-row"><span>Tax${v.tax_percent ? ` (${v.tax_percent}%)` : ''}</span><span class="num">${money(v.tax)}</span></div>` : ''}
    <div class="sum-row total"><span>Total</span><span class="num">${money(v.total)}</span></div>`;
}

function setBillCount(bills) {
  const n = bills.filter((b) => b.bill_requested_at).length;
  all('.bill-count').forEach((el) => { el.textContent = n; el.classList.toggle('hidden', !n); });
}

async function renderBilling() {
  const bills = await api('/api/owner/bills');
  if (state.view !== 'billing') return;
  setBillCount(bills);
  $('view').innerHTML = `
    ${pageHead('Billing', bills.length ? `${bills.length} open bill${bills.length === 1 ? '' : 's'} · ${money(bills.reduce((s, v) => s + v.total, 0))} outstanding` : 'No outstanding bills')}
    ${bills.length ? `<div class="bills-grid">${bills.map((v) => {
      const inKitchen = v.orders.some((o) => o.status === 'pending' || o.status === 'cooking');
      const live = v.orders.filter((o) => o.status !== 'cancelled').length;
      return `
      <div class="card bill-tile ${v.bill_requested_at ? 'requested' : ''}">
        <div class="tbl-head">
          <span class="tbl-num">${v.table_number}</span>
          <div style="flex:1"><div class="strong">Table ${v.table_number}</div><div class="xs muted">Opened ${fmtTime(v.started_at)} · ${live} order${live === 1 ? '' : 's'}</div></div>
          <span class="strong num" style="font-size:1.15rem">${money(v.total)}</span>
        </div>
        <div class="row wrap" style="margin:.75rem 0">
          ${v.bill_requested_at ? '<span class="badge cancelled"><span class="dot"></span>Bill requested</span>' : ''}
          ${v.waiter_called_at ? '<span class="badge cooking"><span class="dot"></span>Calling waiter</span>' : ''}
          ${inKitchen ? '<span class="badge pending"><span class="dot"></span>Food in kitchen</span>' : '<span class="badge finished"><span class="dot"></span>All served</span>'}
        </div>
        <button class="btn dark block" data-open-bill="${v.id}">View bill & take payment</button>
      </div>`;
    }).join('')}</div>` : `<div class="card">${emptyState('card', 'All bills settled', 'Open table bills will appear here.')}</div>`}`;
}

async function openBill(visitId) {
  const v = await api(`/api/owner/visits/${visitId}`);
  state.openBill?.close();
  const inKitchen = v.orders.some((o) => o.status === 'pending' || o.status === 'cooking');
  const s = state.openBill = openSheet(`
    <div class="sheet-head"><h2>Table ${v.table_number}</h2><span class="muted small">Bill #${v.id}</span><button class="btn ghost icon sm" data-close aria-label="Close">${icon('x', 18)}</button></div>
    <div class="xs muted" style="margin:-.6rem 0 1rem">Opened ${fmtDateTime(v.started_at)}</div>
    ${billLines(v, { editable: v.status === 'open' })}
    <div style="margin:.4rem 0 1.2rem">${totalsBlock(v)}</div>
    ${v.status === 'open' ? `
      ${inKitchen ? `<div class="alert warn" style="margin-bottom:1rem">${icon('alert', 16)}Some items are still pending or cooking. Taking payment marks them as served.</div>` : ''}
      <div class="eyebrow" style="margin-bottom:.5rem">Take payment</div>
      <div class="pay-methods">
        ${['cash', 'qr', 'card'].map((m) => `<button class="btn" data-pay="${m}">${icon(PAY_ICON[m], 22)}${PAY_LABEL[m]}</button>`).join('')}
      </div>
      <div class="sheet-foot">
        <button class="btn" id="print-bill">${icon('printer', 16)}Print bill</button>
        <button class="btn" id="clear-req">${icon('check', 16)}Clear requests</button>
      </div>` : `<button class="btn dark block" id="print-bill">${icon('printer', 16)}Print receipt</button>`}
  `, { onClose: () => { state.openBill = null; } });
  s.visitId = v.id;
  s.el.querySelector('#print-bill').onclick = () => printHtml(receiptHtml(v));
  const clr = s.el.querySelector('#clear-req');
  if (clr) clr.onclick = async () => { await api(`/api/owner/tables/${v.table_id}/clear-requests`, { method: 'POST', body: {} }); toast('Requests cleared', 'ok'); s.close(); refresh(); };
  s.el.querySelectorAll('[data-pay]').forEach((b) => {
    b.onclick = async () => {
      const method = b.dataset.pay;
      if (!(await confirmSheet(`Confirm ${PAY_LABEL[method]} payment`, `Record <b>${money(v.total)}</b> paid by ${PAY_LABEL[method]} for Table ${v.table_number}. The table will be reset for the next guests.`, { okText: 'Confirm payment' }))) return;
      try {
        const receipt = await api(`/api/owner/visits/${v.id}/pay`, { method: 'POST', body: { method } });
        s.close();
        showReceipt(receipt);
        refresh();
      } catch (e) { toast(e.message, 'error'); }
    };
  });
}

function receiptHtml(v) {
  const st = App.settings;
  const items = new Map();
  for (const o of v.orders) {
    if (o.status === 'cancelled') continue;
    for (const it of o.items) {
      if (it.cancelled) continue;
      const key = `${it.meal_name}|${it.unit_price_at_order_time}`;
      const cur = items.get(key) || { name: it.meal_name, price: it.unit_price_at_order_time, qty: 0 };
      cur.qty += it.quantity;
      items.set(key, cur);
    }
  }
  return `
    <div class="receipt">
      <div class="rc-head">
        ${st.logo ? `<img src="${esc(st.logo)}" alt="">` : ''}
        <div style="font-weight:700;font-size:1.05rem">${esc(st.restaurant_name)}</div>
        ${st.opening_hours ? `<div class="small">${esc(st.opening_hours)}</div>` : ''}
      </div>
      <div class="rl"><span>Table ${v.table_number}</span><span>Bill #${v.id}</span></div>
      <div class="rl"><span>${fmtDateTime(v.closed_at || new Date().toISOString())}</span></div>
      <hr>
      ${[...items.values()].map((i) => `<div class="rl"><span>${i.qty} x ${esc(i.name)}</span><span>${money(i.qty * i.price)}</span></div>`).join('')}
      <hr>
      <div class="rl"><span>Subtotal</span><span>${money(v.subtotal)}</span></div>
      ${v.service_charge ? `<div class="rl"><span>Service ${v.service_percent || ''}%</span><span>${money(v.service_charge)}</span></div>` : ''}
      ${v.tax ? `<div class="rl"><span>Tax ${v.tax_percent || ''}%</span><span>${money(v.tax)}</span></div>` : ''}
      <div class="rl" style="font-weight:700;font-size:1.05rem"><span>TOTAL</span><span>${money(v.total)}</span></div>
      ${v.payment_method ? `<div class="rl"><span>Paid by</span><span>${PAY_LABEL[v.payment_method]}</span></div>` : '<div class="center" style="margin-top:.4rem">*** NOT YET PAID ***</div>'}
      <hr><div class="center">Thank you · ขอบคุณ</div>
    </div>`;
}

function showReceipt(v) {
  const s = openSheet(`
    <div class="center" style="margin-bottom:1rem"><div class="success-mark">${icon('check', 28)}</div><h2>Payment recorded</h2>
      <div class="small muted">Table ${v.table_number} has been reset.</div></div>
    <div class="card" style="box-shadow:none">${receiptHtml(v)}</div>
    <div class="sheet-foot">
      <button class="btn" data-close>Done</button>
      <button class="btn dark" id="rc-print">${icon('printer', 16)}Print receipt</button>
    </div>`);
  s.el.querySelector('#rc-print').onclick = () => printHtml(receiptHtml(v));
}

// ---------- reports ----------
function barChart(rows, { value, label, format = (v) => v, showValues = true, labelEvery = 1 }) {
  const max = Math.max(1, ...rows.map((r) => r[value]));
  return `
    <div class="chart">
      <div class="bars">${rows.map((r) => `
        <div class="bar-col" tabindex="0" data-tip="${esc(`${r.tip || r[label]}: ${format(r[value])}`)}">
          ${showValues && r[value] ? `<span class="bar-val">${esc(format(r[value], true))}</span>` : ''}
          <div class="bar" style="height:${(r[value] / max) * 100}%"></div>
        </div>`).join('')}</div>
      <div class="labels">${rows.map((r, i) => `<span>${(rows.length - 1 - i) % labelEvery ? '' : esc(r[label])}</span>`).join('')}</div>
    </div>`;
}
const compactMoney = (v, short) => short && v >= 1000 ? `${App.settings.currency_symbol}${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : money(v);

function defaultFilters() {
  const today = App.settings.business_date || new Date().toISOString().slice(0, 10);
  const d = new Date(today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 6);
  return { from: d.toISOString().slice(0, 10), to: today, table: '' };
}

function topTable(rows, key) {
  if (!rows.length) return `<div style="padding:1rem">${emptyState('chart', 'No sales in this period')}</div>`;
  return `<table class="data"><thead><tr><th>#</th><th>Item</th><th class="r">Qty</th><th class="r">Revenue</th></tr></thead><tbody>
    ${rows.map((m, i) => `<tr><td class="rank">${i + 1}</td><td>${esc(m.name)}</td><td class="r num ${key === 'quantity' ? 'strong' : ''}">${m.quantity}</td>
      <td class="r num ${key === 'revenue' ? 'strong' : ''}">${money(m.revenue)}</td></tr>`).join('')}</tbody></table>`;
}

async function renderHistory() {
  state.filters ||= defaultFilters();
  const f = state.filters;
  const qs = `from=${f.from}&to=${f.to}&table=${f.table}`;
  const [h, r, tables] = await Promise.all([api(`/api/owner/history?${qs}`), api(`/api/owner/reports?${qs}`), api('/api/owner/tables')]);
  if (state.view !== 'history') return;
  const narrow = window.innerWidth < 700;
  const hourRows = (() => {
    const used = r.hours.filter((x) => x.orders);
    const lo = used.length ? Math.min(...used.map((x) => x.hour)) : 10;
    const hi = used.length ? Math.max(...used.map((x) => x.hour)) : 21;
    return r.hours.slice(lo, hi + 1).map((x) => ({ ...x, label: String(x.hour).padStart(2, '0'), tip: `${String(x.hour).padStart(2, '0')}:00–${String(x.hour + 1).padStart(2, '0')}:00` }));
  })();
  const avg = h.totals.orders_count ? h.totals.revenue / h.totals.orders_count : 0;
  $('view').innerHTML = `
    ${pageHead('Reports', `${fmtDate(f.from)} – ${fmtDate(f.to)}${f.table ? ` · Table ${f.table}` : ''}`, `<button class="btn" id="f-export">${icon('download', 16)}Export CSV</button>`)}
    <div class="card">
      <div class="filters">
        <label class="field"><span>From</span><input type="date" id="f-from" value="${f.from}"></label>
        <label class="field"><span>To</span><input type="date" id="f-to" value="${f.to}"></label>
        <label class="field full"><span>Table</span>
          <select id="f-table"><option value="">All tables</option>${tables.map((t) => `<option value="${t.table_number}" ${String(f.table) === String(t.table_number) ? 'selected' : ''}>Table ${t.table_number}</option>`).join('')}</select></label>
        <button class="btn dark full" id="f-apply">Apply</button>
      </div>
      <div class="quick-range">
        <button class="btn sm" data-range="today">Today</button>
        <button class="btn sm" data-range="7">Last 7 days</button>
        <button class="btn sm" data-range="30">Last 30 days</button>
        <button class="btn sm" data-range="month">This month</button>
      </div>
    </div>

    <div class="kpis" style="margin-top:1rem">
      ${kpi('Revenue', 'wallet', money(h.totals.revenue), 'Paid bills', 'primary')}
      ${kpi('Orders', 'bag', h.totals.orders_count)}
      ${kpi('Items sold', 'package', h.totals.items_sold)}
      ${kpi('Avg. per order', 'trending', money(Math.round(avg * 100) / 100))}
    </div>

    <div class="section two-col">
      <div class="card"><div class="card-head"><h2>Weekly revenue</h2><span class="xs muted">Last 12 weeks</span></div>
        ${barChart(r.weekly.map((w) => ({ ...w, tip: `Week of ${fmtDate(w.start)}` })), { value: 'revenue', label: 'label', format: compactMoney, labelEvery: narrow ? 3 : 2 })}</div>
      <div class="card"><div class="card-head"><h2>Monthly revenue</h2><span class="xs muted">Last 12 months</span></div>
        ${barChart(r.monthly, { value: 'revenue', label: 'label', format: compactMoney, labelEvery: narrow ? 2 : 1 })}</div>
    </div>

    <div class="section card"><div class="card-head"><h2>Busiest hours</h2><span class="xs muted">Orders placed, selected period</span></div>
      ${barChart(hourRows, { value: 'orders', label: 'label', format: (v) => `${v} order${v === 1 ? '' : 's'}`, showValues: hourRows.length <= 16, labelEvery: hourRows.length > 12 && narrow ? 2 : 1 })}</div>

    <div class="section two-col">
      <div class="card flush"><div class="card-head" style="padding:1rem 1.2rem 0"><h2>Top 10 by quantity</h2></div>${topTable(r.top_by_quantity, 'quantity')}</div>
      <div class="card flush"><div class="card-head" style="padding:1rem 1.2rem 0"><h2>Top 10 by revenue</h2></div>${topTable(r.top_by_revenue, 'revenue')}</div>
    </div>

    <div class="section">
      <div class="section-head"><h2>Daily breakdown</h2></div>
      ${h.days.map((d) => {
        const tablesWith = Object.keys(d.tables).sort((a, b) => a - b);
        return `
        <details class="day">
          <summary>
            <span class="chev">${icon('chevronRight', 16)}</span>
            <span class="strong" style="flex:1">${fmtDate(d.date)}</span>
            <span class="small muted">${d.orders_count} orders · ${d.items_sold} items</span>
            <span class="strong num" style="min-width:80px;text-align:right">${money(d.revenue)}</span>
          </summary>
          <div class="day-body">
            ${tablesWith.length ? tablesWith.map((tn) => `
              <div style="margin-top:.9rem"><div class="row"><span class="strong">Table ${tn}</span><span class="spacer"></span><span class="small muted num">${money(d.tables[tn].reduce((s, o) => s + o.subtotal, 0))}</span></div>
              ${d.tables[tn].map((o) => orderBlock(o, { actions: false })).join('')}</div>`).join('') : '<p class="muted small">No orders on this day.</p>'}
          </div>
        </details>`;
      }).join('')}
    </div>`;

  const readFilters = () => ({ from: $('f-from').value, to: $('f-to').value, table: $('f-table').value });
  $('f-apply').onclick = () => { state.filters = readFilters(); refresh(); };
  $('f-export').onclick = async () => {
    const q = state.filters;
    try {
      const res = await api(`/api/owner/export.csv?from=${q.from}&to=${q.to}&table=${q.table}`, { raw: true });
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `orders_${q.from}_to_${q.to}${q.table ? `_table${q.table}` : ''}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (e) { toast(e.message, 'error'); }
  };
  all('[data-range]').forEach((b) => {
    b.onclick = () => {
      const today = App.settings.business_date;
      const shift = (n) => { const d = new Date(today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
      const r2 = b.dataset.range;
      const from = r2 === 'today' ? today : r2 === 'month' ? today.slice(0, 8) + '01' : shift(Number(r2) - 1);
      state.filters = { from, to: today, table: $('f-table').value };
      refresh();
    };
  });
}

// ---------- settings ----------
const settingsBlock = (title, desc, body) => `
  <div class="settings-grid"><div class="desc"><h2>${title}</h2><p>${desc}</p></div><div>${body}</div></div>`;

async function renderSettings() {
  const [s, tables] = await Promise.all([api('/api/owner/settings'), api('/api/owner/tables')]);
  if (state.view !== 'settings') return;
  $('view').innerHTML = `
    ${pageHead('Settings', 'Restaurant profile, billing, security and table QR codes')}
    ${settingsBlock('Restaurant profile', 'Shown on the customer menu, receipts and QR cards.', `
      <form class="card stack" id="settings-form">
        <div class="photo-pick">
          <img id="logo-img" src="${esc(s.logo || '/img/placeholder.svg')}" alt="">
          <div class="row wrap"><label class="btn sm">${icon('image', 15)}Upload logo<input type="file" accept="image/*" id="logo-file" hidden></label>
            ${s.logo ? '<button type="button" class="btn ghost sm" id="logo-remove">Remove</button>' : ''}</div>
        </div>
        <label class="field"><span>Restaurant name</span><input type="text" name="restaurant_name" value="${esc(s.restaurant_name)}" required></label>
        <label class="field"><span>Opening hours</span><input type="text" name="opening_hours" value="${esc(s.opening_hours)}"></label>
        <div class="grid-2">
          <label class="field"><span>Currency code</span><input type="text" name="currency_code" value="${esc(s.currency_code)}" maxlength="5"></label>
          <label class="field"><span>Currency symbol</span><input type="text" name="currency_symbol" value="${esc(s.currency_symbol)}" maxlength="5"></label>
          <label class="field"><span>Timezone</span><input type="text" name="timezone" value="${esc(s.timezone)}" list="tz-list"></label>
          <label class="field"><span>Business day starts at (hour)</span><input type="number" name="day_cutoff_hour" min="0" max="12" value="${esc(s.day_cutoff_hour)}"></label>
          <label class="field"><span>Service charge (%)</span><input type="number" name="service_percent" min="0" max="100" step="0.01" value="${esc(s.service_percent)}"></label>
          <label class="field"><span>Tax / VAT (%)</span><input type="number" name="tax_percent" min="0" max="100" step="0.01" value="${esc(s.tax_percent)}"></label>
        </div>
        <datalist id="tz-list">${['Asia/Bangkok', 'Asia/Singapore', 'Asia/Tokyo', 'Asia/Ho_Chi_Minh', 'Asia/Kuala_Lumpur', 'Asia/Jakarta', 'Asia/Manila', 'Europe/London', 'America/New_York', 'Australia/Sydney'].map((z) => `<option value="${z}">`).join('')}</datalist>
        <div class="hint" style="margin-top:-.3rem">Current business date: <b>${fmtDate(s.business_date)}</b>. Orders before the start hour count toward the previous day.</div>
        <label class="field"><span>Second language label</span><input type="text" name="local_language_name" value="${esc(s.local_language_name)}"></label>
        <label class="field"><span>Public address for QR codes</span><input type="url" name="base_url" value="${esc(s.base_url)}" placeholder="${esc(s.detected_base_url)}">
          <div class="hint">Leave blank to use ${esc(s.detected_base_url)}. Changing this changes every QR code.</div></label>
        <div class="row" style="justify-content:flex-end"><button class="btn primary" type="submit">Save changes</button></div>
      </form>`)}
    <div class="settings-sep"></div>
    ${settingsBlock('Security', 'Changing the PIN signs out the kitchen display.', `
      <div class="stack">
        <form class="card stack" id="pw-form">
          <h3>Owner password</h3>
          <div class="grid-2">
            <label class="field"><span>Current password</span><input type="password" name="current" required autocomplete="current-password"></label>
            <label class="field"><span>New password</span><input type="password" name="next" required minlength="8" autocomplete="new-password" placeholder="At least 8 characters"></label>
          </div>
          <div class="row" style="justify-content:flex-end"><button class="btn" type="submit">Update password</button></div>
        </form>
        <form class="card stack" id="pin-form">
          <h3>Kitchen PIN</h3>
          <label class="field"><span>New PIN</span><input type="password" name="pin" inputmode="numeric" pattern="\\d{6,8}" required placeholder="6–8 digits"></label>
          <div class="row" style="justify-content:flex-end"><button class="btn" type="submit">Update PIN</button></div>
        </form>
      </div>`)}
    <div class="settings-sep"></div>
    ${settingsBlock(`Tables & QR codes`, `${tables.length} active tables. Each QR code contains a secret token so it only works for its own table.`, `
      <div class="row wrap" style="margin-bottom:.9rem">
        <a class="btn dark" href="/owner/qr-print" target="_blank">${icon('printer', 16)}Print all QR codes</a>
        <button class="btn" id="add-table">${icon('plus', 16)}Add table</button>
      </div>
      <div class="qr-grid">${tables.map((t) => `
        <div class="card qr-card">
          <div class="strong">Table ${t.table_number}</div>
          <img src="${t.qr_data_url}" alt="QR code for table ${t.table_number}">
          <div class="url">${esc(t.qr_url)}</div>
          <div class="acts">
            <a class="btn ghost icon sm" href="${t.qr_data_url}" download="table-${t.table_number}-qr.png" title="Download PNG">${icon('download', 15)}</a>
            <a class="btn ghost icon sm" href="${esc(t.qr_url)}" target="_blank" title="Open menu">${icon('external', 15)}</a>
            <button class="btn ghost icon sm" data-regen="${t.id}" title="Generate new code">${icon('refresh', 15)}</button>
            <button class="btn ghost icon sm" style="color:var(--danger)" data-remove-table="${t.id}" title="Remove table">${icon('trash', 15)}</button>
          </div>
        </div>`).join('')}</div>`)}`;

  let logo = s.logo;
  $('logo-file').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const data = await resizeImage(file, 400);
    $('logo-img').src = data;
    logo = (await api('/api/owner/upload', { method: 'POST', body: { data } })).url;
  };
  const rm = $('logo-remove');
  if (rm) rm.onclick = () => { logo = ''; $('logo-img').src = '/img/placeholder.svg'; };
  $('settings-form').onsubmit = async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    body.logo = logo;
    try {
      await api('/api/owner/settings', { method: 'PUT', body });
      await loadSettings();
      applyBranding();
      toast('Settings saved', 'ok');
      refresh();
    } catch (err) { toast(err.message, 'error'); }
  };
  $('pw-form').onsubmit = async (e) => {
    e.preventDefault();
    try { await api('/api/owner/password', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) }); toast('Password updated', 'ok'); e.target.reset(); }
    catch (err) { toast(err.message, 'error'); }
  };
  $('pin-form').onsubmit = async (e) => {
    e.preventDefault();
    try { await api('/api/owner/kitchen-pin', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) }); toast('Kitchen PIN updated', 'ok'); e.target.reset(); }
    catch (err) { toast(err.message, 'error'); }
  };
  $('add-table').onclick = async () => { await api('/api/owner/tables', { method: 'POST', body: {} }); toast('Table added', 'ok'); refresh(); };
}

// ---------- notifications ----------
async function loadNotifications() {
  state.notifications = await api('/api/staff/notifications');
  const n = state.notifications.length;
  all('.bell-count').forEach((el) => { el.textContent = n; el.classList.toggle('hidden', !n); });
}
function openNotifications() {
  const ic = { waiter: 'concierge', bill: 'receipt', soldout: 'ban' };
  const s = openSheet(`
    <div class="sheet-head"><h2>Notifications</h2><button class="btn ghost icon sm" data-close aria-label="Close">${icon('x', 18)}</button></div>
    ${state.notifications.length ? `<div class="list">${state.notifications.map((n) => `
      <div class="meal-row" data-row="${n.id}">
        <span class="tbl-num" style="color:var(--ink-2)">${icon(ic[n.type] || 'bell', 16)}</span>
        <div style="flex:1;min-width:0"><div class="strong small">${esc(n.message)}</div><div class="xs muted">${fmtTime(n.created_at)}</div></div>
        <button class="btn sm" data-ack="${n.id}">Dismiss</button>
      </div>`).join('')}</div>` : emptyState('bell', "You're all caught up")}`);
  s.el.addEventListener('click', async (e) => {
    const id = e.target.closest('[data-ack]')?.dataset.ack;
    if (!id) return;
    await api(`/api/staff/notifications/${id}/ack`, { method: 'POST', body: {} });
    s.el.querySelector(`[data-row="${id}"]`)?.remove();
  });
}

// ---------- global events ----------
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button, [data-table-tile]');
  if (!b) return;
  if (b.dataset.nav) return go(b.dataset.nav);
  if (b.classList.contains('bell-open')) return openNotifications();
  if (b.classList.contains('logout')) { await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {}); return showLogin(); }
  if (b.dataset.tableTile) { if (b.dataset.visit) openBill(b.dataset.visit); else toast('This table has no open bill'); return; }
  if (b.dataset.openBill) return openBill(b.dataset.openBill);
  if (b.dataset.edit) return mealForm(state.meals.find((m) => m.id === +b.dataset.edit), state.mealCats);
  if (b.dataset.restock) {
    await api(`/api/staff/meals/${b.dataset.restock}/soldout`, { method: 'POST', body: { sold_out: false } });
    return toast('Item is available again', 'ok');
  }
  if (b.dataset.delete) {
    const m = state.meals.find((x) => x.id === +b.dataset.delete);
    if (await confirmSheet('Delete item?', `"${esc(m.name)}" will be removed from the menu. Past orders keep their history.`, { okText: 'Delete', danger: true })) {
      await api(`/api/owner/meals/${m.id}`, { method: 'DELETE' });
      toast('Item deleted', 'ok');
    }
    return;
  }
  if (b.dataset.cancelOrder || b.dataset.cancelItem) {
    const isOrder = !!b.dataset.cancelOrder;
    const reason = await confirmSheet(isOrder ? 'Cancel order' : 'Cancel item', 'Only possible before the kitchen starts cooking.', { okText: 'Cancel it', cancelText: 'Keep', danger: true, input: 'Reason' });
    if (!reason) return;
    try {
      await api(isOrder ? `/api/owner/orders/${b.dataset.cancelOrder}/cancel` : `/api/owner/order-items/${b.dataset.cancelItem}/cancel`, { method: 'POST', body: { reason } });
      toast('Cancelled', 'ok');
      if (state.openBill) openBill(state.openBill.visitId);
    } catch (err) { toast(err.message, 'error'); }
    return;
  }
  if (b.dataset.regen) {
    if (await confirmSheet('Generate a new QR code?', 'The current QR code for this table will stop working immediately. Print and place the new one.', { okText: 'Generate', danger: true })) {
      await api(`/api/owner/tables/${b.dataset.regen}/regenerate`, { method: 'POST', body: {} });
      refresh();
    }
    return;
  }
  if (b.dataset.removeTable) {
    if (await confirmSheet('Remove table?', 'Its QR code will stop working. Past orders stay in history.', { okText: 'Remove', danger: true })) {
      try { await api(`/api/owner/tables/${b.dataset.removeTable}`, { method: 'DELETE' }); refresh(); } catch (err) { toast(err.message, 'error'); }
    }
  }
});
document.addEventListener('change', async (e) => {
  const id = e.target.dataset.avail;
  if (!id) return;
  try { await api(`/api/owner/meals/${id}/available`, { method: 'POST', body: { available: e.target.checked } }); }
  catch (err) { toast(err.message, 'error'); e.target.checked = !e.target.checked; }
});

// Chart tooltips (hover / focus on any bar column).
let tipEl = null;
function showTip(col) {
  const chart = col.closest('.chart');
  tipEl?.remove();
  tipEl = document.createElement('div');
  tipEl.className = 'tip';
  tipEl.textContent = col.dataset.tip;
  chart.appendChild(tipEl);
  const cr = chart.getBoundingClientRect(), br = col.querySelector('.bar').getBoundingClientRect();
  const x = Math.min(Math.max(br.left - cr.left + br.width / 2, 60), cr.width - 60);
  tipEl.style.left = `${x}px`;
  tipEl.style.top = `${Math.min(br.top - cr.top, 150)}px`;
}
document.addEventListener('mouseover', (e) => { const c = e.target.closest('.bar-col'); if (c) showTip(c); });
document.addEventListener('focusin', (e) => { const c = e.target.closest('.bar-col'); if (c) showTip(c); });
document.addEventListener('mouseout', (e) => { if (e.target.closest('.bar-col') && !e.relatedTarget?.closest?.('.bar-col')) { tipEl?.remove(); tipEl = null; } });

// ---------- start ----------
function applyBranding() {
  all('.brand-name').forEach((el) => { el.textContent = App.settings.restaurant_name; });
  all('.brand-mark').forEach((el) => { el.innerHTML = App.settings.logo ? `<img src="${esc(App.settings.logo)}" alt="">` : icon('store', 17); });
}

function refreshBillCount() { api('/api/owner/bills').then(setBillCount).catch(() => {}); }

function start() {
  $('login').classList.add('hidden');
  $('screen').classList.remove('hidden');
  applyBranding();
  go(state.view);
  loadNotifications().catch(() => {});
  refreshBillCount();

  const socket = state.socket = io({ auth: { role: 'owner', token: App.authToken } });
  const live = () => { if (['overview', 'billing', 'menu'].includes(state.view)) refresh(); };
  socket.on('connect', live);
  socket.on('orders:changed', live);
  socket.on('tables:changed', () => { live(); refreshBillCount(); });
  socket.on('menu:changed', () => { if (state.view === 'menu') refresh(); });
  socket.on('order:new', (o) => { toast(`New order from Table ${o.table_number}`); Sound.play([784, 988]); });
  socket.on('notification', (n) => { toast(n.message); Sound.play([988, 784, 988]); loadNotifications().catch(() => {}); });
  socket.on('notifications:changed', () => loadNotifications().catch(() => {}));
  socket.on('day:changed', () => loadSettings().then(() => { state.filters = null; refresh(); }));
  socket.on('session:expired', showLogin);
  socket.on('setup:required', showSetup);
}

App.onUnauthorized = showLogin;
(async function init() {
  await loadSettings().catch(() => {});
  App.authToken = read(TOKEN_KEY);
  const me = App.authToken ? await api('/api/auth/me').catch(() => ({})) : {};
  if (me.role === 'owner' && me.setup_required) showSetup();
  else if (me.role === 'owner') start();
  else showLogin();
})();
