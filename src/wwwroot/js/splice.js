// Schemat spawów mufy (dane z /api/splice?id=)
window.SpliceView = (() => {
  const esc = s => (s ?? '').toString().replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const GAP = 18;
  // ROW – wysokość wiersza, BW i MW – szerokość kabla i bloku w środku, EDGE – margines, PAD – odstęp opisu od brzegu.
  const WIDE = { ROW: 16, BW: 250, MW: 170, HEAD: 40, EDGE: 10, PAD: 10, min: 900, minMid: 1100 };
  // Na telefonie bez nazw kolorów: miejsce idzie na większe numery i kółka. Splittery są osobno, nad kablami.
  const NARROW = { ROW: 21, BW: 106, EDGE: 1, PAD: 8, min: 336, minMid: 336 };
  const phone = matchMedia('(max-width: 800px), (pointer: coarse) and (max-height: 500px)');

  // Tekst w SVG sam się nie zawija: najwyżej max linii po n znaków, łamane na spacjach.
  function wrap(s, n, max) {
    const out = [];
    s = (s ?? '').toString().trim();
    while (s.length > n && out.length < max - 1) {
      let cut = s.lastIndexOf(' ', n);
      if (cut < n / 2) cut = n;
      out.push(s.slice(0, cut));
      s = s.slice(cut).trim();
    }
    out.push(s.length > n ? s.slice(0, n - 1) + '…' : s);
    return out;
  }

  function colorOf(d, name) {
    const c = name && d.colors[name];
    return c ? c.hex : '#9aa0a6';
  }
  function plOf(d, name) {
    const c = name && d.colors[name];
    return c ? c.pl : (name || '');
  }

  function isDark(hex) {
    const n = parseInt(hex.slice(1), 16);
    return (n >> 16) * .3 + (n >> 8 & 255) * .59 + (n & 255) * .11 < 90;
  }

  const portLabel = f => f.name === 'in' ? 'wejście' : /^\d+$/.test(f.name || '') ? 'wyjście ' + f.name : (f.name || 'port ' + (f.n + 1));

  function fiberText(d, b, n) {
    const f = b.fibers.find(x => x.n === n);
    if (b.kind !== 'cable') return `${b.label} – ${f ? portLabel(f) : 'port ' + (n + 1)}`;
    let s = `${b.label} wł. ${n + 1}`;
    if (f && (f.tube != null || f.color)) s += ` (tuba ${f.tube != null ? f.tube + 1 : '?'} ${plOf(d, f.tubeColor).toLowerCase()}, włókno ${plOf(d, f.color).toLowerCase()})`;
    return s;
  }

  // Szczypanie skaluje sam schemat, więc przyciski zostają na miejscu, a oddalenie pokazuje całą mufę naraz.
  let scale = 1;
  function applyScale(svg) {
    const { width, height } = svg.viewBox.baseVal;
    svg.setAttribute('width', width * scale);
    svg.setAttribute('height', height * scale);
  }
  function enablePinch(body) {
    let start = null, frame = 0;
    const center = t => ({
      x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2,
      d: Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY),
    });
    body.addEventListener('touchstart', e => {
      const svg = body.querySelector('.sp-svg svg');
      if (e.touches.length !== 2 || !svg) return;
      const c = center(e.touches), box = svg.getBoundingClientRect();
      start = { svg, d: c.d, scale, x: (c.x - box.left) / scale, y: (c.y - box.top) / scale };
    }, { passive: true });
    body.addEventListener('touchmove', e => {
      if (!start || e.touches.length !== 2) return;
      e.preventDefault();
      const c = center(e.touches), s = start;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const whole = Math.min(1, body.clientWidth / s.svg.viewBox.baseVal.width, body.clientHeight / s.svg.viewBox.baseVal.height);
        scale = Math.min(4, Math.max(whole * .9, s.scale * c.d / s.d));
        applyScale(s.svg);
        // Miejsce między palcami zostaje między palcami.
        const box = s.svg.getBoundingClientRect();
        body.scrollLeft += box.left + s.x * scale - c.x;
        body.scrollTop += box.top + s.y * scale - c.y;
      });
    }, { passive: false });
    body.addEventListener('touchend', e => { if (e.touches.length < 2) start = null; });
    body.addEventListener('touchcancel', () => { start = null; });
  }

  function open(id, onCable) {
    let ov = document.getElementById('spliceOverlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'spliceOverlay';
      ov.innerHTML = `<div class="sp-box"><div class="sp-head"><h2></h2>
        <label class="muted"><input type="checkbox" id="spOnlyUsed" checked> tylko podłączone włókna</label>
        <label class="muted"><input type="checkbox" id="spPass" checked> pokaż przeloty</label>
        <button id="spList">Lista</button><button id="spPrint">Drukuj</button><button id="spClose">Zamknij</button></div>
        <div class="sp-body"><div class="sp-svg"></div><div class="sp-list" hidden></div></div><div class="sp-tip" hidden></div></div>`;
      document.body.appendChild(ov);
      enablePinch(ov.querySelector('.sp-body'));
      ov.querySelector('#spClose').onclick = () => ov.hidden = true;
      ov.querySelector('#spPrint').onclick = () => window.print();
      ov.addEventListener('click', e => { if (e.target === ov) ov.hidden = true; });
      document.addEventListener('keydown', e => { if (e.key === 'Escape') ov.hidden = true; });
      ov.querySelector('#spList').onclick = () => {
        const l = ov.querySelector('.sp-list'); l.hidden = !l.hidden;
        ov.querySelector('#spList').textContent = l.hidden ? 'Lista' : 'Ukryj listę';
      };
    }
    ov.hidden = false;
    scale = 1;
    ov.querySelector('h2').textContent = 'Wczytywanie…';
    ov.querySelector('.sp-svg').innerHTML = '';
    ov.querySelector('.sp-tip').hidden = true;
    fetch('/api/splice?id=' + id).then(r => r.ok ? r.json() : Promise.reject(r.statusText)).then(d => {
      ov.querySelector('h2').textContent = 'Spawy: ' + d.label;
      const redraw = () => render(ov, d, onCable);
      ov.querySelector('#spOnlyUsed').onchange = redraw;
      ov.querySelector('#spPass').onchange = redraw;
      redraw();
    }).catch(e => { ov.querySelector('h2').textContent = 'Błąd: ' + e; });
  }

  // Telefon: każdy splitter (albo WDM) jako osobna karta zamiast linii przez cały schemat. Znak jak w NetStorku: trójkąt od wejścia
  // do rzędu wyjść, przy każdym porcie włókno i kabel.
  // Przy włóknie w kablu zostaje znacznik, np. „S1·4”: splitter 1, wyjście 4.
  function splitters(d, blocks, links, { W, ROW, BW, onlyUsed, fiber, top }) {
    const IN = 78, TIP = 94, BOX = 140, BOXW = 26, OUT = 184; // koniec wejścia, czubek trójkąta, porty, początek wyjść
    const code = Object.fromEntries(blocks.map((b, i) => [b.key, 'S' + (i + 1)]));
    const block = k => d.blocks.find(b => b.key === k);
    const port = e => block(e.key)?.fibers.find(f => f.n === e.n) || { n: e.n };
    const isIn = f => /^in/i.test(f.name || '');
    const tag = e => { const f = port(e); return code[e.key] + (isIn(f) ? ' we' : '·' + (/^\d+$/.test(f.name || '') ? f.name : f.n + 1)); };
    const badge = (x, y, text, anchor) => {
      const w = text.length * 7 + 10;
      const left = anchor === 'end' ? x - w : x;
      return `<rect x="${left}" y="${y - 9}" width="${w}" height="18" rx="9" class="tag"/><text x="${left + w / 2}" y="${y + 4}" text-anchor="middle" class="tag-t">${esc(text)}</text>`;
    };
    const rows = {}; // wiersze portów: klucz portu -> y kolejnych połączeń
    let bg = '', svg = '', y = top; // tło idzie pod linie, opisy nad linie

    for (const b of blocks) {
      const mine = links.flatMap(l => [[l.a, l.b, l], [l.b, l.a, l]]).filter(([e]) => e.key === b.key);
      const list = b.fibers.flatMap(f => {
        const ends = mine.filter(([e]) => e.n === f.n);
        return ends.length ? ends.map(([e, o, l]) => ({ f, o, l })) : onlyUsed ? [] : [{ f }];
      });
      const ins = list.filter(p => isIn(p.f)), outs = list.filter(p => !isIn(p.f));
      const label = wrap(b.label, Math.floor((W - 60) / 7.3), 2);
      const y0 = y + 24 + label.length * 16 + 6;
      const bodyH = Math.max(outs.length * ROW, ins.length * ROW * 2, ROW * 2);
      const h = y0 - y + bodyH + 10;
      bg += `<rect x="1" y="${y}" width="${W - 2}" height="${h}" rx="6" class="blk-bg"/>`;
      svg += `<g class="blk">${badge(9, y + 18, code[b.key])}
        ${label.map((t, i) => `<text x="42" y="${y + 23 + i * 16}" class="blk-t" data-key="${esc(b.key)}">${esc(t)}</text>`).join('')}
        <text x="42" y="${y + 22 + label.length * 16}" class="blk-i">${esc(b.info)}</text>`;
      const inY = i => y0 + bodyH * (i + .5) / ins.length, outY = i => y0 + bodyH / 2 + ROW * (i + .5 - outs.length / 2), mid = y0 + bodyH / 2;
      const [t1, t2] = ins.length > 1 ? [inY(0) - 6, inY(ins.length - 1) + 6] : [mid, mid];
      bg += `<path d="M${TIP},${t1} L${BOX},${y0} V${y0 + bodyH} L${TIP},${t2} Z" class="split"/>`;
      svg += `<text x="${BOX - 5}" y="${mid + 4}" text-anchor="end" class="blk-i">x${b.fibers.filter(f => !isIn(f)).length}</text>`;
      const place = (p, my, input) => {
        if (!input) svg += `<rect x="${BOX}" y="${my - 8.5}" width="${BOXW}" height="17" class="ports"/><text x="${BOX + BOXW / 2}" y="${my + 5}" text-anchor="middle" class="fb${p.o ? '' : ' unused'}">${esc(/^\d+$/.test(p.f.name || '') ? p.f.name : p.f.name || p.f.n + 1)}</text>`;
        if (!p.o) return;
        (rows[b.key + '#' + p.f.n] ??= new Map()).set(p.l, { y: my, input });
        const o = block(p.o.key), name = max => esc(o ? wrap(o.label, max, 1)[0] : '');
        if (code[p.o.key]) { svg += badge(input ? IN : OUT, my, tag(p.o), input ? 'end' : 'start'); return; }
        const f = port(p.o);
        svg += fiber(o || {}, f, input ? 'L' : 'R', input ? IN - BW : OUT, my - ROW / 2, true);
        svg += input ? `<text x="${IN - 2}" y="${my + 22}" text-anchor="end" class="far">${name(12)}</text>`
          : `<text x="${OUT + 66}" y="${my + 4}" class="far">${name(Math.floor((W - OUT - 74) / 6.8))}</text>`;
      };
      outs.forEach((p, i) => place(p, outY(i), false));
      ins.forEach((p, i) => place(p, inY(i), true));
      svg += '</g>';
      y += h + 18;
    }

    return {
      bg, svg, bottom: y,
      has: l => l.a.key in code || l.b.key in code,
      // Obie strony połączenia w jednej grupie, więc stuknięcie podświetla wyjście splittera i włókno w kablu.
      link(l, pos) {
        const col = [l.a, l.b].map(e => port(e).color).find(Boolean);
        let s = '';
        const line = (x1, x2, y) => `<path d="M${x1},${y} H${x2}" class="hit"/><path d="M${x1},${y} H${x2}" stroke="${colorOf(d, col)}" class="ln"/>`;
        for (const [e, o] of [[l.a, l.b], [l.b, l.a]]) {
          const r = rows[e.key + '#' + e.n]?.get(l);
          if (r) s += r.input ? line(IN, TIP, r.y) : line(BOX + BOXW, OUT, r.y);
          const p = pos[e.key + '#' + e.n];
          if (p && o.key in code) s += line(p.x, p.x + (p.side === 'L' ? 14 : -14), p.y) + badge(p.x + (p.side === 'L' ? 14 : -14), p.y, tag(o), p.side === 'L' ? 'start' : 'end');
        }
        const text = e => fiberText(d, block(e.key), e.n);
        return `<g class="lnk ${l.kind === 'przelot' ? 'pass' : ''}">${s}<title>${esc(`${text(l.a)} → ${text(l.b)} · ${l.kind}`)}</title></g>`;
      },
    };
  }

  function render(ov, d, onCable, opts) {
    const onlyUsed = opts ? opts.onlyUsed : ov.querySelector('#spOnlyUsed').checked;
    const showPass = opts ? opts.showPass : ov.querySelector('#spPass').checked;
    const narrow = phone.matches;
    const { ROW, BW, MW, EDGE, PAD, min, minMid } = narrow ? NARROW : WIDE;
    const links = d.links.filter(l => showPass || l.kind !== 'przelot');
    const used = new Set();
    links.forEach(l => { used.add(l.a.key + '#' + l.a.n); used.add(l.b.key + '#' + l.b.n); });

    // pozycje włókien
    const pos = {};
    const cols = { L: [], M: [], R: [] };
    d.blocks.forEach(b => cols[b.side in cols ? b.side : 'R'].push(b));
    const minW = cols.M.length ? minMid : min;
    const W = opts ? minW : Math.max(minW, ov.querySelector('.sp-body').clientWidth - (narrow ? 16 : 30));
    let H = 0, svg = '';
    // Nagłówek bloku: { h: wysokość, svg }.
    const head = (b, x, y, bw) => {
      const info = b.info + (b.kind === 'cable' ? (b.side === 'L' ? ' · kończy się tu' : ' · zaczyna się tu') : '');
      const text = (s, dy, cls, key) => `<text x="${x}" y="${y + dy}" class="${cls}"${key ? ` data-key="${esc(key)}"` : ''}>${esc(s)}</text>`;
      if (!narrow) return { h: WIDE.HEAD, svg: text(b.label, 17, 'blk-t', b.key) + '\n          ' + text(info, 32, 'blk-i') };
      const label = wrap(b.label, Math.floor((bw - PAD) / 7.3), 3), lines = wrap(info, Math.floor((bw - PAD) / 5.8), 4);
      return {
        h: 14 + label.length * 15 + lines.length * 13,
        svg: label.map((s, i) => text(s, 17 + i * 15, 'blk-t', b.key)).join('') +
          lines.map((s, i) => text(s, 17 + label.length * 15 + i * 13, 'blk-i')).join(''),
      };
    };
    // Znaczniki i opis włókna.
    const fiber = (b, f, side, x, ry, isUsed) => {
      const cls = `fb${isUsed ? '' : ' unused'}`, my = ry + ROW / 2;
      const color = f.color ? plOf(d, f.color).toLowerCase() : '';
      const dashed = f.color && d.colors[f.color]?.dashed;
      let s = '';
      if (narrow) {
        const at = dx => side === 'L' ? x + BW - dx : x + dx; // od strony, z której wychodzą linie
        if (f.tubeColor) s += `<rect x="${at(28) - 5}" y="${ry + 1}" width="10" height="${ROW - 2}" fill="${colorOf(d, f.tubeColor)}"/>`;
        if (f.color || b.kind === 'cable') {
          const cx = at(12);
          s += `<circle cx="${cx}" cy="${my}" r="7.5" fill="${colorOf(d, f.color)}" stroke="#333" stroke-width=".8"/>`;
          // Bez nazwy koloru paski muszą być widoczne na samym kółku.
          if (dashed) s += `<path d="M${cx - 2.5},${my - 7} v14 M${cx + 2.5},${my - 7} v14" stroke="${isDark(colorOf(d, f.color)) ? '#fff' : '#111'}" stroke-width="1.8"/>`;
        }
        return s + `<text x="${at(39)}" y="${my + 5}" text-anchor="${side === 'L' ? 'end' : 'start'}" class="${cls}">${f.n + 1}</text>`;
      }
      if (f.tubeColor) s += `<rect x="${side === 'L' ? x + BW - 26 : x + 4}" y="${ry + 1}" width="8" height="${ROW - 2}" fill="${colorOf(d, f.tubeColor)}" class="tube"><title>Tuba ${f.tube + 1}: ${esc(plOf(d, f.tubeColor))}</title></rect>`;
      if (f.color || b.kind === 'cable') s += `<circle cx="${side === 'L' ? x + BW - 10 : x + 22}" cy="${my}" r="5" fill="${colorOf(d, f.color)}" stroke="#333" stroke-width=".6" ${dashed ? 'stroke-dasharray="2 1.5" stroke-width="1.6"' : ''}/>`;
      return s + `<text x="${side === 'L' ? x + 10 : x + 46}" y="${ry + ROW - 4}" class="${cls}">${f.n + 1}${color ? ' · ' + esc(color) : ''}</text>`;
    };
    // Pierwszy kabel z lewej i z prawej zaczynają włókna na tej samej wysokości, żeby przeloty były proste.
    const firstHead = Math.max(0, ...[cols.L[0], cols.R[0]].filter(Boolean).map(b => head(b, 0, 0, BW).h));
    const cards = narrow ? splitters(d, cols.M, links, { W, ROW, BW, onlyUsed, fiber, top: 10 }) : null;
    if (cards) svg += cards.svg;
    for (const side of narrow ? ['L', 'R'] : ['L', 'M', 'R']) {
      let y = cards ? cards.bottom : side === 'M' ? 60 : 10;
      const x = side === 'L' ? EDGE : side === 'R' ? W - BW - EDGE : (W - MW) / 2;
      const bw = side === 'M' ? MW : BW;
      for (const b of cols[side]) {
        const fibers = b.fibers.filter(f => !onlyUsed || used.has(b.key + '#' + f.n));
        const top = head(b, x + PAD, y, bw);
        if (side !== 'M' && b === cols[side][0]) top.h = firstHead;
        const h = top.h + fibers.length * ROW + 6;
        svg += `<g class="blk"><rect x="${x}" y="${y}" width="${bw}" height="${h}" rx="6" class="blk-bg"/>
          ${top.svg}`;
        let ry = y + top.h;
        let lastTube = null;
        for (const f of fibers) {
          const isUsed = used.has(b.key + '#' + f.n);
          const fx = side === 'L' ? x + bw : x;               // punkt zaczepienia linii
          pos[b.key + '#' + f.n] = { x: fx, y: ry + ROW / 2, side, x2: x + bw };
          if (side === 'M') {
            svg += `<text x="${x + bw / 2}" y="${ry + ROW / 2 + 4}" text-anchor="middle" class="fb${isUsed ? '' : ' unused'}">${esc(portLabel(f))}</text>`;
            ry += ROW; continue;
          }
          if (f.tubeColor && f.tube !== lastTube && lastTube !== null) svg += `<line x1="${x + 4}" x2="${x + bw - 4}" y1="${ry}" y2="${ry}" class="tube-sep"/>`;
          lastTube = f.tube;
          svg += fiber(b, f, side, x, ry, isUsed);
          ry += ROW;
        }
        y += h + GAP;
      }
      H = Math.max(H, y);
    }

    // linie połączeń
    let lines = cards ? cards.bg : '';
    for (const l of links) {
      if (cards?.has(l)) { lines += cards.link(l, pos); continue; }
      let a = pos[l.a.key + '#' + l.a.n], b = pos[l.b.key + '#' + l.b.n];
      if (!a || !b) continue;
      // blok środkowy (splitter): podłącz z tej strony, z której jest drugi koniec
      const mid = (p, o) => p.side !== 'M' ? p : { ...p, x: o.x > p.x ? p.x2 : p.x, side: o.x > p.x ? 'Mr' : 'Ml' };
      [a, b] = [mid(a, b), mid(b, a)];
      const ba = d.blocks.find(x => x.key === l.a.key);
      const fa = ba?.fibers.find(x => x.n === l.a.n);
      const col = colorOf(d, fa?.color);
      const c1 = a.side !== b.side || a.side.startsWith('M') ? (a.x + b.x) / 2
        : (a.side === 'L' ? a.x + 60 + Math.abs(a.y - b.y) * 0.15 : a.x - 60 - Math.abs(a.y - b.y) * 0.15);
      const path = `M${a.x},${a.y} C${c1},${a.y} ${c1},${b.y} ${b.x},${b.y}`;
      // środek krzywej Béziera (t = 0.5)
      const title = `${fiberText(d, ba, l.a.n)} → ${fiberText(d, d.blocks.find(x => x.key === l.b.key), l.b.n)} · ${l.kind}`;
      lines += `<g class="lnk ${l.kind === 'przelot' ? 'pass' : ''}"><path d="${path}" class="hit"/><path d="${path}" stroke="${col}" class="ln"/>`;
      if (l.kind === 'spaw' || l.kind === 'połączenie') {
        const mx = 0.125 * a.x + 0.75 * c1 + 0.125 * b.x, my = (a.y + b.y) / 2;
        lines += `<circle cx="${mx}" cy="${my}" r="3" class="weld"/>`;
      }
      lines += `<title>${esc(title)}</title></g>`;
    }

    if (opts) { // miniatura w karcie mufy
      opts.box.innerHTML = d.links.length
        ? `<svg viewBox="0 0 ${W} ${H}" width="100%" xmlns="http://www.w3.org/2000/svg">${lines}${svg}</svg>`
        : '<p class="muted">Brak połączeń zapisanych w tej mufie.</p>';
      return;
    }
    const box = ov.querySelector('.sp-svg');
    box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">${lines}${svg}</svg>
      ${d.warnings.length ? '<div class="err">' + d.warnings.map(esc).join('<br>') + '</div>' : ''}
      ${d.links.length ? '' : '<p class="muted">Brak połączeń zapisanych w tej mufie.</p>'}`;
    applyScale(box.querySelector('svg'));
    box.querySelectorAll('.blk-t').forEach(t => t.onclick = () => {
      const [table, id] = t.dataset.key.split(':');
      ov.hidden = true; onCable && onCable(table, +id);
    });

    // Na dotyku nie ma dymka po najechaniu, więc opis połączenia pokazujemy po stuknięciu w linię.
    const tip = ov.querySelector('.sp-tip');
    tip.hidden = true;
    if (narrow) box.querySelectorAll('.lnk').forEach(g => g.onclick = () => {
      box.querySelectorAll('.lnk.on').forEach(x => x.classList.remove('on'));
      g.classList.add('on');
      tip.textContent = g.querySelector('title').textContent;
      tip.hidden = false;
    });

    // lista tekstowa, przeloty zwinięte w zakresy
    const rows = [];
    for (const l of links) {
      const last = rows[rows.length - 1];
      if (last && last.kind === 'przelot' && l.kind === 'przelot' && last.ak === l.a.key && last.bk === l.b.key && last.a2 + 1 === l.a.n && last.b2 + 1 === l.b.n) {
        last.a2 = l.a.n; last.b2 = l.b.n; continue;
      }
      rows.push({ ak: l.a.key, bk: l.b.key, a1: l.a.n, a2: l.a.n, b1: l.b.n, b2: l.b.n, kind: l.kind });
    }
    const blk = k => d.blocks.find(x => x.key === k);
    ov.querySelector('.sp-list').innerHTML = '<table class="grid"><tr><th>Od</th><th></th><th>Do</th></tr>' + rows.map(r =>
      `<tr><td>${r.a1 === r.a2 ? esc(fiberText(d, blk(r.ak), r.a1)) : esc(blk(r.ak).label) + ' wł. ' + (r.a1 + 1) + '–' + (r.a2 + 1)}</td>
       <td>${r.kind}</td>
       <td>${r.b1 === r.b2 ? esc(fiberText(d, blk(r.bk), r.b1)) : esc(blk(r.bk).label) + ' wł. ' + (r.b1 + 1) + '–' + (r.b2 + 1)}</td></tr>`).join('') + '</table>';
  }

  // schemat wbudowany w kartę mufy; kliknięcie otwiera pełny widok
  function embed(el, id, onCable) {
    el.innerHTML = '<span class="muted">Wczytywanie schematu…</span>';
    fetch('/api/splice?id=' + id).then(r => r.ok ? r.json() : Promise.reject(r.statusText)).then(d => {
      render(null, d, onCable, { onlyUsed: true, showPass: true, box: el });
      el.title = 'Kliknij, aby powiększyć';
      el.onclick = () => open(id, onCable);
    }).catch(e => { el.innerHTML = '<div class="err">' + esc(e) + '</div>'; });
  }

  return { open, embed };
})();
