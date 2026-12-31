'use strict';
// Κατάλογος A3 για τυπογραφείο (ξάκρισμα 3 mm), από τον ΤΡΕΧΟΝΤΑ κατάλογο της βάσης.
// Ίδιο σχέδιο με τα έντυπα: έτοιμα εξώφυλλα από assets/press, οι μέσα σελίδες στήνονται εδώ.
const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb, pushGraphicsState, popGraphicsState, moveTo, lineTo, closePath, fill, setFillingRgbColor, setCharacterSpacing } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

const DIR = path.join(__dirname, 'assets', 'press');
const TEXT = JSON.parse(fs.readFileSync(path.join(DIR, 'keimena.json'), 'utf8'));
const LANGS = ['el', 'en', 'bg', 'tr'];
const CODES = ['gluten', 'crustaceans', 'eggs', 'fish', 'peanuts', 'soybeans', 'milk', 'nuts', 'celery', 'mustard', 'sesame', 'sulphites', 'lupin', 'molluscs'];
const mm = 72 / 25.4, W = 303 * mm, H = 426 * mm;
const MX = 23 * mm, TOP = H - 25 * mm, BOT = 34 * mm, TW = W - 2 * MX;
const GOLD = rgb(.690196, .552941, .290196), NAVY = rgb(.090196, .215686, .368627), INK = rgb(.30, .33, .37), BG = rgb(.968627, .945098, .890196), SOFT = rgb(.803922, .74902, .623529);
const strip = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const HEAD = {
  el: s => s.normalize('NFD').replace(/\u0301/g, '').normalize('NFC').toUpperCase(),
  en: s => s.toUpperCase(), bg: s => s.toUpperCase(), tr: s => s.toLocaleUpperCase('tr'),
};

function readMenu(db, lang) {
  const pick = (r, f) => String((lang === 'el' ? r[f] : r[f + '_' + lang]) || r[f] || '').replace(/\s+/g, ' ').trim();
  return db.prepare('SELECT * FROM categories WHERE visible = 1 ORDER BY sort, id').all().map(c => ({
    name: pick(c, 'name'), fish: strip(c.name) === 'ψαρια',
    items: db.prepare('SELECT * FROM items WHERE category_id = ? ORDER BY sort, id').all(c.id).map(i => {
      let codes = []; try { codes = JSON.parse(i.allergen_codes || '[]'); } catch {}
      return { name: pick(i, 'name'), desc: pick(i, 'description'), price: Number(i.price).toFixed(2).replace('.', ',') + ' €', kg: i.unit === 'kg',
        al: codes.map(a => CODES.indexOf(a) + 1).filter(Boolean).sort((a, b) => a - b) };
    }),
  })).filter(c => c.items.length);
}

