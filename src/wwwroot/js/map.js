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
  const api = async url => {
    const r = await fetch(url, { headers: { Accept: 'application/json' } });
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

  async function init() {
    const data = await api('/api/layers');
    layers = data.layers;
    const box = $('#layers');
    box.innerHTML = '';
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
    }
    const saved = JSON.parse(localStorage.getItem('ns-view') || 'null');
    if (saved) map.setView([saved.lat, saved.lng], saved.z);
    else if (data.extent) map.fitBounds([[data.extent[0], data.extent[1]], [data.extent[2], data.extent[3]]]);
    reload();
  }

  const loaded = {};
  async function loadLayer(l) {
    if (!l.visible) return;
    const b = map.getBounds().pad(0.2);
    if (map.getZoom() < l.minZoom) { groups[l.key].clearLayers(); loaded[l.key] = null; return 'zoom'; }
    const key = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map(x => x.toFixed(4)).join(',');
    if (loaded[l.key] === key) return;
    const qs = new URLSearchParams({ layer: l.key, w: b.getWest(), s: b.getSouth(), e: b.getEast(), n: b.getNorth() });
    const fc = await api('/api/features?' + qs);
    groups[l.key].clearLayers();
    groups[l.key].addData(fc);
    loaded[l.key] = key;
    return fc.truncated ? 'trunc' : null;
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
