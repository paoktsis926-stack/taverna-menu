'use strict';
// ΦΠΑ: 13% σταθερά, 24% σταθερά, ή «service» = 24% στο τραπέζι και 13% σε πακέτο (αναψυκτικά, χυμοί, καφέδες).
// Το νερό χωρίς ζάχαρη (φυσικό, μεταλλικό, ανθρακούχο) είναι πάντα 13%.
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ς/g, 'σ');
const isAlcoholCat = n => ['μπυρεσ', 'ουζα', 'τσιπουρα', 'ρετσινεσ', 'κρασια'].includes(norm(n));
const isSoftCat = n => /αναψυκτ|καφε/.test(norm(n));
const isWater = n => /^(νερο|σουρωτη|soda|σοδα)( |$)/.test(norm(n));

// Συντελεστής μιας γραμμής ανάλογα με το πού καταναλώνεται
const rateFor = (item, serviceMode) => {
  if (item.vat_mode === 'service') return serviceMode === 'takeaway_delivery' ? 13 : 24;
  return Number(item.vat) === 24 ? 24 : 13;
};

// Αναψυκτικά & καφέδες → «service», εκτός από τα νερά. Επιστρέφει πόσα είδη άλλαξαν.
function applySoftDrinks(db) {
  let n = 0;
  for (const i of db.prepare('SELECT i.id, i.name, c.name AS cat FROM items i JOIN categories c ON c.id = i.category_id').all()) {
    if (!isSoftCat(i.cat)) continue;
    if (isWater(i.name)) n += Number(db.prepare("UPDATE items SET vat = 13, vat_mode = 'fixed' WHERE id = ? AND (vat != 13 OR vat_mode != 'fixed')").run(i.id).changes);
    else n += Number(db.prepare("UPDATE items SET vat = 24, vat_mode = 'service' WHERE id = ? AND (vat != 24 OR vat_mode != 'service')").run(i.id).changes);
  }
  return n;
}
// Κατηγορίες ποτών → οθόνη μπαρ
function drinksToBar(db) {
  for (const c of db.prepare('SELECT id, name FROM categories').all()) if (isAlcoholCat(c.name) || isSoftCat(c.name)) db.prepare("UPDATE categories SET station = 'bar' WHERE id = ?").run(c.id);
}
module.exports = { drinksToBar, rateFor, applySoftDrinks, isAlcoholCat, isSoftCat, isWater };
