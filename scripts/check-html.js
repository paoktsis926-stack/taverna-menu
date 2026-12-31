'use strict';
const fs = require('fs');
const vm = require('vm');
const files = ['public/index.html', 'public/admin.html', 'public/print.html', 'public/waiter.html', 'public/kitchen.html', 'public/bar.html', 'public/order.html', 'public/bill.html', 'public/app.html'];
let checked = 0;
for (const file of files) {
  const html = fs.readFileSync(file, 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  for (let i = 0; i < scripts.length; i++) {
    const source = scripts[i][1].trim();
    if (!source) continue;
    new vm.Script(source, { filename: file + ':script-' + (i + 1) });
    checked++;
  }
}
if (checked !== files.length) throw new Error('Δεν ελέγχθηκαν όλα τα inline scripts.');
console.log('Έλεγχος σύνταξης επιτυχής:', checked, 'inline scripts.');
