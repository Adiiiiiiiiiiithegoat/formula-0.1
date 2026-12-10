import * as THREE from './vendor/three.module.js';

// Deterministic PRNG so a track looks the same every session.
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}
const hash = (str) => { let h = 2166136261; for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };

const lam = (color) => new THREE.MeshLambertMaterial({ color, flatShading: true });

function instanced(geo, mat, count) {
  const m = new THREE.InstancedMesh(geo, mat, count);
  m.count = 0;
  m.frustumCulled = false;
  return m;
}

const TMP = new THREE.Object3D();
function place(mesh, pos, scale, rotY) {
  if (mesh.count >= mesh.instanceMatrix.count) return;
  TMP.position.copy(pos);
  TMP.scale.copy(scale);
  TMP.rotation.set(0, rotY, 0);
  TMP.updateMatrix();
  mesh.setMatrixAt(mesh.count++, TMP.matrix);
}

export function buildScenery(track, data = null) {
  const def = track.def;
  const g = new THREE.Group();
  const rand = rng(hash(def.id));
  const V = (x, y, z) => new THREE.Vector3(x, y, z);

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of track.pos) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z);
  }
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
  const radius = Math.max(maxX - minX, maxZ - minZ) / 2 + 140;
  const gy = track.groundY;

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(radius * 9, radius * 9), lam(def.ground));
  ground.rotation.x = -Math.PI / 2;
  // under real terrain the plane only fills the far distance, so it sits below all of it
  ground.position.set(cx, track.terrain ? terrainFloor(track) - 3 : gy - 0.05, cz);
  g.add(ground);

  // --- candidate prop sites, each sitting exactly on the rendered terrain ---
  const free = [];
  for (let i = 0; i < 9000; i++) {
    const a = rand() * Math.PI * 2;
    const r = (0.12 + 0.88 * Math.sqrt(rand())) * radius;
    const p = V(cx + Math.cos(a) * r, 0, cz + Math.sin(a) * r);
    const f = track.frame(p);
    const clear = Math.abs(f.offset) - track.wallDist;
    if (clear < 12) continue;
    // keep the pit straight clear so props never crowd the grandstands
    let ds = Math.abs(f.i - track.startIndex);
    ds = Math.min(ds, track.n - ds);
    if (ds < 34 && clear < 62) continue;
    if (clear > track.reachAt(f.i, Math.sign(f.offset)) * 1.05) continue;   // out on the flat ground plane
    p.y = track.terrainY(clear, f.i, Math.sign(f.offset));
    free.push({ p, clear });
  }
  // shuffle once, then consume in order - no index aliasing, no stacked props
  for (let i = free.length - 1; i > 0; i--) {
    const j = (rand() * (i + 1)) | 0;
    [free[i], free[j]] = [free[j], free[i]];
  }
  let cursor = 0;
  const take = (minClear) => {
    for (let n = 0; n < free.length; n++) {
      const f = free[(cursor + n) % free.length];
      if (f.clear >= minClear) { cursor = (cursor + n + 1) % free.length; return f; }
    }
    return null;
  };

  // real circuits enclose far more ground than the old half-scale ones, so prop
  // counts scale with area rather than being fixed
  const density = THREE.MathUtils.clamp((radius / 700) ** 2, 0.6, 3.2);
  const theme = def.scenery;
  if (free.length) {
    // a backdrop of peaks belongs at Spa and Spielberg, not on the Northamptonshire
    // flat, so it follows the circuit's real elevation range
    let relief = 0;
    for (const p of track.pos) relief = Math.max(relief, p.y);
    // real elevation brings its own hills; the cone backdrop is only for the generated landscape
    if (relief > 25 && theme !== 'city' && theme !== 'marina' && !track.terrain) addMountains(g, rand, cx, cz, radius, gy);
  }
  // The real surroundings from OpenStreetMap (tools/build-surroundings.mjs), or
  // generated themed props when a circuit has none.
  const themed = () => {
    if (!free.length) return;
    if (theme === 'forest' || theme === 'grass' || theme === 'hills') addWoodland(g, rand, take, theme, density);
    if (theme === 'dunes') addDunes(g, rand, take, density);
    if (theme === 'city' || theme === 'marina') addTownscape(g, rand, take, theme, cx, cz, radius, gy, density);
  };
  if (data) addRealSurroundings(g, track, data, rand);
  else themed();

  // real circuits already have their mapped grandstands; the generated ones would
  // stand at track height and poke out of the real hillside
  g.add(buildStartArea(track, !data));
  return { group: g, bounds: { cx, cz, radius, groundY: gy } };
}

// --- real surroundings (OpenStreetMap) ---------------------------------------

function terrainFloor(track) {
  let lo = Infinity;
  for (const g of [track.terrain.fine, track.terrain.coarse]) for (const v of g.h16) lo = Math.min(lo, v);
  return lo / 10 * track.ys;
}

