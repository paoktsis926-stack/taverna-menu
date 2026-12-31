'use strict';
// Έλεγχος της λογικής παραγγελιών σε προσωρινή βάση μνήμης (δεν αγγίζει τα πραγματικά δεδομένα).
const assert = require('node:assert/strict');
let Database;
try { Database = require('better-sqlite3'); } catch { Database = null; }
let db;
if (Database) db = new Database(':memory:');
else { const { DatabaseSync } = require('node:sqlite'); db = new DatabaseSync(':memory:'); }
db.exec(`
CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT, station TEXT NOT NULL DEFAULT 'kitchen');
CREATE TABLE items (id INTEGER PRIMARY KEY, category_id INTEGER, name TEXT, available INTEGER DEFAULT 1, price REAL DEFAULT 0, vat INTEGER DEFAULT 13, unit TEXT DEFAULT 'piece', vat_mode TEXT DEFAULT 'fixed');
INSERT INTO categories VALUES (1,'Ψάρια','kitchen'),(2,'Μπύρες','bar');
INSERT INTO items(id,category_id,name,available,price,vat,unit) VALUES (1,1,'Τσιπούρες',1,40,13,'piece'),(2,1,'Γαύρος',1,8,13,'piece'),(3,1,'Εξαντλημένο',0,5,13,'piece'),(4,1,'Μπύρα',1,4.5,24,'piece'),(5,1,'Μπαρμπούνια',1,60,13,'kg');
INSERT INTO items VALUES (6,1,'Αναψυκτικό',1,2,24,'piece','service'),(7,2,'Heineken',1,3.5,24,'piece','fixed');`);
const { createOrders } = require('../orders');
const o = createOrders(db);

// κενή / λάθος είσοδος
assert.ok(o.create({}).error);
assert.ok(o.create({ table: '', items: [{ id: 1, qty: 1 }] }).error);
assert.ok(o.create({ table: '<b>7</b>', items: [{ id: 1, qty: 1 }] }).error);
assert.ok(o.create({ table: '7', items: [] }).error);
assert.ok(o.create({ table: '7', items: [{ id: 1, qty: 0 }] }).error);
assert.ok(o.create({ table: '7', items: [{ id: 1, qty: 99 }] }).error);
assert.ok(o.create({ table: '7', items: [{ id: 999, qty: 1 }] }).error);
assert.match(o.create({ table: '7', items: [{ id: 3, qty: 1 }] }).error, /εξαντληθεί/);

// σωστή παραγγελία, με όνομα από τον κατάλογο (όχι από τον client)
const r = o.create({ table: ' Βεράντα 2 ', waiter: 'Μαρία', note: 'βιάζονται', clientId: 'abcd-1234-efgh', items: [{ id: 1, qty: 2, note: 'χωρίς λεμόνι', name: 'ΨΕΥΤΙΚΟ' }, { id: 2, qty: 1 }] });
assert.equal(r.order.table_label, 'Βεράντα 2');
assert.equal(r.order.items.length, 2);
assert.equal(r.order.items[0].name, 'Τσιπούρες');
assert.equal(r.order.items[0].note, 'χωρίς λεμόνι');
assert.equal(r.order.status, 'new');

// διπλή αποστολή (ίδιο clientId) δεν δημιουργεί δεύτερη παραγγελία
const dup = o.create({ table: 'Βεράντα 2', clientId: 'abcd-1234-efgh', items: [{ id: 1, qty: 2 }] });
assert.ok(dup.duplicate);
assert.equal(dup.order.items.length, 1); // άλλαξε πριν ξεκινήσει η κουζίνα → ισχύει το νεότερο
assert.equal(o.list().length, 1);

// καταστάσεις
const id = r.order.id;
assert.equal(o.setStatus(id, 'preparing').order.status, 'preparing');
assert.equal(o.setStatus(id, 'served').code, 409); // δεν γίνεται σερβιρισμένη χωρίς να είναι έτοιμη
assert.equal(o.setStatus(id, 'ready').order.status, 'ready');
assert.equal(o.setStatus(id, 'served').order.status, 'served');
assert.equal(o.list().length, 0);
assert.equal(o.setStatus(id, 'new').code, 409);
assert.equal(o.setStatus(12345, 'ready').code, 404);
assert.ok(o.setStatus(id, 'foo').error);

