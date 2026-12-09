// Builds data/surroundings/<id>.json: the real buildings, woods, water, sand and
// sea around each circuit, from OpenStreetMap (ODbL) via the Overpass API.
//
//   node tools/build-surroundings.mjs [trackId ...]
//
// tracks.js stores circuits in local metres (x = -east, z = north) without the
// origin it was projected from, so that origin is recovered here by fitting the
// source OSM trace (bacinger/f1-circuits) onto the stored points.
import { writeFileSync, mkdirSync } from 'node:fs';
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
  if (h > 0) return Math.min(h, 200);
  const lv = parseFloat(tags['building:levels']);
  if (lv > 0) return Math.min(lv * 3.2 + 1, 200);
  if (tags.building === 'grandstand') return 10;
  if (/^(house|detached|garage|garages|shed|hut|cabin|roof|carport)$/.test(tags.building)) return 6;
  return 9;
}

function classify(tags) {
  if (tags.building) return 'b';
  if (tags.natural === 'coastline') return 'coast';
  if (tags.landuse === 'forest' || tags.natural === 'wood') return 'wood';
  if (tags.natural === 'scrub' || tags.natural === 'heath') return 'scrub';
  if (tags.natural === 'water' || tags.landuse === 'reservoir' || tags.landuse === 'basin') return 'water';
  if (tags.natural === 'sand' || tags.natural === 'beach' || tags.natural === 'dune') return 'sand';
  return null;
}

async function build(def) {
  console.log(def.id);
  const P = await fitProjection(def);
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const [x, , z] of def.points) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
  x0 -= MARGIN; x1 += MARGIN; z0 -= MARGIN; z1 += MARGIN;
  const [la0, lo0] = P.inv(x0, z0), [la1, lo1] = P.inv(x1, z1);
  const bb = `${Math.min(la0, la1)},${Math.min(lo0, lo1)},${Math.max(la0, la1)},${Math.max(lo0, lo1)}`;
  const q = `[out:json][timeout:180];(
    nwr["building"](${bb});
    nwr["landuse"~"^(forest|reservoir|basin)$"](${bb});
    nwr["natural"~"^(wood|scrub|heath|water|sand|beach|dune)$"](${bb});
    way["natural"="coastline"](${bb});
  );out geom;`;
  const osm = await getJSON(OVERPASS, q);
  if (osm.remark) console.log("  overpass:", osm.remark);
  console.log("  bbox", bb, "elements", osm.elements.length);

  const out = { b: [], wood: [], scrub: [], water: [], sand: [], sea: null };
  const coast = [];
  const toXZ = (g) => g.map(p => P.fwd(p.lat, p.lon));
  for (const el of osm.elements) {
    const kind = classify(el.tags || {});
    if (!kind) continue;
    if (kind === 'coast') { coast.push(toXZ(el.geometry)); continue; }
    let rings = [];
    if (el.type === 'way' && el.geometry) rings = [el.geometry];
    else if (el.type === 'relation') rings = stitch(el.members.filter(m => m.role === 'outer' && m.geometry).map(m => m.geometry));
    for (const g of rings) {
      let r = toXZ(g);
      if (r.length > 3 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) r.pop();
      r = rdpRing(r, kind === 'b' ? 0.8 : 3);
      if (r.length < 3) continue;
      const A = area(r);
      if (kind === 'b') { if (A >= 25) out.b.push([Math.round(heightOf(el.tags) * 2) / 2, el.tags.building === 'grandstand' ? 1 : 0, ...flat(r)]); }
      else if (A >= 200) out[kind].push(flat(r));
    }
  }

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
  mkdirSync('data/surroundings', { recursive: true });
  const json = JSON.stringify(out);
  writeFileSync(`data/surroundings/${def.id}.json`, json);
  console.log(`  ${out.b.length} buildings, ${out.wood.length} woods, ${out.water.length} water, ${out.sand.length} sand, sea ${out.sea ? out.sea.runs.length / 3 + ' runs' : 'none'}, ${(json.length / 1024).toFixed(0)} KB`);
}

const want = process.argv.slice(2);
for (const def of TRACKS) if (!want.length || want.includes(def.id)) await build(def);