// The real ground beyond the track's own apron, as two height-field meshes: a fine
// 20 m grid around the circuit and a coarse one out past the fog. Inside the apron
// the mesh tucks just under it, so the track's own terrain shows and they meet
// where the apron hands over.
//
// A 20 m triangle with one corner up a hillside and another tucked under the apron
// slopes straight across the road (La Source at Spa), so every cell that touches
// the apron is split into 4 m pieces, each corner placed by the same rule.
function addTerrainMeshes(g, track, probe, color) {
  const k = track.sc, mx = track.mx * k;
  const base = new THREE.Color(color), rock = new THREE.Color(0x8a8272), tmp = new THREE.Color();
  const shade = (x, z, slope) => {
    const n = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
    return tmp.copy(base).lerp(rock, THREE.MathUtils.clamp((slope - 0.35) * 2.5, 0, 1)).multiplyScalar(0.94 + (n - Math.floor(n)) * 0.1);
  };
  const height = (x, z, dem) => {
    const q = probe(x, z);
    return q.near ? q.y - (q.clear <= 0 ? 30 : 0.6) : dem ?? q.y;
  };

  // fine grid
  {
    const { x0, z0, cell, w, h, h16 } = track.terrain.fine;
    const X = (c) => (x0 + c * cell) * mx, Z = (r) => (z0 + r * cell) * k;
    // near: 1 under the apron, 2 within 30 m of the barrier (a whole cell could span the road)
    const ys = new Float32Array(w * h), near = new Uint8Array(w * h);
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      const i = r * w + c, q = probe(X(c), Z(r));
      near[i] = q.near ? (q.clear < 30 ? 2 : 1) : 0;
      ys[i] = q.near ? q.y - (q.clear <= 0 ? 30 : 0.6) : h16[i] / 10 * track.ys;
    }
    const pos = [], col = [];
    const quad = (A, B, C, D, slope) => {
      for (const v of [A, B, C, A, C, D]) {
        pos.push(v[0], v[1], v[2]);
        const t = shade(v[0], v[2], slope);
        col.push(t.r, t.g, t.b);
      }
    };
    const S = 5;   // 20 m / 5 = 4 m pieces next to the track
    for (let r = 0; r < h - 1; r++) for (let c = 0; c < w - 1; c++) {
      const i = r * w + c;
      const slope = Math.hypot(h16[i + 1] - h16[i], h16[i + w] - h16[i]) / 10 / cell;
      const n4 = [near[i], near[i + 1], near[i + w], near[i + w + 1]];
      // whole cells are fine on open ground and deep under a wide apron; split only
      // where open ground meets the apron, or the road is close
      if (n4.every(v => v === 0) || n4.every(v => v === 1)) {
        quad([X(c), ys[i], Z(r)], [X(c), ys[i + w], Z(r + 1)], [X(c + 1), ys[i + w + 1], Z(r + 1)], [X(c + 1), ys[i + 1], Z(r)], slope);
        continue;
      }
      const P = [];
      for (let a = 0; a <= S; a++) for (let b = 0; b <= S; b++) {
        const x = X(c + b / S), z = Z(r + a / S);
        P.push([x, height(x, z, track.demAt(x, z)), z]);
      }
      for (let a = 0; a < S; a++) for (let b = 0; b < S; b++) {
        const j = a * (S + 1) + b;
        quad(P[j], P[j + S + 1], P[j + S + 2], P[j + 1], slope);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, side: THREE.DoubleSide }));
    mesh.frustumCulled = false;
    mesh.name = 'terrain';
    g.add(mesh);
  }

  // coarse skirt: cells lying wholly inside the fine grid are left out, so it can
  // never reach the circuit (the fine grid runs 700 m past the lap on every side)
  {
    const f = track.terrain.fine, { x0, z0, cell, w, h, h16 } = track.terrain.coarse;
    const fxa = f.x0, fxb = f.x0 + (f.w - 1) * f.cell, fza = f.z0, fzb = f.z0 + (f.h - 1) * f.cell;
    const inFine = (sx, sz) => sx > fxa && sx < fxb && sz > fza && sz < fzb;
    const pos = [], col = [];
    const V = (c, r) => [(x0 + c * cell) * mx, h16[r * w + c] / 10 * track.ys, (z0 + r * cell) * k];
    for (let r = 0; r < h - 1; r++) for (let c = 0; c < w - 1; c++) {
      const sxa = x0 + c * cell, sza = z0 + r * cell;
      if (inFine(sxa, sza) && inFine(sxa + cell, sza) && inFine(sxa, sza + cell) && inFine(sxa + cell, sza + cell)) continue;
      const i = r * w + c, slope = Math.hypot(h16[i + 1] - h16[i], h16[i + w] - h16[i]) / 10 / cell;
      const A = V(c, r), B = V(c, r + 1), C = V(c + 1, r + 1), D = V(c + 1, r);
      for (const v of [A, B, C, A, C, D]) {
        pos.push(v[0], v[1] - 0.5, v[2]);   // a hair under the fine grid where they overlap
        const t = shade(v[0], v[2], slope);
        col.push(t.r, t.g, t.b);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, side: THREE.DoubleSide }));
    mesh.frustumCulled = false;
    mesh.name = 'skirt';
    g.add(mesh);
  }
}

// Ground cover classes from tools/build-surroundings.mjs (LAND), index -> colour
const LAND_COL = [0, 0xc4b870, 0x74ae4a, 0xb3afa4, 0xa5a199, 0x5b5e63, 0x4a4d52, 0xb59f78, 0xcdc3ab, 0xdccb96, 0x41723a, 0x8f8a80, 0xa29f98]
  .map(h => new THREE.Color(h));