// χειροκίνητη διαγραφή
const d = o.create({ table: '3', items: [{ id: 2, qty: 1 }] }).order;
assert.equal(o.get(d.id).items.length, 1);
assert.ok(o.remove(d.id, 'Μαρία').ok);
assert.equal(o.get(d.id).status, 'cancelled'); // μένει στο ιστορικό με όνομα
assert.equal(o.get(d.id).cancelled_by, 'Μαρία');
assert.equal(o.get(d.id).items.length, 1);
assert.equal(o.bill('3').gross, 0);
assert.ok(!o.list().some(x => x.id === d.id));
assert.equal(o.remove(d.id).code, 404);
assert.equal(o.cancelledSince(6e4).length, 1);
assert.equal(o.history(true, 0)[0].id, d.id);

// ίδιο clientId με αλλαγμένο περιεχόμενο: δεν χάνονται πιάτα
const e1 = o.create({ table: '20', clientId: 'retry-0001', items: [{ id: 2, qty: 1 }] }).order;
const e2 = o.create({ table: '20', clientId: 'retry-0001', items: [{ id: 2, qty: 1 }, { id: 4, qty: 2 }] });
assert.ok(e2.updated); assert.equal(e2.order.id, e1.id); assert.equal(e2.order.items.length, 2); assert.ok(e2.order.edited_at);
o.setStatus(e1.id, 'preparing');
const e3 = o.create({ table: '20', clientId: 'retry-0001', items: [{ id: 2, qty: 5 }] });
assert.equal(e3.code, 409); assert.ok(e3.arrived); assert.equal(o.get(e1.id).items.length, 2);
assert.ok(o.create({ table: '20', clientId: 'retry-0001', items: [{ id: 4, qty: 2 }, { id: 2, qty: 1 }] }).duplicate);
o.closeTable('20', true); assert.equal(o.remove(e1.id).code, 409); // κλειστό τραπέζι: δεν διαγράφεται

// ΦΠΑ τραπέζι / πακέτο
const vatOf = service => o.create({ table: 'Νίκος', service, items: [{ id: 6, qty: 1 }, { id: 2, qty: 1 }, { id: 4, qty: 1 }] }).order.items.map(l => l.vat);
assert.deepEqual(vatOf('dine_in'), [24, 13, 24]);
assert.deepEqual(vatOf('takeaway_delivery'), [13, 13, 24]);

// ---------- λογαριασμός με ΦΠΑ 13% / 24% ----------
const b1 = o.create({ table: '7', items: [{ id: 1, qty: 2 }, { id: 4, qty: 1 }] }).order;
assert.equal(b1.items[0].price, 40);
assert.equal(b1.items[1].vat, 24);
o.create({ table: '7', items: [{ id: 4, qty: 1 }, { id: 2, qty: 1 }] }); // δεύτερη παραγγελία ίδιου τραπεζιού
const c = o.create({ table: '7', items: [{ id: 2, qty: 1 }] }).order; // θα ακυρωθεί → δεν μετράει
assert.equal(o.setStatus(c.id, 'cancelled').order.status, 'cancelled');
let bl = o.bill('7');
assert.equal(bl.orderIds.length, 2);
const beer = bl.lines.find(l => l.name === 'Μπύρα');
assert.equal(beer.qty, 2); // ίδια γραμμή από δύο παραγγελίες ενώνεται
assert.equal(bl.gross, 40 * 2 * 100 + 8 * 100 + 4.5 * 2 * 100); // 8000 + 800 + 900 = 9700
assert.equal(bl.gross, 9700);
const r13 = bl.rates.find(r => r.rate === 13), r24 = bl.rates.find(r => r.rate === 24);
assert.equal(r13.gross, 8800); assert.equal(r13.net, Math.round(8800 / 1.13)); assert.equal(r13.vat, r13.gross - r13.net);
assert.equal(r24.gross, 900); assert.equal(r24.net, Math.round(900 / 1.24)); assert.equal(r24.vat, r24.gross - r24.net);
assert.equal(bl.rates.reduce((a, r) => a + r.net + r.vat, 0), bl.gross); // καθαρή αξία + ΦΠΑ = σύνολο
// αλλαγή τιμής μετά την παραγγελία δεν αλλάζει τον λογαριασμό
db.exec('UPDATE items SET price = 99 WHERE id = 1');
assert.equal(o.bill('7').gross, 9700);
assert.ok(o.openTables().some(t => t.table === '7' && t.gross === 9700));
// κλείσιμο τραπεζιού: αρνείται αν υπάρχουν μη σερβιρισμένα, εκτός αν force
assert.equal(o.closeTable('7', false).code, 409);
assert.ok(o.closeTable('7', true).ok);
assert.equal(o.bill('7').gross, 0);
assert.equal(o.closeTable('7', true).code, 404);
assert.ok(!o.list().some(x => x.table_label === '7')); // τα πιάτα που έμεναν στην κουζίνα έκλεισαν
const again = o.create({ table: '7', items: [{ id: 2, qty: 1 }] }).order; // νέο άνοιγμα τραπεζιού
assert.equal(o.bill('7').gross, 800);
assert.ok(again.id);

