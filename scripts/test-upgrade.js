'use strict';
// Αναβάθμιση βάσης που έχει ήδη μενού: αντίγραφα, ΦΠΑ αναψυκτικών, κείμενα από τα έντυπα.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const Database = require('better-sqlite3');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taverna-upgrade-'));
process.env.DB_PATH = path.join(dir, 'menu.db');
delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
try {
  const old = new Database(process.env.DB_PATH);
  old.exec(`CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL, sort INTEGER DEFAULT 0, visible INTEGER DEFAULT 1);
    CREATE TABLE items (id INTEGER PRIMARY KEY, category_id INTEGER NOT NULL, name TEXT NOT NULL, description TEXT DEFAULT '', price REAL DEFAULT 0, available INTEGER DEFAULT 1, sort INTEGER DEFAULT 0);
    INSERT INTO categories(id,name) VALUES (1,'Ψάρια'),(2,'Αναψυκτικά & καφέδες'),(3,'Μπύρες'),(4,'Σαλάτες');
    INSERT INTO items(id,category_id,name,price,available) VALUES (1,1,'Μπαρμπούνια (κιλό)',65,1),(2,2,'Coca-Cola',2,1),(3,2,'Νερό μικρό',0.5,1),(4,2,'Σουρωτή',2,1),(5,3,'Heineken',3.5,1),(6,4,'Ρόκα',5,0),(7,4,'Δικό μου πιάτο',9,1),(8,2,'Ελληνικός καφές',2,1);`);
  old.close();
  const db = require('../db'), backup = require('../backup');
  const files = backup.list(path.join(dir, 'backups'));
  assert.equal(files.length, 1, 'αντίγραφο πριν από την αναβάθμιση');
  const b = new Database(path.join(dir, 'backups', files[0]), { readonly: true });
  assert.ok(!b.prepare('PRAGMA table_info(items)').all().some(c => c.name === 'vat_mode'), 'το αντίγραφο πρέπει να είναι ΠΡΙΝ από τις αλλαγές');
  assert.equal(b.prepare('SELECT COUNT(*) n FROM items').get().n, 8); b.close();
  const v = id => { const r = db.prepare('SELECT vat, vat_mode FROM items WHERE id=?').get(id); return r.vat + r.vat_mode; };
  assert.deepEqual([2, 3, 4, 5, 6, 8].map(v), ['24service', '13fixed', '13fixed', '24fixed', '13fixed', '24service']);

  assert.deepEqual(db.prepare('SELECT station s FROM categories ORDER BY id').all().map(c => c.s), ['kitchen', 'bar', 'bar', 'kitchen']); // ποτά → μπαρ

  const sync = require('../menu-sync');
  const plan = sync.run(db, false);
  assert.equal(db.prepare('SELECT name FROM items WHERE id=1').get().name, 'Μπαρμπούνια (κιλό)', 'ο έλεγχος δεν αλλάζει τίποτα');
  assert.deepEqual(plan.unknown, ['Δικό μου πιάτο']);
  assert.deepEqual(plan.prices, [{ name: 'Μπαρμπούνια', now: 65, print: 60 }]);
  sync.run(db, true);
  const f = db.prepare('SELECT * FROM items WHERE id=1').get();
  assert.equal(f.name, 'Μπαρμπούνια'); assert.equal(f.unit, 'kg'); assert.equal(f.price, 65); assert.deepEqual(JSON.parse(f.allergen_codes), ['fish']);
  const r = db.prepare('SELECT * FROM items WHERE id=6').get();
  assert.equal(r.available, 0); assert.ok(r.description && r.description_en && r.description_bg && r.description_tr);
  assert.equal(sync.run(db, false).changes.length, 0, 'δεύτερη εκτέλεση: καμία αλλαγή');

  const D = path.join(dir, 'backups');
  for (let i = 1; i <= 35; i++) backup.daily(db, D, new Date(Date.UTC(2027, 0, i)));
  assert.equal(backup.list(D).filter(x => /^menu-\d{4}/.test(x)).length, 30);
  assert.ok(fs.existsSync(path.join(D, files[0])), 'το αντίγραφο αναβάθμισης δεν σβήνεται');
  assert.equal(backup.daily(db, D, new Date(Date.UTC(2027, 0, 35))), null, 'ένα την ημέρα');
  db.close();
  console.log('Έλεγχος αναβάθμισης επιτυχής.');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