// Walls get a repeating window grid; vertex colour tints the white parts.
function windowTexture() {
  if (typeof document === 'undefined') return null;   // node checks build scenery without a canvas
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, 64, 64);
  x.fillStyle = '#56687a'; x.fillRect(14, 16, 36, 32);
  x.fillStyle = '#7d93a8'; x.fillRect(14, 16, 36, 6);
  x.fillStyle = '#eef1f4'; x.fillRect(31, 16, 2, 32);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function addRealSurroundings(g, track, data, rand) {
  const k = track.sc || 1, mx = (track.mx || 1) * k;
  const ring = (flat, from = 0) => {
    const r = [];
    for (let i = from; i < flat.length; i += 2) r.push(new THREE.Vector2(flat[i] * mx, flat[i + 1] * k));
    return r;
  };

  // Ground height and distance outside the barrier at any point, matching how the
  // terrain ribbons are built. Nearest sample comes from a bucket grid: a full scan
  // per point is far too slow for the hundred thousand ground vertices.
  const B = 60, buckets = new Map();
  track.pos.forEach((p, i) => {
    const key = Math.floor(p.x / B) * 65536 + Math.floor(p.z / B);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(i);
  });
  const FAR = { clear: 1e9, y: track.groundY };
  const probe = (x, z) => {
    const bx = Math.floor(x / B), bz = Math.floor(z / B);
    let best = -1, bestD = Infinity;
    for (let r = 0; r <= 7; r++) {
      if (best >= 0 && (r - 1) * B > Math.sqrt(bestD)) break;
      for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) {
        if (Math.max(Math.abs(i), Math.abs(j)) !== r) continue;
        const list = buckets.get((bx + i) * 65536 + bz + j);
        if (list) for (const n of list) {
          const p = track.pos[n], d = (p.x - x) ** 2 + (p.z - z) ** 2;
          if (d < bestD) { bestD = d; best = n; }
        }
      }
    }
    if (best < 0) { const d = track.demAt(x, z); return d == null ? FAR : { clear: 1e9, y: d }; }
    const c = track.pos[best], rt = track.right[best];
    const offset = (x - c.x) * rt.x + (z - c.z) * rt.z;
    const clear = Math.abs(offset) - track.wallDist;
    // `near`: on the road or on the track's own apron, rather than open ground
    if (clear <= 0) return { clear, y: c.y, near: true, i: best, side: Math.sign(offset) };
    if (clear <= track.reachAt(best, Math.sign(offset))) return { clear, y: track.terrainY(clear, best, Math.sign(offset)), near: true, i: best, side: Math.sign(offset) };
    const d = track.demAt(x, z);
    return { clear, y: d ?? track.terrainY(clear, best, Math.sign(offset)) };
  };
  if (track.terrain) addTerrainMeshes(g, track, probe, track.def.ground);
  // A footprint is dropped if any point along its edges is on the circuit: a big
  // rectangle can have every corner clear and still span the road. Also catches
  // pit buildings that the estimated track widths put on the tarmac.
  const crossesTrack = (r) => {
    for (let i = 0; i < r.length; i++) {
      const a = r[i], c = r[(i + 1) % r.length], n = Math.max(1, Math.ceil(a.distanceTo(c) / 3));
      // on the tarmac itself, not merely in the (estimated) runoff
      for (let s = 0; s < n; s++) if (probe(a.x + (c.x - a.x) * s / n, a.y + (c.y - a.y) * s / n).clear < 1 - track.runoff) return true;
    }
    return false;
  };
  const inside = (r, x, z) => {
    let c = false;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      if ((r[i].y > z) !== (r[j].y > z) && x < (r[j].x - r[i].x) * (z - r[i].y) / (r[j].y - r[i].y) + r[i].x) c = !c;
    }
    return c;
  };

  // one merged, vertex-coloured mesh per kind keeps thousands of shapes to a few draw calls
  const merged = () => ({ pos: [], col: [], uv: [] });
  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  const tri = (m, c, ...v) => { for (const p of v) { m.pos.push(p.x, p.y, p.z); m.col.push(c.r, c.g, c.b); } };
  const flatPoly = (m, r, y, c) => {
    const ys = typeof y === 'function' ? r.map(y) : null;
    for (const [a, b, d] of THREE.ShapeUtils.triangulateShape(r, [])) {
      tri(m, c, V(r[a].x, ys ? ys[a] : y, r[a].y), V(r[b].x, ys ? ys[b] : y, r[b].y), V(r[d].x, ys ? ys[d] : y, r[d].y));
    }
  };
  const finish = (m, extra = {}, name = "") => {
    if (!m.pos.length) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(m.pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(m.col, 3));
    if (m.uv.length) geo.setAttribute('uv', new THREE.Float32BufferAttribute(m.uv, 2));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, side: THREE.DoubleSide, ...extra }));
    mesh.name = name;
    mesh.frustumCulled = false;
    g.add(mesh);
  };

  // --- ground cover: roads, car parks, fields, gravel, paths, painted onto the terrain
  if (data.land) {
    const { x0, z0, cell, w, runs } = data.land, m = merged();
    const corners = new Map();
    const corner = (row, c) => {
      const key = row * (w + 1) + c;
      let q = corners.get(key);
      if (!q) { q = probe((x0 + c * cell) * mx, (z0 + row * cell) * k); corners.set(key, q); }
      return q;
    };
    const tint = new THREE.Color();
    for (let i = 0; i < runs.length; i += 4) {
      const row = runs[i], c1 = runs[i + 2], base = LAND_COL[runs[i + 3]];
      if (!base) continue;
      for (let c = runs[i + 1]; c < c1;) {
        // full cell resolution near the circuit, where the terrain bends; coarser beyond
        const step = corner(row, c).clear > 80 ? Math.min(6, c1 - c) : 1;
        const e = c + step;
        const q = [corner(row, c), corner(row, e), corner(row + 1, e), corner(row + 1, c)];
        if (q.every(v => v.clear > 0.6)) {
          tint.copy(base).multiplyScalar(0.93 + rand() * 0.12);   // a little mottling, so areas don't read as flat paint
          const xa = (x0 + c * cell) * mx, xb = (x0 + e * cell) * mx, za = (z0 + row * cell) * k, zb = za + cell * k;
          const A = V(xa, q[0].y + 0.12, za), Bv = V(xb, q[1].y + 0.12, za), C = V(xb, q[2].y + 0.12, zb), D = V(xa, q[3].y + 0.12, zb);
          tri(m, tint, A, Bv, C); tri(m, tint, A, C, D);
        }
        c = e;
      }
    }
    finish(m, { polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }, "cover");
  }

  // --- sea (rasterised from the coastline by the build script) and lakes
  const flats = merged();
  if (data.sea) {
    const { x0, z0, cell, runs } = data.sea, c = new THREE.Color(0x2f8fbf);
    const y = track.terrain ? track.terrain.seaLevel * track.ys + 0.3 : track.groundY + 0.3;
    for (let i = 0; i < runs.length; i += 3) {
      const za = (z0 + runs[i] * cell) * k, zb = za + cell * k;
      // cell by cell, so the sea can dip under a quayside road that sits below sea level in the data
      for (let col = runs[i + 1]; col < runs[i + 2]; col++) {
        const xa = (x0 + col * cell) * mx, xb = (x0 + (col + 1) * cell) * mx;
        let yc = y;
        for (const [px, pz] of [[xa, za], [xb, za], [xa, zb], [xb, zb], [(xa + xb) / 2, (za + zb) / 2]]) {
          const q = probe(px, pz);
          if (q.near) yc = Math.min(yc, q.y - 0.6);
        }
        tri(flats, c, V(xa, yc, za), V(xb, yc, za), V(xb, yc, zb)); tri(flats, c, V(xa, yc, za), V(xb, yc, zb), V(xa, yc, zb));
      }
    }
  }
  const waterC = new THREE.Color(0x3b93c4);
  for (const f of data.water || []) {
    const r = ring(f);
    let x = 0, z = 0;
    for (const v of r) { x += v.x; z += v.y; }
    flatPoly(flats, r, probe(x / r.length, z / r.length).y + 0.3, waterC);
  }
  finish(flats, {}, "water");

  // --- buildings: windowed walls to their OSM height, pitched roofs on houses, raked grandstands
  const walls = merged(), roofs = merged(), stands = merged();
  const town = [0xe8d9bd, 0xdcc7a6, 0xf0e4d0, 0xcbb894, 0xe6cfae, 0xdfe6ec, 0xcfd8e0, 0xf3efe6].map(h => new THREE.Color(h));
  const tile = [new THREE.Color(0xa8654a), new THREE.Color(0x8e4f3a), new THREE.Color(0x5f646b)];
  const flatRoof = [new THREE.Color(0xb9b4ab), new THREE.Color(0xa7a49e), new THREE.Color(0xc6c2ba)];
  const seats = [0x2b6fd4, 0xd44b3f, 0xf2c400, 0x36b06a, 0xe8e8ea].map(h => new THREE.Color(h));
  const standWall = new THREE.Color(0x9aa3ad);
  for (const b of data.b || []) {
    const r = ring(b, 2), h = b[0], grand = b[1] & 1, pitched = b[1] & 2, minH = b[1] >> 3;
    if (minH < 5) {   // a footbridge high enough to clear the cars may span the road
      if (crossesTrack(r)) continue;
      // The run-off widths are estimates, so a pit building or grandstand can land
      // inside the barrier, where you'd drive through it: push those corners out to it.
      const area = Math.abs(THREE.ShapeUtils.area(r));
      for (const v of r) {
        const q = probe(v.x, v.y);
        if (q.clear < 1) v.addScaledVector(new THREE.Vector2(track.right[q.i].x, track.right[q.i].z), q.side * (1 - q.clear));
      }
      if (Math.abs(THREE.ShapeUtils.area(r)) < area * 0.4 || r.some(v => probe(v.x, v.y).clear < 0.5)) continue;
    }
    const qs = r.map(v => probe(v.x, v.y));
    const lo = Math.min(...qs.map(q => q.y)), hi = Math.max(...qs.map(q => q.y));
    // sunk into slopes rather than floating on them; raised decks start at their underside
    const y0 = minH ? hi + minH : lo - 1;

    if (grand) {
      // seating rises away from the track: low front edge, high back edge
      const cl = qs.map(q => q.clear), c0 = Math.min(...cl), c1 = Math.max(...cl);
      const top = r.map((v, i) => hi + 1.5 + Math.max(h - 1.5, 3) * (c1 - c0 > 1 ? (cl[i] - c0) / (c1 - c0) : 1));
      for (let i = 0; i < r.length; i++) {
        const a = r[i], c = r[(i + 1) % r.length], j = (i + 1) % r.length;
        tri(stands, standWall, V(a.x, y0, a.y), V(c.x, y0, c.y), V(c.x, top[j], c.y));
        tri(stands, standWall, V(a.x, y0, a.y), V(c.x, top[j], c.y), V(a.x, top[i], a.y));
      }
      flatPoly(stands, r, (v, i) => top[i], seats[(rand() * seats.length) | 0]);
      continue;
    }

    const y1 = hi + h, wc = town[(rand() * town.length) | 0];
    if (minH) flatPoly(roofs, r, y0, flatRoof[0]);   // the underside, seen from the road
    let u = 0;
    for (let i = 0; i < r.length; i++) {
      const a = r[i], c = r[(i + 1) % r.length], len = a.distanceTo(c);
      // one window bay per ~3.6 m of wall, one storey per 3.2 m from the ground up
      const ua = u / 3.6, ub = (u + len) / 3.6, va = (y0 - lo) / 3.2, vb = (y1 - lo) / 3.2;
      tri(walls, wc, V(a.x, y0, a.y), V(c.x, y0, c.y), V(c.x, y1, c.y)); walls.uv.push(ua, va, ub, va, ub, vb);
      tri(walls, wc, V(a.x, y0, a.y), V(c.x, y1, c.y), V(a.x, y1, a.y)); walls.uv.push(ua, va, ub, vb, ua, vb);
      u += len;
    }
    if (pitched) {
      let cx = 0, cz = 0;
      for (const v of r) { cx += v.x; cz += v.y; }
      cx /= r.length; cz /= r.length;
      const ridge = THREE.MathUtils.clamp(Math.sqrt(Math.abs(THREE.ShapeUtils.area(r))) * 0.3, 1.5, 5);
      const apex = V(cx, y1 + ridge, cz), rc = tile[(rand() * tile.length) | 0];
      for (let i = 0; i < r.length; i++) {
        const a = r[i], c = r[(i + 1) % r.length];
        tri(roofs, rc, V(a.x, y1, a.y), V(c.x, y1, c.y), apex);
      }
    } else flatPoly(roofs, r, y1, flatRoof[(rand() * flatRoof.length) | 0]);
  }
  const winTex = windowTexture();
  finish(walls, winTex ? { map: winTex } : {}, "walls");
  finish(roofs, {}, "roofs");
  finish(stands, {}, "stands");

  // --- woods and scrub: trees scattered inside each polygon, kept off the circuit
  const plant = (list, perM2, cap) => {
    const areas = list.map(f => Math.abs(THREE.ShapeUtils.area(ring(f))));
    const total = areas.reduce((a, b) => a + b, 0);
    const per = Math.min(perM2, cap / Math.max(total, 1));   // thin out the biggest forests
    const spots = [];
    list.forEach((f, n) => {
      const r = ring(f);
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const v of r) { x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); z0 = Math.min(z0, v.y); z1 = Math.max(z1, v.y); }
      const want = Math.round(areas[n] * per);
      for (let tries = 0, got = 0; got < want && tries < want * 6; tries++) {
        const x = x0 + rand() * (x1 - x0), z = z0 + rand() * (z1 - z0);
        if (!inside(r, x, z)) continue;
        const q = probe(x, z);
        if (q.clear < 10) continue;
        const s = V(x, q.y, z); s.clear = q.clear;
        spots.push(s); got++;
      }
    });
    return spots;
  };
  const trees = plant(data.wood || [], 1 / 90, 14000);
  // individually mapped trees and tree rows (avenues, hedgerows, paddock trees)
  const singles = [];
  for (let i = 0; i < (data.trees || []).length; i += 2) {
    const x = data.trees[i] * mx, z = data.trees[i + 1] * k, q = probe(x, z);
    if (q.clear > 3) { const s = V(x, q.y, z); s.clear = q.clear; singles.push(s); }
  }
  const N = trees.length + singles.length;
  if (N) {
    const trunk = instanced(new THREE.CylinderGeometry(0.32, 0.5, 1, 5), lam(0x5b4632), N);
    const pine = instanced(new THREE.ConeGeometry(1, 1, 7, 2), lam(0x2c6f33), N);
    const broad = instanced(new THREE.IcosahedronGeometry(1, 1), lam(0x3f9440), N);
    const broad2 = instanced(new THREE.IcosahedronGeometry(1, 1), lam(0x5aa84a), N);
    const grow = (b, h, kind) => {
      const w = Math.min(h * (0.3 + rand() * 0.16), (b.clear - 1) / 1.5);   // canopy stays behind the barrier
      place(trunk, V(b.x, b.y + h * 0.2, b.z), V(1, h * 0.4, 1), 0);
      if (kind < 0.45) place(pine, V(b.x, b.y + h * 0.66, b.z), V(w, h, w), rand() * 6.28);
      else place(kind < 0.75 ? broad : broad2, V(b.x, b.y + h * 0.72, b.z), V(w * 1.5, w * 1.35, w * 1.5), rand() * 6.28);
    };
    for (const b of trees) grow(b, 9 + rand() * 12, rand());
    for (const b of singles) grow(b, 7 + rand() * 7, 0.45 + rand() * 0.55);
    g.add(trunk); g.add(pine); g.add(broad); g.add(broad2);
  }
  const shrubs = plant(data.scrub || [], 1 / 60, 3000);
  if (shrubs.length) {
    const bush = instanced(new THREE.IcosahedronGeometry(1, 1), lam(0x6f8f45), shrubs.length);
    for (const b of shrubs) {
      const s = 0.8 + rand() * 1.4;
      place(bush, V(b.x, b.y + s * 0.4, b.z), V(s * 1.5, s, s * 1.5), rand() * 6.28);
    }
    g.add(bush);
  }

  // --- fences, walls, hedges and guard rails, in pieces of at most 8 m so they follow the ground
  const KIND = [
    { color: 0x8d949b, h: 2.0, t: 0.08 },   // fence
    { color: 0xc9bca3, h: 2.2, t: 0.45 },   // wall
    { color: 0x3f7a35, h: 1.7, t: 1.2 },    // hedge
    { color: 0xb8bec6, h: 0.8, t: 0.25 },   // guard rail
  ];
  const pieces = KIND.map(() => []);
  for (const b of data.barriers || []) {
    const r = ring(b, 1), spec = KIND[b[0]];
    for (let i = 1; i < r.length; i++) {
      const a = r[i - 1], c = r[i], len = a.distanceTo(c), n = Math.ceil(len / 8);
      for (let s = 0; s < n; s++) {
        const x = a.x + (c.x - a.x) * (s + 0.5) / n, z = a.y + (c.y - a.y) * (s + 0.5) / n, q = probe(x, z);
        if (q.clear < 4.5) continue;   // the circuit has its own barriers; 4.5 keeps a whole 8 m piece behind them
        pieces[b[0]].push([V(x, q.y + spec.h / 2, z), V(spec.t, spec.h, len / n + 0.05), Math.atan2(c.x - a.x, c.y - a.y)]);
      }
    }
  }
  pieces.forEach((list, i) => {
    if (!list.length) return;
    const m = instanced(new THREE.BoxGeometry(1, 1, 1), lam(KIND[i].color), list.length);
    for (const [p, s, yaw] of list) place(m, p, s, yaw);
    g.add(m);
  });
}