// ---------- είδη με το κιλό ----------
for (const qty of [0, -1, 21, 'abc', null, 0.0001]) assert.ok(o.create({ table: '9', items: [{ id: 5, qty }] }).error, 'Δεκτό λάθος βάρος: ' + qty);
assert.ok(o.create({ table: '9', items: [{ id: 2, qty: 0.5 }] }).error); // μισή μερίδα δεν επιτρέπεται
const k = o.create({ table: '9', items: [{ id: 5, qty: 0.42 }] }).order;
assert.equal(k.items[0].qty, 0.42); assert.equal(k.items[0].unit, 'kg');
assert.equal(o.bill('9').gross, 2520); // 0,420 × 60 €
// «09» είναι το ίδιο τραπέζι με το «9», και τα βάρη αθροίζονται χωρίς σφάλμα δεκαδικών
o.create({ table: '09', items: [{ id: 5, qty: 0.1 }, { id: 2, qty: 1 }] });
bl = o.bill('9');
assert.equal(bl.orderIds.length, 2);
assert.deepEqual(bl.lines.filter(l => l.unit === 'kg').map(l => l.qty), [0.42, 0.1]); // κάθε ψάρι χωριστή γραμμή, με το βάρος του
assert.equal(bl.gross, 3120 + 800);
assert.equal(o.create({ table: '10', items: [{ id: 2, qty: 1 }] }).order.table_label, '10');
assert.equal(o.create({ table: 'Βεράντα 02', items: [{ id: 2, qty: 1 }] }).order.table_label, 'Βεράντα 02');
// ανοιχτή παραγγελία «07» από παλιά έκδοση γίνεται «7» στην εκκίνηση
db.prepare("INSERT INTO orders(table_label, created_at, updated_at) VALUES('007', ?, ?)").run(Date.now(), Date.now());
createOrders(db);
assert.equal(db.prepare("SELECT COUNT(*) n FROM orders WHERE table_label = '007'").get().n, 0);

// ---------- ίδιο πιάτο σε χωριστές γραμμές ----------
const two = o.create({ table: '30', items: [{ id: 2, qty: 1, note: 'χωρίς κρεμμύδι' }, { id: 2, qty: 1 }, { id: 5, qty: 0.3 }, { id: 5, qty: 0.45 }] }).order;
assert.deepEqual(two.items.map(l => [l.qty, l.note]), [[1, 'χωρίς κρεμμύδι'], [1, ''], [0.3, ''], [0.45, '']]);

// ---------- κουζίνα και μπαρ ----------
const mix = o.create({ table: '31', items: [{ id: 2, qty: 1 }, { id: 7, qty: 2 }] }).order;
assert.equal(mix.st_kitchen, 'new'); assert.equal(mix.st_bar, 'new');
assert.deepEqual(o.list('bar').find(x => x.id === mix.id).items.map(l => l.name), ['Heineken']);
assert.deepEqual(o.list('kitchen').find(x => x.id === mix.id).items.map(l => l.name), ['Γαύρος']);
assert.ok(!o.list('bar').some(x => x.id === two.id)); // χωρίς ποτά δεν εμφανίζεται στο μπαρ
o.setStatus(mix.id, 'ready', 'bar');
assert.equal(o.openTables().find(t => t.table === '31').state, 'ready');
assert.equal(o.setStatus(mix.id, 'served', 'kitchen').code, 409);
o.setStatus(mix.id, 'served', 'bar');
assert.ok(!o.list('bar').some(x => x.id === mix.id)); assert.ok(o.list('kitchen').some(x => x.id === mix.id));
assert.equal(o.get(mix.id).status, 'new'); // τα ποτά βγήκαν, το φαγητό μένει
assert.equal(o.openTables().find(t => t.table === '31').state, 'waiting');
assert.ok(o.create({ table: '31', items: [{ id: 2, qty: 1 }] }) && o.setStatus(mix.id, 'ready', 'kitchen').order);
assert.equal(o.setStatus(mix.id, 'served', 'kitchen').order.status, 'served');
assert.ok(o.setStatus(mix.id, 'ready', 'πισίνα').error);
o.closeTable('31', true);

