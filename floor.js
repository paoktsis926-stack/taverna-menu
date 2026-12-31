'use strict';
// Πλάνο τραπεζιών και κρατήσεις.
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const label = v => clean(v, 20).replace(/^0+(?=\d+$)/, '');
const okLabel = t => !!t && /^[\p{L}\p{N} .\-\/]+$/u.test(t);
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ς/g, 'σ');
const validDay = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d)) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;

function createFloor(db) {
  db.exec(`
CREATE TABLE IF NOT EXISTS floor_tables (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL UNIQUE, x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, time TEXT NOT NULL, name TEXT NOT NULL, phone TEXT DEFAULT '',
  people INTEGER NOT NULL, table_label TEXT NOT NULL DEFAULT '', note TEXT DEFAULT '', created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_reservations_day ON reservations(day);
`);
  const rc = db.prepare('PRAGMA table_info(reservations)').all().map(x => x.name);
  if (!rc.includes('deleted_at')) db.exec('ALTER TABLE reservations ADD COLUMN deleted_at INTEGER');
  if (!rc.includes('deleted_by')) db.exec("ALTER TABLE reservations ADD COLUMN deleted_by TEXT DEFAULT ''");
  const list = () => db.prepare('SELECT * FROM floor_tables ORDER BY id').all();
  // «βεραντα 2» που γράφτηκε στο χέρι = «Βεράντα 2» του πλάνου
  const canon = t => { const n = norm(t), f = list().find(x => norm(x.label) === n); return f ? f.label : t; };

  function save(rows) {
    if (!Array.isArray(rows) || rows.length > 200) return { error: 'Μη έγκυρο πλάνο.' };
    const seen = new Set(), out = [], pos = v => Math.min(100, Math.max(0, Number(v) || 0));
    for (const r of rows) {
      const l = label(r && r.label);
      if (!okLabel(l)) return { error: 'Μη έγκυρο όνομα τραπεζιού: «' + clean(r && r.label, 20) + '».' };
      if (seen.has(norm(l))) return { error: 'Το τραπέζι «' + l + '» υπάρχει δύο φορές.' };
      seen.add(norm(l));
      out.push({ id: Number.isInteger(r.id) ? r.id : null, label: l, x: pos(r.x), y: pos(r.y) });
    }
    const old = list(), rename = [];
    for (const o of old) {
      const n = out.find(r => r.id === o.id);
      if (n && n.label === o.label) continue;
      if (db.prepare("SELECT 1 FROM orders WHERE table_label = ? AND closed_at IS NULL AND status != 'cancelled'").get(o.label)) return { error: `Το τραπέζι «${o.label}» είναι ανοιχτό. Κλείστε το πρώτα.`, code: 409 };
      if (n) rename.push([o.label, n.label]);
    }
    db.transaction(() => {
      db.exec('DELETE FROM floor_tables');
      const ins = db.prepare('INSERT INTO floor_tables(id, label, x, y) VALUES(?,?,?,?)');
      const known = r => old.some(o => o.id === r.id);
      for (const r of out.filter(known)) ins.run(r.id, r.label, r.x, r.y);
      for (const r of out.filter(r => !known(r))) ins.run(null, r.label, r.x, r.y);
      // μετονομασία: ακολουθούν και οι κρατήσεις (πρώτα διαβάζονται όλες, για την περίπτωση που δύο τραπέζια αλλάζουν όνομα μεταξύ τους)
      const moves = rename.flatMap(([a, b]) => db.prepare('SELECT id FROM reservations WHERE table_label = ?').all(a).map(x => [b, x.id]));
      for (const m of moves) db.prepare('UPDATE reservations SET table_label = ? WHERE id = ?').run(...m);
      for (const o of db.prepare("SELECT DISTINCT table_label AS l FROM orders WHERE closed_at IS NULL AND status != 'cancelled'").all()) {
        const c = canon(o.l); if (c !== o.l) for (const t of ['orders', 'payments']) db.prepare(`UPDATE ${t} SET table_label = ? WHERE table_label = ? AND closed_at IS NULL`).run(c, o.l);
      }
    })();
    return { tables: list() };
  }

  // ---------- κρατήσεις ----------
  const getR = id => db.prepare('SELECT * FROM reservations WHERE id = ?').get(id);
  // Όλες της ημέρας, μαζί με όσες διαγράφηκαν (deleted_at), για να φαίνεται ποιος τις έσβησε
  const day = d => (validDay(d) ? db.prepare('SELECT * FROM reservations WHERE day = ? ORDER BY time, id').all(d) : []);
  function saveReservation(id, b) {
    b = b || {};
    if (id && (!getR(id) || getR(id).deleted_at)) return { error: 'Η κράτηση δεν βρέθηκε.', code: 404 };
    const d = String(b.day || ''), t = String(b.time || ''), name = clean(b.name, 60), people = Number(b.people), table = canon(label(b.table));
    if (!validDay(d)) return { error: 'Διαλέξτε ημερομηνία.' };
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return { error: 'Γράψτε ώρα (π.χ. 21:00).' };
    if (!name) return { error: 'Γράψτε όνομα.' };
    if (!Number.isInteger(people) || people < 1 || people > 999) return { error: 'Γράψτε πόσα άτομα.' };
    if (table && !okLabel(table)) return { error: 'Μη έγκυρο τραπέζι.' };
    if (table && !b.force) { // ίδιο τραπέζι, ίδια ημέρα και ώρα → ειδοποίηση
      const hit = day(d).find(r => r.id !== id && !r.deleted_at && r.table_label === table && r.time === t);
      if (hit) return { error: `Το τραπέζι ${table} έχει ήδη κράτηση στις ${t} (${hit.name}).`, code: 409, conflict: true };
    }
    const v = [d, t, name, clean(b.phone, 25), people, table, clean(b.note, 200)];
    if (id) db.prepare('UPDATE reservations SET day=?, time=?, name=?, phone=?, people=?, table_label=?, note=? WHERE id=?').run(...v, id);
    else id = Number(db.prepare('INSERT INTO reservations(day, time, name, phone, people, table_label, note, created_at) VALUES(?,?,?,?,?,?,?,?)').run(...v, Date.now()).lastInsertRowid);
    return { reservation: getR(id) };
  }
  function removeReservation(id, by) {
    if (!db.prepare('UPDATE reservations SET deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL').run(Date.now(), clean(by, 30) || 'άγνωστος', id).changes) return { error: 'Η κράτηση δεν βρέθηκε.', code: 404 };
    return { ok: true };
  }
  return { list, canon, save, day, saveReservation, removeReservation };
}
module.exports = { createFloor };
