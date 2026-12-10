// Builds data/surroundings/<id>.json: the real buildings, woods, water, sand and
// sea around each circuit, from OpenStreetMap (ODbL) via the Overpass API.
//
//   node tools/build-surroundings.mjs [trackId ...]
//
// tracks.js stores circuits in local metres (x = -east, z = north) without the
// origin it was projected from, so that origin is recovered here by fitting the
// source OSM trace (bacinger/f1-circuits) onto the stored points.
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { TRACKS } from '../js/tracks.js';

const SRC = {
  monaco: 'mc-1929', silverstone: 'gb-1948', monza: 'it-1922', spa: 'be-1925',
  zandvoort: 'nl-1948', redbullring: 'at-1969', abudhabi: 'ae-2009',
};
const MARGIN = 700;      // metres of surroundings beyond the circuit's extent
const SEA_CELL = 20;     // sea raster resolution, metres
const M_LAT = 111320;

// public Overpass instances; retries rotate through them when one is overloaded
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];

const getJSON = async (urls, body) => {
  if (typeof urls === 'string') urls = [urls];
  for (let tryNo = 0; ; tryNo++) {
    const url = urls[tryNo % urls.length];
    const r = await fetch(url, body ? { method: 'POST', body: 'data=' + encodeURIComponent(body),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'formula-0.1-build' } } : undefined);
    if (r.ok) { try { return JSON.parse(await r.text()); } catch { /* an XML error page: retry */ } }
    if (tryNo >= 5) throw new Error(`${url}: HTTP ${r.status}, or not JSON`);
    await new Promise(res => setTimeout(res, 15000 * (tryNo + 1)));  // Overpass rate limit
  }
};

// Equirectangular about (lat0, lon0), offset by (tx, tz): good to centimetres over a few km.
function projector(lat0, lon0) {
  const kx = M_LAT * Math.cos(lat0 * Math.PI / 180);
  const p = { tx: 0, tz: 0 };
  p.fwd = (lat, lon) => [-(lon - lon0) * kx + p.tx, (lat - lat0) * M_LAT + p.tz];
  p.inv = (x, z) => [(z - p.tz) / M_LAT + lat0, -(x - p.tx) / kx + lon0];
  return p;
}

async function fitProjection(def) {
  const gj = await getJSON(`https://raw.githubusercontent.com/bacinger/f1-circuits/master/circuits/${SRC[def.id]}.geojson`);
  const coords = gj.features[0].geometry.coordinates;   // [lon, lat]
  const lat0 = coords.reduce((s, c) => s + c[1], 0) / coords.length;
  const lon0 = coords.reduce((s, c) => s + c[0], 0) / coords.length;
  const P = projector(lat0, lon0);
  // densify the source trace so nearest-point matching isn't limited by its spacing
  const dense = [];
  for (let i = 0; i < coords.length; i++) {
    const a = coords[i], b = coords[(i + 1) % coords.length];
    for (let k = 0; k < 10; k++) dense.push([a[1] + (b[1] - a[1]) * k / 10, a[0] + (b[0] - a[0]) * k / 10]);
  }
  // translation-only ICP: the stored points are the same trace, just shifted
  let err = 0;
  for (let it = 0; it < 30; it++) {
    const src = dense.map(([la, lo]) => P.fwd(la, lo));
    let dx = 0, dz = 0; err = 0;
    for (const q of def.points) {
      let best = Infinity, bx = 0, bz = 0;
      for (const s of src) {
        const d = (s[0] - q[0]) ** 2 + (s[1] - q[2]) ** 2;
        if (d < best) { best = d; bx = s[0]; bz = s[1]; }
      }
      dx += q[0] - bx; dz += q[2] - bz; err += Math.sqrt(best);
    }
    P.tx += dx / def.points.length; P.tz += dz / def.points.length;
    err /= def.points.length;
  }
  if (err > 3) throw new Error(`${def.id}: projection fit is off by ${err.toFixed(1)} m on average`);
  console.log(`  fit: mean error ${err.toFixed(2)} m`);
  return P;
}