// ---------- χωριστός λογαριασμός ----------
o.create({ table: '40', items: [{ id: 2, qty: 2 }, { id: 7, qty: 3 }, { id: 5, qty: 0.3 }, { id: 5, qty: 0.45 }] });
const p40 = o.create({ table: '40', items: [{ id: 7, qty: 1 }] }).order;
let q = o.bill('40'); const full40 = q.gross; assert.equal(full40, 1600 + 1400 + 1800 + 2700);
const kb = q.lines.find(l => l.name === 'Heineken'), kf = q.lines.find(l => l.qty === 0.45);
assert.equal(kb.qty, 4);
assert.ok(o.pay('40', []).error); assert.ok(o.pay('40', [{ key: kb.key, qty: 5 }]).error); assert.ok(o.pay('40', [{ key: kb.key, qty: 1.5 }]).error);
assert.ok(o.pay('40', [{ key: kf.key, qty: 0.2 }]).error); assert.ok(o.pay('40', [{ key: 'ψεύτικο', qty: 1 }]).error);
assert.equal(o.bill('40').gross, full40); // οι λάθος προσπάθειες δεν άλλαξαν τίποτα
const pay1 = o.pay('40', [{ key: kb.key, qty: 4 }, { key: kf.key, qty: 0.45 }], 'Μαρία', 'pay-00000001');
assert.equal(pay1.payment.gross, 1400 + 2700);
assert.ok(o.pay('40', [{ key: kb.key, qty: 4 }], 'Μαρία', 'pay-00000001').duplicate); // διπλό πάτημα δεν χρεώνει δύο φορές
q = o.bill('40'); assert.equal(q.gross, 1600 + 1800); assert.equal(q.paid, 4100); assert.equal(q.gross + q.paid, full40);
assert.equal(o.remove(p40.id).code, 409); // έχει πληρωμένα
const pUndo = o.pay('40', [{ key: q.lines.find(l => l.name === 'Γαύρος').key, qty: 1 }]).payment; // λάθος πληρωμή → αναίρεση
assert.equal(o.bill('40').gross, 3400 - 800); assert.ok(o.undoPay(pUndo.id, 'Μαρία').ok); assert.ok(o.undoPay(pUndo.id, 'Μαρία').ok);
assert.equal(o.bill('40').gross, 3400); assert.equal(o.bill('40').paid, 4100); assert.equal(o.undoPay(9999).code, 404);
assert.equal(o.payment(pay1.payment.id).rates.reduce((a, r) => a + r.gross, 0), 4100);

// ---------- μεταφορά και ένωση ----------
assert.ok(o.moveTable('40', '40').error); assert.equal(o.moveTable('99', '41').code, 404);
assert.ok(o.moveTable('40', '41').ok);
assert.equal(o.bill('40').orderIds.length, 0); assert.equal(o.bill('41').gross, 3400); assert.equal(o.bill('41').paid, 4100); // μαζί και οι πληρωμές
o.create({ table: '42', items: [{ id: 2, qty: 1 }] });
assert.ok(o.moveTable('41', '42').occupied); assert.equal(o.bill('41').gross, 3400); // χωρίς επιβεβαίωση δεν ενώνονται
assert.ok(o.moveTable('41', '42', true).ok);
assert.equal(o.bill('42').gross, 3400 + 800); assert.equal(o.bill('41').orderIds.length, 0);
// χρώμα «λογαριασμός» μόνο όταν δεν περιμένουν τίποτα
for (const id of o.bill('42').orderIds) { o.setStatus(id, 'ready'); o.setStatus(id, 'served'); }
assert.equal(o.openTables().find(t => t.table === '42').state, 'served');
assert.ok(o.askBill('42', true).ok); assert.equal(o.openTables().find(t => t.table === '42').state, 'bill');
assert.equal(o.askBill('77', true).code, 404);
assert.ok(o.closeTable('42').ok); assert.equal(o.undoPay(pay1.payment.id).code, 409);
o.create({ table: '42', items: [{ id: 2, qty: 1 }] });
assert.equal(o.bill('42').paid, 0); assert.equal(o.openTables().find(t => t.table === '42').state, 'waiting'); // καθαρό τραπέζι μετά το κλείσιμο

// καθαρισμός παλιών
db.exec(`UPDATE orders SET created_at = 1`);
const openN = db.prepare("SELECT COUNT(*) n FROM orders WHERE closed_at IS NULL AND status != 'cancelled'").get().n;
assert.ok(openN > 0);
o.cleanup();
assert.equal(db.prepare('SELECT COUNT(*) n FROM orders').get().n, openN); // ανοιχτά τραπέζια δεν σβήνονται ποτέ
db.exec('UPDATE orders SET closed_at = 2');
o.cleanup();
assert.equal(db.prepare('SELECT COUNT(*) n FROM orders').get().n, 0);
assert.equal(db.prepare('SELECT COUNT(*) n FROM order_items').get().n, 0);
console.log('Έλεγχος παραγγελιών επιτυχής.');