async function build(db, lang) {
  if (!LANGS.includes(lang)) throw new Error('Άγνωστη γλώσσα');
  const T = TEXT[lang], menu = readMenu(db, lang);
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const F = {};
  for (const [k, n] of Object.entries({ R: 'Regular', B: 'Bold', I: 'Italic', BI: 'BoldItalic' })) F[k] = await doc.embedFont(fs.readFileSync(path.join(DIR, `LiberationSerif-${n}.ttf`)), { subset: true, features: { liga: false, kern: false } });
  // πλάτος: στα 1000pt με μνήμη, γιατί η αναζήτηση μεγέθους μετράει τις ίδιες λέξεις πολλές φορές
  const memo = new Map();
  const sw = (s, f, z) => { const k = f + s; let v = memo.get(k); if (v === undefined) memo.set(k, v = F[f].widthOfTextAtSize(s, 1000)); return v * z / 1000; };
  const wrap = (s, f, z, w) => {
    const out = []; let cur = '';
    for (const x of String(s).split(/\s+/).filter(Boolean)) { const t = cur ? cur + ' ' + x : x; if (!cur || sw(t, f, z) <= w) cur = t; else { out.push(cur); cur = x; } }
    if (cur) out.push(cur); return out;
  };

  const layout = k => {
    const nz = 20 * k, dz = 16.4 * k, az = 14 * k, hz = 23 * k, pages = [[]]; let y = TOP;
    const put = (b, h) => { pages[pages.length - 1].push({ ...b, h, y }); y -= h; };
    const next = () => { pages.push([]); y = TOP; };
    const ib = wrap(T.intro, 'I', 15.2 * k, TW - 14 * mm);
    put({ t: 'N', ls: ib }, ib.length * 15.2 * k * 1.24 + 9 * mm); y -= 7 * mm;
    for (const c of menu) {
      const plain = !c.items.some(i => i.desc || i.kg);
      const fp = c.fish ? wrap(T.fish, 'I', 15 * k, TW * .86) : null, fh = fp ? fp.length * 15 * k * 1.24 + 5 * mm : 0, hh = hz * 2.5;
      const its = c.items.map(i => {
        const al = i.al.join(' · '), pw = sw(i.price, 'B', nz) + (i.kg ? sw('/ ' + T.kg + ' ', 'I', 14 * k) : 0);
        const nl = wrap(i.name, 'B', nz, TW - pw - 10 * mm - (al ? sw('  ' + al, 'R', az) : 0));
        const dl = i.desc ? wrap(i.desc, 'I', dz, TW - 32 * mm * Math.sqrt(k)) : [];
        return { t: 'I', i, nl, dl, al, plain, h: nz * 1.2 * nl.length + dz * 1.17 * dl.length + nz * (dl.length ? .5 : .42) };
      });
      let gap = pages[pages.length - 1].length ? 6 * mm : 0;
      const all = its.reduce((a, x) => a + x.h, 0), whole = plain && hh + all < TOP - BOT;
      const need = gap + hh + fh + (whole ? all : its.slice(0, 2).reduce((a, x) => a + x.h, 0)) - nz * .4;
      if (y - need < BOT && pages[pages.length - 1].length) { next(); gap = 0; }
      y -= gap; put({ t: 'H', s: HEAD[lang](c.name) }, hh);
      if (fp) put({ t: 'F', ls: fp }, fh);
      its.forEach((x, n) => {
        const last2 = its.length - n === 2 && n > 1 && y - x.h - its[n + 1].h < BOT - nz * .4; // να μη μένει ένα μόνο πιάτο στην επόμενη σελίδα
        if (y - x.h < BOT - nz * .4 || last2) next();
        put(x, x.h);
      });
    }
    return pages;
  };
  // Συνολικές σελίδες πολλαπλάσιο του 4 (δίφυλλα). Μέσα σελίδες: 10, αλλιώς λιγότερες/περισσότερες ώστε τα γράμματα να μένουν μεγάλα.
  const MAXK = 1.6, MINK = 1.15;
  const best = n => { let k = .9; if (layout(k).length > n) return 0; while (k + .005 <= MAXK && layout(k + .005).length <= n) k += .005; return k; };
  let inner = 10, k = best(10);
  if (k >= MAXK - .006) { for (const n of [6, 2]) { const q = best(n); if (q >= 1.3) { inner = n; k = q; } } }
  while (k < MINK && inner < 40) { inner += 4; k = best(inner); }
  if (!k) throw new Error('Ο κατάλογος δεν χωράει.');
  const pages = layout(k); while (pages.length < inner) pages.push([]);

  const nz = 20 * k, dz = 16.4 * k, az = 14 * k, hz = 23 * k;
  const covers = await PDFDocument.load(fs.readFileSync(path.join(DIR, `exofylla-${lang}.pdf`)));
  const [front, back] = await doc.copyPages(covers, [0, 1]);
  doc.addPage(front);
  pages.forEach((pg, pn) => {
    const p = doc.addPage([W, H]), used = new Set();
    const text = (s, x, y, f, z, color) => p.drawText(s, { x, y, font: F[f], size: z, color });
    const mid = (s, y, f, z, color) => text(s, W / 2 - sw(s, f, z) / 2, y, f, z, color);
    const line = (x1, x2, y, color, dash) => p.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness: 1, color, dashArray: dash });
    p.drawRectangle({ x: 0, y: 0, width: W, height: H, color: BG });
    let ex = 0;
    if (pg.length) { const l = pg[pg.length - 1], low = l.y - (l.t === 'I' ? l.h : 0) + nz * .45; ex = Math.min(Math.max(0, low - BOT) / Math.max(1, pg.length - 1), nz * .55); }
    pg.forEach((b, n) => {
      const y = b.y - n * ex; let yy;
      if (b.t === 'N') {
        const x0 = MX, y0 = y - b.h + 3 * mm, r = 3 * mm, w = TW, h = b.h;
        p.drawSvgPath(`M${r},0 H${w - r} Q${w},0 ${w},${r} V${h - r} Q${w},${h} ${w - r},${h} H${r} Q0,${h} 0,${h - r} V${r} Q0,0 ${r},0 Z`, { x: x0, y: y0 + h, borderColor: SOFT, borderWidth: 1 });
        const z = 15.2 * k; yy = y - z * .75 - 1.2 * mm;
        b.ls.forEach((s, m) => {
          const q = s.search(lang === 'el' ? /[;\u037e]/ : /\?/);
          if (m === 0 && q > 0) { const a = s.slice(0, q + 1), r2 = s.slice(q + 1), x = W / 2 - (sw(a, 'BI', z) + sw(r2, 'I', z)) / 2; text(a, x, yy, 'BI', z, INK); if (r2) text(r2, x + sw(a, 'BI', z), yy, 'I', z, INK); }
          else mid(s, yy, 'I', z, INK);
          yy -= z * 1.24;
        });
      } else if (b.t === 'H') {
        let sp = 4.2 * k, z = hz, w = sw(b.s, 'B', z) + sp * (b.s.length - 1);
        if (w > TW) { const q = TW / w; z *= q; sp *= q; w = TW; }
        p.pushOperators(pushGraphicsState(), setCharacterSpacing(sp)); text(b.s, W / 2 - w / 2, y - hz * .8, 'B', z, GOLD); p.pushOperators(popGraphicsState());
        const ly = y - hz * 1.45, r = 2.4 * mm;
        line(W / 2 - 68 * mm, W / 2 - 6 * mm, ly, GOLD); line(W / 2 + 6 * mm, W / 2 + 68 * mm, ly, GOLD);
        p.pushOperators(pushGraphicsState(), setFillingRgbColor(GOLD.red, GOLD.green, GOLD.blue), moveTo(W / 2 - r, ly), lineTo(W / 2, ly + r), lineTo(W / 2 + r, ly), lineTo(W / 2, ly - r), closePath(), fill(), popGraphicsState());
      } else if (b.t === 'F') { const z = 15 * k; yy = y - z * .6; for (const s of b.ls) { mid(s, yy, 'I', z, INK); yy -= z * 1.24; } }
      else {
        const i = b.i; i.al.forEach(a => used.add(a)); yy = y - nz * .8;
        let px = W - MX - sw(i.price, 'B', nz); text(i.price, px, yy, 'B', nz, NAVY);
        if (i.kg) { px -= sw('/ ' + T.kg + ' ', 'I', 14 * k) + 2; text('/ ' + T.kg, px, yy, 'I', 14 * k, INK); }
        b.nl.forEach((s, m) => {
          text(s, MX, yy, 'B', nz, NAVY); let e = MX + sw(s, 'B', nz);
          if (m === b.nl.length - 1 && b.al) { text(b.al, e + 6, yy, 'R', az, INK); e += 6 + sw(b.al, 'R', az); }
          if (m === 0 && b.plain && px - 7 > e + 7) line(e + 7, px - 7, yy + 1, SOFT, [1, 4]);
          yy -= nz * 1.2;
        });
        yy += nz * 1.2 - dz * 1.17 - nz * .05;
        for (const s of b.dl) { text(s, MX, yy, 'I', dz, INK); yy -= dz * 1.17; }
      }
    });
    if (used.size) {
      let z = Math.min(17, 15 * k); const parts = [[T.label + ': ', 'R']];
      [...used].sort((a, b) => a - b).forEach((a, m) => { if (m) parts.push([' · ', 'R']); parts.push([String(a), 'B'], [' ' + T.legend[a - 1], 'R']); });
      let tot = parts.reduce((s, q) => s + sw(q[0], q[1], z), 0); const max = TW + 16 * mm; if (tot > max) { z *= max / tot; tot = max; }
      let x = W / 2 - tot / 2; for (const [s, f] of parts) { text(s, x, 23 * mm, f, z, INK); x += sw(s, f, z); }
    }
    if (pg.length) mid(String(pn + 2), 14 * mm, 'R', 18, GOLD);
  });
  doc.addPage(back);
  for (const p of doc.getPages()) { p.setTrimBox(3 * mm, 3 * mm, W - 6 * mm, H - 6 * mm); p.setBleedBox(0, 0, W, H); }
  doc.setTitle(`Κατάλογος A3 (${lang.toUpperCase()})`);
  return { bytes: Buffer.from(await doc.save()), pages: doc.getPageCount(), size: Math.round(nz * 10) / 10 };
}
module.exports = { build, LANGS };
