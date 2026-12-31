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

function createOrders(db) {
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

  for (const o of db.prepare("SELECT id, table_label FROM orders WHERE closed_at IS NULL AND table_label LIKE '0%'").all()) {
    const t = tableLabel(o.table_label);
    if (t !== o.table_label) db.prepare('UPDATE orders SET table_label = ? WHERE id = ?').run(t, o.id);
  }

  const getItem = db.prepare('SELECT i.id, i.name, i.available, i.price, i.vat, i.vat_mode, i.unit, c.name AS category FROM items i JOIN categories c ON c.id = i.category_id WHERE i.id = ?');
  const byClient = db.prepare('SELECT id FROM orders WHERE client_id = ?');
  const insOrder = db.prepare('INSERT INTO orders(client_id, table_label, waiter, note, status, created_at, updated_at, service_mode) VALUES(?,?,?,?,?,?,?,?)');
  const insLine = db.prepare('INSERT INTO order_items(order_id, item_id, name, category, qty, note, price, vat, unit) VALUES(?,?,?,?,?,?,?,?,?)');
  const getOrder = db.prepare('SELECT * FROM orders WHERE id = ?');
  const getLines = db.prepare('SELECT item_id, name, category, qty, note, price, vat, unit FROM order_items WHERE order_id = ? ORDER BY id');
  const listActive = db.prepare(`SELECT * FROM orders WHERE status IN ('new','preparing','ready') ORDER BY created_at, id`);
  const setStatusStmt = db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?');
  const delOneLines = db.prepare('DELETE FROM order_items WHERE order_id = ?');
  const editOrder = db.prepare('UPDATE orders SET table_label = ?, waiter = ?, note = ?, service_mode = ?, updated_at = ?, edited_at = ? WHERE id = ?');
  const cancelStmt = db.prepare("UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, updated_at = ? WHERE id = ?");
  const delLines = db.prepare("DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE created_at < ? AND (closed_at IS NOT NULL OR status = 'cancelled'))");
  const delOrders = db.prepare("DELETE FROM orders WHERE created_at < ? AND (closed_at IS NOT NULL OR status = 'cancelled')");

  const full = o => (o ? { ...o, items: getLines.all(o.id) } : null);

  function validate(body) {
    body = body || {};
    const table = tableLabel(body.table);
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
      lines.push({ unit, id: it.id, name: it.name, category: it.category, qty, note: clean(raw.note, 120), price: Number(it.price) || 0, vat: rateFor(it, service) });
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
    if (o.status !== 'new' || o.closed_at) return { error: `Η πρώτη αποστολή έχει ήδη φτάσει στην κουζίνα (παραγγελία #${id}). Δείτε την στις Ενεργές και στείλτε μόνο ό,τι λείπει.`, code: 409, arrived: true };
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      editOrder.run(v.table, v.waiter, v.note, v.service, now, now, id);
      delOneLines.run(id);
      for (const l of v.lines) insLine.run(id, l.id, l.name, l.category, l.qty, l.note, l.price, l.vat, l.unit);
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    return { order: full(getOrder.get(id)), duplicate: true, updated: true };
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
      for (const l of v.lines) insLine.run(id, l.id, l.name, l.category, l.qty, l.note, l.price, l.vat, l.unit);
      db.exec('COMMIT');
      return { order: full(getOrder.get(id)) };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  const list = () => listActive.all().map(full);

  function setStatus(id, status) {
    if (!STATUSES.includes(status)) return { error: 'Μη έγκυρη κατάσταση.' };
    const o = getOrder.get(id);
    if (!o) return { error: 'Η παραγγελία δεν βρέθηκε.', code: 404 };
    if (o.status === status) return { order: full(o) };
    if (!NEXT[o.status].includes(status)) return { error: 'Δεν επιτρέπεται αυτή η αλλαγή.', code: 409 };
    setStatusStmt.run(status, Date.now(), id);
    return { order: full(getOrder.get(id)) };
  }

  function cleanup() {
    const cut = Date.now() - KEEP_MS;
    db.exec('BEGIN');
    try { delLines.run(cut); delOrders.run(cut); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  }

  const get = id => full(getOrder.get(id));

  // «Διαγραφή» = ακύρωση με ίχνος: φεύγει από κουζίνα και λογαριασμό, μένει στο ιστορικό με το όνομα και την ώρα.
  function remove(id, by) {
    const o = getOrder.get(id);
    if (!o || o.status === 'cancelled') return { error: 'Η παραγγελία δεν βρέθηκε.', code: 404 };
    if (o.closed_at) return { error: 'Το τραπέζι έχει κλείσει. Η παραγγελία δεν διαγράφεται.', code: 409 };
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
  const closeQ = db.prepare("UPDATE orders SET closed_at = ?, updated_at = ?, status = CASE WHEN status IN ('new','preparing','ready') THEN 'served' ELSE status END WHERE table_label = ? AND closed_at IS NULL");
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
      const key = [l.item_id, l.name, l.price, l.vat, l.unit].join('|');
      const e = merged.get(key) || { name: l.name, price: l.price, vat: l.vat, unit: l.unit, qty: 0 };
      e.qty = round3(e.qty + l.qty);
      merged.set(key, e);
    }
    const lines = [...merged.values()].map(l => ({ ...l, total: Math.round(cents(l.price) * l.qty) }));
    return {
      table, orderIds: orders.map(o => o.id), since: orders.length ? orders[0].created_at : null,
      pending: orders.filter(o => ['new', 'preparing', 'ready'].includes(o.status)).length,
      lines, ...totals(lines),
    };
  }
  const openTables = () => openTablesQ.all().map(t => {
    const b = bill(t.table_label);
    return { table: t.table_label, since: t.since, orders: b.orderIds.length, gross: b.gross, pending: b.pending };
  });

  function closeTable(table, force) {
    const b = bill(table);
    if (!b.orderIds.length) return { error: 'Το τραπέζι δεν έχει ανοιχτές παραγγελίες.', code: 404 };
    if (b.pending && !force) return { error: 'Υπάρχουν παραγγελίες που δεν έχουν σερβιριστεί.', code: 409, pending: b.pending };
    const now = Date.now();
    closeQ.run(now, now, table);
    return { ok: true, bill: b };
  }

  return { validate, create, list, get, setStatus, remove, cancelledSince, history, cleanup, bill, openTables, closeTable };
}

// Σύνδεση με το express. ctx: { sign, getCookie, safeEq, attempts, adminAuthed, adminPassword, staffPassword, pub, path }
function mountOrders(app, db, ctx) {
  const core = createOrders(db);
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
  app.get('/api/staff/orders', guard, (req, res) => res.json({ now: Date.now(), orders: core.list(), cancelled: core.cancelledSince(10 * 60e3) }));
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
    const r = core.setStatus(Number(req.params.id), String((req.body && req.body.status) || ''));
    if (r.error) return res.status(r.code || 400).json({ error: r.error });
    res.json(r.order);
  });
  // Ιστορικό: μόνο με τον κωδικό διαχείρισης
  app.get('/api/admin/orders-history', (req, res) => {
    if (!ctx.adminAuthed(req)) return res.status(401).json({ error: 'Απαιτείται σύνδεση' });
    res.json({ orders: core.history(req.query.cancelled === '1', req.query.offset) });
  });
  const tableParam = tableLabel;
  app.get('/api/staff/tables', guard, (req, res) => res.json({ now: Date.now(), tables: core.openTables() }));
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
  app.get('/bill', (req, res) => res.sendFile(ctx.path.join(ctx.pub, 'bill.html')));
  app.get('/waiter', (req, res) => res.sendFile(ctx.path.join(ctx.pub, 'waiter.html')));
  app.get('/order', (req, res) => res.sendFile(ctx.path.join(ctx.pub, 'order.html')));
  app.get('/kitchen', (req, res) => res.sendFile(ctx.path.join(ctx.pub, 'kitchen.html')));
}

module.exports = { createOrders, mountOrders, STATUSES, ACTIVE, NEXT };
