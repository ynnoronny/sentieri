(function () {
  'use strict';
  var G = window.Geo;
  var API = 'https://hiking.waymarkedtrails.org/api/v1';
  var OVERPASS = 'https://overpass-api.de/api/interpreter';
  var DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
  var DEFAULT_CENTER = [43.810, 11.832]; // Foreste Casentinesi
  var EMPTY = { type: 'FeatureCollection', features: [] };
  var $ = function (id) { return document.getElementById(id); };

  // ---------------- storage ----------------
  function load(k, d) { try { var v = localStorage.getItem('s.' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem('s.' + k, JSON.stringify(v)); return true; } catch (e) { return false; } }
  var routes = load('routes', {});        // id -> route
  var active = load('active', null);      // {id, dir}
  var offline = load('offline', {});      // id -> {tiles, at}
  var gpsEvery = load('gpsMode', 0);     // 0 = continuous, else seconds
  var keepAwake = load('awake', true);
  var gpsOn = load('gpsOn', false);
  var gpsDenied = false;
  var lastPos = load('pos', null);        // [lat, lng]
  var favs = load('fav', []);             // route ids
  var draft = load('draft', []);          // route ids for a combined walk
  var sun = !!load('sun', false);
  var mapKind = load('mapKind', 'map');   // 'map' | 'sat'
  var view3d = !!load('d3', false);
  // version of the saved maps: older saves (smaller margin, or in a cache that was emptied) are not trusted
  var OFFLINE_V = 2;
  function isSaved(id) { var o = offline[id]; return !!(o && o.v >= OFFLINE_V); }
  function saveRoutes() {
    if (!save('routes', routes)) {
      var ids = Object.keys(routes).sort(function (a, b) { return (routes[a].used || 0) - (routes[b].used || 0); });
      for (var i = 0; i < ids.length && !save('routes', routes); i++) {
        if ((!active || String(active.id) !== ids[i]) && !offline[ids[i]]) delete routes[ids[i]];
      }
    }
  }

  // ---------------- helpers ----------------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function getJSON(url, opts) {
    return fetch(url, opts).then(function (r) { if (!r.ok) throw new Error('errore ' + r.status); return r.json(); });
  }
  var toastT;
  function toast(msg, ms) {
    var t = $('toast'); t.textContent = msg; t.hidden = false;
    t.classList.toggle('low', !PANES[current]);
    clearTimeout(toastT); toastT = setTimeout(function () { t.hidden = true; }, ms || 2800);
  }
  function flagHTML(ref) { return '<span class="flag"><span></span><b>' + esc(ref || '·') + '</b><span></span></span>'; }
  function flagOf(r) { return r.isGiro ? '<span class="flag giro"><span></span><b>giro</b><span></span></span>' : flagHTML(r.ref); }
  var DIRS = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ovest', 'ovest', 'nord-ovest'];
  function bearingTxt(a, b) {
    var p1 = a[0] * Math.PI / 180, p2 = b[0] * Math.PI / 180, dl = (b[1] - a[1]) * Math.PI / 180;
    var y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return DIRS[Math.round(((Math.atan2(y, x) * 180 / Math.PI + 360) % 360) / 45) % 8];
  }
  function isFav(id) { return favs.indexOf(String(id)) >= 0; }
  function toggleFav(id) {
    id = String(id);
    if (isFav(id)) favs = favs.filter(function (x) { return x !== id; }); else favs.unshift(id);
    save('fav', favs);
    return isFav(id);
  }
  function diffHTML(d) { return d ? '<span class="diff ' + esc(d) + '">' + esc(d) + '</span>' : ''; }
  function kmTxt(m) { var f = G.fmtKm(m); return f.n + ' ' + f.u; }
  function minTxt(min) {
    if (min < 60) return min + ' min';
    var h = Math.floor(min / 60), m = min % 60;
    return h + ' h' + (m ? ' ' + (m < 10 ? '0' : '') + m + "'" : '');
  }
  function timeHTML(min) {
    if (min < 60) return min + ' <small>min</small>';
    var h = Math.floor(min / 60), m = min % 60;
    return h + '<small> h </small>' + (m < 10 ? '0' : '') + m + "<small>'</small>";
  }
  var DIFF_TXT = { T: 'Turistico', E: 'Escursionistico', EE: 'Per esperti', EEA: 'Esperti con attrezzatura' };
  var GROUP_TXT = { LWN: 'Sentiero locale', RWN: 'Itinerario regionale', NWN: 'Itinerario nazionale', IWN: 'Itinerario internazionale' };
  var ORDER = { LWN: 0, RWN: 1, NWN: 2, IWN: 3 };
  function splitName(name) {
    var parts = String(name || '').split(/\s+[-–—]\s+|\s*→\s*/);
    return parts.length >= 2 ? [parts[0], parts[parts.length - 1]] : [null, null];
  }
  function ends(r) {
    var s = splitName(r.name);
    return { from: r.from || s[0] || 'inizio del sentiero', to: r.to || s[1] || 'fine del sentiero' };
  }
  function proj(ll) {
    return [ll[1] * 20037508.34 / 180, Math.log(Math.tan((90 + ll[0]) * Math.PI / 360)) / (Math.PI / 180) * 20037508.34 / 180];
  }
  function bboxAround(c, m) { var p = proj(c); return [p[0] - m, p[1] - m, p[0] + m, p[1] + m].map(function (v) { return v.toFixed(0); }).join(','); }
  function bboxOf(line, padM) {
    var s = 90, w = 180, n = -90, e = -180;
    line.forEach(function (p) { s = Math.min(s, p[0]); n = Math.max(n, p[0]); w = Math.min(w, p[1]); e = Math.max(e, p[1]); });
    var dl = (padM || 0) / 110540, dn = (padM || 0) / (111320 * Math.cos(s * Math.PI / 180));
    return [s - dl, w - dn, n + dl, e + dn];
  }
  var running = 0, waiting = [];
  function queue(fn) {
    return new Promise(function (res) { waiting.push(function () { return Promise.resolve().then(fn).then(res, function () { res(null); }); }); pump(); });
  }
  function pump() { while (running < 4 && waiting.length) { running++; waiting.shift()().then(function () { running--; pump(); }); } }

  // ---------------- screens: panes in the bottom panel, full screens on top ----------------
  var PANES = { home: 1, here: 1, near: 1, route: 1, zone: 1, mine: 1, giro: 1 };
  var current = null, backStack = [];
  function show(name, noPush) {
    if (current && current !== name && !noPush) backStack.push(current);
    if (name === 'home') backStack = [];
    current = name;
    var isPane = !!PANES[name];
    document.querySelectorAll('.pane').forEach(function (p) { p.hidden = p.id !== 'pane-' + name; });
    document.querySelectorAll('.full').forEach(function (s) { s.hidden = s.id !== 'scr-' + name; });
    closeLayers(); closeSearch();
    if (isPane) {
      initMap();
      $('sheetBody').scrollTop = 0;
      setSheet(name === 'home' || name === 'here' ? 'low' : 'mid');
      showRouteOnMap(name === 'route' && cardRoute ? cardRoute : activeRoute(), false);
      if (name !== 'here' && name !== 'zone') markTap(null);
    } else {
      $('scr-' + name).scrollTop = 0;
    }
    if (name === 'walk') renderWalk();
    if (name === 'home') renderHome();
    syncWake();
  }
  function back() {
    var prev = backStack.pop();
    show(prev || 'home', true);
  }
  document.addEventListener('click', function (e) {
    var go = e.target.closest('[data-go]');
    if (go) { e.preventDefault(); var n = go.getAttribute('data-go'); if (n === 'near') openNear(); else if (n === 'giro') openGiro(); else show(n); return; }
    if (e.target.closest('[data-back]')) { e.preventDefault(); back(); return; }
    if (e.target.closest('.sunbtn')) { setSun(!sun); }
  });

  // ---------------- the panel: three heights, drag or tap the handle ----------------
  var sheet = $('sheet'), sheetState = 'low';
  function topLimit() { var s = $('searchForm').getBoundingClientRect(); return Math.max(70, s.bottom + 12); }
  function sheetPx(state) {
    var vh = window.innerHeight;
    if (state === 'high') return Math.round(vh - topLimit());
    if (state === 'mid') return Math.round(vh * 0.56);
    var pane = document.querySelector('.pane:not([hidden])');
    var need = (pane ? pane.scrollHeight : 200) + 26 + 18 + safeBottom();
    return Math.max(150, Math.min(need, Math.round(vh * 0.48)));
  }
  function safeBottom() { var v = parseFloat(getComputedStyle($('sheetBody')).paddingBottom); return isNaN(v) ? 16 : v - 16; }
  function setSheet(state) {
    sheetState = state;
    var h = sheetPx(state);
    document.documentElement.style.setProperty('--sheet-h', h + 'px');
  }
  function refitLow() { if (sheetState === 'low' && PANES[current]) setSheet('low'); }
  (function () {
    var g = $('grab'), y0 = 0, h0 = 0, moved = false, dragging = false;
    g.addEventListener('pointerdown', function (e) {
      dragging = true; moved = false; y0 = e.clientY; h0 = sheet.getBoundingClientRect().height;
      sheet.classList.add('dragging'); g.setPointerCapture(e.pointerId);
    });
    g.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var dy = y0 - e.clientY; if (Math.abs(dy) > 6) moved = true;
      var h = Math.max(120, Math.min(window.innerHeight - topLimit(), h0 + dy));
      document.documentElement.style.setProperty('--sheet-h', h + 'px');
    });
    function end(e) {
      if (!dragging) return; dragging = false; sheet.classList.remove('dragging');
      if (!moved) { setSheet(sheetState === 'high' ? 'mid' : 'high'); return; }
      var h = sheet.getBoundingClientRect().height, best = 'low', bd = Infinity;
      ['low', 'mid', 'high'].forEach(function (s) { var d = Math.abs(sheetPx(s) - h); if (d < bd) { bd = d; best = s; } });
      setSheet(best);
    }
    g.addEventListener('pointerup', end); g.addEventListener('pointercancel', end);
    g.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSheet(sheetState === 'high' ? 'mid' : 'high'); } });
  })();
  window.addEventListener('resize', function () { if (PANES[current]) setSheet(sheetState); });

  // ---------------- Waymarked + OSM data ----------------
  function fetchRoute(id) {
    return getJSON(API + '/details/relation/' + id).then(function (d) {
      var t = d.tags || {};
      var r = {
        id: d.id, ref: d.ref || t.ref || '', name: d.name || t.name || 'Sentiero', group: d.group,
        from: t.from || null, to: t.to || null, diff: t.cai_scale || null,
        desc: d.description || d.note || t.description || '', operator: d.operator || t.operator || '',
        roundtrip: t.roundtrip === 'yes', line: [], prof: [], pois: [], used: Date.now()
      };
      var lines = G.collectLines(d.route);
      var lineP = lines.length ? Promise.resolve(lines) :
        (d.bbox ? getJSON(API + '/list/segments?relations=' + d.id + '&bbox=' + d.bbox.join(',')).then(function (gj) { return G.collectLines(gj.features || gj); }) : Promise.resolve([]));
      return lineP.then(function (ls) {
        r.line = simplify(G.chain(ls), 8);
        r.len = r.line.length ? G.cumulative(r.line).pop() : (d.route && d.route.length) || 0;
        return Promise.all([
          getJSON(API + '/details/relation/' + id + '/way-elevation').then(function (e) {
            var cum = G.cumulative(r.line);
            r.prof = G.profile(r.line, cum, G.parseElevation(e)).map(function (p) { return [Math.round(p.along), Math.round(p.ele)]; });
          }).catch(function () {}),
          fetchPois(r).catch(function () {})
        ]);
      }).then(function () { routes[r.id] = r; saveRoutes(); return r; });
    });
  }
  function simplify(line, minM) {
    if (line.length < 3) return line;
    var out = [line[0]];
    for (var i = 1; i < line.length - 1; i++) if (G.dist(out[out.length - 1], line[i]) >= minM) out.push(line[i]);
    out.push(line[line.length - 1]);
    return out.map(function (p) { return [+p[0].toFixed(6), +p[1].toFixed(6)]; });
  }
  function fetchPois(r) {
    if (!r.line.length) return Promise.resolve();
    var b = bboxOf(r.line, 150).map(function (v) { return v.toFixed(5); }).join(',');
    var q = '[out:json][timeout:25];(' +
      'node["amenity"="drinking_water"](' + b + ');node["natural"="spring"](' + b + ');' +
      'nwr["tourism"~"^(alpine_hut|wilderness_hut)$"](' + b + ');nwr["amenity"="shelter"](' + b + ');' +
      'node["information"="guidepost"](' + b + ');node["natural"="peak"](' + b + ');node["waterway"="waterfall"](' + b + ');' +
      ');out center tags;';
    return getJSON(OVERPASS + '?data=' + encodeURIComponent(q)).then(function (res) {
      var cum = G.cumulative(r.line), pois = [];
      (res.elements || []).forEach(function (el) {
        var ll = el.lat != null ? [el.lat, el.lon] : el.center ? [el.center.lat, el.center.lon] : null;
        if (!ll) return;
        var t = el.tags || {}, type;
        if (t.amenity === 'drinking_water' || t.natural === 'spring') type = 'water';
        else if (t.tourism === 'alpine_hut' || t.tourism === 'wilderness_hut') type = 'hut';
        else if (t.amenity === 'shelter') type = 'shelter';
        else if (t.information === 'guidepost') type = 'post';
        else if (t.natural === 'peak') type = 'peak';
        else if (t.waterway === 'waterfall') type = 'fall';
        else return;
        var s = G.snap(r.line, cum, ll);
        if (s.off > (type === 'hut' || type === 'peak' ? 150 : 60)) return;
        pois.push({ type: type, name: t.name || '', ele: t.ele ? Math.round(parseFloat(t.ele)) : null, ll: [+ll[0].toFixed(6), +ll[1].toFixed(6)], along: Math.round(s.along) });
      });
      pois.sort(function (a, b) { return a.along - b.along; });
      r.pois = pois;
    });
  }
  var POI_LABEL = { water: 'Fonte', hut: 'Rifugio', shelter: 'Riparo', post: 'Palina', peak: 'Cima', fall: 'Cascata' };
  function poiIcon(type) {
    switch (type) {
      case 'water': return '<svg viewBox="0 0 24 24" width="18" height="18" class="ic water" aria-hidden="true"><path d="M12 3c3 4 6 7.5 6 11a6 6 0 0 1-12 0c0-3.5 3-7 6-11z"/></svg>';
      case 'hut': case 'shelter': return '<svg viewBox="0 0 24 24" width="18" height="18" class="ic" aria-hidden="true"><path d="M3 11l9-7 9 7M5 10v10h14V10"/></svg>';
      case 'post': return '<svg viewBox="0 0 24 24" width="18" height="18" class="ic yellow" aria-hidden="true"><path d="M12 21V4M12 5h7l2 2.5-2 2.5h-7M12 12H5l-2 2.5L5 17h7"/></svg>';
      case 'peak': return '<svg viewBox="0 0 24 24" width="18" height="18" class="ic" aria-hidden="true"><path d="M3 20l7-12 4 6 2-3 5 9z"/></svg>';
      case 'fall': return '<svg viewBox="0 0 24 24" width="18" height="18" class="ic water" aria-hidden="true"><path d="M6 4v9M10 4v14M14 4v11M18 4v8M4 20h16"/></svg>';
      default: return '<svg viewBox="0 0 24 24" width="18" height="18" class="ic" aria-hidden="true"><path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/></svg>';
    }
  }
  function poiName(p) {
    if (!p.name) return POI_LABEL[p.type];
    return p.name.toLowerCase().indexOf(POI_LABEL[p.type].toLowerCase()) >= 0 ? p.name : POI_LABEL[p.type] + ' · ' + p.name;
  }

  // ---------------- the walk ----------------
  var walk = null;
  function activeRoute() { return active && routes[active.id]; }
  function computeWalk(pos) {
    var r = activeRoute(); if (!r || !r.line.length) return null;
    var cum = r._cum || (r._cum = G.cumulative(r.line));
    var prof = (r.prof || []).map(function (p) { return { along: p[0], ele: p[1] }; });
    var dir = active.dir || 1, len = cum[cum.length - 1];
    var startAlong = dir > 0 ? 0 : len, endAlong = dir > 0 ? len : 0;
    var s = pos ? G.snap(r.line, cum, pos) : null;
    var along = s && s.off < 3000 ? s.along : startAlong;
    var remaining = Math.abs(endAlong - along);
    var cl = G.climb(prof, along, endAlong);
    var minutes = G.walkMinutes(remaining / 1000, cl ? cl.up : 0, cl ? cl.down : 0);
    var ahead = (r.pois || []).map(function (p) { return { p: p, d: (p.along - along) * dir }; })
      .filter(function (x) { return x.d > -15; }).sort(function (a, b) { return a.d - b.d; });
    return { r: r, cum: cum, prof: prof, dir: dir, len: len, along: along, off: s ? s.off : null, remaining: remaining, climb: cl, minutes: minutes, ahead: ahead, endAlong: endAlong };
  }
  function renderWalk() {
    var r = activeRoute();
    if (!r) { show('home', true); return; }
    walk = computeWalk(lastPos);
    var e = ends(r), dir = active.dir || 1;
    $('wFlag').innerHTML = flagOf(r);
    $('wDest').textContent = r.roundtrip ? 'Anello da ' + e.from : 'Verso ' + (dir > 0 ? e.to : e.from);
    $('wSub').textContent = (r.isGiro ? r.name : r.roundtrip ? 'giro ad anello' : 'da ' + (dir > 0 ? e.from : e.to)) + (r.diff ? ' · ' + (DIFF_TXT[r.diff] || r.diff) : '');
    renderNet();
    if (!walk) return;
    var k = G.fmtKm(walk.remaining); $('sKm').textContent = k.n; $('sKmU').textContent = k.u;
    $('sUp').textContent = walk.climb ? walk.climb.up : '–';
    $('sTime').innerHTML = timeHTML(walk.minutes);

    // one place only for "where am I" and, if needed, the way to the trail
    var ent = $('wEntry'), startName = dir > 0 ? e.from : e.to;
    var done = Math.abs(walk.along - (dir > 0 ? 0 : walk.len));
    ent.className = 'entry';
    if (!gpsOn) {
      ent.className = 'entry away';
      ent.innerHTML = '<span>Il GPS è spento: l\'app non vede dove sei.</span><button class="btn" data-act="gps">Attiva il GPS</button>';
    } else if (!lastPos) ent.textContent = 'Cerco la tua posizione…';
    else if (walk.off > 60) {
      ent.className = 'entry away';
      var far = walk.off > 3000;
      ent.innerHTML = '<span>' + esc(far
        ? 'Sei a ' + kmTxt(walk.off) + ' dal sentiero. I numeri qui sotto valgono dalla partenza, ' + startName + '.'
        : 'Sei fuori sentiero: è a ' + kmTxt(walk.off) + ' verso ' + bearingTxt(lastPos, G.pointAt(r.line, walk.cum, walk.along)) + '.') +
        '</span><button class="btn" data-act="guide">Portami al sentiero</button>';
    } else ent.textContent = done < 100 ? 'Sei alla partenza, a ' + startName + '. Buon cammino.' : 'Sei sul sentiero · fatti ' + kmTxt(done) + ' da ' + startName + ' (' + Math.round(done / walk.len * 100) + '%)';

    var nj = walk.ahead.filter(function (x) { return x.p.type === 'post' && x.d < 700; })[0];
    var njb = $('nextJunction');
    if (nj) {
      njb.hidden = false;
      $('njText').innerHTML = nj.d < 30
        ? '<b>Sei a una palina</b>' + (nj.p.name ? ' · ' + esc(nj.p.name) : '') + '. Resta sul ' + esc(r.ref || 'sentiero')
        : '<b>Tra ' + esc(kmTxt(Math.max(10, nj.d))) + '</b> palina' + (nj.p.name ? ' «' + esc(nj.p.name) + '»' : '') + ': resta sul ' + esc(r.ref || 'sentiero');
      njb.onclick = function () { openJunction(nj); };
    } else njb.hidden = true;

    var ul = $('ahead'); ul.innerHTML = '';
    walk.ahead.filter(function (x) { return x.p.type !== 'post' && x.d > 20; }).slice(0, 2).forEach(function (x) {
      var li = document.createElement('li');
      li.innerHTML = poiIcon(x.p.type) + '<span class="grow">' + esc(poiName(x.p)) + '</span><span class="d">' + esc(kmTxt(x.d)) + '</span>';
      ul.appendChild(li);
    });
    var li = document.createElement('li');
    li.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" class="ic" aria-hidden="true"><path d="M5 21V4M5 4h11l-2 4 2 4H5"/></svg><span class="grow">Arrivo · ' + esc(dir > 0 ? e.to : e.from) + '</span><span class="d">' + esc(kmTxt(walk.remaining)) + '</span>';
    ul.appendChild(li);
    renderMini();
  }
  // offline map status, always visible while walking
  function renderNet() {
    var c = $('netChip'), r = activeRoute();
    if (!r) { c.hidden = true; return; }
    c.hidden = false;
    var saved = isSaved(r.id);
    c.disabled = saved || !!saving || !navigator.onLine;
    if (saving && saving.id === r.id) { c.className = 'chip'; c.textContent = 'Salvo la mappa… ' + saving.pct + '%'; }
    else if (saved) { c.className = 'chip ok'; c.textContent = navigator.onLine ? 'Mappa offline ✓' : 'Senza rete · mappa salvata ✓'; }
    else if (navigator.onLine) { c.className = 'chip warn'; c.textContent = 'Scarica la mappa per l\'offline'; }
    else { c.className = 'chip bad'; c.textContent = 'Senza rete · mappa non salvata'; }
  }
  $('netChip').onclick = function () { var r = activeRoute(); if (r && !isSaved(r.id) && navigator.onLine) saveOffline(r, null); };
  function renderMini() {
    var svg = $('miniSvg'), box = svg.getBoundingClientRect();
    var W = Math.max(200, box.width || 350), H = Math.max(120, box.height || 190);
    var r = walk.r, line = r.line, css = getComputedStyle(document.documentElement);
    var cFg = css.getPropertyValue('--fg').trim(), cBg = css.getPropertyValue('--bg').trim(), cDim = css.getPropertyValue('--dim').trim(), cCard2 = css.getPropertyValue('--card2').trim();
    var hasProf = walk.prof && walk.prof.length > 2;
    // left: the trail seen from above; right: the climb, with you on it
    var mapW = hasProf ? Math.round(Math.min(W * 0.44, H + 10)) : W;
    var pad = 18;
    var b = bboxOf(line, 0), lat0 = (b[0] + b[2]) / 2, kx = Math.cos(lat0 * Math.PI / 180);
    var sx = (b[3] - b[1]) * kx || 1e-6, sy = (b[2] - b[0]) || 1e-6;
    var sc = Math.min((mapW - pad * 2) / sx, (H - pad * 2) / sy);
    var ox = (mapW - sx * sc) / 2, oy = (H - sy * sc) / 2;
    function P(p) { return [ox + (p[1] - b[1]) * kx * sc, oy + (b[2] - p[0]) * sc]; }
    function path(pts) { return pts.map(function (p, i) { var q = P(p); return (i ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1); }).join(''); }
    var cum = walk.cum, cut = 0;
    while (cut < cum.length && cum[cut] < walk.along) cut++;
    var here = G.pointAt(line, cum, walk.along);
    var a1 = line.slice(0, cut).concat([here]), z1 = [here].concat(line.slice(cut));
    var done = walk.dir > 0 ? a1 : z1, todo = walk.dir > 0 ? z1 : a1;
    var html = '';
    if (done.length > 1) html += '<path d="' + path(done) + '" fill="none" stroke="' + cDim + '" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>';
    if (todo.length > 1) html += '<path d="' + path(todo) + '" fill="none" stroke="#d3352b" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>';
    (r.pois || []).forEach(function (p) {
      var q = P(p.ll);
      if (p.type === 'water' || p.type === 'fall') html += '<circle cx="' + q[0] + '" cy="' + q[1] + '" r="4" fill="#4c9be8"/>';
      else if (p.type === 'hut' || p.type === 'shelter') html += '<rect x="' + (q[0] - 4) + '" y="' + (q[1] - 4) + '" width="8" height="8" fill="' + cFg + '"/>';
      else if (p.type === 'post') html += '<circle cx="' + q[0] + '" cy="' + q[1] + '" r="3" fill="#e0a800"/>';
    });
    var endP = P(walk.dir > 0 ? line[line.length - 1] : line[0]);
    html += '<circle cx="' + endP[0] + '" cy="' + endP[1] + '" r="6" fill="' + cBg + '" stroke="' + cFg + '" stroke-width="2.5"/>';
    if (lastPos && walk.off != null && walk.off < 3000) {
      var me = P(lastPos);
      html += '<circle cx="' + me[0] + '" cy="' + me[1] + '" r="15" fill="#4c8fe8" fill-opacity=".22"/><circle cx="' + me[0] + '" cy="' + me[1] + '" r="6.5" fill="#1a6fe8" stroke="' + cBg + '" stroke-width="2.5"/>';
    }
    if (hasProf) {
      var len = walk.len, x0 = mapW + 8, x1 = W - 14, y0 = 30, y1 = H - 30;
      var pr = walk.dir > 0 ? walk.prof : walk.prof.map(function (q) { return { along: len - q.along, ele: q.ele }; }).reverse();
      var mn = Infinity, mx = -Infinity;
      pr.forEach(function (q) { mn = Math.min(mn, q.ele); mx = Math.max(mx, q.ele); });
      var span = Math.max(60, mx - mn);
      var X = function (al) { return x0 + (al / len) * (x1 - x0); }, Y = function (el) { return y1 - ((el - mn) / span) * (y1 - y0); };
      var myA = walk.dir > 0 ? walk.along : len - walk.along;
      var eleAt = function (al) {
        for (var i = 1; i < pr.length; i++) if (pr[i].along >= al) { var t = (al - pr[i - 1].along) / ((pr[i].along - pr[i - 1].along) || 1); return pr[i - 1].ele + t * (pr[i].ele - pr[i - 1].ele); }
        return pr[pr.length - 1].ele;
      };
      var pts = pr.map(function (q) { return [X(q.along), Y(q.ele)]; });
      var area = 'M' + pts.map(function (q) { return q[0].toFixed(1) + ' ' + q[1].toFixed(1); }).join('L') + 'L' + x1 + ' ' + y1 + 'L' + x0 + ' ' + y1 + 'Z';
      html += '<path d="' + area + '" fill="' + cCard2 + '"/>';
      var donePts = pr.filter(function (q) { return q.along <= myA; }).map(function (q) { return [X(q.along), Y(q.ele)]; }).concat([[X(myA), Y(eleAt(myA))]]);
      var todoPts = [[X(myA), Y(eleAt(myA))]].concat(pr.filter(function (q) { return q.along > myA; }).map(function (q) { return [X(q.along), Y(q.ele)]; }));
      var pl = function (ps) { return 'M' + ps.map(function (q) { return q[0].toFixed(1) + ' ' + q[1].toFixed(1); }).join('L'); };
      if (donePts.length > 1) html += '<path d="' + pl(donePts) + '" fill="none" stroke="' + cDim + '" stroke-width="2.5" stroke-linejoin="round"/>';
      if (todoPts.length > 1) html += '<path d="' + pl(todoPts) + '" fill="none" stroke="#d3352b" stroke-width="3" stroke-linejoin="round"/>';
      var mxX = X(myA), myY = Y(eleAt(myA));
      html += '<line x1="' + mxX + '" y1="' + y0 + '" x2="' + mxX + '" y2="' + y1 + '" stroke="#1a6fe8" stroke-width="1.5" stroke-dasharray="3 3"/>';
      html += '<circle cx="' + mxX + '" cy="' + myY + '" r="6" fill="#1a6fe8" stroke="' + cBg + '" stroke-width="2.5"/>';
      var tx = 'font-family="Barlow, sans-serif" font-size="12" fill="' + cDim + '"';
      html += '<text x="' + x0 + '" y="' + (y0 - 12) + '" ' + tx + '>' + Math.round(mx) + ' m</text>';
      html += '<text x="' + x0 + '" y="' + (y1 + 18) + '" ' + tx + '>' + Math.round(mn) + ' m</text>';
      var myTxt = 'Sei a ' + Math.round(eleAt(myA)) + ' m';
      html += '<text x="' + x1 + '" y="' + (y1 + 18) + '" text-anchor="end" font-family="Barlow, sans-serif" font-size="12.5" font-weight="600" fill="' + cFg + '">' + myTxt + '</text>';
    }
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.innerHTML = html;
  }
  $('btnFlip').onclick = function () {
    if (!active) return;
    active.dir = -(active.dir || 1); save('active', active);
    renderWalk(); toast('Direzione invertita.');
  };
  function walkToMap() {
    show('home');
    var r = activeRoute();
    if (r) { showRouteOnMap(r, !lastPos); if (lastPos) fitGuideOrMe(); }
    if (lastPos && !guideEnd) setFollow(true);
  }
  $('btnMap').onclick = walkToMap;
  $('miniBtn').onclick = walkToMap;
  $('wEntry').addEventListener('click', function (e) {
    var b = e.target.closest('[data-act]'); if (!b) return;
    if (b.dataset.act === 'gps') fix(null, true);
    if (b.dataset.act === 'guide') walkToMap();
  });
  window.addEventListener('online', function () { if (current === 'walk') renderNet(); });
  window.addEventListener('offline', function () { if (current === 'walk') renderNet(); });

  // ---------------- GPS: continuous by default, or every 30 s / 2 min to save battery ----------------
  var gpsTimer = null, gpsWatch = null, gpsBusy = false, gpsCbs = [], gpsHeading = null;
  function gotPos(p) {
    var first = !gpsOn;
    gpsOn = true; gpsDenied = false; save('gpsOn', true);
    lastPos = [p.coords.latitude, p.coords.longitude]; lastPos.acc = p.coords.accuracy;
    if (p.coords.heading != null && !isNaN(p.coords.heading) && (p.coords.speed || 0) > 0.7) gpsHeading = p.coords.heading;
    save('pos', [lastPos[0], lastPos[1]]);
    renderGps();
    if (first) { toast('GPS attivo.'); startGps(); }
    if (current === 'walk') renderWalk();
    updateMapMe();
    if (follow && map) map.easeTo({ center: [lastPos[1], lastPos[0]], padding: pad(), duration: 600 });
    syncWake();
  }
  function gpsErr(err, force) {
    if (err.code === 1) {
      gpsOn = false; gpsDenied = true; save('gpsOn', false); stopGps();
      renderGps('Il telefono ha bloccato la posizione per questo sito e non la chiede più da solo. Per sbloccarla: apri la pagina in Safari, tocca l\'icona a sinistra dell\'indirizzo › Impostazioni sito web › Posizione › Consenti. Se usi l\'icona sulla Home, toglila e riaggiungila da Safari.');
      if (current !== 'home') toast('Posizione bloccata dal telefono: vedi il pannello della mappa.', 4000);
    } else {
      if (force && !gpsOn) { gpsOn = true; save('gpsOn', true); startGps(); }
      renderGps(null, 'Attiva · cerco il segnale, meglio all\'aperto');
    }
    if (current === 'walk') renderWalk();
  }
  // force = asked by a tap: turns the GPS on and lets the phone show its permission prompt.
  function fix(cb, force) {
    if (!('geolocation' in navigator)) { gpsDenied = true; renderGps('Questo browser non dà accesso alla posizione.'); if (cb) cb(null); return; }
    if (!gpsOn && !force) { if (cb) cb(null); return; }
    if (cb) gpsCbs.push(cb);
    if (gpsBusy) return;
    gpsBusy = true;
    if (force && !gpsOn) renderGps(null, 'Chiedo il permesso al telefono…');
    function done(p) { gpsBusy = false; var l = gpsCbs; gpsCbs = []; l.forEach(function (f) { f(p); }); }
    navigator.geolocation.getCurrentPosition(function (p) { gotPos(p); done(lastPos); },
      function (err) { gpsErr(err, force); done(null); },
      { enableHighAccuracy: true, timeout: 25000, maximumAge: force ? 0 : 5000 });
  }
  function renderGps(help, state) {
    var sw = $('gpsSwitch');
    sw.setAttribute('aria-checked', gpsOn ? 'true' : 'false');
    sw.classList.toggle('on', gpsOn);
    $('gpsState').textContent = state || (gpsOn ? (lastPos && lastPos.acc ? 'Attiva · precisione ±' + Math.round(lastPos.acc) + ' m' : 'Attiva') : 'Spenta · l\'app non vede dove sei');
    $('gpsFreq').hidden = !gpsOn;
    var hb = $('gpsHelp');
    if (help) { hb.textContent = help; hb.hidden = false; } else if (gpsOn || help === '') hb.hidden = true;
    document.querySelectorAll('#gpsSeg button').forEach(function (b) { b.classList.toggle('on', +b.dataset.gps === gpsEvery); });
    var aw = $('awakeSwitch'); aw.classList.toggle('on', keepAwake); aw.setAttribute('aria-checked', keepAwake ? 'true' : 'false');
    if (current === 'home') refitLow();
  }
  $('gpsSwitch').onclick = function () {
    if (gpsOn) {
      gpsOn = false; save('gpsOn', false); stopGps(); setFollow(false);
      lastPos = null; save('pos', null);
      updateMapMe(); syncWake();
      renderGps('');
    } else { enableCompass(); fix(null, true); }
  };
  $('gpsSeg').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b) return;
    gpsEvery = +b.dataset.gps; save('gpsMode', gpsEvery); renderGps(); startGps();
  });
  $('awakeSwitch').onclick = function () { keepAwake = !keepAwake; save('awake', keepAwake); renderGps(); syncWake(); };
  function startGps() {
    stopGps(); if (!gpsOn || !('geolocation' in navigator)) return;
    if (gpsEvery === 0) {
      gpsWatch = navigator.geolocation.watchPosition(gotPos, function (err) { if (err.code === 1) gpsErr(err, false); },
        { enableHighAccuracy: true, maximumAge: 2000, timeout: 30000 });
    } else gpsTimer = setInterval(function () { if (!document.hidden) fix(); }, gpsEvery * 1000);
  }
  function stopGps() {
    if (gpsTimer) clearInterval(gpsTimer); gpsTimer = null;
    if (gpsWatch != null) navigator.geolocation.clearWatch(gpsWatch); gpsWatch = null;
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && gpsOn) { startGps(); fix(); }
    syncWake();
  });

  // ---------------- compass: which way you are facing ----------------
  var heading = null, compassOn = false, rotT = 0;
  function enableCompass() {
    if (compassOn || !window.DeviceOrientationEvent) return;
    var go = function () {
      compassOn = true;
      window.addEventListener('deviceorientationabsolute', onOrient, true);
      window.addEventListener('deviceorientation', onOrient, true);
    };
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      DeviceOrientationEvent.requestPermission().then(function (s) { if (s === 'granted') go(); }).catch(function () {});
    } else go();
  }
  function onOrient(e) {
    var h = null;
    if (typeof e.webkitCompassHeading === 'number' && !isNaN(e.webkitCompassHeading)) h = e.webkitCompassHeading;
    else if (e.absolute && typeof e.alpha === 'number') h = 360 - e.alpha;
    if (h == null) return;
    var so = (screen.orientation && typeof screen.orientation.angle === 'number') ? screen.orientation.angle : (window.orientation || 0);
    heading = (h + so + 360) % 360;
    var now = Date.now(); if (now - rotT < 100) return; rotT = now;
    paintHeading();
  }
  function paintHeading() {
    if (!meMarker) return;
    var h = heading != null ? heading : gpsHeading;
    meMarker.getElement().classList.toggle('dir', h != null);
    if (h != null) meMarker.setRotation(h);
  }

  // ---------------- keep the screen on while walking (GPS stops when the screen locks) ----------------
  var wakeLock = null, follow = false;
  function wantAwake() { return keepAwake && gpsOn && !document.hidden && (current === 'walk' || follow); }
  function syncWake() {
    if (wantAwake()) {
      if (!wakeLock && navigator.wakeLock) navigator.wakeLock.request('screen').then(function (w) { wakeLock = w; w.addEventListener('release', function () { wakeLock = null; }); }).catch(function () {});
    } else if (wakeLock) { wakeLock.release().catch(function () {}); wakeLock = null; }
  }
  function setFollow(on) {
    follow = !!on;
    $('mapLocate').classList.toggle('on', follow);
    $('mapLocate').setAttribute('aria-pressed', follow ? 'true' : 'false');
    syncWake();
  }

  // ---------------- junction ----------------
  function openJunction(x) {
    var r = walk.r, e = ends(r), p = x.p;
    $('jHead').textContent = 'Palina' + (p.ele ? ' · ' + p.ele + ' m' : '') + (p.name ? ' · ' + p.name : '');
    $('jTitle').textContent = 'Resta sul ' + (r.ref || 'sentiero');
    var rem = Math.abs(walk.endAlong - p.along);
    var cl = G.climb(walk.prof, p.along, walk.endAlong);
    var mins = G.walkMinutes(rem / 1000, cl ? cl.up : 0, cl ? cl.down : 0);
    $('jMine').innerHTML = flagHTML(r.ref) + '<div class="t"><b>' + esc(walk.dir > 0 ? e.to : e.from) + '</b><span>' + esc(kmTxt(rem)) + ' · ' + esc(minTxt(mins)) + '</span></div>' +
      '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    $('jNote').textContent = cl ? 'Da qui all\'arrivo: ' + kmTxt(rem) + (cl.up ? ', ' + cl.up + ' m di salita' : '') + (cl.down ? (cl.up ? ' e ' : ', ') + cl.down + ' m di discesa' : '') + '.' : '';
    var others = $('jOthers'); others.innerHTML = '<div class="dim small">Cerco gli altri sentieri che passano qui…</div>';
    show('junction');
    var c = proj(p.ll), rr = 35;
    getJSON(API + '/list/by_area?limit=20&bbox=' + [c[0] - rr, c[1] - rr, c[0] + rr, c[1] + rr].map(function (v) { return v.toFixed(1); }).join(','))
      .then(function (res) {
        var list = (res.results || []).filter(function (it) { return it.id !== r.id && (!r.ref || it.ref !== r.ref) && it.group !== 'IWN' && it.group !== 'NWN'; });
        others.innerHTML = list.length ? '' : '<div class="dim small">Nessun altro sentiero segnato qui.</div>';
        list.slice(0, 5).forEach(function (it) {
          var d = document.createElement('div'); d.className = 'sign';
          d.innerHTML = flagHTML(it.ref) + '<div class="t"><b>' + esc(it.name || 'Sentiero') + '</b><span>altro sentiero</span></div>';
          others.appendChild(d);
        });
      }).catch(function () { others.innerHTML = '<div class="dim small">Senza rete non vedo gli altri sentieri di questo incrocio.</div>'; });
  }

  // ---------------- SOS (press and hold) ----------------
  var sosBtn = $('btnSos'), sosT = null;
  function sosStart(e) {
    if (e) e.preventDefault();
    sosBtn.classList.add('holding'); $('sosHint').hidden = true;
    if (navigator.vibrate) navigator.vibrate(30);
    sosT = setTimeout(function () { sosBtn.classList.remove('holding'); sosT = null; if (navigator.vibrate) navigator.vibrate([80, 60, 80]); openSos(); }, 2000);
  }
  function sosCancel() {
    if (sosT) { clearTimeout(sosT); sosT = null; $('sosHint').hidden = false; setTimeout(function () { $('sosHint').hidden = true; }, 2500); }
    sosBtn.classList.remove('holding');
  }
  sosBtn.addEventListener('pointerdown', sosStart);
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(function (ev) { sosBtn.addEventListener(ev, sosCancel); });
  sosBtn.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  sosBtn.addEventListener('keydown', function (e) { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat && !sosT) sosStart(e); });
  sosBtn.addEventListener('keyup', function (e) { if (e.key === 'Enter' || e.key === ' ') sosCancel(); });
  function fmtCoord(v, pos, neg) { return Math.abs(v).toFixed(5).replace('.', ',') + '° ' + (v >= 0 ? pos : neg); }
  function openSos() {
    show('sos');
    var box = $('sosCoords'), place = $('sosPlace');
    function paint(p) {
      if (!p) { box.textContent = 'Posizione non disponibile'; return; }
      box.innerHTML = esc(fmtCoord(p[0], 'N', 'S')) + '<br>' + esc(fmtCoord(p[1], 'E', 'O'));
      var r = activeRoute(), bits = [];
      if (p.acc) bits.push('precisione ±' + Math.round(p.acc) + ' m');
      if (r) bits.push('sentiero ' + (r.ref || '') + ' ' + r.name);
      place.textContent = bits.join(' · ');
    }
    paint(lastPos);
    $('sosHut').hidden = true;
    fix(function (p) { paint(p); nearestHut(p || lastPos); }, true);
  }
  var HUT_ICON = '<svg viewBox="0 0 24 24" width="26" height="26" class="ic" aria-hidden="true"><path d="M3 11l9-7 9 7M5 10v10h14V10"/></svg>';
  function paintHut(h, me) {
    var d = G.dist(me, h.ll), box = $('sosHut');
    var how = h.alongD != null ? kmTxt(h.alongD) + ' lungo il sentiero' : kmTxt(d) + ' in linea d\'aria verso ' + bearingTxt(me, h.ll);
    box.innerHTML = HUT_ICON + '<div class="t"><span>' + (h.type === 'shelter' ? 'Riparo più vicino' : 'Rifugio più vicino') + '</span><b>' + esc(h.name || (h.type === 'shelter' ? 'Riparo' : 'Rifugio')) + '</b><span>' + esc(how) + '</span></div>';
    box.hidden = false;
  }
  // nearest hut: from the trail you are walking (works offline), else from OpenStreetMap
  function nearestHut(me) {
    if (!me) return;
    var w = activeRoute() ? computeWalk(me) : null, best = null;
    if (w && w.off != null && w.off < 500) {
      w.ahead.concat((w.r.pois || []).map(function (p) { return { p: p, d: (p.along - w.along) * w.dir }; }).filter(function (x) { return x.d < 0; }))
        .forEach(function (x) {
          if (x.p.type !== 'hut' && x.p.type !== 'shelter') return;
          var ad = Math.abs(x.d);
          if (!best || ad < best.alongD) best = { name: x.p.name, type: x.p.type, ll: x.p.ll, alongD: ad };
        });
    }
    if (best) { paintHut(best, me); return; }
    var b = bboxOf([me], 10000).map(function (v) { return v.toFixed(4); }).join(',');
    getJSON(OVERPASS + '?data=' + encodeURIComponent('[out:json][timeout:15];nwr["tourism"~"^(alpine_hut|wilderness_hut)$"](' + b + ');nwr["amenity"="shelter"](' + b + ');out center tags;'))
      .then(function (res) {
        var hut = null;
        (res.elements || []).forEach(function (el) {
          var ll = el.lat != null ? [el.lat, el.lon] : el.center ? [el.center.lat, el.center.lon] : null; if (!ll) return;
          var t = el.tags || {}, type = t.amenity === 'shelter' ? 'shelter' : 'hut', d = G.dist(me, ll) * (type === 'shelter' ? 1.3 : 1);
          if (!hut || d < hut.score) hut = { name: t.name || '', type: type, ll: ll, score: d };
        });
        if (hut && current === 'sos') paintHut(hut, me);
      }).catch(function () {});
  }
  function sosText() {
    var p = lastPos; if (!p) return '';
    var r = activeRoute();
    return 'SOS – sono qui: ' + p[0].toFixed(5) + ', ' + p[1].toFixed(5) + (r ? ' (sentiero ' + (r.ref || '') + ' ' + r.name + ')' : '') +
      ' https://www.openstreetmap.org/?mlat=' + p[0].toFixed(5) + '&mlon=' + p[1].toFixed(5) + '#map=16/' + p[0].toFixed(5) + '/' + p[1].toFixed(5);
  }
  $('sosShare').onclick = function () {
    var t = sosText(); if (!t) { toast('Aspetto la posizione…'); return; }
    if (navigator.share) navigator.share({ text: t }).catch(function () {}); else copy(t);
  };
  $('sosCopy').onclick = function () { var t = sosText(); if (t) copy(t); };
  function copy(t) {
    if (navigator.clipboard) navigator.clipboard.writeText(t).then(function () { toast('Copiato.'); }, function () { toast(t, 8000); });
    else toast(t, 8000);
  }

  // ---------------- home pane ----------------
  function renderHome() {
    var r = activeRoute();
    $('resume').hidden = !r;
    $('rowStop').hidden = !r;
    if (r) {
      var en = ends(r);
      $('resFlag').innerHTML = flagOf(r);
      $('resName').textContent = r.roundtrip ? 'Anello da ' + en.from : 'Verso ' + (active.dir > 0 ? en.to : en.from);
    }
    renderGps();
    refitLow();
  }
  $('homeNear').onclick = function () { openNear(); };
  $('homeMine').onclick = function () { openMine(); };
  $('resume').onclick = function () { enableCompass(); show('walk'); };
  $('rowStop').onclick = function () {
    if (this.dataset.sure !== '1') { this.dataset.sure = '1'; this.textContent = 'Sicuro? Tocca di nuovo per terminare'; return; }
    this.dataset.sure = ''; this.textContent = 'Termina il cammino';
    active = null; save('active', null); showRouteOnMap(null); renderHome(); toast('Cammino terminato.');
  };

  // ---------------- search (top bar) ----------------
  var searchSeq = 0;
  function closeSearch() { $('searchRes').hidden = true; }
  $('q').addEventListener('input', function () { if (!this.value) closeSearch(); });
  $('searchForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var q = $('q').value.trim(); if (!q) return;
    $('q').blur(); closeLayers();
    var seq = ++searchSeq, box = $('searchRes');
    box.hidden = false; box.innerHTML = '<div class="dim small">Cerco…</div>';
    var c = mapCenter(), ql = q.toLowerCase();
    var near = getJSON(API + '/list/by_area?limit=100&bbox=' + bboxAround(c, 15000)).then(function (r) {
      return (r.results || []).filter(function (it) { return (it.ref && it.ref.toLowerCase() === ql) || (it.name && it.name.toLowerCase().indexOf(ql) >= 0); });
    }).catch(function () { return []; });
    var far = getJSON(API + '/list/search?limit=10&query=' + encodeURIComponent(q)).then(function (r) { return r.results || []; }).catch(function () { return []; });
    var places = /^\d+$/.test(q) ? Promise.resolve([]) : getJSON('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=it&countrycodes=it&q=' + encodeURIComponent(q)).catch(function () { return []; });
    Promise.all([near, far, places]).then(function (all) {
      if (seq !== searchSeq) return;
      var seen = {}; box.innerHTML = '';
      function head(t) { var h = document.createElement('div'); h.className = 'reshead'; h.textContent = t; box.appendChild(h); }
      var nearL = all[0].filter(function (it) { return !seen[it.id] && (seen[it.id] = 1); });
      var farL = all[1].filter(function (it) { return !seen[it.id] && (seen[it.id] = 1); });
      if (nearL.length) { head('Sentieri in zona'); nearL.slice(0, 8).forEach(function (it) { box.appendChild(routeRow(it)); }); }
      if (all[2].length) {
        head('Luoghi');
        all[2].forEach(function (pl) {
          var b = document.createElement('button'); b.className = 'rcard';
          var parts = (pl.display_name || '').split(', ');
          b.innerHTML = '<div class="name">' + esc(pl.name || parts[0]) + '</div><div class="sub">' + esc(parts.slice(1, 4).join(', ')) + '</div>';
          b.onclick = function () { closeSearch(); openZone([+pl.lat, +pl.lon], pl.name || parts[0]); };
          box.appendChild(b);
        });
      }
      if (farL.length) { head('Altrove'); farL.slice(0, 6).forEach(function (it) { box.appendChild(routeRow(it)); }); }
      if (!box.childElementCount) box.innerHTML = '<div class="empty">' + (navigator.onLine ? 'Nessun risultato per «' + esc(q) + '».' : 'Senza rete la ricerca non funziona. I sentieri già salvati sono in «I miei sentieri».') + '</div>';
    });
  });
  function routeRow(it) {
    var b = document.createElement('div'); b.className = 'rcard'; b.setAttribute('role', 'button'); b.tabIndex = 0;
    b.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') b.onclick(); });
    b.innerHTML = '<div class="top">' + flagHTML(it.ref) + '<div class="grow"><div class="name">' + esc(it.name || 'Sentiero') + '</div></div></div>';
    b.onclick = function () { closeSearch(); openRoute(it.id); };
    return b;
  }

  // ---------------- trails nearby: sorted by distance, with climb and time ----------------
  function openNear(center, label) {
    var c = center, lbl;
    if (!c) {
      if (lastPos && gpsOn && (!mapReady || map.getBounds().contains([lastPos[1], lastPos[0]]))) { c = lastPos; lbl = 'Intorno a te'; }
      else { c = mapCenter(); lbl = 'Nella zona che stai guardando'; }
    }
    $('nearWhere').textContent = label ? 'Intorno a ' + label : lbl;
    var list = $('nearList');
    list.innerHTML = '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>';
    if (current !== 'near') show('near');
    var zc = document.createElement('button'); zc.className = 'rcard zonecard';
    zc.innerHTML = '<div class="top"><svg viewBox="0 0 24 24" width="22" height="22" class="ic yellow" aria-hidden="true"><path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/></svg><div class="grow"><div class="name">Scopri la zona</div><div class="sub">Paesaggio, luoghi, piante e animali</div></div></div>';
    zc.onclick = function () { openZone(c, label); };
    var meHere = c === lastPos;
    getJSON(API + '/list/by_area?limit=40&bbox=' + bboxAround(c, 5000)).then(function (res) {
      var items = (res.results || []).filter(function (it) { return it.group === 'LWN' || it.group === 'RWN'; });
      if (!items.length) items = res.results || [];
      items = items.slice(0, 15);
      if (!items.length) { list.innerHTML = '<div class="empty">Nessun sentiero segnato entro 5 km. Sposta la mappa e riprova.</div>'; list.insertBefore(zc, list.firstChild); return; }
      return Promise.all(items.map(function (it) {
        return queue(function () { return getJSON(API + '/details/relation/' + it.id).then(function (d) { return { it: it, d: d }; }); })
          .then(function (x) { return x || { it: it, d: null }; });
      })).then(function (rows) {
        if (current !== 'near') return;
        rows.forEach(function (x) {
          var lines = x.d ? G.collectLines(x.d.route) : [];
          x.line = G.chain(lines);
          x.dist = Infinity;
          if (x.line.length > 1) x.dist = G.snap(x.line, G.cumulative(x.line), c).off;
          x.len = x.d ? ((x.d.route && x.d.route.length) || x.d.official_length || (x.line.length > 1 ? G.cumulative(x.line).pop() : 0)) : 0;
        });
        rows.sort(function (a, b) { return a.dist - b.dist; });
        list.innerHTML = '';
        list.appendChild(zc);
        rows.forEach(function (x) {
          var it = x.it, d = x.d || {}, t = d.tags || {};
          var b = document.createElement('button'); b.className = 'rcard';
          var e = ends({ name: d.name || it.name, from: t.from, to: t.to });
          var distTxt = x.dist === Infinity ? '' : x.dist < 80 ? (meHere ? 'Ci sei sopra' : 'Passa qui') : 'a ' + kmTxt(x.dist) + (meHere ? ' da te' : '');
          b.innerHTML = '<div class="top">' + flagHTML(it.ref) + '<div class="grow"><div class="name">' + esc(d.name || it.name || 'Sentiero') + '</div>' +
            '<div class="sub">' + esc([distTxt, (t.from || t.to) && !sameName(d.name || it.name, e) ? e.from + ' → ' + e.to : ''].filter(Boolean).join(' · ')) + '</div></div>' + diffHTML(t.cai_scale) + '</div>' +
            '<div class="facts">' + (x.len ? '<span>' + esc(kmTxt(x.len)) + '</span>' : '') + '<span data-up></span><span data-time>' + (x.len ? esc('≈ ' + minTxt(G.walkMinutes(x.len / 1000, 0, 0))) : '') + '</span></div>';
          b.onclick = function () { openRoute(it.id); };
          list.appendChild(b);
          if (x.line.length > 1) {
            queue(function () { return getJSON(API + '/details/relation/' + it.id + '/way-elevation'); }).then(function (ev) {
              if (!ev) return;
              var cum = G.cumulative(x.line), prof = G.profile(x.line, cum, G.parseElevation(ev));
              var cl = G.climb(prof, 0, cum[cum.length - 1]); if (!cl) return;
              b.querySelector('[data-up]').textContent = cl.up >= cl.down || !cl.down ? '+' + cl.up + ' m' : '−' + cl.down + ' m';
              b.querySelector('[data-time]').textContent = minTxt(G.walkMinutes(x.len / 1000, cl.up, cl.down));
            });
          }
        });
      });
    }).catch(function () {
      var saved = Object.keys(routes);
      list.innerHTML = '<div class="empty">' + (navigator.onLine ? 'Non riesco a caricare i sentieri ora. Riprova tra poco.' : 'Senza rete non posso cercare sentieri nuovi.') + (saved.length ? ' Quelli che hai già aperto sono in «I miei sentieri».' : '') + '</div>';
    });
  }
  function sameName(name, e) {
    var n = String(name || '').toLowerCase();
    return n.indexOf(String(e.from).toLowerCase()) >= 0 && n.indexOf(String(e.to).toLowerCase()) >= 0;
  }

  // ---------------- trail card ----------------
  var routeDir = {}, shownRoute = null, cardRoute = null;
  function openRoute(id) {
    var body = $('routeBody');
    show('route');
    if (routes[id]) paintRoute(routes[id]);
    else body.innerHTML = '<div class="skeleton"></div><div class="dim small">Carico il sentiero, la salita e i punti utili…</div>';
    if (String(id).charAt(0) === 'g') { if (!routes[id]) body.innerHTML = '<div class="empty">Questo percorso non c\'è più.</div>'; return; }
    if (!routes[id] || navigator.onLine) {
      fetchRoute(id).then(function (r) { if (current === 'route') paintRoute(r); })
        .catch(function () { if (!routes[id]) body.innerHTML = '<div class="empty">Non riesco a caricare questo sentiero' + (navigator.onLine ? '. Riprova tra poco.' : ': sei senza rete.') + '</div>'; });
    }
  }
  function profileHTML(r, dir) {
    if (!r.prof || r.prof.length < 2) return '';
    var W = 320, H = 64, len = r.len || r.prof[r.prof.length - 1][0];
    var prof = dir < 0 ? r.prof.map(function (p) { return [len - p[0], p[1]]; }).reverse() : r.prof;
    var min = Infinity, max = -Infinity;
    prof.forEach(function (p) { min = Math.min(min, p[1]); max = Math.max(max, p[1]); });
    var span = Math.max(50, max - min);
    var d = prof.map(function (p, i) { return (i ? 'L' : 'M') + ((p[0] / len) * W).toFixed(1) + ' ' + (H - 4 - ((p[1] - min) / span) * (H - 12)).toFixed(1); }).join('');
    return '<div class="prof"><svg class="profile" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-label="Profilo altimetrico da ' + min + ' a ' + max + ' m">' +
      '<path d="' + d + 'L' + W + ' ' + H + 'L0 ' + H + 'Z" fill="var(--card2)"/><path d="' + d + '" fill="none" stroke="var(--dim)" stroke-width="1.8" vector-effect="non-scaling-stroke"/></svg>' +
      '<span class="pmax">' + max + ' m</span><span class="pmin">' + min + ' m</span></div>' +
      '<div class="axis"><span>0</span><span>' + esc(kmTxt(len / 2)) + '</span><span>' + esc(kmTxt(len)) + '</span></div>';
  }
  var STAR = '<svg class="star" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>';
  function paintRoute(r) {
    cardRoute = r;
    var dir = routeDir[r.id] || 1;
    var e = ends(r), prof = (r.prof || []).map(function (p) { return { along: p[0], ele: p[1] }; });
    var len = r.len || 0;
    var startA = dir > 0 ? 0 : len, endA = dir > 0 ? len : 0;
    var c = G.climb(prof, startA, endA);
    var mins = G.walkMinutes(len / 1000, c ? c.up : 0, c ? c.down : 0);
    var A = dir > 0 ? e.from : e.to, B = dir > 0 ? e.to : e.from;
    var water = (r.pois || []).filter(function (p) { return p.type === 'water'; }).length;
    var huts = (r.pois || []).filter(function (p) { return p.type === 'hut' || p.type === 'shelter'; }).length;
    var isOff = isSaved(r.id), inDraft = draft.indexOf(String(r.id)) >= 0;

    var where = '';
    if (lastPos && gpsOn && r.line.length) {
      var cum = r._cum || (r._cum = G.cumulative(r.line));
      var s = G.snap(r.line, cum, lastPos), fromA = Math.abs(s.along - startA);
      if (s.off > 3000) where = 'Sei a ' + kmTxt(s.off) + ' da questo sentiero.';
      else if (s.off > 60) where = 'Il sentiero è a ' + kmTxt(s.off) + ' da te, verso ' + bearingTxt(lastPos, G.pointAt(r.line, cum, s.along)) + '.';
      else where = fromA < 100 ? 'Sei all\'inizio, a ' + A + '.' : 'Sei già sul sentiero, a ' + kmTxt(fromA) + ' da ' + A + '.';
    }
    var sub = r.isGiro ? (r.partsTxt || []).join(' → ') : sameName(r.name, e) ? '' : e.from + ' → ' + e.to;
    var html =
      '<div class="rcard" style="cursor:default">' +
        '<div class="top">' + flagOf(r) + '<div class="grow"><div class="name">' + esc(r.name) + '</div>' + (sub ? '<div class="sub">' + esc(sub) + '</div>' : '') + '</div>' + diffHTML(r.diff) + '</div>' +
        profileHTML(r, dir) +
        '<div class="facts"><span>' + esc(kmTxt(len)) + '</span>' + (c && c.up ? '<span>+' + c.up + ' m</span>' : '') + (c && c.down ? '<span>−' + c.down + ' m</span>' : '') + '<span>' + esc(minTxt(mins)) + '</span></div>' +
        ((water || huts) ? '<div class="sub">' + [water ? water + (water > 1 ? ' fonti' : ' fonte') : '', huts ? huts + (huts > 1 ? ' rifugi o ripari' : ' rifugio o riparo') : ''].filter(Boolean).join(' · ') + ' lungo il percorso</div>' : '') +
        (r.desc ? '<div class="sub">' + esc(r.desc) + '</div>' : '') +
      '</div>' +
      '<div class="dirbox">' +
        '<div class="ends"><div><span class="dim small">Parti da</span><b>' + esc(A) + '</b></div>' +
        '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" fill="none" stroke="var(--accent-fg)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
        '<div><span class="dim small">Arrivi a</span><b>' + esc(B) + '</b></div></div>' +
        (r.roundtrip ? '' : '<button class="swap" id="goSwap">Al contrario, da ' + esc(B) + '</button>') +
        (where ? '<div class="wherel">' + esc(where) + '</div>' : '') +
      '</div>' +
      '<button class="btn primary big" id="goStart">Parti</button>' +
      '<div class="tools">' +
        '<button class="tool' + (isFav(r.id) ? ' on' : '') + '" id="goFav" aria-pressed="' + isFav(r.id) + '">' + STAR + '<span>' + (isFav(r.id) ? 'Preferito' : 'Preferiti') + '</span></button>' +
        (r.isGiro ? '<span></span>' : '<button class="tool' + (inDraft ? ' on' : '') + '" id="goGiro"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M4 7h10a4 4 0 0 1 0 8H8M8 15l3-3M8 15l3 3"/></svg><span>' + (inDraft ? 'Nel percorso' : 'Unisci') + '</span></button>') +
        '<button class="tool' + (isOff ? ' on' : '') + '" id="goOff"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg><span>' + (isOff ? 'Offline ✓' : 'Scarica') + '</span></button>' +
      '</div>' +
      '<div class="dim small">Dati © OpenStreetMap, sentieri via Waymarked Trails. Tempi stimati.</div>';
    $('routeBody').innerHTML = html;
    if ($('goSwap')) $('goSwap').onclick = function () { routeDir[r.id] = -dir; paintRoute(r); };
    $('goStart').onclick = function () { startRoute(r, dir); };
    $('goFav').onclick = function () {
      var on = toggleFav(r.id); this.classList.toggle('on', on); this.setAttribute('aria-pressed', on);
      this.querySelector('span').textContent = on ? 'Preferito' : 'Preferiti';
      toast(on ? 'Aggiunto ai preferiti.' : 'Tolto dai preferiti.');
    };
    if ($('goGiro')) $('goGiro').onclick = function () {
      if (draft.indexOf(String(r.id)) < 0) { draft.push(String(r.id)); save('draft', draft); }
      openGiro();
    };
    $('goOff').onclick = function () { saveOffline(r, $('goOff')); };
    if (shownRoute !== r) showRouteOnMap(r, true);
  }
  function startRoute(r, dir) {
    enableCompass();
    active = { id: r.id, dir: dir }; save('active', active);
    r.used = Date.now(); saveRoutes();
    backStack = [];
    show('walk');
    if (!gpsOn) fix(null, true);
    if (!isSaved(r.id) && navigator.onLine) saveOffline(r, null);
    else if (!isSaved(r.id)) renderNet();
  }

  // ---------------- combined walks ----------------
  function buildGiro(ids) {
    var parts = ids.map(function (id) { return routes[id]; }).filter(function (r) { return r && r.line && r.line.length > 1; });
    if (!parts.length) return null;
    var flips = parts.map(function () { return false; });
    if (parts.length > 1) {
      var f = parts[0].line, n = parts[1].line;
      var endD = Math.min(G.dist(f[f.length - 1], n[0]), G.dist(f[f.length - 1], n[n.length - 1]));
      var startD = Math.min(G.dist(f[0], n[0]), G.dist(f[0], n[n.length - 1]));
      flips[0] = startD < endD;
    }
    var line = [], prof = [], pois = [], offset = 0, names = [], partsTxt = [], gaps = 0, worst = 0;
    var DORDER = { T: 1, E: 2, EE: 3, EEA: 4 };
    parts.forEach(function (r, i) {
      var l = r.line.slice(), len = r.len || G.cumulative(l).pop();
      if (i > 0) { var end = line[line.length - 1]; flips[i] = G.dist(end, l[l.length - 1]) < G.dist(end, l[0]); }
      if (flips[i]) l.reverse();
      if (line.length) { var gap = G.dist(line[line.length - 1], l[0]); if (gap > 150) gaps++; offset += gap; }
      (r.prof || []).forEach(function (p) { prof.push([Math.round(offset + (flips[i] ? len - p[0] : p[0])), p[1]]); });
      (r.pois || []).forEach(function (p) { var q = Object.assign({}, p); q.along = Math.round(offset + (flips[i] ? len - p.along : p.along)); pois.push(q); });
      line = line.concat(l);
      offset += len;
      var e = ends(r), from = flips[i] ? e.to : e.from, to = flips[i] ? e.from : e.to;
      if (!names.length) names.push(from);
      names.push(to);
      partsTxt.push((r.ref || '·') + ' fino a ' + to);
      if (DORDER[r.diff] > worst) worst = DORDER[r.diff];
    });
    prof.sort(function (x, y) { return x[0] - y[0]; });
    pois.sort(function (x, y) { return x.along - y.along; });
    var loop = G.dist(line[0], line[line.length - 1]) < 300;
    return {
      id: 'g' + parts.map(function (r) { return r.id; }).join('-'), isGiro: true, parts: parts.map(function (r) { return String(r.id); }),
      ref: '', name: 'Giro ' + parts.map(function (r) { return r.ref || '·'; }).join(' + '),
      from: names[0], to: loop ? names[0] : names[names.length - 1], roundtrip: loop,
      diff: ['', 'T', 'E', 'EE', 'EEA'][worst] || null, line: line, prof: prof, pois: pois, len: G.cumulative(line).pop(),
      partsTxt: partsTxt, gaps: gaps, used: Date.now()
    };
  }
  function openGiro() {
    var list = $('giroList'); list.innerHTML = '';
    var missing = draft.filter(function (id) { return !routes[id]; });
    draft.forEach(function (id, i) {
      var r = routes[id], row = document.createElement('div'); row.className = 'grow-row';
      row.innerHTML = (r ? flagOf(r) : flagHTML('?')) + '<div class="grow"><b>' + esc(r ? r.name : 'Sentiero ' + id) + '</b><span class="dim small">' + (r ? esc(kmTxt(r.len || 0)) : 'da scaricare') + '</span></div>' +
        '<button class="iconbtn" data-up aria-label="Sposta su"' + (i === 0 ? ' disabled' : '') + '><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 15l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
        '<button class="iconbtn" data-rm aria-label="Togli"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></button>';
      row.querySelector('[data-up]').onclick = function () { if (i > 0) { draft.splice(i - 1, 0, draft.splice(i, 1)[0]); save('draft', draft); openGiro(); } };
      row.querySelector('[data-rm]').onclick = function () { draft.splice(i, 1); save('draft', draft); openGiro(); };
      list.appendChild(row);
    });
    var sum = $('giroSum'), go = $('giroGo');
    if (draft.length < 2) {
      sum.innerHTML = '<div class="empty">' + (draft.length ? 'Aggiungi almeno un altro sentiero. ' : '') + 'Apri un sentiero e tocca «Unisci». Mettili nell\'ordine in cui li percorri.</div>';
      go.disabled = true;
    } else {
      var g = buildGiro(draft);
      if (!g) { sum.innerHTML = ''; go.disabled = true; }
      else {
        var c = G.climb((g.prof || []).map(function (p) { return { along: p[0], ele: p[1] }; }), 0, g.len);
        sum.innerHTML = '<div class="facts"><span>' + esc(kmTxt(g.len)) + '</span>' + (c && c.up ? '<span>+' + c.up + ' m</span>' : '') + '<span>' + esc(minTxt(G.walkMinutes(g.len / 1000, c ? c.up : 0, c ? c.down : 0))) + '</span>' + (g.roundtrip ? '<span>ad anello</span>' : '') + '</div>' +
          '<div class="dim small">' + esc(g.from) + ' → ' + esc(g.partsTxt.join(' → ')) + '</div>' +
          (g.gaps ? '<div class="warn">' + g.gaps + (g.gaps > 1 ? ' punti in cui i sentieri non si toccano' : ' punto in cui i sentieri non si toccano') + ': controlla l\'ordine o aggiungi il sentiero che li collega.</div>' : '');
        go.disabled = !!missing.length;
        go.onclick = function () { routes[g.id] = g; saveRoutes(); openRoute(g.id); };
      }
    }
    $('giroClear').onclick = function () {
      if (this.dataset.sure !== '1') { this.dataset.sure = '1'; this.textContent = 'Sicuro? Tocca di nuovo'; return; }
      draft = []; save('draft', draft); this.dataset.sure = ''; this.textContent = 'Svuota'; openGiro();
    };
    if (current !== 'giro') show('giro');
    missing.forEach(function (id) { fetchRoute(id).then(function () { if (current === 'giro') openGiro(); }).catch(function () {}); });
  }

  // ---------------- my trails ----------------
  var mineTab = null;
  function openMine(tab) {
    mineTab = tab || mineTab || (favs.length ? 'fav' : 'rec');
    document.querySelectorAll('#mineSeg button').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === mineTab); });
    var ids = mineTab === 'fav' ? favs.slice() : Object.keys(mineTab === 'off' ? offline : routes);
    if (mineTab !== 'fav') ids = ids.filter(function (id) { return routes[id]; }).sort(function (x, y) { return (routes[y].used || 0) - (routes[x].used || 0); });
    var list = $('mineList'); list.innerHTML = '';
    if (!ids.length) list.innerHTML = '<div class="empty">' + ({
      fav: 'Nessun preferito. Apri un sentiero e tocca la stella.',
      rec: 'Ancora nessun sentiero. Aprine uno dalla mappa o da «Sentieri qui intorno».',
      off: 'Nessuna zona salvata. Quando parti su un sentiero con la rete, la sua zona si salva da sola.'
    })[mineTab] + '</div>';
    ids.forEach(function (id) {
      id = String(id);
      var r = routes[id], row = document.createElement('div'); row.className = 'rcard'; row.setAttribute('role', 'button'); row.tabIndex = 0;
      row.innerHTML = '<div class="top">' + (r ? flagOf(r) : flagHTML('·')) + '<div class="grow"><div class="name">' + esc(r ? r.name : 'Sentiero') + '</div>' +
        '<div class="sub">' + (r ? esc(kmTxt(r.len || 0)) : '') + (isSaved(id) ? ' · offline' : offline[id] ? ' · offline da aggiornare' : '') + '</div></div>' +
        '<button class="iconbtn" data-del aria-label="' + (mineTab === 'fav' ? 'Togli dai preferiti' : mineTab === 'off' ? 'Togli dalle zone offline' : 'Elimina') + '"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></button></div>';
      row.onclick = function () { openRoute(id.charAt(0) === 'g' ? id : +id); };
      row.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') row.onclick(); });
      var del = row.querySelector('[data-del]');
      del.onclick = function (ev) {
        ev.stopPropagation();
        if (mineTab !== 'fav' && del.dataset.sure !== '1') { del.dataset.sure = '1'; del.classList.add('sure'); toast('Tocca di nuovo la × per confermare.'); return; }
        if (mineTab === 'fav') toggleFav(id);
        else if (mineTab === 'off') { delete offline[id]; save('offline', offline); }
        else {
          delete routes[id]; delete offline[id]; save('offline', offline); saveRoutes();
          if (isFav(id)) toggleFav(id);
          if (active && String(active.id) === id) { active = null; save('active', null); }
        }
        openMine();
      };
      list.appendChild(row);
    });
    $('mineGiro').textContent = draft.length ? 'Percorso unito (' + draft.length + (draft.length === 1 ? ' sentiero)' : ' sentieri)') : 'Unisci più sentieri';
    if (current !== 'mine') show('mine');
  }
  $('mineSeg').addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) openMine(b.dataset.tab); });
  $('mineGiro').onclick = function () { openGiro(); };

  // ---------------- zone info ----------------
  function demInfo(ll) {
    return new Promise(function (res, rej) {
      var z = 12, n = Math.pow(2, z), r = ll[0] * Math.PI / 180;
      var xf = (ll[1] + 180) / 360 * n, yf = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
      var x = Math.floor(xf), y = Math.floor(yf);
      var px = Math.min(255, Math.floor((xf - x) * 256)), py = Math.min(255, Math.floor((yf - y) * 256));
      var img = new Image(); img.crossOrigin = 'anonymous';
      img.onload = function () {
        try {
          var c = document.createElement('canvas'); c.width = c.height = 256;
          var ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
          var d = ctx.getImageData(0, 0, 256, 256).data;
          var at = function (i, j) { var q = (j * 256 + i) * 4; return d[q] * 256 + d[q + 1] + d[q + 2] / 256 - 32768; };
          var w = 80, min = Infinity, max = -Infinity;
          for (var j = Math.max(0, py - w); j <= Math.min(255, py + w); j += 2)
            for (var i = Math.max(0, px - w); i <= Math.min(255, px + w); i += 2) { var v = at(i, j); if (v < min) min = v; if (v > max) max = v; }
          res({ ele: Math.round(at(px, py)), min: Math.round(min), max: Math.round(max) });
        } catch (err) { rej(err); }
      };
      img.onerror = function () { rej(new Error('dem')); };
      img.src = DEM_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y);
    });
  }
  function landscape(d) {
    if (d.ele >= 1500) return 'Alta montagna';
    if (d.ele >= 600) return 'Montagna';
    if (d.ele >= 200 || d.max - d.min >= 80) return 'Collina';
    return 'Pianura';
  }
  function reverse(ll) {
    return getJSON('https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&accept-language=it&lat=' + ll[0].toFixed(5) + '&lon=' + ll[1].toFixed(5)).then(function (r) {
      var ad = r.address || {};
      var place = ad.hamlet || ad.village || ad.suburb || ad.town || ad.city || ad.municipality || r.name || '';
      var comune = ad.municipality || ad.town || ad.city || ad.village || '';
      var sub = [];
      [comune, ad.county, ad.state].forEach(function (v) { if (v && v !== place && sub.indexOf(v) < 0) sub.push(v); });
      return { name: place, sub: sub.join(' · ') };
    });
  }
  function cap(s) { s = String(s || ''); return s.charAt(0).toUpperCase() + s.slice(1); }
  function openZone(ll, label) {
    var body = $('zoneBody');
    $('zName').textContent = label || 'Questa zona'; $('zSub').textContent = '';
    body.innerHTML =
      '<div id="zFacts" class="chips"><span class="chip">Cerco le informazioni…</span></div>' +
      '<button class="btn primary" id="zTrails">Sentieri qui intorno</button>' +
      '<section id="zWiki" class="stack"></section><section id="zNature" class="stack"></section>' +
      '<div class="dim small">Fonti: OpenStreetMap, Wikipedia, iNaturalist, Terrain Tiles. Il tipo di paesaggio è una stima dalla quota.</div>';
    show('zone');
    flyTo(ll, 13); markTap(ll);
    var name = label || '';
    $('zTrails').onclick = function () { openNear(ll, name || 'questo punto'); };
    var alive = function () { return current === 'zone' && $('zFacts'); };
    var facts = [];
    function paintFacts() { if (alive()) $('zFacts').innerHTML = facts.map(function (f) { return '<span class="chip' + (f.ok ? ' ok' : '') + '">' + esc(f.t) + '</span>'; }).join(''); }
    reverse(ll).then(function (p) {
      if (!alive()) return;
      if (!label && p.name) { name = p.name; $('zName').textContent = p.name; }
      $('zSub').textContent = p.sub;
    }).catch(function () {});
    demInfo(ll).then(function (d) {
      facts.unshift({ t: landscape(d) + ' (stima)' }, { t: 'Quota ' + d.ele + ' m' }, { t: 'Intorno da ' + d.min + ' a ' + d.max + ' m' });
      paintFacts();
    }).catch(function () { paintFacts(); });
    getJSON(OVERPASS + '?data=' + encodeURIComponent('[out:json][timeout:15];is_in(' + ll[0].toFixed(5) + ',' + ll[1].toFixed(5) + ')->.a;area.a["boundary"~"^(national_park|protected_area)$"]["name"];out tags;'))
      .then(function (res) {
        var seen = {};
        (res.elements || []).map(function (el) { return el.tags && el.tags.name; }).filter(function (n) { return n && !seen[n] && (seen[n] = 1); })
          .sort(function (x, y) { return x.length - y.length; }).slice(0, 2).forEach(function (n) { facts.push({ t: n, ok: true }); });
        paintFacts();
      }).catch(function () {});
    getJSON('https://it.wikipedia.org/w/api.php?action=query&format=json&origin=*&generator=geosearch&ggscoord=' + ll[0].toFixed(5) + '%7C' + ll[1].toFixed(5) +
      '&ggsradius=10000&ggslimit=8&prop=extracts%7Ccoordinates&exintro=1&explaintext=1&exsentences=2&exlimit=8&colimit=8')
      .then(function (res) {
        if (!alive()) return;
        var pages = res.query && res.query.pages ? Object.keys(res.query.pages).map(function (k) { return res.query.pages[k]; }) : [];
        pages.sort(function (x, y) { return (x.index || 0) - (y.index || 0); });
        var box = $('zWiki');
        if (!pages.length) return;
        box.innerHTML = '<div class="reshead">Da sapere</div>';
        pages.slice(0, 5).forEach(function (p) {
          var co = p.coordinates && p.coordinates[0], dkm = co ? G.dist(ll, [co.lat, co.lon]) : null;
          var el = document.createElement('a'); el.className = 'rcard link'; el.target = '_blank'; el.rel = 'noopener';
          el.href = 'https://it.wikipedia.org/?curid=' + p.pageid;
          el.innerHTML = '<div class="name">' + esc(p.title) + (dkm != null && dkm > 150 ? ' <span class="dim small">· a ' + esc(kmTxt(dkm)) + '</span>' : '') + '</div>' +
            (p.extract ? '<div class="sub">' + esc(p.extract) + '</div>' : '') + '<div class="dim small">Leggi su Wikipedia</div>';
          box.appendChild(el);
        });
      }).catch(function () {});
    var INAT = 'https://api.inaturalist.org/v1/observations/species_counts?verifiable=true&locale=it&radius=5&per_page=6&lat=' + ll[0].toFixed(4) + '&lng=' + ll[1].toFixed(4);
    var groups = [['Piante', '&iconic_taxa=Plantae'], ['Animali', '&iconic_taxa=Mammalia,Aves,Amphibia,Reptilia'], ['Funghi', '&iconic_taxa=Fungi']];
    Promise.all(groups.map(function (g) { return getJSON(INAT + g[1]).then(function (r) { return r.results || []; }).catch(function () { return []; }); }))
      .then(function (all) {
        if (!alive() || !all.some(function (l) { return l.length; })) return;
        var box = $('zNature');
        box.innerHTML = '<div class="reshead">Natura osservata entro 5 km</div>';
        all.forEach(function (list, i) {
          if (!list.length) return;
          var card = document.createElement('div'); card.className = 'card';
          card.innerHTML = '<div class="rowtext"><b>' + groups[i][0] + '</b><span class="dim small">avvistamenti</span></div>' +
            '<ul class="species">' + list.map(function (s) {
              var t = s.taxon || {};
              return '<li><span class="grow">' + esc(cap(t.preferred_common_name || t.name)) + (t.preferred_common_name ? ' <i class="dim">' + esc(t.name) + '</i>' : '') + '</span><span class="dim">' + s.count + '</span></li>';
            }).join('') + '</ul>';
          box.appendChild(card);
        });
        var note = document.createElement('div'); note.className = 'dim small';
        note.textContent = 'Sono le specie segnalate più spesso da chi è passato di qui, non un elenco completo.';
        box.appendChild(note);
      });
  }

  // ---------------- tap on the map ----------------
  var tapSeq = 0;
  function onMapTap(ev) {
    closeLayers(); closeSearch();
    var ll = [ev.lngLat.lat, ev.lngLat.lng], seq = ++tapSeq, zname = '';
    markTap(ll);
    var body = $('hereBody'); body.innerHTML = '';
    var zc = document.createElement('button'); zc.className = 'rcard zonecard';
    zc.innerHTML = '<div class="top"><svg viewBox="0 0 24 24" width="22" height="22" class="ic yellow" aria-hidden="true"><path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/></svg>' +
      '<div class="grow"><div class="name" data-zn>Questo punto</div><div class="sub" data-zs>Cerco quota e paesaggio…</div></div>' +
      '<span class="dim small">Scopri ›</span></div>';
    zc.onclick = function () { openZone(ll, zname); };
    body.appendChild(zc);
    if (current !== 'here') show('here'); else refitLow();
    demInfo(ll).then(function (d) { if (seq === tapSeq) zc.querySelector('[data-zs]').textContent = landscape(d) + ' · ' + d.ele + ' m'; })
      .catch(function () { if (seq === tapSeq) zc.querySelector('[data-zs]').textContent = 'Tocca per scoprire la zona'; });
    reverse(ll).then(function (p) {
      if (seq !== tapSeq || !p.name) return;
      zname = p.name; zc.querySelector('[data-zn]').textContent = p.name + (p.sub ? ' · ' + p.sub.split(' · ')[0] : '');
    }).catch(function () {});
    if (map.getZoom() < 11) { var h = document.createElement('div'); h.className = 'dim small'; h.textContent = 'Avvicina la mappa per vedere i sentieri che passano nel punto toccato.'; body.appendChild(h); refitLow(); return; }
    var p = proj(ll), rr = 16 * 40075016.686 / (512 * Math.pow(2, map.getZoom()));
    getJSON(API + '/list/by_area?limit=20&bbox=' + [p[0] - rr, p[1] - rr, p[0] + rr, p[1] + rr].map(function (v) { return v.toFixed(1); }).join(','))
      .then(function (res) {
        if (seq !== tapSeq) return;
        var list = (res.results || []).sort(function (a, b) { return (ORDER[a.group] || 0) - (ORDER[b.group] || 0); });
        if (!list.length) { var h = document.createElement('div'); h.className = 'dim small'; h.textContent = 'Nessun sentiero segnato in questo punto.'; body.appendChild(h); }
        list.slice(0, 6).forEach(function (it) {
          var b = routeRow(it);
          var st = document.createElement('button'); st.className = 'iconbtn star' + (isFav(it.id) ? ' on' : ''); st.setAttribute('aria-label', 'Preferito');
          st.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>';
          st.onclick = function (e) { e.stopPropagation(); var on = toggleFav(it.id); st.classList.toggle('on', on); toast(on ? 'Aggiunto ai preferiti.' : 'Tolto dai preferiti.'); };
          b.querySelector('.top').appendChild(st);
          body.appendChild(b);
        });
        refitLow();
      }).catch(function () { if (seq === tapSeq && !navigator.onLine) { var h = document.createElement('div'); h.className = 'dim small'; h.textContent = 'Senza rete non posso leggere i sentieri dalla mappa.'; body.appendChild(h); refitLow(); } });
  }

  // ---------------- the map ----------------
  var map = null, mapReady = false, demSource = null, meMarker = null, tapMarker = null;
  var overlays = { route: EMPTY, guide: EMPTY }, guideRoute = null;
  function styleKind() { return mapKind === 'sat' ? 'sat' : sun ? 'light' : 'dark'; }
  function buildStyle() {
    return MapStyle.build({
      kind: styleKind(), terrain: view3d, overlays: overlays,
      dem: demSource.sharedDemProtocolUrl,
      contours: demSource.contourProtocolUrl({ thresholds: { 10: [200, 1000], 11: [100, 500], 12: [50, 250], 13: [20, 100], 14: [10, 50] }, contourLayer: 'contours', elevationKey: 'ele', levelKey: 'level', overzoom: 1 })
    });
  }
  function initMap() {
    if (mapReady) return;
    mapReady = true;
    try {
      demSource = new mlcontour.DemSource({ url: DEM_URL, encoding: 'terrarium', maxzoom: 12, worker: true });
      demSource.setupMaplibre(maplibregl);
      var c = lastPos || DEFAULT_CENTER;
      map = new maplibregl.Map({
        container: 'map', style: buildStyle(), center: [c[1], c[0]], zoom: 13, maxZoom: 17.5, minZoom: 4,
        attributionControl: false, maxPitch: 70, dragRotate: view3d, fadeDuration: 0
      });
      map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
      map.once('load', function () { var at = document.querySelector('.maplibregl-ctrl-attrib'); if (at) at.classList.remove('maplibregl-compact-show'); });
      if (!view3d) map.touchZoomRotate.disableRotation();
      if (view3d) map.setPitch(55);
      map.on('click', onMapTap);
      map.on('dragstart', function () { setFollow(false); if (PANES[current] && sheetState !== 'low') setSheet('low'); closeSearch(); });
      map.on('error', function (ev) { if (!navigator.onLine && ev && (ev.tile || ev.sourceId)) offlineHint(); });
      updateMapMe();
    } catch (e) {
      map = null;
      $('map').innerHTML = '<div class="mapfail">La mappa non si è caricata su questo telefono. Prova ad aggiornare iOS o ad aprire la pagina in Safari.</div>';
    }
  }
  function mapCenter() {
    if (map) { var m = map.getCenter(); return [m.lat, m.lng]; }
    return lastPos || DEFAULT_CENTER;
  }
  function pad() {
    var h = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sheet-h')) || 260;
    return { top: topLimit() + 16, bottom: Math.min(h, window.innerHeight * 0.6) + 24, left: 30, right: 70 };
  }
  function lineFC(lines) {
    return { type: 'FeatureCollection', features: lines.filter(function (l) { return l && l.length > 1; }).map(function (l) {
      return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: l.map(function (p) { return [p[1], p[0]]; }) } };
    }) };
  }
  function setOverlay(name, fc) {
    overlays[name] = fc;
    if (!map) return;
    try { var s = map.getSource(name); if (s) s.setData(fc); } catch (e) {}
  }
  function fitLine(line) {
    if (!map || !line || line.length < 2) return;
    var b = bboxOf(line, 0);
    map.fitBounds([[b[1], b[0]], [b[3], b[2]]], { padding: pad(), maxZoom: 15.5, duration: 600 });
  }
  function flyTo(ll, z) { if (map) map.easeTo({ center: [ll[1], ll[0]], zoom: Math.max(map.getZoom(), z || 13), padding: pad(), duration: 600 }); }
  function showRouteOnMap(r, fit) {
    shownRoute = r || null;
    guideRoute = r && r.line && r.line.length ? r : null;
    setOverlay('route', guideRoute ? lineFC([r.line]) : EMPTY);
    updateGuide();
    if (fit && guideRoute) fitLine(r.line);
  }
  function markTap(ll) {
    if (!map) return;
    if (!ll) { if (tapMarker) { tapMarker.remove(); tapMarker = null; } return; }
    if (!tapMarker) { var el = document.createElement('div'); el.className = 'tapdot'; tapMarker = new maplibregl.Marker({ element: el }); }
    tapMarker.setLngLat([ll[1], ll[0]]).addTo(map);
  }
  function updateMapMe() {
    if (!map) return;
    if (!lastPos) { if (meMarker) { meMarker.remove(); meMarker = null; } updateGuide(); return; }
    if (!meMarker) {
      var el = document.createElement('div'); el.className = 'mewrap';
      el.innerHTML = '<svg class="cone" viewBox="0 0 80 80" aria-hidden="true"><defs><radialGradient id="cg" cx="40" cy="40" r="38" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#3b8cff" stop-opacity=".75"/><stop offset="1" stop-color="#3b8cff" stop-opacity="0"/></radialGradient></defs><path d="M40 40 L22 6 A38 38 0 0 1 58 6 Z" fill="url(#cg)"/></svg><div class="me"></div>';
      meMarker = new maplibregl.Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' });
    }
    meMarker.setLngLat([lastPos[1], lastPos[0]]).addTo(map);
    paintHeading();
    updateGuide();
  }
  // straight dashed line to the nearest point of the trail, when you are off it
  var guideEnd = null;
  function updateGuide() {
    var hint = $('mapHint');
    guideEnd = null;
    if (!guideRoute || !lastPos || !gpsOn) { setOverlay('guide', EMPTY); hint.hidden = true; return; }
    var cum = guideRoute._cum || (guideRoute._cum = G.cumulative(guideRoute.line));
    var s = G.snap(guideRoute.line, cum, lastPos);
    if (s.off > 60 && s.off < 30000) {
      guideEnd = G.pointAt(guideRoute.line, cum, s.along);
      setOverlay('guide', lineFC([[lastPos, guideEnd]]));
      hint.textContent = 'Il sentiero è a ' + kmTxt(s.off) + ' in linea d\'aria';
      hint.hidden = !PANES[current];
    } else { setOverlay('guide', EMPTY); hint.hidden = true; }
  }
  var offT = 0;
  function offlineHint() {
    var now = Date.now(); if (now - offT < 8000) return; offT = now;
    toast('Senza rete: questa parte di mappa non è salvata. La traccia e la tua posizione restano visibili.', 5000);
  }
  function fitGuideOrMe() {
    if (!map || !lastPos) return;
    if (guideEnd) fitLine([lastPos, guideEnd]); else flyTo(lastPos, 15);
  }
  $('mapLocate').onclick = function () {
    closeLayers(); enableCompass();
    if (follow) { setFollow(false); return; }
    if (lastPos && gpsOn) { setFollow(true); flyTo(lastPos, 15); return; }
    fix(function (p) { if (p) { setFollow(true); flyTo(p, 15); } else toast(gpsDenied ? 'Posizione negata dal telefono: vedi il pannello.' : 'Posizione non disponibile ora.'); }, true);
  };

  // ---------------- map type, sun mode, 3D ----------------
  function closeLayers() { $('layers').hidden = true; $('btnLayers').setAttribute('aria-expanded', 'false'); }
  function renderLayers() {
    document.querySelectorAll('#mapKindSeg button').forEach(function (b) { b.classList.toggle('on', b.dataset.kind === mapKind); });
    [['sunSwitch', sun], ['d3Switch', view3d]].forEach(function (x) { var s = $(x[0]); s.classList.toggle('on', x[1]); s.setAttribute('aria-checked', x[1] ? 'true' : 'false'); });
  }
  $('btnLayers').onclick = function (e) {
    e.stopPropagation();
    var open = $('layers').hidden;
    closeSearch();
    $('layers').hidden = !open; this.setAttribute('aria-expanded', open ? 'true' : 'false');
    renderLayers();
  };
  $('mapKindSeg').addEventListener('click', function (e) {
    var b = e.target.closest('button'); if (!b || b.dataset.kind === mapKind) return;
    mapKind = b.dataset.kind; save('mapKind', mapKind); renderLayers(); applyStyle();
  });
  $('sunSwitch').onclick = function () { setSun(!sun); };
  $('d3Switch').onclick = function () {
    view3d = !view3d; save('d3', view3d); renderLayers();
    if (!map) return;
    applyStyle();
    if (view3d) { map.dragRotate.enable(); map.touchZoomRotate.enableRotation(); map.easeTo({ pitch: 58, duration: 800 }); toast('Vista 3D: ruota e inclina con due dita.'); }
    else { map.easeTo({ pitch: 0, bearing: 0, duration: 600 }); map.dragRotate.disable(); map.touchZoomRotate.disableRotation(); }
  };
  function setSun(on) {
    sun = !!on; save('sun', sun);
    if (sun) document.documentElement.setAttribute('data-sun', ''); else document.documentElement.removeAttribute('data-sun');
    document.querySelector('meta[name="theme-color"]').setAttribute('content', sun ? '#ffffff' : '#0d0f0c');
    renderLayers();
    if (mapKind !== 'sat') applyStyle();
    if (current === 'walk') renderWalk();
    toast(sun ? 'Modalità sole attiva.' : 'Modalità notte.');
  }
  function applyStyle() { if (map) map.setStyle(buildStyle(), { diff: false }); }
  document.addEventListener('click', function (e) {
    if (!$('layers').hidden && !e.target.closest('#layers') && !e.target.closest('#btnLayers')) closeLayers();
  });

  // ---------------- offline zones ----------------
  var TRAIL_URL = MapStyle.TRAILS;
  // tiles covering the trail and a wide margin around it (corridorM limits the most detailed zooms)
  function tilesFor(line, zmin, zmax, padM, corridorM) {
    var b = bboxOf(line, padM), out = [];
    for (var z = zmin; z <= zmax; z++) {
      var x0 = lon2x(b[1], z), x1 = lon2x(b[3], z), y0 = lat2y(b[2], z), y1 = lat2y(b[0], z);
      for (var x = x0; x <= x1; x++) for (var y = y0; y <= y1; y++) {
        if (corridorM) {
          var lon = (x + .5) / Math.pow(2, z) * 360 - 180;
          var n = Math.PI - 2 * Math.PI * (y + .5) / Math.pow(2, z);
          var lat = 180 / Math.PI * Math.atan(.5 * (Math.exp(n) - Math.exp(-n)));
          var tileM = 40075016 * Math.cos(lat * Math.PI / 180) / Math.pow(2, z);
          if (nearLine(line, [lat, lon]) > corridorM + tileM * 0.75) continue;
        }
        out.push([z, x, y]);
      }
    }
    return out;
  }
  function nearLine(line, p) { var best = Infinity, step = Math.max(1, Math.floor(line.length / 400)); for (var i = 0; i < line.length; i += step) best = Math.min(best, G.dist(line[i], p)); return best; }
  function lon2x(lon, z) { return Math.floor((lon + 180) / 360 * Math.pow(2, z)); }
  function lat2y(lat, z) { var r = lat * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * Math.pow(2, z)); }
  function fill(tpl, t) { return tpl.replace('{z}', t[0]).replace('{x}', t[1]).replace('{y}', t[2]); }
  function vectorTemplate() {
    try { var s = map && map.getSource('omt'); if (s && s.tiles && s.tiles[0]) return Promise.resolve(s.tiles[0]); } catch (e) {}
    return getJSON(MapStyle.OMT).then(function (j) { return j.tiles && j.tiles[0]; }).catch(function () { return null; });
  }
  function offlineUrls(line, vt, area) {
    var urls = [];
    // the whole trail plus 3 km on every side; the sharpest trail tiles within 1,5 km of the path
    if (vt) tilesFor(line, 9, 14, area ? 0 : 3000).forEach(function (t) { urls.push(fill(vt, t)); });
    tilesFor(line, 9, 12, area ? 0 : 3000).forEach(function (t) { urls.push(fill(DEM_URL, t)); });
    tilesFor(line, 12, 15, area ? 0 : 3000).forEach(function (t) { urls.push(fill(TRAIL_URL, t)); });
    tilesFor(line, 16, 16, area ? 0 : 1500, area ? 0 : 1500).forEach(function (t) { urls.push(fill(TRAIL_URL, t)); });
    if (mapKind === 'sat') tilesFor(line, 12, 16, area ? 0 : 400, area ? 0 : 700).forEach(function (t) { urls.push(MapStyle.SAT.replace('{z}', t[0]).replace('{y}', t[2]).replace('{x}', t[1])); });
    ['Noto Sans Regular', 'Noto Sans Bold'].forEach(function (f) {
      ['0-255', '256-511', '8192-8447'].forEach(function (rg) { urls.push(MapStyle.GLYPHS.replace('{fontstack}', encodeURIComponent(f)).replace('{range}', rg)); });
    });
    urls.push(MapStyle.OMT);
    return urls;
  }
  var saving = null; // { id, pct }
  function download(urls, onPct) {
    var done = 0, failed = 0, i = 0;
    function next() {
      if (i >= urls.length) return Promise.resolve();
      var u = urls[i++];
      var opt = u.indexOf('/fonts/') >= 0; // letter shapes: nice to have, not essential
      return fetch(u, { mode: 'cors' }).then(function (res) { if (res.ok) done++; else if (!opt) failed++; }, function () { if (!opt) failed++; }).then(function () {
        onPct(Math.round((done + failed) / urls.length * 100));
        return next();
      });
    }
    return Promise.all([next(), next(), next(), next(), next(), next()]).then(function () { return { done: done, failed: failed, total: urls.length }; });
  }
  function saveOffline(r, btn, quiet) {
    if (!r.line || !r.line.length) { if (!quiet) toast('Questo sentiero non ha un tracciato da salvare.'); return Promise.resolve(false); }
    if (!navigator.onLine) { if (!quiet) toast('Serve la rete per salvare la mappa.'); return Promise.resolve(false); }
    if (saving) return Promise.resolve(false);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    var label = btn && btn.querySelector('span');
    saving = { id: r.id, pct: 0 };
    if (btn) { btn.disabled = true; label.textContent = 'Salvo… 0%'; }
    if (current === 'walk') renderNet();
    return vectorTemplate().then(function (vt) {
      return download(offlineUrls(r.line, vt, false).slice(0, 4000), function (pct) {
        saving.pct = pct;
        if (label) label.textContent = 'Salvo… ' + pct + '%';
        if (current === 'walk') renderNet();
      }).then(function (res) {
        saving = null;
        var ok = vt && res.failed <= res.total * 0.03;
        if (ok) { offline[r.id] = { v: OFFLINE_V, tiles: res.done, at: Date.now(), name: (r.ref ? r.ref + ' · ' : '') + r.name }; save('offline', offline); }
        if (btn) { btn.disabled = false; btn.classList.toggle('on', !!ok); label.textContent = ok ? 'Offline ✓' : 'Riprova'; }
        if (!quiet) toast(ok ? 'Mappa del sentiero salvata: funziona anche senza rete.' : 'Download incompleto (' + res.failed + ' pezzi mancanti). Riprova con più segnale.', 4500);
        if (current === 'walk') renderNet();
        return !!ok;
      });
    }).catch(function () { saving = null; if (btn) { btn.disabled = false; label.textContent = 'Riprova'; } if (current === 'walk') renderNet(); return false; });
  }
  // save the area you are looking at, for walks without a chosen trail
  $('saveArea').onclick = function () {
    if (!map) return;
    if (!navigator.onLine) { toast('Serve la rete per salvare la mappa.'); return; }
    if (map.getZoom() < 11.5) { toast('Avvicina la mappa: l\'area è troppo grande da salvare.'); return; }
    if (saving) { toast('Sto già salvando, attendi.'); return; }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    var bd = map.getBounds(), line = [[bd.getSouth(), bd.getWest()], [bd.getNorth(), bd.getEast()]], btn = this;
    saving = { id: 'area', pct: 0 }; btn.disabled = true; btn.textContent = 'Salvo l\'area… 0%';
    vectorTemplate().then(function (vt) {
      return download(offlineUrls(line, vt, true).slice(0, 4000), function (pct) { btn.textContent = 'Salvo l\'area… ' + pct + '%'; }).then(function (res) {
        saving = null; btn.disabled = false; btn.textContent = 'Salva quest\'area per l\'offline';
        var ok = vt && res.failed <= res.total * 0.03;
        if (ok) { offline['area-' + Date.now()] = { v: OFFLINE_V, line: line, tiles: res.done, at: Date.now(), name: 'Area salvata' }; save('offline', offline); }
        toast(ok ? 'Area salvata: la vedi anche senza rete.' : 'Download incompleto. Riprova con più segnale.', 4000);
      });
    }).catch(function () { saving = null; btn.disabled = false; btn.textContent = 'Salva quest\'area per l\'offline'; });
  };

  // bring old saves up to date by themselves, one at a time, whenever there is network
  var refreshing = false;
  function refreshOffline() {
    if (refreshing || !navigator.onLine) return;
    var changed = false;
    Object.keys(offline).forEach(function (id) {
      // old saved areas did not keep their borders: they cannot be downloaded again
      if (id.indexOf('area-') === 0 && !offline[id].line) { delete offline[id]; changed = true; }
    });
    if (changed) save('offline', offline);
    var todo = Object.keys(offline).filter(function (id) { return !isSaved(id); });
    if (!todo.length) return;
    refreshing = true;
    var fixed = 0;
    function next() {
      if (!todo.length || !navigator.onLine) {
        refreshing = false;
        if (fixed) toast(fixed === 1 ? 'Mappa offline aggiornata.' : fixed + ' mappe offline aggiornate.', 3500);
        if (current === 'mine') openMine();
        return;
      }
      if (saving) { setTimeout(next, 5000); return; }
      var id = todo.shift(), o = offline[id];
      var job;
      if (id.indexOf('area-') === 0) job = vectorTemplate().then(function (vt) {
        saving = { id: 'area', pct: 0 };
        return download(offlineUrls(o.line, vt, true).slice(0, 4000), function () {}).then(function (res) {
          saving = null;
          var ok = vt && res.failed <= res.total * 0.03;
          if (ok) { o.v = OFFLINE_V; o.tiles = res.done; o.at = Date.now(); save('offline', offline); }
          return ok;
        });
      }).catch(function () { saving = null; return false; });
      else {
        var r = routes[id];
        job = r && r.line && r.line.length ? Promise.resolve(r) : isNaN(+id) ? Promise.resolve(null) : fetchRoute(+id).then(function (x) { routes[id] = x; saveRoutes(); return x; }, function () { return null; });
        job = job.then(function (rr) { return rr ? saveOffline(rr, null, true) : false; });
      }
      job.then(function (ok) { if (ok) fixed++; next(); });
    }
    next();
  }
  setTimeout(refreshOffline, 3000);
  window.addEventListener('online', function () { setTimeout(refreshOffline, 2000); });

  // ---------------- start ----------------
  renderLayers();
  if (sun) document.querySelector('meta[name="theme-color"]').setAttribute('content', '#ffffff');
  if (gpsOn) { startGps(); fix(); }
  if (active && routes[active.id]) show('walk'); else show('home');
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(function () {}); });
  }
  window.__sentieri = { fetchRoute: fetchRoute, routes: routes, computeWalk: computeWalk, map: function () { return map; } };
})();