// --- backdrop ---------------------------------------------------------------

function addMountains(g, rand, cx, cz, radius, gy) {
  const N = 44;
  const rock = instanced(new THREE.ConeGeometry(1, 1, 5, 1), lam(0x74879a), N);
  const snow = instanced(new THREE.ConeGeometry(1, 1, 5, 1), lam(0xf4f8fb), N);
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 + (rand() - 0.5) * 0.12;
    // well beyond the circuit, and never taller than the horizon can carry, so
    // they read as a backdrop instead of walling the track in
    const r = radius * (2.1 + rand() * 1.3);
    const h = Math.min(radius * 0.5, 120 + rand() * 230), w = h * (0.9 + rand() * 0.8);
    const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
    // a cone's origin is its centre, so the base only meets the ground at gy + h/2
    place(rock, new THREE.Vector3(x, gy + h / 2 - 6, z), new THREE.Vector3(w, h, w), rand() * 6.28);
    if (h > 210) {
      const cap = 0.2;
      place(snow, new THREE.Vector3(x, gy + h - 6 - h * cap / 2, z),
        new THREE.Vector3(w * cap, h * cap, w * cap), 0);
    }
  }
  g.add(rock);
  if (snow.count) g.add(snow);
}

// --- themes -----------------------------------------------------------------

