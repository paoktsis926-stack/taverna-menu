'use strict';
// Αντίγραφα ασφαλείας της βάσης, δίπλα στη βάση (μόνιμος δίσκος): ένα την ημέρα, κρατιούνται τα τελευταία 30.
// Επιπλέον ένα πριν από κάθε αναβάθμιση έκδοσης (δεν σβήνεται από την εναλλαγή).
const fs = require('fs');
const path = require('path');
const KEEP = 30;
const DAILY = /^menu-\d{4}-\d{2}-\d{2}\.db$/;

const dirFor = dbPath => path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH || path.dirname(dbPath), 'backups');

function snapshot(db, dir, name, overwrite) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  if (fs.existsSync(target) && !overwrite) return null;
  const tmp = target + '.tmp';
  fs.rmSync(tmp, { force: true });
  db.prepare('VACUUM INTO ?').run(tmp); // πλήρες, συνεπές αντίγραφο χωρίς διακοπή λειτουργίας
  fs.renameSync(tmp, target);
  return target;
}
function daily(db, dir, now = new Date()) {
  const made = snapshot(db, dir, 'menu-' + now.toISOString().slice(0, 10) + '.db');
  const files = fs.readdirSync(dir).filter(f => DAILY.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - KEEP))) fs.rmSync(path.join(dir, f), { force: true });
  return made;
}
const list = dir => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.db')).sort().reverse() : []);
module.exports = { dirFor, snapshot, daily, list, KEEP };