// Ramer-Douglas-Peucker on an open polyline of [x, z]
function rdp(pts, eps) {
  if (pts.length < 3) return pts;
  const [a, b] = [pts[0], pts[pts.length - 1]];
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-9;
  let iMax = 0, dMax = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = Math.abs((b[0] - a[0]) * (a[1] - pts[i][1]) - (a[0] - pts[i][0]) * (b[1] - a[1])) / L;
    if (d > dMax) { dMax = d; iMax = i; }
  }
  if (dMax <= eps) return [a, b];
  return [...rdp(pts.slice(0, iMax + 1), eps).slice(0, -1), ...rdp(pts.slice(iMax), eps)];
}
// a closed ring has no baseline for RDP, so split it at the point farthest from its start
function rdpRing(r, eps) {
  let k = 0, dMax = 0;
  r.forEach((p, i) => { const d = (p[0] - r[0][0]) ** 2 + (p[1] - r[0][1]) ** 2; if (d > dMax) { dMax = d; k = i; } });
  if (!k) return [];
  return [...rdp(r.slice(0, k + 1), eps).slice(0, -1), ...rdp([...r.slice(k), r[0]], eps).slice(0, -1)];
}
const area = (r) => { let s = 0; for (let i = 0; i < r.length; i++) { const a = r[i], b = r[(i + 1) % r.length]; s += a[0] * b[1] - b[0] * a[1]; } return Math.abs(s) / 2; };
const flat = (r) => r.flatMap(([x, z]) => [Math.round(x * 2) / 2, Math.round(z * 2) / 2]);

// Join a multipolygon's outer member ways end to end into closed rings.
// ponytail: inner rings (clearings, courtyards) are ignored; trees still keep clear of the track
function stitch(ways) {
  const open = ways.map(w => w.slice()), rings = [];
  const same = (p, q) => p.lat === q.lat && p.lon === q.lon;
  while (open.length) {
    let ring = open.shift();
    for (let grew = true; grew && !same(ring[0], ring[ring.length - 1]);) {
      grew = false;
      for (let i = 0; i < open.length; i++) {
        const w = open[i], end = ring[ring.length - 1];
        if (same(w[0], end)) ring = ring.concat(w.slice(1));
        else if (same(w[w.length - 1], end)) ring = ring.concat(w.slice().reverse().slice(1));
        else continue;
        open.splice(i, 1); grew = true; break;
      }
    }
    if (same(ring[0], ring[ring.length - 1])) rings.push(ring);
  }
  return rings;
}

function heightOf(tags) {
  const h = parseFloat(tags.height);
  const lv = parseFloat(tags['building:levels']);
  // a height far beyond the storey count is usually a mast or roof feature (the
  // Silverstone Wing is 3 storeys tagged 30 m): trust the storeys
  if (h > 0 && lv > 0 && h > lv * 4.5 + 6) return lv * 3.5 + 2;
  if (h > 0) return Math.min(h, 200);
  if (lv > 0) return Math.min(lv * 3.2 + 1, 200);
  if (tags.building === 'grandstand') return 10;
  if (/^(house|detached|garage|garages|shed|hut|cabin|roof|carport)$/.test(tags.building)) return 6;
  return 9;
}

// --- terrain: real elevation from the public Terrarium tiles (AWS Open Data,
// derived from SRTM and national DEMs), sampled onto a grid in local metres.

// Minimal PNG reader for 8-bit RGB/RGBA, non-interlaced: all the tiles use.
function readPNG(buf) {
  let p = 8, w = 0, h = 0, ch = 3;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      w = d.readUInt32BE(0); h = d.readUInt32BE(4);
      if (d[8] !== 8 || d[12] !== 0 || (d[9] !== 2 && d[9] !== 6)) throw new Error('unsupported PNG');
      ch = d[9] === 6 ? 4 : 3;
    } else if (type === 'IDAT') idat.push(d);
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat)), stride = w * ch, px = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? px[row + x - ch] : 0, b = y ? px[row - stride + x] : 0, c = x >= ch && y ? px[row - stride + x - ch] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[row + x] = v;
    }
  }
  return { w, h, ch, px };
}