function addWoodland(g, rand, take, theme, density) {
  const N = Math.round((theme === 'forest' ? 1100 : 620) * density);
  const trunk = instanced(new THREE.CylinderGeometry(0.32, 0.5, 1, 5), lam(0x5b4632), N);
  const pine = instanced(new THREE.ConeGeometry(1, 1, 7, 2), lam(0x2c6f33), N);
  const broad = instanced(new THREE.IcosahedronGeometry(1, 1), lam(0x3f9440), N);
  const broad2 = instanced(new THREE.IcosahedronGeometry(1, 1), lam(0x54a94b), N);
  const NB = Math.round(320 * density);
  const bush = instanced(new THREE.IcosahedronGeometry(1, 1), lam(0x487f3c), NB);

  // trees arrive in clumps rather than an even sprinkle - reads far less synthetic
  let planted = 0;
  while (planted < N) {
    const seed = take(16);
    if (!seed) break;
    const clump = 3 + ((rand() * 7) | 0);
    const spread = 9 + rand() * 16;
    for (let k = 0; k < clump && planted < N; k++, planted++) {
      const dx = (rand() - 0.5) * spread * 2, dz = (rand() - 0.5) * spread * 2;
      const h = 6 + rand() * 10, w = h * (0.3 + rand() * 0.16);
      const b = new THREE.Vector3(seed.p.x + dx, seed.p.y, seed.p.z + dz);
      place(trunk, new THREE.Vector3(b.x, b.y + h * 0.2, b.z), new THREE.Vector3(1, h * 0.4, 1), 0);
      const roll = rand();
      if (roll < 0.5) place(pine, new THREE.Vector3(b.x, b.y + h * 0.66, b.z), new THREE.Vector3(w, h, w), rand() * 6.28);
      else if (roll < 0.78) place(broad, new THREE.Vector3(b.x, b.y + h * 0.72, b.z), new THREE.Vector3(w * 1.5, w * 1.35, w * 1.5), rand() * 6.28);
      else place(broad2, new THREE.Vector3(b.x, b.y + h * 0.74, b.z), new THREE.Vector3(w * 1.35, w * 1.5, w * 1.35), rand() * 6.28);
    }
  }
  for (let i = 0; i < NB; i++) {
    const f = take(14);
    if (!f) break;
    const s = 0.7 + rand() * 1.1;
    place(bush, new THREE.Vector3(f.p.x + (rand() - 0.5) * 18, f.p.y + s * 0.5, f.p.z + (rand() - 0.5) * 18),
      new THREE.Vector3(s * 1.5, s, s * 1.5), rand() * 6.28);
  }
  g.add(trunk); g.add(pine); g.add(broad); g.add(broad2); g.add(bush);
}

