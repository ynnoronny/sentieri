// Sentieri: offline support.
var VERSION = 'c10';
var SHELL = 'compagno-' + VERSION;
var TILES = 'tiles-v2';
var DATA = 'data-v1';
var FILES = ['./', 'index.html', 'app.css?v=10', 'geo.js?v=10', 'mapstyle.js?v=10', 'app.js?v=10', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png',
  'vendor/maplibre-gl.js', 'vendor/maplibre-gl.css', 'vendor/mlcontour.js'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(SHELL).then(function (c) {
    return Promise.all(FILES.map(function (f) { return c.add(new Request(f, { cache: 'no-cache' })).catch(function () {}); }));
  }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) {
      return (k.indexOf('compagno-') === 0 && k !== SHELL) || k.indexOf('app-') === 0 || k === 'tiles-v1';
    }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function trim(cache, max) {
  return cache.keys().then(function (k) { if (k.length > max) return Promise.all(k.slice(0, k.length - max).map(function (x) { return cache.delete(x); })); });
}
function cacheFirst(req, name, max) {
  return caches.open(name).then(function (c) {
    return c.match(req.url).then(function (hit) {
      return hit || fetch(req).then(function (res) {
        if (res && (res.ok || res.type === 'opaque')) c.put(req.url, res.clone()).then(function () { return trim(c, max); });
        return res;
      });
    });
  });
}
function networkFirst(req, name, max) {
  return fetch(req).then(function (res) {
    if (res && res.ok) { var copy = res.clone(); caches.open(name).then(function (c) { c.put(req.url, copy).then(function () { return trim(c, max); }); }); }
    return res;
  }).catch(function () {
    return caches.open(name).then(function (c) { return c.match(req.url); }).then(function (hit) { if (hit) return hit; throw new Error('offline'); });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var u = new URL(req.url), h = u.hostname, p = u.pathname;
  // map pictures, vector tiles, elevation, fonts: saved copy first
  var isTile = h === 'tile.waymarkedtrails.org' || h === 'server.arcgisonline.com' ||
    (h === 's3.amazonaws.com' && p.indexOf('/elevation-tiles-prod/') === 0) ||
    (h === 'tiles.openfreemap.org' && (/\.pbf$/.test(p) || p.indexOf('/fonts/') === 0)) ||
    h === 'fonts.gstatic.com' || h === 'fonts.googleapis.com';
  if (isTile) { e.respondWith(cacheFirst(req, TILES, 20000)); return; }
  // map description (changes weekly) and trail data: fresh online, last copy offline
  if (h === 'tiles.openfreemap.org' || (h === 'hiking.waymarkedtrails.org' && p.indexOf('/api/') === 0) || h === 'overpass-api.de' ||
      h === 'it.wikipedia.org' || h === 'api.inaturalist.org' || (h === 'nominatim.openstreetmap.org' && p === '/reverse')) {
    e.respondWith(networkFirst(req, DATA, 2000)); return;
  }
  if (u.origin === self.location.origin) {
    e.respondWith(caches.open(SHELL).then(function (c) {
      return fetch(req, { cache: 'no-cache' }).then(function (res) {
        if (res.ok) c.put(req, res.clone());
        return res;
      }).catch(function () {
        return c.match(req, { ignoreSearch: true }).then(function (hit) { return hit || c.match('index.html'); });
      });
    }));
  }
});
