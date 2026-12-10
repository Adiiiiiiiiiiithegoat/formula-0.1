// Sanity check that the OSM surroundings line up with the circuit:
// almost no building should sit on the road, no track sample in the sea, and
// nothing drawn over the road or run-off.
//   node tools/check-surroundings.mjs
import { existsSync, readFileSync } from 'node:fs';
import * as THREE from '../js/vendor/three.module.js';
import { TRACKS } from '../js/tracks.js';
import { Track } from '../js/track.js';
import { buildScenery } from '../js/scenery.js';

// Anything drawn over the drivable surface - road and run-off up to the barrier -
// is a slab you drive through (the green sheet at La Source, a grandstand inside the
// wall, a tree canopy over the kerb). Checks the scenery plus the track's own apron,
// every sample and every 1.5 m across, between 0.3 m and 4.5 m above the surface:
// higher than that is a bridge or the start gantry, which the car passes under.
function intrusions(t, scenery) {
  const tris = [], B = 20, grid = new Map(), M = new THREE.Matrix4(), v = new THREE.Vector3();
  const add = (pos, mat) => {
    for (let i = 0; i < pos.count; i += 3) {
      const tri = new Float32Array(9);
      for (let k = 0; k < 3; k++) { v.fromBufferAttribute(pos, i + k).applyMatrix4(mat); tri.set([v.x, v.y, v.z], k * 3); }
      const n = tris.push(tri) - 1;
      const xa = Math.floor(Math.min(tri[0], tri[3], tri[6]) / B), xb = Math.floor(Math.max(tri[0], tri[3], tri[6]) / B);
      const za = Math.floor(Math.min(tri[2], tri[5], tri[8]) / B), zb = Math.floor(Math.max(tri[2], tri[5], tri[8]) / B);
      if ((xb - xa) * (zb - za) > 400) continue;   // the flat ground plane, far below
      for (let x = xa; x <= xb; x++) for (let z = za; z <= zb; z++) {
        const key = x * 65536 + z;
        (grid.get(key) || grid.set(key, []).get(key)).push(n);
      }
    }
  };
  for (const G of [scenery, t.group]) {
    G.updateMatrixWorld(true);
    G.traverse(o => {
      if (!o.isMesh || (G === t.group && o.name !== 'apron')) return;
      const pos = (o.geometry.index ? o.geometry.toNonIndexed() : o.geometry).attributes.position;
      if (o.isInstancedMesh) for (let j = 0; j < o.count; j++) { o.getMatrixAt(j, M); add(pos, M.premultiply(o.matrixWorld)); }
      else add(pos, o.matrixWorld);
    });
  }
  let bad = 0;
  for (let i = 0; i < t.n; i++) {
    const eR = t.at(i, t.halfWidth).y, eL = t.at(i, -t.halfWidth).y, wR = t.terrainY(0, i, 1), wL = t.terrainY(0, i, -1);
    let hit = false;
    for (let o = -t.wallDist + 0.3; o <= t.wallDist - 0.3 && !hit; o += 1.5) {
      const p = t.at(i, o);
      let sy = p.y;   // the run-off strip runs straight from the road edge to the barrier foot
      if (o > t.halfWidth) sy = eR + (wR - eR) * (o - t.halfWidth) / t.runoff;
      if (o < -t.halfWidth) sy = eL + (wL - eL) * (-o - t.halfWidth) / t.runoff;
      for (const n of grid.get(Math.floor(p.x / B) * 65536 + Math.floor(p.z / B)) || []) {
        const [ax, ay, az, bx, by, bz, cx, cy, cz] = tris[n];
        const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
        if (Math.abs(d) < 1e-9) continue;
        const u = ((bz - cz) * (p.x - cx) + (cx - bx) * (p.z - cz)) / d, w = ((cz - az) * (p.x - cx) + (ax - cx) * (p.z - cz)) / d;
        if (u < 0 || w < 0 || u + w > 1) continue;
        const y = u * ay + w * by + (1 - u - w) * cy;
        if (y > sy + 0.3 && y < sy + 4.5) { hit = true; break; }
      }
    }
    if (hit) bad++;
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
  const covered = intrusions(t, buildScenery(t, d).group);
  const ok = onRoad <= Math.max(3, d.b.length * 0.01) && wet <= t.n * 0.02 && covered <= 2;
  // 20 m sea cells clip quayside stretches (Monaco harbour); 2 covered samples allowed where a
  // chicane's barriers overlap (Rettifilo): one apron foot sits 0.5 m over the other's outer run-off
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${def.id}: ${onRoad}/${d.b.length} building centres on the road, ${wet}/${t.n} track samples in the sea, ${covered} samples with scenery over the road or run-off`);
}
process.exit(bad ? 1 : 0);