function addDunes(g, rand, take, density) {
  // no mountains on a North Sea coast: the horizon is dune ridges and marram grass
  const ND = Math.round(240 * density), NS = Math.round(200 * density), NT = Math.round(520 * density);
  const dune = instanced(new THREE.IcosahedronGeometry(1, 1), lam(0xd9c894), ND);
  const sand = instanced(new THREE.IcosahedronGeometry(1, 0), lam(0xcbb682), NS);
  const tuft = instanced(new THREE.ConeGeometry(1, 1, 4, 1), lam(0x9aa860), NT);
  for (let i = 0; i < ND; i++) {
    const f = take(20);
    if (!f) break;
    const s = 7 + rand() * 15;
    // buried past half depth so a dune reads as a swell, not a ball on the grass
    place(dune, new THREE.Vector3(f.p.x, f.p.y - s * 0.62, f.p.z),
      new THREE.Vector3(s * 1.9, s, s * 1.5), rand() * 6.28);
  }
  for (let i = 0; i < NS; i++) {
    const f = take(14);
    if (!f) break;
    const s = 3 + rand() * 7;
    place(sand, new THREE.Vector3(f.p.x, f.p.y - s * 0.55, f.p.z), new THREE.Vector3(s * 2, s, s * 1.6), rand() * 6.28);
  }
  for (let i = 0; i < NT; i++) {
    const f = take(13);
    if (!f) break;
    const h = 1.5 + rand() * 2.2;
    place(tuft, new THREE.Vector3(f.p.x + (rand() - 0.5) * 22, f.p.y + h * 0.5, f.p.z + (rand() - 0.5) * 22),
      new THREE.Vector3(1.1, h, 1.1), rand() * 6.28);
  }
  g.add(dune); g.add(sand); g.add(tuft);
}

