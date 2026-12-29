'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taverna-menu-migration-'));
const file = path.join(dir, 'legacy.db');
process.env.DB_PATH = file;
try {
  const legacy = new Database(file);
  legacy.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, sort INTEGER DEFAULT 0, visible INTEGER DEFAULT 1); CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT DEFAULT '', price REAL DEFAULT 0, available INTEGER DEFAULT 1, sort INTEGER DEFAULT 0); CREATE TABLE views (day TEXT NOT NULL, lang TEXT NOT NULL, n INTEGER DEFAULT 0, PRIMARY KEY (day, lang));");
  const categoryId = legacy.prepare('INSERT INTO categories(name) VALUES (?)').run('Ορεκτικά').lastInsertRowid;
  const itemId = legacy.prepare('INSERT INTO items(category_id,name,description,price) VALUES (?,?,?,?)').run(categoryId, 'Τζατζίκι', 'Παραδοσιακό', 4.5).lastInsertRowid;
  const fishId = legacy.prepare('INSERT INTO items(category_id,name,price) VALUES (?,?,?)').run(categoryId, 'Μπαρμπούνια (κιλό)', 60).lastInsertRowid;
  legacy.close();

  let db = require('../db');
  const columns = db.prepare('PRAGMA table_info(items)').all().map(row => row.name);
  assert.ok(columns.includes('image_url'), 'image_url migration must be applied');
  assert.ok(columns.includes('allergen_codes'), 'structured allergen migration must be applied');
  assert.ok(columns.includes('popular'), 'popular dish migration must be applied');
  assert.equal(db.prepare('SELECT allergen_codes FROM items WHERE id=?').get(itemId).allergen_codes, '[]', 'legacy dishes must default to no structured allergens');
  assert.equal(db.prepare('SELECT popular FROM items WHERE id=?').get(itemId).popular, 0, 'legacy dishes must not become popular automatically');
  assert.equal(db.prepare('SELECT name FROM items WHERE id=?').get(itemId).name, 'Τζατζίκι', 'existing item must be preserved');
  const unit = id => db.prepare('SELECT unit FROM items WHERE id=?').get(id).unit;
  assert.equal(unit(fishId), 'kg', 'per-kilo dishes must be detected by name');
  assert.equal(unit(itemId), 'piece');
  db.prepare("UPDATE items SET unit='piece' WHERE id=?").run(fishId);
  db.prepare('UPDATE items SET image_url=? WHERE id=?').run('https://example.com/tzatziki.jpg', itemId);
  db.close();

  delete require.cache[require.resolve('../db')];
  db = require('../db');
  assert.equal(db.prepare('SELECT image_url FROM items WHERE id=?').get(itemId).image_url, 'https://example.com/tzatziki.jpg', 'migration must be repeatable and preserve photo URLs');
  assert.equal(db.prepare('SELECT unit FROM items WHERE id=?').get(fishId).unit, 'piece', 'a manual unit choice must survive restarts');
  assert.ok(db.prepare('PRAGMA table_info(items)').all().some(row => row.name === 'allergen_codes'), 'repeated migration must retain allergen_codes');
  db.close();
  console.log('SQLite migration test passed: legacy rows preserved, image_url added idempotently.');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