const tiles = new Map();
async function tile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (tiles.has(key)) return tiles.get(key);
  const file = `.cache/tiles/${z}-${x}-${y}.png`;
  if (!existsSync(file)) {
    const r = await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${key}.png`);
    if (!r.ok) throw new Error(`tile ${key}: HTTP ${r.status}`);
    mkdirSync('.cache/tiles', { recursive: true });
    writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  const t = readPNG(readFileSync(file));
  tiles.set(key, t);
  return t;
}

// Elevation in metres at (lat, lon), bilinear between tile pixels.
async function elevation(lat, lon, z) {
  const n = 2 ** z * 256;
  const fx = (lon + 180) / 360 * n - 0.5;
  const fy = (1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * n - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  const at = async (px, py) => {
    const t = await tile(z, Math.floor(px / 256), Math.floor(py / 256));
    const i = ((py & 255) * t.w + (px & 255)) * t.ch;
    return t.px[i] * 256 + t.px[i + 1] + t.px[i + 2] / 256 - 32768;
  };
  const [a, b, c, d] = [await at(x0, y0), await at(x0 + 1, y0), await at(x0, y0 + 1), await at(x0 + 1, y0 + 1)];
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
}

// A grid of heights in local metres, packed as base64 Int16 decimetres.
async function heightGrid(P, x0, z0, x1, z1, cell, zoom, offset) {
  const w = Math.ceil((x1 - x0) / cell) + 1, h = Math.ceil((z1 - z0) / cell) + 1, a = new Int16Array(w * h);
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
    const [lat, lon] = P.inv(x0 + c * cell, z0 + r * cell);
    a[r * w + c] = Math.round(((await elevation(lat, lon, zoom)) + offset) * 10);
  }
  return { x0: Math.round(x0), z0: Math.round(z0), cell, w, h, data: Buffer.from(a.buffer).toString('base64') };
}

async function buildTerrain(def, P, x0, z0, x1, z1) {
  // tracks.js heights are relative (lowest point 0) and smoothed: shift the DEM
  // onto them by the median difference along the lap
  const d = [];
  for (const [x, y, z] of def.points) { const [lat, lon] = P.inv(x, z); d.push(y - await elevation(lat, lon, 14)); }
  d.sort((a, b) => a - b);
  const offset = d[d.length >> 1];
  const fine = await heightGrid(P, x0, z0, x1, z1, 20, 14, offset);
  const R = 3500;   // the coarse skirt runs out past the fog, so hills fill the horizon
  const coarse = await heightGrid(P, x0 - R, z0 - R, x1 + R, z1 + R, 150, 11, offset);
  console.log(`  terrain: offset ${offset.toFixed(1)} m, fine ${fine.w}x${fine.h}, coarse ${coarse.w}x${coarse.h}`);
  return { seaLevel: Math.round(offset * 10) / 10, fine, coarse };
}

// Ground cover classes, painted onto a raster in this order so later ones win.
// scenery.js holds the colour for each.
const LAND = { farmland: 1, grass: 2, residential: 3, industrial: 4, asphalt: 5, road: 6, track: 7, gravel: 8, sand: 9, forest: 10, rock: 11, paved: 12 };
const ROAD_W = { motorway: 14, trunk: 12, primary: 10, secondary: 8, tertiary: 7, residential: 6, unclassified: 6,
  living_street: 5, service: 4, motorway_link: 7, trunk_link: 7, primary_link: 7, secondary_link: 6, tertiary_link: 6,
  pedestrian: 4, track: 3, footway: 2, path: 2, cycleway: 2, bridleway: 2, steps: 2 };

function landClass(t) {
  if (t.highway && t.area !== 'yes' && !t['area:highway']) return null;          // lines, handled apart
  if (t['area:highway'] || t.amenity === 'parking' || /^(runway|taxiway|apron)$/.test(t.aeroway)
      || /^(asphalt|concrete|paved)$/.test(t.surface) || t.highway) return LAND.asphalt;
  if (t.surface === 'paving_stones' || t.place === 'square') return LAND.paved;
  if (/^(gravel|fine_gravel|pebblestone)$/.test(t.surface) || t.natural === 'shingle') return LAND.gravel;
  if (/^(sand|beach|dune)$/.test(t.natural) || t.surface === 'sand') return LAND.sand;
  if (/^(bare_rock|scree)$/.test(t.natural)) return LAND.rock;
  if (t.landuse === 'forest' || t.natural === 'wood') return LAND.forest;
  if (/^(farmland|orchard|vineyard|allotments)$/.test(t.landuse)) return LAND.farmland;
  if (/^(grass|meadow|recreation_ground|village_green|cemetery)$/.test(t.landuse) || /^(grassland|heath)$/.test(t.natural)
      || /^(park|pitch|garden|golf_course|playground)$/.test(t.leisure)) return LAND.grass;
  if (t.landuse === 'residential') return LAND.residential;
  if (/^(industrial|commercial|retail|construction|railway|garages|brownfield)$/.test(t.landuse)) return LAND.industrial;
  return null;
}

function classify(tags) {
  if (tags.building) return 'b';
  if (tags.natural === 'coastline') return 'coast';
  if (tags.natural === 'tree') return 'tree';
  if (tags.natural === 'tree_row') return 'treerow';
  if (/^(fence|wall|hedge|guard_rail|retaining_wall|city_wall)$/.test(tags.barrier)) return 'barrier';
  if (tags.highway && tags.highway !== 'raceway' && ROAD_W[tags.highway] && tags.area !== 'yes') return 'roadline';
  if (tags.natural === 'scrub') return 'scrub';
  if (tags.natural === 'water' || tags.landuse === 'reservoir' || tags.landuse === 'basin') return 'water';
  const lc = landClass(tags);
  if (lc) return 'land';
  return null;
}

// Paint polygons and buffered lines into a class raster (cells of CELL metres).
const CELL = 4;
function makeRaster(x0, z0, x1, z1) {
  const W = Math.ceil((x1 - x0) / CELL), H = Math.ceil((z1 - z0) / CELL), g = new Uint8Array(W * H);
  return {
    W, H, g,
    poly(r, cls) {
      let lo = Infinity, hi = -Infinity;
      for (const p of r) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }
      for (let row = Math.max(0, Math.floor((lo - z0) / CELL)); row <= Math.min(H - 1, Math.floor((hi - z0) / CELL)); row++) {
        const z = z0 + (row + 0.5) * CELL, xs = [];
        for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
          const a = r[i], b = r[j];
          if ((a[1] > z) !== (b[1] > z)) xs.push(a[0] + (z - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
        }
        xs.sort((a, b) => a - b);
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const c0 = Math.max(0, Math.round((xs[k] - x0) / CELL)), c1 = Math.min(W, Math.round((xs[k + 1] - x0) / CELL));
          g.fill(cls, row * W + c0, row * W + Math.max(c0, c1));
        }
      }
    },
    line(l, width, cls) {
      const h = width / 2;
      for (let i = 1; i < l.length; i++) {
        const [a, b] = [l[i - 1], l[i]];
        const dx = b[0] - a[0], dz = b[1] - a[1], L2 = dx * dx + dz * dz || 1e-9;
        const ca = Math.max(0, Math.floor((Math.min(a[0], b[0]) - h - x0) / CELL)), cb = Math.min(W - 1, Math.floor((Math.max(a[0], b[0]) + h - x0) / CELL));
        const ra = Math.max(0, Math.floor((Math.min(a[1], b[1]) - h - z0) / CELL)), rb = Math.min(H - 1, Math.floor((Math.max(a[1], b[1]) + h - z0) / CELL));
        for (let row = ra; row <= rb; row++) for (let c = ca; c <= cb; c++) {
          const px = x0 + (c + 0.5) * CELL, pz = z0 + (row + 0.5) * CELL;
          const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / L2));
          // a road narrower than a cell still paints a continuous one-cell line
          if ((a[0] + t * dx - px) ** 2 + (a[1] + t * dz - pz) ** 2 <= Math.max(h, CELL * 0.55) ** 2) g[row * W + c] = cls;
        }
      }
    },
    // [row, colStart, colEnd, class] per run of one class
    runs() {
      const out = [];
      for (let row = 0; row < H; row++) {
        let c = 0;
        while (c < W) {
          const v = g[row * W + c];
          let e = c + 1;
          while (e < W && g[row * W + e] === v) e++;
          if (v) out.push(row, c, e, v);
          c = e;
        }
      }
      return out;
    },
  };
}

async function build(def) {
  console.log(def.id);
  const P = await fitProjection(def);
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const [x, , z] of def.points) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
  x0 -= MARGIN; x1 += MARGIN; z0 -= MARGIN; z1 += MARGIN;
  const [la0, lo0] = P.inv(x0, z0), [la1, lo1] = P.inv(x1, z1);
  const bb = `${Math.min(la0, la1)},${Math.min(lo0, lo1)},${Math.max(la0, la1)},${Math.max(lo0, lo1)}`;
  const q = `[out:json][timeout:240];(
    nwr["building"](${bb});
    nwr["landuse"](${bb});
    nwr["natural"](${bb});
    nwr["leisure"~"^(park|pitch|garden|golf_course|playground)$"](${bb});
    nwr["amenity"="parking"](${bb});
    way["highway"](${bb});
    way["area:highway"](${bb});
    nwr["aeroway"~"^(runway|taxiway|apron)$"](${bb});
    nwr["surface"]["area"="yes"](${bb});
    nwr["place"="square"](${bb});
    way["barrier"~"^(fence|wall|hedge|guard_rail|retaining_wall|city_wall)$"](${bb});
  );out geom;`;
  // raw responses are cached so the renderer can be retuned without hammering Overpass
  const cache = `.cache/overpass-${def.id}.json`;
  let osm;
  if (existsSync(cache)) osm = JSON.parse(readFileSync(cache, 'utf8'));
  else { osm = await getJSON(OVERPASS, q); mkdirSync('.cache', { recursive: true }); writeFileSync(cache, JSON.stringify(osm)); }
  if (osm.remark) console.log('  overpass:', osm.remark);

  const out = { b: [], wood: [], scrub: [], water: [], trees: [], barriers: [], land: null, sea: null };
  const coast = [], R = makeRaster(x0, z0, x1, z1);
  const lands = [], roads = [];
  const toXZ = (g) => g.map(p => P.fwd(p.lat, p.lon));
  for (const el of osm.elements) {
    const t = el.tags || {}, kind = classify(t);
    if (!kind) continue;
    if (kind === 'tree') { if (el.type === 'node') out.trees.push(...flat([P.fwd(el.lat, el.lon)])); continue; }
    if (!el.geometry && (el.type !== 'relation' || /^(coast|treerow|barrier|roadline)$/.test(kind))) continue;
    if (kind === 'coast') { coast.push(toXZ(el.geometry)); continue; }
    if (kind === 'treerow') {
      // a tree every 7 m along the row
      const l = toXZ(el.geometry);
      for (let i = 1; i < l.length; i++) {
        const n = Math.max(1, Math.round(Math.hypot(l[i][0] - l[i - 1][0], l[i][1] - l[i - 1][1]) / 7));
        for (let k = 0; k < n; k++) out.trees.push(...flat([[l[i - 1][0] + (l[i][0] - l[i - 1][0]) * k / n, l[i - 1][1] + (l[i][1] - l[i - 1][1]) * k / n]]));
      }
      continue;
    }
    if (kind === 'barrier') {
      const type = { fence: 0, wall: 1, retaining_wall: 1, city_wall: 1, hedge: 2, guard_rail: 3 }[t.barrier];
      out.barriers.push([type, ...flat(rdp(toXZ(el.geometry), 0.5))]);
      continue;
    }
    if (kind === 'roadline') {
      const cls = /^(track|path|bridleway)$/.test(t.highway) && !/^(asphalt|concrete|paved|paving_stones)$/.test(t.surface) ? LAND.track
        : /^(footway|cycleway|steps|pedestrian)$/.test(t.highway) ? LAND.paved : LAND.road;
      const lanes = parseFloat(t.lanes);
      roads.push([toXZ(el.geometry), lanes > 0 ? Math.max(ROAD_W[t.highway], lanes * 3.3) : ROAD_W[t.highway], cls]);
      continue;
    }
    let rings = [];
    if (el.type === 'way') rings = [el.geometry];
    else if (el.type === 'relation') rings = stitch(el.members.filter(m => m.role === 'outer' && m.geometry).map(m => m.geometry));
    for (const g of rings) {
      let r = toXZ(g);
      if (r.length > 3 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) r.pop();
      if (kind === 'land') { if (r.length >= 3) lands.push([landClass(t), r, area(r)]); if (landClass(t) !== LAND.forest) continue; }
      r = rdpRing(r, kind === 'b' ? 0.8 : 3);
      if (r.length < 3) continue;
      const A = area(r);
      if (kind === 'b') {
        if (A < 25) continue;
        const grand = t.building === 'grandstand' || t.leisure === 'stadium';
        const pitched = /^(gabled|hipped|pyramidal|half-hipped|gambrel|mansard)$/.test(t['roof:shape'])
          || (!t['roof:shape'] && /^(house|detached|semidetached_house|terrace|farm|barn|cabin|hut|shed|bungalow|church|chapel)$/.test(t.building));
        // flags: 1 grandstand, 2 pitched roof, bits 3+ the underside height in metres
        // (footbridges and overhangs, which may span the track)
        const minH = Math.min(255, Math.round(parseFloat(t.min_height) || 0));
        out.b.push([Math.round(heightOf(t) * 2) / 2, (grand ? 1 : 0) | (pitched ? 2 : 0) | (minH << 3), ...flat(r)]);
      } else if (kind === 'land') { if (A >= 200) out.wood.push(flat(r)); }
      else if (A >= 200) out[kind].push(flat(r));
    }
  }
  // big areas first so small features painted inside them survive; lines last
  lands.sort((a, b) => b[2] - a[2]);
  for (const [cls, r] of lands) R.poly(r, cls);
  for (const [l, w, cls] of roads.filter(r => r[2] === LAND.track || r[2] === LAND.paved)) R.line(l, w, cls);
  for (const [l, w, cls] of roads.filter(r => r[2] === LAND.road)) R.line(l, w, cls);
  out.land = { x0: Math.round(x0 * 100) / 100, z0: Math.round(z0 * 100) / 100, cell: CELL, w: R.W, runs: R.runs() };

  // OSM has no sea polygons, only the coastline, drawn with the land on its left.
  // Rasterise: a cell is sea if it lies to the right of the nearest coastline segment.
  if (coast.length) {
    const segs = coast.flatMap(l => l.slice(1).map((b, i) => [l[i], b]));
    const cols = Math.ceil((x1 - x0) / SEA_CELL), rows = Math.ceil((z1 - z0) / SEA_CELL);
    const runs = [];   // [row, colStart, colEnd) per run
    for (let r = 0; r < rows; r++) {
      let start = -1;
      for (let c = 0; c <= cols; c++) {
        let sea = false;
        if (c < cols) {
          const px = x0 + (c + 0.5) * SEA_CELL, pz = z0 + (r + 0.5) * SEA_CELL;
          let best = Infinity, side = 0;
          for (const [a, b] of segs) {
            const dx = b[0] - a[0], dz = b[1] - a[1], L2 = dx * dx + dz * dz || 1e-9;
            const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / L2));
            const d = (a[0] + t * dx - px) ** 2 + (a[1] + t * dz - pz) ** 2;
            // x is -east, which flips handedness: "right of travel" is a positive cross here
            if (d < best - 1e-6) { best = d; side = dx * (pz - a[1]) - dz * (px - a[0]); }
          }
          sea = side > 0;
        }
        if (sea && start < 0) start = c;
        if (!sea && start >= 0) { runs.push(r, start, c); start = -1; }
      }
    }
    out.sea = { x0: Math.round(x0), z0: Math.round(z0), cell: SEA_CELL, runs };
  }
  out.terrain = await buildTerrain(def, P, x0, z0, x1, z1);
  mkdirSync('data/surroundings', { recursive: true });
  const json = JSON.stringify(out);
  writeFileSync(`data/surroundings/${def.id}.json`, json);
  console.log(`  ${out.b.length} buildings, ${out.wood.length} woods, ${out.trees.length / 2} trees, ${out.barriers.length} barriers, ${out.land.runs.length / 4} ground runs, sea ${out.sea ? out.sea.runs.length / 3 + ' runs' : 'none'}, ${(json.length / 1024).toFixed(0)} KB`);
}

const want = process.argv.slice(2);
for (const def of TRACKS) if (!want.length || want.includes(def.id)) await build(def);