function addTownscape(g, rand, take, theme, cx, cz, radius, gy, density) {
  const palette = theme === 'city'
    ? [0xe8d9bd, 0xdcc7a6, 0xf0e4d0, 0xcbb894, 0xe6cfae]
    : [0xf0ece2, 0xdfe6ec, 0xe8dccb, 0xcfd8e0];
  const per = Math.round(70 * density);
  const blocks = palette.map(c => instanced(new THREE.BoxGeometry(1, 1, 1), lam(c), per));
  const roofs = instanced(new THREE.BoxGeometry(1, 1, 1), lam(0xa8654a), palette.length * per);
  for (let i = 0; i < palette.length * per; i++) {
    const f = take(9);
    if (!f) break;
    const m = blocks[i % blocks.length];
    if (m.count >= per) continue;
    const h = theme === 'city' ? 14 + rand() * 52 : 8 + rand() * 24;
    // a block can only be as wide as the gap it stands in, or it overhangs the road
    const room = Math.max(6, (f.clear - 3) * 1.5);
    const w = Math.min(room, 11 + rand() * 20), d = Math.min(room, 11 + rand() * 20);
    const rot = rand() * 6.28;
    place(m, new THREE.Vector3(f.p.x, f.p.y + h / 2, f.p.z), new THREE.Vector3(w, h, d), rot);
    place(roofs, new THREE.Vector3(f.p.x, f.p.y + h + 0.5, f.p.z), new THREE.Vector3(w + 1.2, 1, d + 1.2), rot);
  }
  blocks.forEach(b => g.add(b));
  g.add(roofs);

  const water = new THREE.Mesh(new THREE.PlaneGeometry(radius * 3.2, radius * 1.8),
    new THREE.MeshLambertMaterial({ color: 0x2f8fbf, flatShading: true }));
  water.rotation.x = -Math.PI / 2;
  water.position.set(cx + radius * 1.5, gy + 0.25, cz - radius * 0.5);
  g.add(water);

  const hull = instanced(new THREE.BoxGeometry(1, 1, 1), lam(0xf6f7f9), 44);
  const mast = instanced(new THREE.BoxGeometry(1, 1, 1), lam(0xdfe3e8), 44);
  for (let i = 0; i < 44; i++) {
    const p = new THREE.Vector3(cx + radius * (0.95 + rand() * 0.85), gy + 1.1, cz - radius * (rand() * 0.9));
    const l = 8 + rand() * 18, rot = rand() * 6.28;
    place(hull, p, new THREE.Vector3(l * 0.32, 2.2, l), rot);
    place(mast, new THREE.Vector3(p.x, p.y + 7, p.z), new THREE.Vector3(0.5, 12, 0.5), rot);
  }
  g.add(hull); g.add(mast);
}

