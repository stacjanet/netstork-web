// Schemat spawów mufy (dane z /api/splice?id=)
window.SpliceView = (() => {
  const esc = s => (s ?? '').toString().replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ROW = 16, GAP = 18;
  // Wymiary bloków kabli (BW) i bloków w środku (MW), margines (EDGE), odsunięcie opisu włókna (TX). Na telefonie oba kable muszą się zmieścić obok siebie.
  const WIDE = { BW: 250, MW: 170, HEAD: 40, EDGE: 10, TX: 46, min: 900, minMid: 1100 };
  const NARROW = { BW: 150, MW: 104, HEAD: 68, EDGE: 2, TX: 32, min: 340, minMid: 500 };
  const phone = matchMedia('(max-width: 800px), (pointer: coarse) and (max-height: 500px)');

  // Tekst w SVG sam się nie zawija: najwyżej dwie linie po n znaków.
  function wrap(s, n) {
    s = (s ?? '').toString();
    if (s.length <= n) return [s];
    let cut = s.lastIndexOf(' ', n);
    if (cut < n / 2) cut = n;
    const rest = s.slice(cut).trim();
    return [s.slice(0, cut), rest.length > n ? rest.slice(0, n - 1) + '…' : rest];
  }

  function colorOf(d, name) {
    const c = name && d.colors[name];
    return c ? c.hex : '#9aa0a6';
  }
  function plOf(d, name) {
    const c = name && d.colors[name];
    return c ? c.pl : (name || '');
  }

  const portLabel = f => f.name === 'in' ? 'wejście' : /^\d+$/.test(f.name || '') ? 'wyjście ' + f.name : (f.name || 'port ' + (f.n + 1));

  function fiberText(d, b, n) {
    const f = b.fibers.find(x => x.n === n);
    if (b.kind !== 'cable') return `${b.label} – ${f ? portLabel(f) : 'port ' + (n + 1)}`;
    let s = `${b.label} wł. ${n + 1}`;
    if (f && (f.tube != null || f.color)) s += ` (tuba ${f.tube != null ? f.tube + 1 : '?'} ${plOf(d, f.tubeColor).toLowerCase()}, włókno ${plOf(d, f.color).toLowerCase()})`;
    return s;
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

  function render(ov, d, onCable, opts) {
    const onlyUsed = opts ? opts.onlyUsed : ov.querySelector('#spOnlyUsed').checked;
    const showPass = opts ? opts.showPass : ov.querySelector('#spPass').checked;
    const narrow = phone.matches;
    const { BW, MW, HEAD, EDGE, TX, min, minMid } = narrow ? NARROW : WIDE;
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
    // Długie nazwy kolorów nachodziłyby na znaczniki. Pełna jest w opisie połączenia i na liście.
    const short = c => {
      if (!narrow) return c;
      c = c.replace('prążkowany', 'prążk.');
      return c.length > 16 ? c.slice(0, 15) + '…' : c;
    };
    const head = (b, x, y, bw) => {
      const info = b.info + (b.kind === 'cable' ? (b.side === 'L' ? ' · kończy się tu' : ' · zaczyna się tu') : '');
      const text = (s, dy, cls, key) => `<text x="${x}" y="${y + dy}" class="${cls}"${key ? ` data-key="${esc(key)}"` : ''}>${esc(s)}</text>`;
      if (!narrow) return text(b.label, 17, 'blk-t', b.key) + '\n          ' + text(info, 32, 'blk-i');
      const label = wrap(b.label, Math.floor((bw - 16) / 7.6));
      return label.map((s, i) => text(s, 16 + i * 15, 'blk-t', b.key)).join('') +
        wrap(info, Math.floor((bw - 16) / 5.8)).map((s, i) => text(s, 16 + label.length * 15 + i * 13, 'blk-i')).join('');
    };
    for (const side of ['L', 'M', 'R']) {
      let y = side === 'M' ? 60 : 10;
      const x = side === 'L' ? EDGE : side === 'R' ? W - BW - EDGE : (W - MW) / 2;
      const bw = side === 'M' ? MW : BW;
      for (const b of cols[side]) {
        const fibers = b.fibers.filter(f => !onlyUsed || used.has(b.key + '#' + f.n));
        const h = HEAD + fibers.length * ROW + 6;
        svg += `<g class="blk"><rect x="${x}" y="${y}" width="${bw}" height="${h}" rx="6" class="blk-bg"/>
          ${head(b, x + 10, y, bw)}`;
        let ry = y + HEAD;
        let lastTube = null;
        for (const f of fibers) {
          const isUsed = used.has(b.key + '#' + f.n);
          const fx = side === 'L' ? x + bw : x;               // punkt zaczepienia linii
          pos[b.key + '#' + f.n] = { x: fx, y: ry + ROW / 2, side, x2: x + bw };
          if (side === 'M') {
            svg += `<text x="${x + bw / 2}" y="${ry + ROW - 4}" text-anchor="middle" class="fb${isUsed ? '' : ' unused'}">${esc(portLabel(f))}</text>`;
            ry += ROW; continue;
          }
          const tx = side === 'L' ? x + 10 : x + TX;
          if (f.tubeColor) svg += `<rect x="${side === 'L' ? x + BW - 26 : x + 4}" y="${ry + 1}" width="8" height="${ROW - 2}" fill="${colorOf(d, f.tubeColor)}" class="tube"><title>Tuba ${f.tube + 1}: ${esc(plOf(d, f.tubeColor))}</title></rect>`;
          if (f.tubeColor && f.tube !== lastTube && lastTube !== null) svg += `<line x1="${x + 4}" x2="${x + bw - 4}" y1="${ry}" y2="${ry}" class="tube-sep"/>`;
          lastTube = f.tube;
          const dashed = f.color && d.colors[f.color]?.dashed;
          if (f.color || b.kind === 'cable') svg += `<circle cx="${side === 'L' ? x + BW - 10 : x + 22}" cy="${ry + ROW / 2}" r="5" fill="${colorOf(d, f.color)}" stroke="#333" stroke-width=".6" ${dashed ? 'stroke-dasharray="2 1.5" stroke-width="1.6"' : ''}/>`;
          svg += `<text x="${tx}" y="${ry + ROW - 4}" class="fb${isUsed ? '' : ' unused'}">${f.n + 1}${f.color ? ' · ' + esc(short(plOf(d, f.color).toLowerCase())) : ''}</text>`;
          ry += ROW;
        }
        y += h + GAP;
      }
      H = Math.max(H, y);
    }

    // linie połączeń
    let lines = '';
    for (const l of links) {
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
    box.innerHTML = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${lines}${svg}</svg>
      ${d.warnings.length ? '<div class="err">' + d.warnings.map(esc).join('<br>') + '</div>' : ''}
      ${d.links.length ? '' : '<p class="muted">Brak połączeń zapisanych w tej mufie.</p>'}`;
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
