'use strict';
// Φέρνει τα κείμενα των έντυπων καταλόγων (ονόματα, περιγραφές, 4 γλώσσες, αλλεργιογόνα, χρέωση με το κιλό) σε βάση που έχει ήδη μενού.
// ΔΕΝ αλλάζει τιμές, φωτογραφίες, διαθεσιμότητα ή σειρά, και δεν προσθέτει ή διαγράφει πιάτα.
const { parse } = require('./seed');
const details = require('./menu-details');
const t = require('./translations-bg-tr');
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();

function run(db, apply) {
  const want = new Map();
  for (const c of parse().cats) for (const i of c.items) {
    const d = details.items[i.el] || {}, x = t.items[i.el] || ['', ''];
    const w = { name: i.el, name_en: i.en, name_bg: x[0], name_tr: x[1], unit: i.unit };
    for (const [k, l] of [['description', 'el'], ['description_en', 'en'], ['description_bg', 'bg'], ['description_tr', 'tr']]) if (d[l]) w[k] = d[l];
    if (details.allergensConfirmed) w.allergen_codes = JSON.stringify(d.allergens || []);
    want.set(norm(i.el), { w, price: i.price, seen: false });
  }
  const renamed = new Map(Object.entries(t.renamed).map(([a, b]) => [norm(a), norm(b)]));
  const changes = [], prices = [], unknown = [];
  const work = () => {
    for (const row of db.prepare('SELECT * FROM items ORDER BY id').all()) {
      const key = norm(row.name), e = want.get(key) || want.get(renamed.get(key));
      if (!e) { unknown.push(row.name); continue; }
      e.seen = true;
      if (Math.abs(Number(row.price) - e.price) > 0.001) prices.push({ name: e.w.name, now: row.price, print: e.price });
      const diff = Object.keys(e.w).filter(k => String(row[k] ?? '') !== String(e.w[k]));
      if (!diff.length) continue;
      changes.push({ name: row.name, fields: diff });
      if (apply) db.prepare(`UPDATE items SET ${diff.map(k => k + ' = ?').join(', ')} WHERE id = ?`).run(...diff.map(k => e.w[k]), row.id);
    }
  };
  if (apply) db.transaction(work)(); else work();
  return { changes, prices, unknown, missing: [...want.values()].filter(e => !e.seen).map(e => e.w.name) };
}
module.exports = { run };
