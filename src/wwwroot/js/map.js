(() => {
  // Telefon, także poziomo. Ten sam próg co w map.css: mapa na cały ekran, karta obiektu wysuwana z dołu.
  const phone = matchMedia('(max-width: 800px), (pointer: coarse) and (max-height: 500px)');
  // Palcem trudno trafić w cienką linię kabla, więc na dotyku łapiemy też obiekty tuż obok.
  const touch = matchMedia('(pointer: coarse)').matches;
  const map = L.map('map', { preferCanvas: true, zoomControl: true, ...(touch && { renderer: L.canvas({ tolerance: 10 }) }) }).setView([52.07, 19.48], 6);
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 22, maxNativeZoom: 19, attribution: '&copy; OpenStreetMap'
  }).addTo(map);
  const ortho = L.tileLayer.wms('https://mapy.geoportal.gov.pl/wss/service/PZGIK/ORTO/WMS/StandardResolution', {
    layers: 'Raster', format: 'image/jpeg', maxZoom: 22, attribution: 'Ortofotomapa &copy; GUGiK'
  });
  L.control.layers({ 'OpenStreetMap': osm, 'Ortofotomapa (Geoportal)': ortho }, null, { position: 'topright' }).addTo(map);
  L.control.scale({ imperial: false }).addTo(map);

  const $ = s => document.querySelector(s);
  const esc = s => (s ?? '').toString().replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const status = t => $('#status').textContent = t || '';
  const api = async (url, options) => {
    const r = await fetch(url, { headers: { Accept: 'application/json', ...(options && { 'Content-Type': 'application/json' }) }, ...options });
    if (r.status === 401) { location.href = '/Login?ReturnUrl=/'; throw new Error('login'); }
    if (!r.ok) { let m = r.statusText; try { m = (await r.json()).detail || m; } catch {} throw new Error(m); }
    return r.json();
  };

  // --- gdzie jestem ---
  // Pierwsze dotknięcie włącza położenie i mapa idzie za nim. Po przesunięciu mapy dotknięcie wraca do położenia, kolejne je wyłącza.
  const me = { on: false, follow: false, at: null };
  if (touch) {
    const pane = map.createPane('me');
    pane.style.zIndex = 450; // nad obiektami sieci, ale nie zabiera im dotyku
    pane.style.pointerEvents = 'none';
    const shape = { renderer: L.svg({ pane: 'me' }), pane: 'me', interactive: false };
    const range = L.circle([0, 0], { ...shape, radius: 0, color: '#1a73e8', weight: 1, fillOpacity: .12 });
    const dot = L.circleMarker([0, 0], { ...shape, radius: 8, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1 });
    let button, slow;

    const control = L.control({ position: 'topright' });
    control.onAdd = () => {
      const box = L.DomUtil.create('div', 'leaflet-bar locate');
      box.innerHTML = `<button type="button" aria-label="Gdzie jestem"><svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="7"/><circle class="core" cx="12" cy="12" r="3"/><path d="M12 1v4M12 19v4M1 12h4M19 12h4"/></svg></button>`;
      L.DomEvent.disableClickPropagation(box);
      button = box.firstElementChild;
      button.onclick = () => {
        if (!me.on) start();
        else if (me.at && !me.follow) { me.follow = true; center(); }
        else stop();
        show();
      };
      return box;
    };
    control.addTo(map);

    const show = me.show = () => {
      button.classList.toggle('on', me.on);
      button.classList.toggle('wait', me.on && !me.at);
      button.classList.toggle('follow', me.on && !!me.at && me.follow);
      button.setAttribute('aria-pressed', me.on);
    };
    const center = () => map.setView(me.at, Math.max(map.getZoom(), 17));
    const watch = () => {
      map.locate({ watch: true, enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
      clearTimeout(slow);
      slow = setTimeout(() => { if (me.on && !me.at) status('Wciąż szukam położenia. Sprawdź, czy lokalizacja w telefonie jest włączona.'); }, 15000);
    };
    const start = () => { me.on = me.follow = true; me.at = null; watch(); };
    const stop = () => {
      me.on = me.follow = false;
      me.at = null;
      map.stopLocate();
      clearTimeout(slow);
      range.remove();
      dot.remove();
    };

    map.on('locationfound', e => {
      if (!me.on) return;
      const first = !me.at;
      me.at = e.latlng;
      range.setLatLng(e.latlng).setRadius(e.accuracy).addTo(map);
      dot.setLatLng(e.latlng).addTo(map);
      if (first && me.follow) center();
      else if (me.follow) map.panTo(e.latlng);
      if (first) status(e.accuracy > 500 ? 'Położenie jest tylko przybliżone. Zezwól aplikacji na dokładną lokalizację.' : '');
      show();
    });
    map.on('locationerror', e => {
      if (!me.on || (e.code !== 1 && me.at)) return; // chwilowy brak sygnału: zostaje ostatnie położenie
      stop();
      show();
      status(e.code === 1 ? 'Brak zgody na lokalizację. Włącz ją w ustawieniach telefonu.'
                          : 'Nie udało się ustalić położenia. Sprawdź, czy lokalizacja w telefonie jest włączona.');
    });
    map.on('dragstart', () => { me.follow = false; show(); });
    // W tle GPS tylko zużywałby baterię.
    document.addEventListener('visibilitychange', () => {
      if (!me.on) return;
      if (document.hidden) map.stopLocate(); else watch();
    });
  }

  let layers = [];
  const groups = {};
  const highlight = L.geoJSON(null, { style: { color: '#00e5ff', weight: 8, opacity: .7 },
    pointToLayer: (f, ll) => L.circleMarker(ll, { radius: 12, color: '#00e5ff', weight: 4, fill: false }) }).addTo(map);

  function makeGroup(l) {
    return L.geoJSON(null, {
      style: f => {
        const isArea = /Polygon/.test(f.geometry.type);
        return { color: l.color, weight: isArea ? 1 : (l.table === 'FiberCable' ? 3 : 2.5), fillOpacity: isArea ? .25 : 0, opacity: .9 };
      },
      pointToLayer: (f, ll) => L.circleMarker(ll, { radius: l.table === 'UUB' ? 5 : 4, color: l.color, weight: 2, fillColor: '#fff', fillOpacity: 1 }),
      onEachFeature: (f, lay) => {
        const p = f.properties;
        if (p.label) lay.bindTooltip(esc(p.label), { sticky: true });
        lay.on('click', e => { L.DomEvent.stop(e); openCard(p.t, p.id, false, e.latlng); });
      }
    });
  }

  // Budynki pokazują się same dopiero z bliska, żeby nie zasłaniały sieci. Skalę wybiera się w „Warstwach”, przeglądarka ją pamięta.
  // Klucz to przybliżenie mapy, opis to długość, którą pokazuje wtedy podziałka w rogu mapy (w Polsce).
  const BUILDING_SCALES = { 14: '500 m', 15: '200 m', 16: '100 m', 17: '50 m', 18: '30 m', 19: '10 m', 20: '5 m' };
  let buildingZoom = +localStorage.getItem('ns-buildings-zoom');
  if (!BUILDING_SCALES[buildingZoom]) buildingZoom = 18;
  const tooFar = l => map.getZoom() < (l.table === 'Building' ? Math.max(buildingZoom, l.minZoom) : l.minZoom);

  function addBuildingScale(box) {
    const row = document.createElement('label');
    row.className = 'scale';
    row.innerHTML = 'Budynki od podziałki <select>' + Object.entries(BUILDING_SCALES)
      .map(([z, t]) => `<option value="${z}" ${+z === buildingZoom ? 'selected' : ''}>${t}</option>`).join('') + '</select>';
    row.querySelector('select').onchange = e => {
      buildingZoom = +e.target.value;
      localStorage.setItem('ns-buildings-zoom', buildingZoom);
      reload();
    };
    box.appendChild(row);
  }

  async function init() {
    const data = await api('/api/layers');
    layers = data.layers;
    const box = $('#layers');
    box.innerHTML = '';
    const lastBuilding = layers.findLast(l => l.table === 'Building');
    for (const l of layers) {
      groups[l.key] = makeGroup(l);
      if (l.visible) groups[l.key].addTo(map);
      const lab = document.createElement('label');
      if (!l.visible) lab.className = 'extra';
      lab.innerHTML = `<input type="checkbox" ${l.visible ? 'checked' : ''}/><span class="sw" style="background:${l.color}"></span>${esc(l.title)}`;
      lab.querySelector('input').onchange = e => {
        l.visible = e.target.checked;
        if (l.visible) { groups[l.key].addTo(map); loadLayer(l); } else map.removeLayer(groups[l.key]);
      };
      box.appendChild(lab);
      if (l === lastBuilding) addBuildingScale(box);
    }
    if (data.gpon) addOntLayer(box);
    const saved = JSON.parse(localStorage.getItem('ns-view') || 'null');
    if (saved) map.setView([saved.lat, saved.lng], saved.z);
    else if (data.extent) map.fitBounds([[data.extent[0], data.extent[1]], [data.extent[2], data.extent[3]]]);
    reload();
  }

  const loaded = {};
  async function loadLayer(l) {
    if (!l.visible) return;
    const b = map.getBounds().pad(0.2);
    const hide = () => { groups[l.key].clearLayers(); loaded[l.key] = null; return map.getZoom() < l.minZoom ? 'zoom' : null; };
    if (tooFar(l)) return hide();
    const key = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map(x => x.toFixed(4)).join(',');
    if (loaded[l.key] === key) return;
    const qs = new URLSearchParams({ layer: l.key, w: b.getWest(), s: b.getSouth(), e: b.getEast(), n: b.getNorth() });
    const fc = await api('/api/features?' + qs);
    if (tooFar(l)) return hide(); // mapa oddaliła się w czasie wczytywania
    groups[l.key].clearLayers();
    groups[l.key].addData(fc);
    loaded[l.key] = key;
    return fc.truncated ? 'trunc' : null;
  }

  // --- ONT z GPON Monitor ---
  // Kolejność = ważność: gdy w budynku jest kilka ONT, ikona pokazuje najgorszy stan.
  const ONT_STATES = [
    { key: 'down', color: '#d7191c', text: 'Offline' },
    { key: 'weak', color: '#f08c00', text: 'Zły sygnał' },
    { key: 'power', color: '#5f6b7a', text: 'Brak zasilania' },
    { key: 'unknown', color: '#a9b1bc', text: 'Brak danych' },
    { key: 'online', color: '#1a9641', text: 'Online' }
  ];
  const ontState = o => ONT_STATES.find(s => s.key === (
    !o || !['online', 'offline'].includes(o.status) ? 'unknown'
      : o.status === 'offline' ? (/dying/i.test(o.lastDownCause) ? 'power' : 'down')
      : o.rxLevel === 'low' || o.rxLevel === 'high' || o.oltRxLevel === 'low' ? 'weak' : 'online'));
  const onts = { on: true, group: L.layerGroup(), data: null, note: null };

  function addOntLayer(box) {
    const lab = document.createElement('label');
    lab.innerHTML = `<input type="checkbox" checked/><span class="sw" style="background:#1a9641"></span>ONT (GPON Monitor)`;
    lab.querySelector('input').onchange = e => {
      onts.on = e.target.checked;
      onts.legend.hidden = !onts.on;
      if (onts.on) { onts.group.addTo(map); loadOnts(); } else onts.group.remove();
    };
    onts.legend = document.createElement('div');
    onts.legend.className = 'ont-legend';
    onts.legend.innerHTML = ONT_STATES.toReversed().map(s => `<span><i style="background:${s.color}"></i>${s.text}</span>`).join('') + '<div class="ont-note" role="status">Wczytywanie ONT…</div>';
    box.prepend(lab, onts.legend);
    onts.note = onts.legend.querySelector('.ont-note');
    onts.group.addTo(map);
    loadOnts();
    setInterval(() => { if (!document.hidden) loadOnts(); }, 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) loadOnts(); });
  }

  async function loadOnts() {
    if (!onts.on) return;
    if (onts.busy) { onts.again = true; return; }
    onts.busy = true;
    onts.again = false;
    try {
      onts.data = await api('/api/onts');
      onts.note.textContent = onts.data.errors.length ? onts.data.errors.join('. ') + '.'
        : onts.data.buildings.length ? '' : 'Żaden budynek nie ma jeszcze numeru seryjnego ONT w polu „Oznaczenie”.';
      drawOnts();
    } catch (e) { onts.note.textContent = 'Błąd odczytu ONT: ' + e.message; }
    onts.busy = false;
    if (onts.again) loadOnts();
  }

  // Domek nie zasłania budynku i rośnie z mapą. Pole dotyku jest większe od rysunku, żeby dało się trafić palcem.
  const house = color => {
    const size = { 16: 13, 17: 16, 18: 20 }[map.getZoom()] || 26, box = Math.max(size, touch ? 36 : 22);
    return L.divIcon({ className: 'ont-icon', iconSize: [box, box],
      html: `<svg viewBox="0 0 28 28" width="${size}" height="${size}"><path d="M14 3 2.5 13.5H6V25h16V13.5h3.5z" fill="${color}" stroke="#fff" stroke-width="2" stroke-linejoin="round"/><path d="M11.5 25v-7h5v7" fill="#fff"/></svg>` });
  };

  // Z daleka kropki, z bliska domki. Domki są cięższe dla przeglądarki, więc tylko te, które widać.
  function drawOnts() {
    if (!onts.data?.buildings) return;
    const near = map.getZoom() >= 16, view = map.getBounds().pad(0.2);
    onts.group.clearLayers();
    for (const b of onts.data.buildings) {
      if (near && !view.contains([b.lat, b.lng])) continue;
      const states = b.onts.map(x => ontState(x.ont));
      const worst = ONT_STATES.find(s => states.includes(s));
      const mark = near ? L.marker([b.lat, b.lng], { icon: house(worst.color), title: `${b.address || 'Budynek'}: ${worst.text}` })
        : L.circleMarker([b.lat, b.lng], { radius: 5, color: '#fff', weight: 1.5, fillColor: worst.color, fillOpacity: 1 });
      mark.on('click', e => { L.DomEvent.stop(e); openOnts(b); });
      mark.addTo(onts.group);
    }
  }

  const ago = t => {
    const s = t ? (Date.now() - new Date(t.replace(' ', 'T'))) / 1000 : NaN;
    if (!(s >= 0)) return '';
    const f = new Intl.RelativeTimeFormat('pl', { numeric: 'always' });
    for (const [unit, len] of [['year', 31557600], ['month', 2629800], ['day', 86400], ['hour', 3600], ['minute', 60]])
      if (s >= len) return f.format(-Math.floor(s / len), unit);
    return 'przed chwilą';
  };
  const dbm = v => v == null ? '–' : v.toFixed(2).replace('.', ',') + ' dBm';

  // Lista daje stan od razu. Model, moc na OLT i czas włączenia są tylko w karcie ONT, więc dochodzą po chwili.
  function openOnts(b) {
    const details = {};
    const popup = L.popup({ maxWidth: Math.min(560, map.getSize().x - 50), offset: [0, -8], className: 'ont-popup',
      autoPanPaddingTopLeft: phone.matches ? [10, 70] : [10, 10] }).setLatLng([b.lat, b.lng]);
    const row = ({ sn, ont }) => {
      if (!ont) return `<tr><td>${esc(sn)}</td><td colspan="3" class="muted">${onts.data.errors.length ? 'Brak odczytu z GPON Monitor.' : 'Nie ma takiego numeru w GPON Monitor. Sprawdź „Oznaczenie” budynku.'}</td></tr>`;
      const d = details[sn], o = { ...ont, ...(d || {}) }, st = ontState(o), wait = d === undefined;
      const port = `${esc(o.fsp)} : ${o.ontId}`;
      const href = onts.data.link && `${onts.data.link}/#/olt/${encodeURIComponent(o.oltId)}?q=${encodeURIComponent(sn)}`;
      const since = o.status === 'online' ? o.lastUpTime : o.lastDownTime;
      const cause = o.status === 'offline' && st.key !== 'power' && o.lastDownCause;
      return `<tr><td>${href ? `<a href="${esc(href)}" target="_blank" rel="noopener">${port}</a>` : port}<small>${esc(o.oltName)}</small><small>${esc(o.description)}</small><small>${esc(sn)}</small></td>
        <td>${esc(o.model || (wait ? '…' : '–'))}</td>
        <td class="num">${dbm(o.rxPower)}<br/>${wait ? '…' : dbm(o.oltRxPower)}</td>
        <td><b style="color:${st.color}">${st.text}</b>${cause ? `<small>${esc(cause)}</small>` : ''}<small title="${esc(since)}">${ago(since)}</small></td></tr>`;
    };
    const draw = () => {
      const el = document.createElement('div');
      el.innerHTML = `<h3>${esc(b.address || 'Budynek #' + b.id)}</h3><div class="ont-scroll"><table><thead><tr><th>ONT</th><th>Typ</th><th>Sygnał ONU/OLT</th><th>Status</th></tr></thead>
        <tbody>${b.onts.map(row).join('')}</tbody></table></div><button type="button">Karta budynku</button>`;
      el.querySelector('button').onclick = () => { popup.close(); openCard('Building', b.id, false, L.latLng(b.lat, b.lng)); };
      popup.setContent(el);
    };
    draw();
    popup.openOn(map);
    for (const { sn, ont } of b.onts)
      if (ont) api('/api/ont?sn=' + encodeURIComponent(sn)).catch(() => null).then(d => { details[sn] = d; if (popup.isOpen()) draw(); });
  }

  let timer;
  function reload() {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      status('Wczytywanie…');
      try {
        const res = await Promise.all(layers.filter(l => l.visible).map(loadLayer));
        status(res.includes('zoom') ? 'Przybliż mapę, aby zobaczyć obiekty sieci.' :
               res.includes('trunc') ? 'Pokazano pierwsze 5000 obiektów warstwy – przybliż mapę.' : '');
      } catch (e) { status('Błąd: ' + e.message); }
      const c = map.getCenter();
      localStorage.setItem('ns-view', JSON.stringify({ lat: c.lat, lng: c.lng, z: map.getZoom() }));
    }, 250);
  }
  map.on('moveend', reload);
  map.on('moveend', () => { if (onts.on) drawOnts(); });

  // --- karta obiektu ---
  async function openCard(t, id, zoom, at) {
    const card = $('#card');
    card.hidden = false;
    if (me.follow) { me.follow = false; me.show(); } // inaczej mapa uciekłaby od otwartego obiektu
    card.classList.remove('tall');
    card.scrollTop = 0;
    card.innerHTML = '<span class="muted">Wczytywanie…</span>';
    try {
      const o = await api(`/api/object?t=${encodeURIComponent(t)}&id=${id}`);
      let h = `<button class="grip" aria-label="Zmień wysokość karty"></button><div class="kind">${esc(o.title)}</div><h2>${esc(o.label)}</h2>
        <div class="actions"><button id="showBtn">Pokaż na mapie</button>${t === 'FiberSplice' ? '<button id="spliceBtn">Schemat spawów</button>' : ''}<button id="closeBtn">Zamknij</button></div><table>`;
      if (o.edit) h += '<tr><td>Oznaczenie</td><td id="label"></td></tr>';
      for (const f of o.fields)
        h += `<tr><td>${esc(f.name)}</td><td>${f.link ? objLink(f.link.table, f.link.id, f.value) : esc(f.value)}</td></tr>`;
      h += '</table><div id="photos"></div>';
      if (t === 'FiberSplice') h += `<h3>Schemat spawów <span class="muted">(kliknij, aby powiększyć)</span></h3><div id="spliceMini" class="splice-mini"></div>`;
      for (const g of o.related) {
        if (t === 'FiberSplice' && ['Connection', 'Splitter', 'WDM', 'Tray', 'PatchPanel', 'ConnectionRange'].includes(g.table)) continue;
        h += `<h3>${esc(g.table)} <span class="muted">(${g.count})</span></h3><div class="rel">`;
        for (const r of g.rows) {
          const others = r.others.map(x => `${objLink(x.table, x.id, x.label)}`).join(' · ');
          h += `<div>${r.self.label ? objLink(r.self.table, r.self.id, r.self.label) + (others ? ' → ' : '') : ''}${others}${r.extra ? ' <span class="muted">' + esc(r.extra) + '</span>' : ''}</div>`;
        }
        if (g.count > g.rows.length) h += `<div class="muted">… i ${g.count - g.rows.length} więcej</div>`;
        h += '</div>';
      }
      card.innerHTML = h;
      showPhotos($('#photos'), t, id);
      if (o.edit) showLabel($('#label'), t, id, o.edit);
      card.querySelector('.grip').onclick = () => card.classList.toggle('tall');
      $('#showBtn').onclick = () => { card.classList.remove('tall'); showGeometry(t, id, true); };
      if ($('#spliceMini')) SpliceView.embed($('#spliceMini'), id, (tt, ii) => openCard(tt, ii, true));
      if ($('#spliceBtn')) $('#spliceBtn').onclick = () => SpliceView.open(id, (tt, ii) => openCard(tt, ii, true));
      $('#closeBtn').onclick = () => { card.hidden = true; highlight.clearLayers(); };
      card.querySelectorAll('a.obj').forEach(a => a.onclick = () => openCard(a.dataset.t, +a.dataset.id, true));
      showGeometry(t, id, zoom, at);
    } catch (e) { card.innerHTML = '<div class="err">' + esc(e.message) + '</div>'; }
  }
  const objLink = (t, id, label) => `<a class="obj" data-t="${esc(t)}" data-id="${id}" title="${esc(t)} #${id}">${esc(label || ('#' + id))}</a>`;

  // --- zmiana oznaczenia budynku ---
  function showLabel(box, t, id, edit) {
    box.innerHTML = `<div class="label-row"><span>${edit.value ? esc(edit.value) : '<span class="muted">brak</span>'}</span><button type="button">Zmień</button></div><div class="muted" role="status"></div>`;
    box.querySelector('button').onclick = () => {
      box.innerHTML = `<form class="label-form"><input aria-label="Oznaczenie" value="${esc(edit.value)}" ${edit.maxLength ? `maxlength="${edit.maxLength}"` : ''}
          autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="done"/>
        <div><button>Zapisz</button><button type="button">Anuluj</button></div><div class="err" role="alert"></div></form>`;
      const form = box.firstElementChild, input = form.querySelector('input'), err = form.querySelector('.err');
      const [save, cancel] = form.querySelectorAll('button');
      const close = () => showLabel(box, t, id, edit);
      cancel.onclick = close;
      input.onkeydown = e => { if (e.key === 'Escape') close(); };
      form.onsubmit = async e => {
        e.preventDefault();
        if (input.value.trim() === edit.value) return close();
        input.disabled = save.disabled = cancel.disabled = true;
        save.textContent = 'Zapisywanie…';
        err.textContent = '';
        try {
          await api('/api/building-label?id=' + id, { method: 'PUT', body: JSON.stringify({ previous: edit.value, label: input.value }) });
        } catch (ex) {
          err.textContent = ex instanceof TypeError ? 'Brak połączenia z serwerem. Otwórz kartę ponownie i sprawdź, czy zmiana się zapisała.' : ex.message;
          input.disabled = save.disabled = cancel.disabled = false;
          save.textContent = 'Zapisz';
          return;
        }
        // Podpisy na mapie i domki ONT biorą się z oznaczenia, więc trzeba je wczytać od nowa.
        for (const l of layers) if (l.table === t) loaded[l.key] = null;
        reload();
        if (onts.note) loadOnts();
        if (!form.isConnected) return; // w międzyczasie otwarto inny obiekt
        await openCard(t, id, false);
        const msg = $('#label [role=status]');
        if (msg) msg.textContent = 'Zapisano.';
      };
      input.focus();
    };
  }

  // --- zdjęcia ---
  async function showPhotos(box, t, id, message = '') {
    const key = `t=${encodeURIComponent(t)}&id=${id}`;
    let list;
    try { list = await api('/api/photos?' + key); }
    catch (e) { box.innerHTML = `<h3>Zdjęcia</h3><div class="err">${esc(e.message)}</div>`; return; }
    if (!list.enabled) return;
    const src = name => `/api/photo?${key}&name=${encodeURIComponent(name)}`;
    box.innerHTML = `<h3>Zdjęcia <span class="muted">(${list.photos.length})</span></h3>
      <div class="photos">${list.photos.map(n => `<button class="photo"><img loading="lazy" alt="${esc(n)}" src="${esc(src(n))}"/></button>`).join('')}</div>
      ${list.other.length ? `<div class="muted">Inne pliki (otworzysz je w programie NetStork): ${list.other.map(esc).join(', ')}</div>` : ''}
      <div class="photo-add">${touch ? '<label class="btn">Zrób zdjęcie<input type="file" accept="image/*" capture="environment"/></label>' : ''}
        <label class="btn">${touch ? 'Dodaj z galerii' : 'Dodaj zdjęcia'}<input type="file" accept="image/*" multiple/></label></div><div class="photo-msg" role="status">${message}</div>`;
    box.querySelectorAll('.photo').forEach((b, i) => b.onclick = () => viewPhoto(src(list.photos[i]), list.photos[i]));
    box.querySelectorAll('input').forEach(input => input.onchange = async () => {
      const files = [...input.files], msg = box.querySelector('.photo-msg');
      if (!files.length) return;
      box.querySelectorAll('input').forEach(x => x.disabled = true);
      let sent = 0, error = '';
      try {
        for (const f of files) {
          msg.textContent = `Wysyłanie ${sent + 1} z ${files.length}…`;
          const r = await fetch('/api/photos?' + key, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: await shrink(f) });
          if (r.status === 401) { location.href = '/Login?ReturnUrl=/'; return; }
          if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || (r.status === 413 ? 'Zdjęcie jest za duże dla serwera.' : 'Błąd serwera ' + r.status));
          sent++;
        }
      } catch (e) { error = e instanceof TypeError ? 'Brak połączenia z serwerem.' : e.message; }
      showPhotos(box, t, id, error
        ? `<div class="err">Wysłano ${sent} z ${files.length}. ${esc(error)}</div>`
        : `<div class="muted">${sent === 1 ? 'Zdjęcie zapisane.' : `Zapisano zdjęcia: ${sent}.`}</div>`);
    });
  }

  // Zdjęcie z telefonu ma kilka MB. 2560 px wystarcza, żeby odczytać opisy w mufie, a wysyła się dużo szybciej.
  async function shrink(file) {
    let img;
    try { img = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch { throw new Error('Tego pliku nie da się odczytać jako zdjęcia.'); }
    const k = Math.min(1, 2560 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * k);
    c.height = Math.round(img.height * k);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; // przezroczyste tło zrzutu ekranu w JPEG byłoby czarne
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    img.close();
    return new Promise((ok, fail) => c.toBlob(b => b ? ok(b) : fail(new Error('Nie udało się przygotować zdjęcia.')), 'image/jpeg', .85));
  }

  function viewPhoto(src, name) {
    const ov = document.createElement('div');
    ov.className = 'photo-view';
    ov.innerHTML = `<div class="photo-head"><span>${esc(name)}</span><button>Zamknij</button></div><div class="photo-map"></div>`;
    document.body.appendChild(ov);
    const img = new Image();
    let view;
    img.onload = () => {
      // Leaflet daje szczypanie i przesuwanie takie samo jak na mapie.
      view = L.map(ov.querySelector('.photo-map'), { crs: L.CRS.Simple, zoomControl: false, attributionControl: false, zoomSnap: 0, maxZoom: 2, minZoom: -8 });
      const b = [[0, 0], [img.naturalHeight, img.naturalWidth]];
      L.imageOverlay(src, b).addTo(view);
      view.fitBounds(b);
      view.setMinZoom(view.getZoom());
    };
    img.onerror = () => ov.querySelector('.photo-map').innerHTML = '<div class="err">Nie udało się wczytać zdjęcia.</div>';
    img.src = src;
    const close = () => { view?.remove(); ov.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = e => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    ov.querySelector('button').onclick = close;
  }

  // Część mapy zasłonięta na telefonie przez wyszukiwarkę i kartę obiektu.
  const covered = () => phone.matches
    ? { paddingTopLeft: [30, 70], paddingBottomRight: [30, ($('#card').hidden ? 0 : $('#card').offsetHeight) + 30] }
    : { padding: [40, 40] };

  async function showGeometry(t, id, zoom, at) {
    const fc = await api(`/api/geometry?t=${encodeURIComponent(t)}&id=${id}`);
    highlight.clearLayers();
    if (at && phone.matches) map.panInside(at, covered());
    if (!fc.features.length) return;
    highlight.addData(fc);
    if (zoom) {
      const b = highlight.getBounds();
      if (b.isValid()) map.fitBounds(b, { maxZoom: 19, ...covered() });
    }
  }

  // --- wyszukiwarka ---
  let stimer;
  $('#q').addEventListener('input', e => {
    clearTimeout(stimer);
    const q = e.target.value.trim();
    if (q.length < 2) { $('#results').innerHTML = ''; return; }
    stimer = setTimeout(async () => {
      const res = await api('/api/search?q=' + encodeURIComponent(q));
      $('#results').innerHTML = res.length ? res.map((r, i) =>
        `<div class="r" data-i="${i}">${esc(r.label)}<small>${esc(r.title)}</small></div>`).join('') : '<div class="muted">Brak wyników</div>';
      $('#results').querySelectorAll('.r').forEach(d => d.onclick = () => {
        const r = res[+d.dataset.i];
        $('#results').innerHTML = '';
        if (phone.matches) $('#q').blur(); // chowa klawiaturę
        openCard(r.t, r.id, true);
      });
    }, 300);
  });

  if (phone.matches) {
    $('#layersBox').open = false;
    map.on('click', () => { $('#layersBox').open = false; $('#results').innerHTML = ''; });
  }

  init().catch(e => status('Błąd: ' + e.message));
})();
