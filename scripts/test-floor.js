'use strict';
// Πλάνο τραπεζιών, κρατήσεις και κατάλογος A3 τυπογραφείου, σε προσωρινή βάση.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taverna-floor-'));
process.env.DB_PATH = path.join(dir, 'menu.db');
delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
(async () => {
  try {
    const db = require('../db'); require('../seed').seed(db, true);
    const f = require('../floor').createFloor(db), o = require('../orders').createOrders(db, { canon: f.canon });
    let t = f.save([{ label: '01', x: 10, y: 10 }, { label: 'Βεράντα 2', x: 200, y: 50 }]).tables;
    assert.deepEqual(t.map(x => [x.label, x.x]), [['1', 10], ['Βεράντα 2', 100]]);
    assert.ok(f.save([{ label: '1' }, { label: '1' }]).error); assert.ok(f.save([{ label: '<b>' }]).error); assert.equal(f.list().length, 2);
    // όνομα γραμμένο αλλιώς πάει στο ίδιο τραπέζι του πλάνου
    const item = db.prepare('SELECT id FROM items LIMIT 1').get().id;
    assert.equal(o.create({ table: 'βεραντα 2', items: [{ id: item, qty: 1 }] }).order.table_label, 'Βεράντα 2');
    // κρατήσεις
    const R = { day: '2027-01-02', time: '21:00', name: 'Νίκος', people: 4, phone: '6900000000', table: '1', note: 'παράθυρο' };
    for (const bad of [{ day: '2027-02-30' }, { time: '25:00' }, { name: ' ' }, { people: 0 }, { people: 'x' }]) assert.ok(f.saveReservation(null, { ...R, ...bad }).error, JSON.stringify(bad));
    const r = f.saveReservation(null, R).reservation; f.saveReservation(null, { ...R, time: '13:30', name: 'Άννα', table: '' });
    assert.deepEqual(f.day('2027-01-02').map(x => x.time), ['13:30', '21:00']);
    assert.equal(f.saveReservation(r.id, { ...R, people: 6 }).reservation.people, 6);
    // μετονομασία: ακολουθεί η κράτηση· ανοιχτό τραπέζι δεν αλλάζει
    t = f.list(); assert.ok(f.save([{ ...t[0], label: '5' }, t[1]]).tables); assert.equal(f.day('2027-01-02')[1].table_label, '5');
    assert.equal(f.save([f.list()[0]]).code, 409); assert.equal(f.list().length, 2);
    // ίδιο τραπέζι και ώρα → ειδοποίηση, αποθηκεύεται μόνο με επιβεβαίωση
    const same = { ...R, table: '5', name: 'Ελένη' };
    assert.ok(f.saveReservation(null, same).conflict); assert.ok(f.saveReservation(null, { ...same, time: '14:00' }).reservation); assert.ok(f.saveReservation(null, { ...same, force: true }).reservation);
    assert.ok(f.saveReservation(r.id, { ...R, table: '5', people: 7, force: true }).reservation);
    assert.ok(f.removeReservation(r.id, 'Μαρία').ok); assert.equal(f.day('2027-01-02').find(x => x.id === r.id).deleted_by, 'Μαρία'); assert.ok(f.saveReservation(r.id, R).error); assert.equal(f.removeReservation(r.id).code, 404);
    // κατάλογος A3: οι τιμές της βάσης, σελίδες πολλαπλάσιο του 4, και στις 4 γλώσσες
    const press = require('../press-pdf'), { PDFDocument } = require('pdf-lib');
    for (const l of press.LANGS) {
      const p = await press.build(db, l), d = await PDFDocument.load(p.bytes), pg = d.getPage(1), b = pg.getTrimBox();
      assert.equal(p.pages % 4, 0); assert.ok(p.size > 22, 'μικρά γράμματα: ' + p.size);
      assert.ok(Math.abs(b.width - 297 * 72 / 25.4) < .1 && Math.abs(b.height - 420 * 72 / 25.4) < .1, 'όχι A3');
    }
    db.close(); console.log('Έλεγχος πλάνου, κρατήσεων και A3 επιτυχής.');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exit(1); });
