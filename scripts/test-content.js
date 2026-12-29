'use strict';
// Έλεγχοι περιεχομένου χωρίς βάση: διπλότυπα στο seed και συνέπεια μεταφράσεων.
const assert = require('node:assert/strict');
const { parse } = require('../seed');
const t = require('../translations-bg-tr');
const { cats } = parse();
const names = new Set();
for (const c of cats) {
  assert.ok(t.categories[c.el], 'Λείπει μετάφραση κατηγορίας: ' + c.el);
  for (const it of c.items) {
    assert.ok(!names.has(it.el), 'Διπλότυπο πιάτο στο seed: ' + it.el);
    names.add(it.el);
    assert.ok(t.items[it.el], 'Λείπει BG/TR μετάφραση: ' + it.el);
    assert.ok(it.en, 'Λείπει αγγλική μετάφραση: ' + it.el);
    assert.ok(it.price > 0, 'Μη έγκυρη τιμή: ' + it.el);
  }
}
// Κάθε γλώσσα έχει πλήρη μετάφραση σε ρυθμίσεις (όνομα, διεύθυνση, υπότιτλος, υποσέλιδο)
const { settings } = parse();
for (const k of require('../translations').TARGET_KEYS) assert.ok(settings[k], 'Λείπει μετάφραση ρύθμισης στο seed: ' + k);
// Έλεγχος ποιότητας: ούτε αγγλικές λέξεις μέσα σε βουλγαρικά/τουρκικά, ούτε κενές/διπλές τιμές
const ENGLISH = /\b(per kilo|portion|with|fried|grilled|salad|cheese|and|beer|water)\b/i;
for (const c of cats) for (const it of c.items) {
  const [bg, tr] = t.items[it.el];
  assert.ok(!ENGLISH.test(bg), 'Αγγλικές λέξεις στα βουλγαρικά: ' + it.el + ' → ' + bg);
  assert.ok(!ENGLISH.test(tr), 'Αγγλικές λέξεις στα τουρκικά: ' + it.el + ' → ' + tr);
  assert.ok(/[\u0400-\u04FF]/.test(bg) || /^[A-Za-z0-9 .\-]+$/.test(bg), 'Τα βουλγαρικά πρέπει να είναι σε κυριλλικό (ή όνομα μάρκας): ' + it.el);
  assert.ok(!/\((Per|Portion|From)\b/.test(it.en), 'Λάθος κεφαλαία στα αγγλικά: ' + it.en);
}
// Περιγραφές σε 4 γλώσσες, έγκυρα αλλεργιογόνα, είδη με το κιλό
const details = require('../menu-details');
const { ALLERGEN_CODES } = require('../translations');
assert.deepEqual(Object.keys(details.items).sort(), [...names].sort(), 'menu-details.js και menu-seed.txt πρέπει να έχουν τα ίδια πιάτα');
for (const [name, d] of Object.entries(details.items)) {
  assert.ok(d.allergens.every(a => ALLERGEN_CODES.includes(a)), 'Άγνωστο αλλεργιογόνο: ' + name);
  const n = ['el', 'en', 'bg', 'tr'].filter(l => d[l]).length;
  assert.ok(n === 0 || n === 4, 'Η περιγραφή λείπει σε κάποια γλώσσα: ' + name);
}
const kg = cats.flatMap(c => c.items).filter(i => i.unit === 'kg');
assert.equal(kg.length, 13);
assert.ok(cats.find(c => c.el === 'Ψάρια').items.every(i => i.unit === 'kg'));
for (const [old, now] of Object.entries(t.renamed)) assert.ok(names.has(now) || t.categories[now], 'Άκυρη μετονομασία: ' + old);
console.log('Έλεγχος περιεχομένου επιτυχής:', names.size, 'πιάτα,', cats.length, 'κατηγορίες.');
