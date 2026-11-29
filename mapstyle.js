/* Sentieri – map styles for MapLibre: dark (default), light ("sole") and satellite.
   Vector data: OpenFreeMap (OpenMapTiles schema). Relief and contour lines from open elevation tiles. */
(function (root) {
  'use strict';
  var OMT = 'https://tiles.openfreemap.org/planet';
  var GLYPHS = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';
  var TRAILS = 'https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png';
  var SAT = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  var REG = ['Noto Sans Regular'], BOLD = ['Noto Sans Bold'];

  var PAL = {
    dark: {
      bg: '#0e100d', wood: '#141d12', grass: '#11160f', water: '#0f1c26', waterway: '#24435a',
      road1: '#f1efe6', road2: '#dddbd1', road3: '#b9b7ad', roadCase: '#050605', track: '#d2b072', path: '#e8d6a8', building: '#1b1d19',
      cminor: '#232a21', cmajor: '#363f31', clabel: '#6d7468', label: '#d3d5cc', label2: '#a5a99e', halo: '#0e100d',
      shadow: '#000000', highlight: '#3d4537', hill: 0.5, trails: 0.85,
      route: '#f2c94c', routeCase: '#000000', guide: '#6fa8ff'
    },
    light: {
      bg: '#f8f7f2', wood: '#d6e7cb', grass: '#e8f0dc', water: '#9fcbea', waterway: '#5a9fcc',
      road1: '#ffd97a', road2: '#ffffff', road3: '#ffffff', roadCase: '#8f897c', track: '#7a4a1e', path: '#b0441f', building: '#d9d4cb',
      cminor: '#e0cdb0', cmajor: '#c7a77a', clabel: '#8a6a3d', label: '#121410', label2: '#3a3d35', halo: '#ffffff',
      shadow: '#4f4a3a', highlight: '#ffffff', hill: 0.35, trails: 0.95,
      route: '#5b18c4', routeCase: '#ffffff', guide: '#0b5bd3'
    },
    sat: {
      label: '#ffffff', label2: '#f0f0ea', halo: '#000000', cminor: 'rgba(255,255,255,0.14)', cmajor: 'rgba(255,255,255,0.28)',
      road1: 'rgba(255,255,255,0.9)', road2: 'rgba(255,255,255,0.75)', road3: 'rgba(255,255,255,0.55)', roadCase: 'rgba(0,0,0,0.5)', track: '#ffd88a', path: '#ffe7b0',
      clabel: '#ffffff', trails: 0.9, route: '#f2c94c', routeCase: '#000000', guide: '#6fa8ff'
    }
  };

  function build(o) {
    var kind = o.kind || 'dark', p = PAL[kind], sat = kind === 'sat';
    var empty = { type: 'FeatureCollection', features: [] };
    var ov = o.overlays || {};
    var style = {
      version: 8,
      glyphs: GLYPHS,
      sources: {
        omt: { type: 'vector', url: OMT, attribution: '© <a href="https://openfreemap.org">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/">OpenMapTiles</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' },
        hill: { type: 'raster-dem', tiles: [o.dem], encoding: 'terrarium', tileSize: 256, maxzoom: 12, attribution: 'Quote: Terrain Tiles' },
        contours: { type: 'vector', tiles: [o.contours], maxzoom: 15 },
        trails: { type: 'raster', tiles: [TRAILS], tileSize: 256, maxzoom: 17, attribution: 'Sentieri: <a href="https://hiking.waymarkedtrails.org">Waymarked Trails</a>' },
        route: { type: 'geojson', data: ov.route || empty },
        guide: { type: 'geojson', data: ov.guide || empty }
      },
      layers: []
    };
    var L = style.layers;
    if (sat) {
      style.sources.sat = { type: 'raster', tiles: [SAT], tileSize: 256, maxzoom: 19, attribution: 'Foto: Esri, Maxar, Earthstar Geographics' };
      L.push({ id: 'bg', type: 'background', paint: { 'background-color': '#000' } });
      L.push({ id: 'sat', type: 'raster', source: 'sat' });
    } else {
      L.push({ id: 'bg', type: 'background', paint: { 'background-color': p.bg } });
      L.push({ id: 'wood', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: ['==', ['get', 'class'], 'wood'], paint: { 'fill-color': p.wood } });
      L.push({ id: 'grass', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: ['in', ['get', 'class'], ['literal', ['grass', 'farmland']]], paint: { 'fill-color': p.grass } });
      L.push({ id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': p.water } });
      L.push({ id: 'waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', paint: { 'line-color': p.waterway, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.5, 15, 1.6] } });
      L.push({ id: 'hillshade', type: 'hillshade', source: 'hill', paint: { 'hillshade-shadow-color': p.shadow, 'hillshade-highlight-color': p.highlight, 'hillshade-accent-color': p.shadow, 'hillshade-exaggeration': p.hill } });
      L.push({ id: 'building', type: 'fill', source: 'omt', 'source-layer': 'building', minzoom: 14, paint: { 'fill-color': p.building } });
    }
    // contour lines: level 0 = minor, 1 = major
    L.push({ id: 'contour-minor', type: 'line', source: 'contours', 'source-layer': 'contours', filter: ['==', ['get', 'level'], 0],
      paint: { 'line-color': p.cminor, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.35, 15, 0.6] } });
    L.push({ id: 'contour-major', type: 'line', source: 'contours', 'source-layer': 'contours', filter: ['>', ['get', 'level'], 0],
      paint: { 'line-color': p.cmajor, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 15, 1.1] } });
    // roads: thick, light, with a dark edge (like on paper maps); tracks and paths dashed in warm colours
    var cls = function (c) { return ['in', ['get', 'class'], ['literal', c]]; };
    var W = function (a, b) { return ['interpolate', ['exponential', 1.5], ['zoom'], 10, a, 17, b]; };
    var ROADS = [['minor', ['minor', 'service'], p.road3, 0.6, 7, 12], ['mid', ['secondary', 'tertiary'], p.road2, 1.2, 11, 9], ['major', ['motorway', 'trunk', 'primary'], p.road1, 1.8, 14, 5]];
    L.push({ id: 'road-path', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 12, filter: cls(['path']),
      paint: { 'line-color': p.path, 'line-width': W(1, 2.6), 'line-dasharray': [2, 1.6] } });
    L.push({ id: 'road-track', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 11, filter: cls(['track']),
      paint: { 'line-color': p.track, 'line-width': W(1.2, 3.4), 'line-dasharray': [3, 1.6] } });
    ROADS.forEach(function (r) {
      L.push({ id: 'road-' + r[0] + '-case', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: r[5], filter: cls(r[1]),
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': p.roadCase, 'line-width': W(r[3] + 1.6, r[4] + 3) } });
    });
    ROADS.forEach(function (r) {
      L.push({ id: 'road-' + r[0], type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: r[5], filter: cls(r[1]),
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': r[2], 'line-width': W(r[3], r[4]) } });
    });
    L.push({ id: 'trails', type: 'raster', source: 'trails', paint: { 'raster-opacity': p.trails } });
    // our overlays: the trail you look at / walk, and the way to reach it
    L.push({ id: 'route-case', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': p.routeCase, 'line-width': 9, 'line-opacity': 0.7 } });
    L.push({ id: 'route-line', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': p.route, 'line-width': 4.5 } });
    L.push({ id: 'guide-line', type: 'line', source: 'guide', layout: { 'line-cap': 'round' }, paint: { 'line-color': p.guide, 'line-width': 4, 'line-dasharray': [0.1, 2.2] } });
    // labels
    L.push({ id: 'contour-label', type: 'symbol', source: 'contours', 'source-layer': 'contours', minzoom: 13, filter: ['>', ['get', 'level'], 0],
      layout: { 'symbol-placement': 'line', 'text-field': ['concat', ['to-string', ['get', 'ele']], ' m'], 'text-font': REG, 'text-size': 10 },
      paint: { 'text-color': p.clabel, 'text-halo-color': sat ? '#000' : p.halo, 'text-halo-width': 1.2 } });
    L.push({ id: 'road-name', type: 'symbol', source: 'omt', 'source-layer': 'transportation_name', minzoom: 13,
      filter: ['!', ['in', ['get', 'class'], ['literal', ['path', 'track']]]],
      layout: { 'symbol-placement': 'line', 'text-field': ['coalesce', ['get', 'name:it'], ['get', 'name']], 'text-font': REG, 'text-size': 11.5, 'text-max-angle': 30 },
      paint: { 'text-color': p.label, 'text-halo-color': p.halo, 'text-halo-width': 1.6 } });
    L.push({ id: 'peak', type: 'symbol', source: 'omt', 'source-layer': 'mountain_peak', minzoom: 11,
      layout: { 'text-field': ['case', ['has', 'ele'], ['concat', ['coalesce', ['get', 'name:it'], ['get', 'name']], '\n', ['to-string', ['get', 'ele']], ' m'], ['coalesce', ['get', 'name:it'], ['get', 'name']]],
        'text-font': REG, 'text-size': 11.5, 'text-anchor': 'top', 'text-offset': [0, 0.4], 'text-max-width': 8 },
      paint: { 'text-color': p.label2, 'text-halo-color': p.halo, 'text-halo-width': 1.4 } });
    L.push({ id: 'place-small', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 11,
      filter: ['in', ['get', 'class'], ['literal', ['hamlet', 'isolated_dwelling', 'locality']]],
      layout: { 'text-field': ['coalesce', ['get', 'name:it'], ['get', 'name']], 'text-font': REG, 'text-size': 12, 'text-max-width': 8 },
      paint: { 'text-color': p.label2, 'text-halo-color': p.halo, 'text-halo-width': 1.4 } });
    L.push({ id: 'place', type: 'symbol', source: 'omt', 'source-layer': 'place',
      filter: ['in', ['get', 'class'], ['literal', ['village', 'town', 'city']]],
      layout: { 'text-field': ['coalesce', ['get', 'name:it'], ['get', 'name']], 'text-font': BOLD,
        'text-size': ['match', ['get', 'class'], 'city', 16, 'town', 14, 13], 'text-max-width': 8 },
      paint: { 'text-color': p.label, 'text-halo-color': p.halo, 'text-halo-width': 1.6 } });
    if (o.terrain) {
      style.sources.dem3d = { type: 'raster-dem', tiles: [o.dem], encoding: 'terrarium', tileSize: 256, maxzoom: 12 };
      style.terrain = { source: 'dem3d', exaggeration: 1.4 };
      style.sky = sat || kind === 'dark'
        ? { 'sky-color': '#0b1220', 'horizon-color': '#2a3340', 'fog-color': '#0e100d', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.4 }
        : { 'sky-color': '#9cc6ee', 'horizon-color': '#e8eef2', 'fog-color': '#f8f7f2', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.4 };
    }
    return style;
  }

  root.MapStyle = { build: build, TRAILS: TRAILS, SAT: SAT, OMT: OMT, GLYPHS: GLYPHS, PAL: PAL };
})(window);
