// Sanity check that the OSM surroundings line up with the circuit:
// almost no building should sit on the road, and no track sample in the sea.
//   node tools/check-surroundings.mjs
import { existsSync, readFileSync } from 'node:fs';
import * as THREE from '../js/vendor/three.module.js';
import { TRACKS } from '../js/tracks.js';
import { Track } from '../js/track.js';
import { buildScenery } from '../js/scenery.js';

// Terrain that sits above the road anywhere across its width covers it (the
// green slab over La Source): sample the tarmac every sample and 1.5 m across.
function roadCovered(t, group) {
  const tris = [], B = 25, grid = new Map();
  group.traverse(o => {
    if (!o.isMesh || o.isInstancedMesh || !o.geometry.attributes.color || o.geometry.attributes.uv) return;
    const p = o.geometry.attributes.position.array;
    for (let i = 0; i < p.length; i += 9) {
      const tri = p.subarray(i, i + 9), n = tris.push(tri) - 1;
      const xa = Math.floor(Math.min(tri[0], tri[3], tri[6]) / B), xb = Math.floor(Math.max(tri[0], tri[3], tri[6]) / B);
      const za = Math.floor(Math.min(tri[2], tri[5], tri[8]) / B), zb = Math.floor(Math.max(tri[2], tri[5], tri[8]) / B);
      for (let x = xa; x <= xb; x++) for (let z = za; z <= zb; z++) {
        const key = x * 65536 + z;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(n);
      }
    }
  });
  let bad = 0;
  for (let i = 0; i < t.n; i++) {
    for (let o = -t.halfWidth; o <= t.halfWidth; o += 1.5) {
      const p = t.at(i, o), list = grid.get(Math.floor(p.x / B) * 65536 + Math.floor(p.z / B)) || [];
      let hit = false;
      for (const n of list) {
        const [ax, ay, az, bx, by, bz, cx, cy, cz] = tris[n];
        const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
        if (Math.abs(d) < 1e-9) continue;
        const u = ((bz - cz) * (p.x - cx) + (cx - bx) * (p.z - cz)) / d, v = ((cz - az) * (p.x - cx) + (ax - cx) * (p.z - cz)) / d;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const y = u * ay + v * by + (1 - u - v) * cy;
        if (y > p.y + 0.3 && y < p.y + 4) { hit = true; break; }   // higher than 4 m is a bridge the car passes under
      }
      if (hit) { bad++; break; }
    }
  }
  return bad;
}

let bad = 0;
for (const def of TRACKS) {
  const file = `data/surroundings/${def.id}.json`;
  if (!existsSync(file)) { console.log(`${def.id}: no data`); continue; }
  const d = JSON.parse(readFileSync(file, 'utf8'));
  const t = new Track(def, d.terrain), k = t.sc, mx = t.mx * k, P = new THREE.Vector3();
  let onRoad = 0;
  for (const b of d.b) {
    let x = 0, z = 0, n = 0;
    for (let i = 2; i < b.length; i += 2, n++) { x += b[i] * mx; z += b[i + 1] * k; }
    const f = t.frame(P.set(x / n, 0, z / n));
    if (Math.abs(f.offset) < t.halfWidth) onRoad++;
  }
  let wet = 0;
  if (d.sea) {
    const { x0, z0, cell, runs } = d.sea;
    for (const p of t.pos) {
      const r = Math.floor((p.z / k - z0) / cell), c = Math.floor((p.x / mx - x0) / cell);
      for (let i = 0; i < runs.length; i += 3) if (runs[i] === r && c >= runs[i + 1] && c < runs[i + 2]) { wet++; break; }
    }
  }
  const covered = roadCovered(t, buildScenery(t, d).group);
  const ok = onRoad <= Math.max(3, d.b.length * 0.01) && wet <= t.n * 0.02 && covered === 0;   // 20 m sea cells clip quayside stretches (Monaco harbour)
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${def.id}: ${onRoad}/${d.b.length} building centres on the road, ${wet}/${t.n} track samples in the sea, ${covered} samples with ground over the road`);
}
process.exit(bad ? 1 : 0);
