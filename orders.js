'use strict';
// Παραγγελίες σερβιτόρων → κουζίνα. Χρησιμοποιεί τον ίδιο κατάλογο (πίνακας items) με το μενού.
const crypto = require('crypto');
const { rateFor } = require('./vat');

const STATUSES = ['new', 'preparing', 'ready', 'served', 'cancelled'];
const ACTIVE = ['new', 'preparing', 'ready'];
const NEXT = {
  new: ['preparing', 'ready', 'cancelled'],
  preparing: ['ready', 'new', 'cancelled'],
  ready: ['served', 'preparing', 'cancelled'],
  served: [],
  cancelled: [],
};
const KEEP_MS = 365 * 864e5; // ιστορικό 12 μηνών· ανοιχτά τραπέζια δεν σβήνονται ποτέ

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

// «07» και «7» είναι το ίδιο τραπέζι
const tableLabel = v => clean(v, 20).replace(/\s+/g, ' ').replace(/^0+(?=\d+$)/, '');
const MAX_KG = 20;
const round3 = x => Math.round(x * 1000) / 1000;

const STATIONS = ['kitchen', 'bar'];
const stationOf = v => (v === 'bar' ? 'bar' : 'kitchen');

function createOrders(db, { canon = t => t } = {}) {
  db.exec(`
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT UNIQUE,
  table_label TEXT NOT NULL,
  waiter TEXT DEFAULT '',
  note TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id INTEGER,
  name TEXT NOT NULL,
  category TEXT DEFAULT '',
  qty INTEGER NOT NULL,
  note TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
`);
  // Λογαριασμός: τιμή και ΦΠΑ κάθε γραμμής αποθηκεύονται τη στιγμή της παραγγελίας· το τραπέζι κλείνει με closed_at
  const colsOf = t => db.prepare(`PRAGMA table_info(${t})`).all().map(x => x.name);
  if (!colsOf('order_items').includes('price')) {
    db.exec('ALTER TABLE order_items ADD COLUMN price REAL NOT NULL DEFAULT 0');
    db.exec('ALTER TABLE order_items ADD COLUMN vat INTEGER NOT NULL DEFAULT 13');
    db.exec('UPDATE order_items SET price = COALESCE((SELECT price FROM items WHERE items.id = order_items.item_id), 0), vat = COALESCE((SELECT vat FROM items WHERE items.id = order_items.item_id), 13)');
  }
  // Μονάδα γραμμής: στα είδη με το κιλό το qty είναι κιλά (π.χ. 0.42)
  if (!colsOf('order_items').includes('unit')) db.exec("ALTER TABLE order_items ADD COLUMN unit TEXT NOT NULL DEFAULT 'piece'");
  if (!colsOf('orders').includes('closed_at')) db.exec('ALTER TABLE orders ADD COLUMN closed_at INTEGER');
  // Τραπέζι ή πακέτο, ποιος διέγραψε, και πότε άλλαξε η παραγγελία αφού στάλθηκε
  if (!colsOf('orders').includes('service_mode')) db.exec("ALTER TABLE orders ADD COLUMN service_mode TEXT NOT NULL DEFAULT 'dine_in'");
  if (!colsOf('orders').includes('cancelled_at')) db.exec('ALTER TABLE orders ADD COLUMN cancelled_at INTEGER');
  if (!colsOf('orders').includes('cancelled_by')) db.exec("ALTER TABLE orders ADD COLUMN cancelled_by TEXT DEFAULT ''");
  if (!colsOf('orders').includes('edited_at')) db.exec('ALTER TABLE orders ADD COLUMN edited_at INTEGER');

  // Κουζίνα και μπαρ: κάθε πόστο έχει δική του κατάσταση (null = δεν έχει τίποτα από αυτή την παραγγελία)
  if (!colsOf('categories').includes('station')) db.exec("ALTER TABLE categories ADD COLUMN station TEXT NOT NULL DEFAULT 'kitchen'");
  if (!colsOf('order_items').includes('station')) db.exec("ALTER TABLE order_items ADD COLUMN station TEXT NOT NULL DEFAULT 'kitchen'");
  if (!colsOf('orders').includes('st_kitchen')) db.exec('ALTER TABLE orders ADD COLUMN st_kitchen TEXT');
  if (!colsOf('orders').includes('st_bar')) db.exec('ALTER TABLE orders ADD COLUMN st_bar TEXT');
  db.exec("UPDATE orders SET st_kitchen = CASE WHEN status = 'cancelled' THEN 'new' ELSE status END WHERE st_kitchen IS NULL AND st_bar IS NULL");
  // Μεταφορά τραπεζιού, χωριστές πληρωμές, «ζήτησε λογαριασμό»
  if (!colsOf('order_items').includes('paid_qty')) db.exec('ALTER TABLE order_items ADD COLUMN paid_qty REAL NOT NULL DEFAULT 0');
  db.exec(`
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT UNIQUE, table_label TEXT NOT NULL, by_name TEXT DEFAULT '',
  lines TEXT NOT NULL, alloc TEXT NOT NULL, gross INTEGER NOT NULL, created_at INTEGER NOT NULL,
  closed_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_payments_table ON payments(table_label);
CREATE TABLE IF NOT EXISTS table_state (table_label TEXT PRIMARY KEY, bill_at INTEGER);
`);
  if (!colsOf('payments').includes('cancelled_at')) db.exec('ALTER TABLE payments ADD COLUMN cancelled_at INTEGER');
  if (!colsOf('payments').includes('cancelled_by')) db.exec("ALTER TABLE payments ADD COLUMN cancelled_by TEXT DEFAULT ''");

  for (const o of db.prepare("SELECT id, table_label FROM orders WHERE closed_at IS NULL AND table_label LIKE '0%'").all()) {
    const t = tableLabel(o.table_label);
    if (t !== o.table_label) db.prepare('UPDATE orders SET table_label = ? WHERE id = ?').run(t, o.id);
  }

  const getItem = db.prepare('SELECT i.id, i.name, i.available, i.price, i.vat, i.vat_mode, i.unit, c.name AS category, c.station FROM items i JOIN categories c ON c.id = i.category_id WHERE i.id = ?');
  const byClient = db.prepare('SELECT id FROM orders WHERE client_id = ?');
  const insOrder = db.prepare('INSERT INTO orders(client_id, table_label, waiter, note, status, created_at, updated_at, service_mode) VALUES(?,?,?,?,?,?,?,?)');
  const insLine = db.prepare('INSERT INTO order_items(order_id, item_id, name, category, qty, note, price, vat, unit, station) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const getOrder = db.prepare('SELECT * FROM orders WHERE id = ?');
  const getLines = db.prepare('SELECT id, item_id, name, category, qty, note, price, vat, unit, station, paid_qty FROM order_items WHERE order_id = ? ORDER BY id');
  const listActive = db.prepare(`SELECT * FROM orders WHERE status IN ('new','preparing','ready') ORDER BY created_at, id`);
  const setStatusStmt = db.prepare('UPDATE orders SET status = ?, st_kitchen = ?, st_bar = ?, updated_at = ? WHERE id = ?');
  const delOneLines = db.prepare('DELETE FROM order_items WHERE order_id = ?');
  const editOrder = db.prepare('UPDATE orders SET table_label = ?, waiter = ?, note = ?, service_mode = ?, updated_at = ?, edited_at = ? WHERE id = ?');
  const cancelStmt = db.prepare("UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, updated_at = ? WHERE id = ?");
  const delLines = db.prepare("DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE created_at < ? AND (closed_at IS NOT NULL OR status = 'cancelled'))");
  const delOrders = db.prepare("DELETE FROM orders WHERE created_at < ? AND (closed_at IS NOT NULL OR status = 'cancelled')");

  const full = o => (o ? { ...o, items: getLines.all(o.id) } : null);

  function validate(body) {
    body = body || {};
    const table = canon(tableLabel(body.table));
    if (!table || !/^[\p{L}\p{N} .\-\/]+$/u.test(table)) return { error: 'Γράψτε τραπέζι (π.χ. 7 ή Βεράντα 2).' };
    if (!Array.isArray(body.items) || !body.items.length) return { error: 'Η παραγγελία είναι κενή.' };
    if (body.items.length > 60) return { error: 'Πολλά πιάτα σε μία παραγγελία.' };
    const service = body.service === 'takeaway_delivery' ? 'takeaway_delivery' : 'dine_in';
    const lines = [];
    for (const raw of body.items) {
      const id = Number(raw && raw.id);
      let qty = Number(raw && raw.qty);
      if (!Number.isInteger(id)) return { error: 'Μη έγκυρο πιάτο ή ποσότητα.' };
      const it = getItem.get(id);
      if (!it) return { error: 'Ένα πιάτο δεν υπάρχει πια στον κατάλογο.' };
      if (!it.available) return { error: `Το «${it.name}» έχει εξαντληθεί.` };
      const unit = it.unit === 'kg' ? 'kg' : 'piece';
      if (unit === 'kg') {
        qty = round3(qty);
        if (!(qty > 0 && qty <= MAX_KG)) return { error: `Γράψτε τα κιλά για «${it.name}» (π.χ. 0,420).` };
      } else if (!Number.isInteger(qty) || qty < 1 || qty > 50) return { error: 'Μη έγκυρο πιάτο ή ποσότητα.' };
      lines.push({ unit, station: stationOf(it.station), id: it.id, name: it.name, category: it.category, qty, note: clean(raw.note, 120), price: Number(it.price) || 0, vat: rateFor(it, service) });
    }
    const cid = clean(body.clientId, 64);
    return {
      table, lines, service,
      note: clean(body.note, 200),
      waiter: clean(body.waiter, 30),
      clientId: /^[A-Za-z0-9-]{8,64}$/.test(cid) ? cid : null,
    };
  }

  // Ξαναστάλθηκε το ίδιο clientId. Αν το περιεχόμενο άλλαξε στο μεταξύ, δεν χάνεται τίποτα:
  // όσο η κουζίνα δεν έχει ξεκινήσει, η παραγγελία ενημερώνεται· αλλιώς ο σερβιτόρος ειδοποιείται.
  function resend(id, v) {
    const o = getOrder.get(id), sig = (h, ls) => JSON.stringify([h, ls.map(l => [l.item, l.qty, l.note]).sort()]);
    const before = sig([o.table_label, o.note, o.service_mode], getLines.all(id).map(l => ({ item: l.item_id, qty: l.qty, note: l.note })));
    const after = sig([v.table, v.note, v.service], v.lines.map(l => ({ item: l.id, qty: l.qty, note: l.note })));
    if (before === after) return { order: full(o), duplicate: true };
    const ls0 = getLines.all(id);
    if (o.closed_at || o.status === 'cancelled' || [o.st_kitchen, o.st_bar].some(s => s && s !== 'new') || ls0.some(l => l.paid_qty > 0)) return { error: `Η πρώτη αποστολή έχει ήδη φτάσει στην κουζίνα (παραγγελία #${id}). Δείτε την στις Ενεργές και στείλτε μόνο ό,τι λείπει.`, code: 409, arrived: true };
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      editOrder.run(v.table, v.waiter, v.note, v.service, now, now, id);
      delOneLines.run(id);
      addLines(id, v.lines);
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    return { order: full(getOrder.get(id)), duplicate: true, updated: true };
  }

  function addLines(id, lines) {
    for (const l of lines) insLine.run(id, l.id, l.name, l.category, l.qty, l.note, l.price, l.vat, l.unit, l.station);
    const has = s => (lines.some(l => l.station === s) ? 'new' : null);
    db.prepare('UPDATE orders SET st_kitchen = ?, st_bar = ? WHERE id = ?').run(has('kitchen'), has('bar'), id);
  }

  function create(body) {
    const v = validate(body);
    if (v.error) return { error: v.error };
    if (v.clientId) { // ίδια αποστολή ξανά (κακό δίκτυο) → επιστρέφει την ήδη καταχωρημένη
      const ex = byClient.get(v.clientId);
      if (ex) return resend(ex.id, v);
    }
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = insOrder.run(v.clientId, v.table, v.waiter, v.note, 'new', now, now, v.service);
      const id = Number(r.lastInsertRowid);
      addLines(id, v.lines);
      db.exec('COMMIT');
      return { order: full(getOrder.get(id)) };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  const setBill = db.prepare('INSERT INTO table_state(table_label, bill_at) VALUES(?, ?) ON CONFLICT(table_label) DO UPDATE SET bill_at = excluded.bill_at');
  // Χωρίς πόστο: όλη η παραγγελία. Με πόστο: μόνο τα δικά του είδη και η δική του κατάσταση.
  const list = station => {
    const all = listActive.all().map(full);
    if (!STATIONS.includes(station)) return all;
    return all.filter(o => ACTIVE.includes(o['st_' + station])).map(o => {
      const items = o.items.filter(l => l.station === station);
      return { ...o, status: o['st_' + station], items, others: o.items.length - items.length };
    });
  };
  // Συνολική κατάσταση από τα δύο πόστα
  const overall = sts => {
    const open = sts.filter(s => s && s !== 'served');
    if (!open.length) return 'served';
    if (open.every(s => s === 'new')) return 'new';
    return open.every(s => s === 'ready') ? 'ready' : 'preparing';
  };

  function setStatus(id, status, station) {
    if (!STATUSES.includes(status)) return { error: 'Μη έγκυρη κατάσταση.' };
    const o = getOrder.get(id);
    if (!o) return { error: 'Η παραγγελία δεν βρέθηκε.', code: 404 };
    const no = { error: 'Δεν επιτρέπεται αυτή η αλλαγή.', code: 409 };
    if (o.status === 'cancelled' || o.closed_at) return o.status === status ? { order: full(o) } : no;
    if (status === 'cancelled') { if (o.status === 'served') return no; const r = remove(id, ''); return r.error ? r : { order: full(getOrder.get(id)) }; }
    const st = { kitchen: o.st_kitchen, bar: o.st_bar };
    if (station !== undefined && (!STATIONS.includes(station) || !st[station])) return { error: 'Μη έγκυρο πόστο.' };
    for (const s of station ? [station] : STATIONS.filter(x => st[x] && (st[x] !== 'served' || o.status === 'served'))) {
      if (st[s] === status) continue;
      if (!NEXT[st[s]].includes(status)) return no;
      st[s] = status;
    }
    setStatusStmt.run(overall([st.kitchen, st.bar]), st.kitchen, st.bar, Date.now(), id);
    return { order: full(getOrder.get(id)) };
  }

  function cleanup() {
    const cut = Date.now() - KEEP_MS;
    db.exec('BEGIN');
    try { delLines.run(cut); delOrders.run(cut); db.prepare('DELETE FROM payments WHERE closed_at < ?').run(cut); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  }

  const get = id => full(getOrder.get(id));

  // «Διαγραφή» = ακύρωση με ίχνος: φεύγει από κουζίνα και λογαριασμό, μένει στο ιστορικό με το όνομα και την ώρα.
  function remove(id, by) {
    const o = getOrder.get(id);
    if (!o || o.status === 'cancelled') return { error: 'Η παραγγελία δεν βρέθηκε.', code: 404 };
    if (o.closed_at) return { error: 'Το τραπέζι έχει κλείσει. Η παραγγελία δεν διαγράφεται.', code: 409 };
    if (getLines.all(id).some(l => l.paid_qty > 0)) return { error: 'Έχουν ήδη πληρωθεί πιάτα αυτής της παραγγελίας. Δεν διαγράφεται.', code: 409 };
    const now = Date.now();
    cancelStmt.run(now, clean(by, 30) || 'άγνωστος', now, id);
    return { ok: true };
  }
  const recentCancelled = db.prepare("SELECT id, table_label, cancelled_by, cancelled_at FROM orders WHERE status = 'cancelled' AND cancelled_at > ? ORDER BY cancelled_at");
  const cancelledSince = ms => recentCancelled.all(Date.now() - ms);
  const historyAll = db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT ? OFFSET ?');
  const historyCancelled = db.prepare("SELECT * FROM orders WHERE status = 'cancelled' ORDER BY id DESC LIMIT ? OFFSET ?");
  const history = (onlyCancelled, offset) => (onlyCancelled ? historyCancelled : historyAll).all(100, Math.max(0, Number(offset) || 0)).map(full);

  // ---------- λογαριασμός ----------
  const openOrders = db.prepare("SELECT * FROM orders WHERE table_label = ? AND closed_at IS NULL AND status != 'cancelled' ORDER BY created_at, id");
  const openTablesQ = db.prepare("SELECT table_label, MIN(created_at) AS since FROM orders WHERE closed_at IS NULL AND status != 'cancelled' GROUP BY table_label ORDER BY since");
  const closeQ = db.prepare("UPDATE orders SET closed_at = ?, updated_at = ?, status = CASE WHEN status IN ('new','preparing','ready') THEN 'served' ELSE status END, st_kitchen = CASE WHEN st_kitchen IS NULL OR status = 'cancelled' THEN st_kitchen ELSE 'served' END, st_bar = CASE WHEN st_bar IS NULL OR status = 'cancelled' THEN st_bar ELSE 'served' END WHERE table_label = ? AND closed_at IS NULL");
  const openPays = db.prepare('SELECT * FROM payments WHERE table_label = ? AND closed_at IS NULL AND cancelled_at IS NULL ORDER BY id');
  const getPay = db.prepare('SELECT * FROM payments WHERE id = ?');
  const cents = x => Math.round((Number(x) || 0) * 100);

  function totals(lines) {
    const by = {};
    let gross = 0;
    for (const l of lines) { gross += l.total; by[l.vat] = (by[l.vat] || 0) + l.total; }
    const rates = Object.keys(by).map(Number).sort((a, b) => a - b).map(rate => {
      const g = by[rate], net = Math.round(g / (1 + rate / 100));
      return { rate, gross: g, net, vat: g - net };
    });
    return { gross, rates };
  }

  function bill(table) {
    const orders = openOrders.all(table);
    const merged = new Map();
    for (const o of orders) for (const l of getLines.all(o.id)) {
      // κάθε ψάρι με το βάρος του μένει χωριστή γραμμή· τα υπόλοιπα ίδια είδη ενώνονται
      const key = l.unit === 'kg' ? 'kg' + l.id : [l.item_id, l.name, l.price, l.vat].join('|');
      const left = round3(l.qty - l.paid_qty);
      if (left <= 0) continue;
      const e = merged.get(key) || { key, name: l.name, price: l.price, vat: l.vat, unit: l.unit, qty: 0, src: [] };
      e.qty = round3(e.qty + left); e.src.push([l.id, left]);
      merged.set(key, e);
    }
    const lines = [...merged.values()].map(l => ({ ...l, total: Math.round(cents(l.price) * l.qty) }));
    const payments = openPays.all(table).map(p => ({ id: p.id, gross: p.gross, at: p.created_at, by: p.by_name }));
    return {
      payments, paid: payments.reduce((a, p) => a + p.gross, 0),
      table, orderIds: orders.map(o => o.id), since: orders.length ? orders[0].created_at : null,
      pending: orders.filter(o => ['new', 'preparing', 'ready'].includes(o.status)).length,
      lines, ...totals(lines),
    };
  }
  const openTables = () => {
    const asked = new Map(db.prepare('SELECT table_label, bill_at FROM table_state WHERE bill_at IS NOT NULL').all().map(r => [r.table_label, r.bill_at]));
    return openTablesQ.all().map(t => {
      const b = bill(t.table_label), os = openOrders.all(t.table_label);
      const ready = os.some(o => o.st_kitchen === 'ready' || o.st_bar === 'ready');
      const billAt = asked.get(t.table_label) || null;
      return { table: t.table_label, since: t.since, orders: b.orderIds.length, gross: b.gross, paid: b.paid, pending: b.pending, billAt,
        takeaway: os.every(o => o.service_mode === 'takeaway_delivery'),
        state: ready ? 'ready' : b.pending ? 'waiting' : billAt ? 'bill' : 'served' };
    });
  };
  const isOpen = t => !!openOrders.get(t);
  function askBill(table, on) {
    if (!isOpen(table)) return { error: 'Το τραπέζι δεν έχει ανοιχτές παραγγελίες.', code: 404 };
    setBill.run(table, on ? Date.now() : null);
    return { ok: true };
  }

  // Μεταφορά όλου του τραπεζιού. Αν το άλλο είναι ανοιχτό, γίνεται ένωση (μόνο με merge).
  function moveTable(from, to, merge) {
    if (!to || !/^[\p{L}\p{N} .\-\/]+$/u.test(to)) return { error: 'Διαλέξτε τραπέζι.' };
    if (from === to) return { error: 'Είναι το ίδιο τραπέζι.' };
    if (!isOpen(from)) return { error: 'Το τραπέζι δεν έχει ανοιχτές παραγγελίες.', code: 404 };
    if (isOpen(to) && !merge) return { error: `Το τραπέζι ${to} είναι ανοιχτό.`, code: 409, occupied: true };
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("UPDATE orders SET table_label = ?, updated_at = ? WHERE table_label = ? AND closed_at IS NULL AND status != 'cancelled'").run(to, Date.now(), from);
      db.prepare('UPDATE payments SET table_label = ? WHERE table_label = ? AND closed_at IS NULL').run(to, from);
      setBill.run(from, null); setBill.run(to, null);
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    return { ok: true, table: to };
  }

  // ---------- χωριστός λογαριασμός: πληρώνονται κάποια πιάτα, τα υπόλοιπα μένουν στο τραπέζι ----------
  const payOut = p => { const lines = JSON.parse(p.lines); return { id: p.id, table: p.table_label, at: p.created_at, by: p.by_name, lines, ...totals(lines) }; };
  function pay(table, picks, by, clientId) {
    const cid = /^[A-Za-z0-9-]{8,64}$/.test(String(clientId || '')) ? String(clientId) : null;
    if (cid) { const ex = db.prepare('SELECT * FROM payments WHERE client_id = ?').get(cid); if (ex) return { payment: payOut(ex), duplicate: true }; }
    if (!Array.isArray(picks) || !picks.length) return { error: 'Διαλέξτε πιάτα.' };
    const b = bill(table), lines = [], alloc = [], used = new Set();
    for (const p of picks) {
      const l = b.lines.find(x => x.key === (p && p.key)), qty = round3(Number(p && p.qty));
      if (!l || used.has(l.key)) return { error: 'Ο λογαριασμός άλλαξε. Ανοίξτε τον ξανά.', code: 409 };
      used.add(l.key);
      if (l.unit === 'kg' ? qty !== l.qty : !Number.isInteger(qty) || qty < 1) return { error: 'Μη έγκυρη ποσότητα.' };
      if (qty > l.qty) return { error: `Από «${l.name}» μένουν ${l.qty}. Ανοίξτε ξανά τον λογαριασμό.`, code: 409 };
      let need = qty;
      for (const [id, left] of l.src) { const q = Math.min(need, left); if (q > 0) { alloc.push([id, q]); need = round3(need - q); } }
      lines.push({ name: l.name, price: l.price, vat: l.vat, unit: l.unit, qty, total: Math.round(cents(l.price) * qty) });
    }
    const gross = lines.reduce((a, l) => a + l.total, 0);
    db.exec('BEGIN IMMEDIATE');
    try {
      const up = db.prepare('UPDATE order_items SET paid_qty = ROUND(paid_qty + ?, 3) WHERE id = ?');
      for (const [id, q] of alloc) up.run(q, id);
      const r = db.prepare('INSERT INTO payments(client_id, table_label, by_name, lines, alloc, gross, created_at) VALUES(?,?,?,?,?,?,?)').run(cid, table, clean(by, 30), JSON.stringify(lines), JSON.stringify(alloc), gross, Date.now());
      db.exec('COMMIT');
      return { payment: payOut(getPay.get(Number(r.lastInsertRowid))) };
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  }
  // Αναίρεση: τα πιάτα γυρίζουν στον λογαριασμό. Η εγγραφή μένει στη βάση με το ποιος και πότε.
  function undoPay(id, by) {
    const p = getPay.get(id);
    if (!p) return { error: 'Η πληρωμή δεν βρέθηκε.', code: 404 };
    if (p.closed_at) return { error: 'Το τραπέζι έχει κλείσει.', code: 409 };
    if (p.cancelled_at) return { ok: true };
    db.exec('BEGIN IMMEDIATE');
    try {
      const up = db.prepare('UPDATE order_items SET paid_qty = MAX(0, ROUND(paid_qty - ?, 3)) WHERE id = ?');
      for (const [line, q] of JSON.parse(p.alloc)) up.run(q, line);
      db.prepare('UPDATE payments SET cancelled_at = ?, cancelled_by = ? WHERE id = ?').run(Date.now(), clean(by, 30), id);
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    return { ok: true };
  }
  const payment = id => { const p = getPay.get(id); return p ? payOut(p) : null; };

  function closeTable(table, force) {
    const b = bill(table);
    if (!b.orderIds.length) return { error: 'Το τραπέζι δεν έχει ανοιχτές παραγγελίες.', code: 404 };
    if (b.pending && !force) return { error: 'Υπάρχουν παραγγελίες που δεν έχουν σερβιριστεί.', code: 409, pending: b.pending };
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      closeQ.run(now, now, table);
      db.prepare('UPDATE payments SET closed_at = ? WHERE table_label = ? AND closed_at IS NULL').run(now, table);
      setBill.run(table, null);
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    return { ok: true, bill: b };
  }

  return { validate, create, list, get, setStatus, remove, cancelledSince, history, cleanup, bill, openTables, closeTable, askBill, moveTable, pay, undoPay, payment };
}

// Σύνδεση με το express. ctx: { sign, getCookie, safeEq, attempts, adminAuthed, adminPassword, staffPassword, pub, path }
function mountOrders(app, db, ctx) {
  const floor = ctx.floor;
  const core = createOrders(db, { canon: floor.canon });
  core.cleanup();
  setInterval(() => { try { core.cleanup(); } catch (e) { console.error(e); } }, 6 * 3600e3).unref();

  const TTL = 16 * 3600e3;
  const makeToken = () => { const exp = String(Date.now() + TTL); return exp + '.' + ctx.sign('staff:' + exp); };
  const staffAuthed = req => {
    if (ctx.adminAuthed(req)) return true;
    const [exp, sig] = ctx.getCookie(req, 'staff').split('.');
    if (!exp || !sig || +exp < Date.now()) return false;
    const good = ctx.sign('staff:' + exp);
    return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
  };
  const guard = (req, res, next) => (staffAuthed(req) ? next() : res.status(401).json({ error: 'Απαιτείται σύνδεση.' }));

  app.post('/api/staff/login', (req, res) => {
    const key = 'staff:' + req.ip;
    const a = ctx.attempts.get(key) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 15 * 60e3) { a.n = 0; a.t = Date.now(); }
    if (a.n >= 10) return res.status(429).json({ error: 'Πολλές προσπάθειες. Δοκιμάστε σε λίγα λεπτά.' });
    const pw = String((req.body && req.body.password) || '');
    const ok = (ctx.staffPassword && ctx.safeEq(pw, ctx.staffPassword)) || ctx.safeEq(pw, ctx.adminPassword);
    if (!ok) { a.n++; ctx.attempts.set(key, a); return res.status(401).json({ error: 'Λάθος κωδικός' }); }
    ctx.attempts.delete(key);
    res.cookie('staff', makeToken(), { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: TTL });
    res.json({ ok: true });
  });
  app.post('/api/staff/logout', (req, res) => { res.clearCookie('staff'); res.json({ ok: true }); });
  app.get('/api/staff/me', guard, (req, res) => res.json({ ok: true }));
  app.get('/api/staff/orders', guard, (req, res) => res.json({ now: Date.now(), orders: core.list(req.query.station), cancelled: core.cancelledSince(10 * 60e3) }));
  app.post('/api/staff/orders', guard, (req, res) => {
    const r = core.create(req.body);
    if (r.error) return res.status(r.code || 400).json({ error: r.error, arrived: r.arrived });
    res.status(r.duplicate ? 200 : 201).json(r.order);
  });
  app.get('/api/staff/orders/:id', guard, (req, res) => {
    const o = core.get(Number(req.params.id));
    if (!o) return res.status(404).json({ error: 'Η παραγγελία δεν βρέθηκε.' });
    res.json(o);
  });
  app.delete('/api/staff/orders/:id', guard, (req, res) => {
    const r = core.remove(Number(req.params.id), req.body && req.body.by);
    if (r.error) return res.status(r.code || 400).json({ error: r.error });
    res.json({ ok: true });
  });
  app.patch('/api/staff/orders/:id', guard, (req, res) => {
    const r = core.setStatus(Number(req.params.id), String((req.body && req.body.status) || ''), req.body && req.body.station);
    if (r.error) return res.status(r.code || 400).json({ error: r.error });
    res.json(r.order);
  });
  // Ιστορικό: μόνο με τον κωδικό διαχείρισης
  app.get('/api/admin/orders-history', (req, res) => {
    if (!ctx.adminAuthed(req)) return res.status(401).json({ error: 'Απαιτείται σύνδεση' });
    res.json({ orders: core.history(req.query.cancelled === '1', req.query.offset) });
  });
  const tableParam = v => floor.canon(tableLabel(v));
  const send = (res, r) => (r.error ? res.status(r.code || 400).json(r) : res.json(r));
  app.get('/api/staff/tables', guard, (req, res) => res.json({ now: Date.now(), tables: core.openTables(), floor: floor.list(), reservations: floor.day(String(req.query.day || '')).filter(r => !r.deleted_at) }));
  app.get('/api/staff/bill', guard, (req, res) => {
    const t = tableParam(req.query.table);
    if (!t) return res.status(400).json({ error: 'Λείπει το τραπέζι.' });
    res.json(core.bill(t));
  });
  app.post('/api/staff/tables/close', guard, (req, res) => {
    const t = tableParam(req.body && req.body.table);
    if (!t) return res.status(400).json({ error: 'Λείπει το τραπέζι.' });
    const r = core.closeTable(t, !!(req.body && req.body.force));
    if (r.error) return res.status(r.code || 400).json({ error: r.error, pending: r.pending });
    res.json({ ok: true });
  });
  app.post('/api/staff/tables/ask-bill', guard, (req, res) => send(res, core.askBill(tableParam(req.body && req.body.table), !!(req.body && req.body.on))));
  app.post('/api/staff/tables/move', guard, (req, res) => { const b = req.body || {}; send(res, core.moveTable(tableParam(b.from), tableParam(b.to), !!b.merge)); });
  app.post('/api/staff/pay', guard, (req, res) => { const b = req.body || {}; send(res, core.pay(tableParam(b.table), b.lines, b.by, b.clientId)); });
  app.post('/api/staff/payments/:id/undo', guard, (req, res) => send(res, core.undoPay(Number(req.params.id), req.body && req.body.by)));
  app.get('/api/staff/payments/:id', guard, (req, res) => { const p = core.payment(Number(req.params.id)); if (!p) return res.status(404).json({ error: 'Η πληρωμή δεν βρέθηκε.' }); res.json(p); });
  app.get('/api/staff/reservations', guard, (req, res) => res.json({ reservations: floor.day(String(req.query.day || '')) }));
  app.post('/api/staff/reservations', guard, (req, res) => send(res, floor.saveReservation(null, req.body)));
  app.put('/api/staff/reservations/:id', guard, (req, res) => send(res, floor.saveReservation(Number(req.params.id), req.body)));
  app.delete('/api/staff/reservations/:id', guard, (req, res) => send(res, floor.removeReservation(Number(req.params.id), req.body && req.body.by)));
  app.get('/bar', (req, res) => res.sendFile(ctx.path.join(ctx.pub, 'bar.html')));
  app.get('/bill', (req, res) => res.sendFile(ctx.path.join(ctx.pub, 'bill.html')));
  app.get('/waiter', (req, res) => res.sendFile(ctx.path.join(ctx.pub, 'waiter.html')));
  app.get('/order', (req, res) => res.sendFile(ctx.path.join(ctx.pub, 'order.html')));
  app.get('/kitchen', (req, res) => res.sendFile(ctx.path.join(ctx.pub, 'kitchen.html')));
}

module.exports = { createOrders, mountOrders, STATUSES, ACTIVE, NEXT };