// --- start/finish furniture -------------------------------------------------

// Grandstands are swept ALONG the centreline rather than dropped in as one long
// straight box: a straight box beside a curving pit straight cuts across the road.
function buildStartArea(track, withStands = true) {
  const g = new THREE.Group();
  if (withStands) addStartStands(g, track);
  addGantry(g, track);
  return g;
}

function addStartStands(g, track) {
  const n = track.n;
  const seatCols = [0x2b6fd4, 0xd44b3f, 0xf2c400, 0x36b06a];
  const SEG = 4;                       // centreline samples per stand section
  const spans = [[-30, -8], [-4, 18]]; // index offsets from the start line

  const segCount = spans.length * 2 * Math.ceil(26 / SEG) + 8;
  const tiers = seatCols.map(c => instanced(new THREE.BoxGeometry(1, 1, 1), lam(c), segCount * 2));
  const backs = instanced(new THREE.BoxGeometry(1, 1, 1), lam(0x9aa3ad), segCount);
  const roofs = instanced(new THREE.BoxGeometry(1, 1, 1), lam(0xd6dbe1), segCount);
  const facia = instanced(new THREE.BoxGeometry(1, 1, 1), lam(0xffa519), segCount);
  const posts = instanced(new THREE.BoxGeometry(1, 1, 1), lam(0xb8bec6), segCount);

  let block = 0;
  for (const side of [-1, 1]) {
    for (const [from, to] of spans) {
      block++;
      for (let k = from; k < to; k += SEG) {
        const i = ((track.startIndex + k) % n + n) % n;
        const p = track.pos[i], r = track.right[i], t = track.tan[i];
        const yaw = Math.atan2(t.x, t.z);
        const len = SEG * 4.1;
        const at = (lat, h) => new THREE.Vector3()
          .copy(p).addScaledVector(r, side * (track.wallDist + 15 + lat)).setY(p.y - 0.4 + h);

        for (let s = 0; s < 5; s++) {
          const m = tiers[(block + s) % tiers.length];
          place(m, at(-3.4 + s * 1.9, 0.55 + s * 1.35), new THREE.Vector3(2.0, 1.1, len), yaw);
        }
        place(backs, at(5.4, 3.7), new THREE.Vector3(1.2, 7.4, len), yaw);
        place(roofs, at(1.6, 10.4), new THREE.Vector3(8, 0.5, len), yaw);
        place(facia, at(-2.2, 10.0), new THREE.Vector3(0.4, 1.1, len), yaw);
        place(posts, at(-2.2, 5.1), new THREE.Vector3(0.5, 10.2, len * 0.12), yaw);
      }
    }
  }
  tiers.forEach(t => g.add(t));
  g.add(backs); g.add(roofs); g.add(facia); g.add(posts);
}

function addGantry(g, track) {
  // start gantry over the line
  const gi = track.startIndex;
  const p = track.pos[gi], t = track.tan[gi];
  const gantry = new THREE.Group();
  gantry.position.set(p.x, p.y, p.z);
  gantry.rotation.y = Math.atan2(t.x, t.z);
  const w = track.halfWidth + 2.5;
  for (const s of [-1, 1]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(1.4, 9, 1.4), lam(0xe8e8ea));
    leg.position.set(s * w, 4.5, 0);
    gantry.add(leg);
  }
  const beam = new THREE.Mesh(new THREE.BoxGeometry(w * 2 + 1.4, 1.8, 1.6), lam(0xe8e8ea));
  beam.position.set(0, 9.4, 0);
  gantry.add(beam);
  const board = new THREE.Mesh(new THREE.BoxGeometry(w * 0.85, 1.9, 0.35), lam(0x1b1e24));
  board.position.set(0, 8.0, -0.85);
  gantry.add(board);
  const boardTrim = new THREE.Mesh(new THREE.BoxGeometry(w * 0.85, 0.3, 0.45), lam(0xffa519));
  boardTrim.position.set(0, 7.0, -0.85);
  gantry.add(boardTrim);
  g.add(gantry);
}

// Five-light start gantry rig. Returns { group, set(count), off() }.
export function buildStartLights(track) {
  const gi = (track.startIndex + 3) % track.n;
  const p = track.pos[gi], t = track.tan[gi];
  const group = new THREE.Group();
  group.position.set(p.x, p.y + 13.6, p.z);
  group.rotation.y = Math.atan2(t.x, t.z);
  const housing = new THREE.Mesh(new THREE.BoxGeometry(17, 3.4, 0.8), lam(0x14161a));
  group.add(housing);
  const bulbs = [];
  for (let i = 0; i < 5; i++) {
    const m = new THREE.MeshBasicMaterial({ color: 0x3a1414 });
    const b = new THREE.Mesh(new THREE.SphereGeometry(1.15, 12, 9), m);
    b.position.set(-6 + i * 3, 0, -0.6);
    group.add(b);
    bulbs.push(m);
  }
  return {
    group,
    set(count) { bulbs.forEach((m, i) => m.color.setHex(i < count ? 0xff2a1a : 0x3a1414)); },
    off() { bulbs.forEach(m => m.color.setHex(0x3a1414)); },
  };
}
