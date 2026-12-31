const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'menu.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
// Αντίγραφο ΠΡΙΝ από κάθε αναβάθμιση έκδοσης (μόνο αν υπάρχουν ήδη δεδομένα)
if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'items'").get()) {
  const backup = require('./backup');
  let made = null;
  try { made = backup.snapshot(db, backup.dirFor(DB_PATH), 'menu-prin-apo-' + require('./package.json').version + '.db'); } catch (e) { console.error('Το αντίγραφο πριν από την αναβάθμιση απέτυχε:', e.message); }
  if (made) console.log('Αντίγραφο πριν από την αναβάθμιση:', made);
}
db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
  sort INTEGER DEFAULT 0, visible INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  name TEXT NOT NULL, description TEXT DEFAULT '', price REAL DEFAULT 0,
  available INTEGER DEFAULT 1, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS views (day TEXT NOT NULL, lang TEXT NOT NULL, n INTEGER DEFAULT 0, PRIMARY KEY (day, lang));
`);
const addCol = (t, c, d) => {
  if (!db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`);
};
addCol('categories', 'name_en', "TEXT DEFAULT ''");
addCol('categories', 'name_bg', "TEXT DEFAULT ''");
addCol('categories', 'name_tr', "TEXT DEFAULT ''");
addCol('items', 'name_en', "TEXT DEFAULT ''");
addCol('items', 'name_bg', "TEXT DEFAULT ''");
addCol('items', 'name_tr', "TEXT DEFAULT ''");
addCol('items', 'description_en', "TEXT DEFAULT ''");
addCol('items', 'description_bg', "TEXT DEFAULT ''");
addCol('items', 'description_tr', "TEXT DEFAULT ''");
addCol('items', 'allergens', "TEXT DEFAULT ''");
addCol('items', 'allergens_en', "TEXT DEFAULT ''");
addCol('items', 'allergens_bg', "TEXT DEFAULT ''");
addCol('items', 'allergens_tr', "TEXT DEFAULT ''");
// Safe, idempotent migrations: preserve all existing dish records and media URLs.
addCol('items', 'image_url', "TEXT DEFAULT ''");
addCol('items', 'allergen_codes', "TEXT DEFAULT '[]'");
addCol('items', 'popular', "INTEGER DEFAULT 0");
// ΦΠΑ ανά προϊόν (13% ή 24%). Την πρώτη φορά που προστίθεται η στήλη, τα αλκοολούχα ποτά μπαίνουν 24%, τα υπόλοιπα 13%.
if (!db.prepare('PRAGMA table_info(items)').all().some(x => x.name === 'vat')) {
  db.exec('ALTER TABLE items ADD COLUMN vat INTEGER NOT NULL DEFAULT 13');
  db.exec("UPDATE items SET vat = 24 WHERE category_id IN (SELECT id FROM categories WHERE name IN ('Μπύρες','Ούζα','Τσίπουρα','Ρετσίνες','Κρασιά'))");
}

// Μονάδα χρέωσης: 'piece' (μερίδα/τεμάχιο) ή 'kg' (τιμή ανά κιλό). Την πρώτη φορά, όσα είδη γράφουν «(κιλό)» στο όνομα γίνονται 'kg'.
if (!db.prepare('PRAGMA table_info(items)').all().some(x => x.name === 'unit')) {
  db.exec("ALTER TABLE items ADD COLUMN unit TEXT NOT NULL DEFAULT 'piece'");
  db.exec("UPDATE items SET unit = 'kg' WHERE name LIKE '%(κιλό)%'");
}

// ΦΠΑ «24% στο τραπέζι / 13% πακέτο» (μία φορά): αναψυκτικά και καφέδες· τα νερά μένουν 13%.
addCol('items', 'vat_mode', "TEXT NOT NULL DEFAULT 'fixed'");
db.exec('CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)');
if (!db.prepare("SELECT 1 FROM app_meta WHERE key = 'vat_service_v1'").get()) {
  require('./vat').applySoftDrinks(db);
  db.prepare("INSERT INTO app_meta(key, value) VALUES('vat_service_v1', ?)").run(new Date().toISOString());
}

// Κουζίνα ή μπαρ ανά κατηγορία. Την πρώτη φορά τα ποτά πάνε στο μπαρ, όλα τα άλλα στην κουζίνα.
if (!db.prepare('PRAGMA table_info(categories)').all().some(x => x.name === 'station')) {
  db.exec("ALTER TABLE categories ADD COLUMN station TEXT NOT NULL DEFAULT 'kitchen'");
  require('./vat').drinksToBar(db);
}

module.exports = db;
