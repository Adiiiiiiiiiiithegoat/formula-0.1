// Sanity check that the OSM surroundings line up with the circuit:
// almost no building should sit on the road, and no track sample in the sea.
//   node tools/check-surroundings.mjs
import { existsSync, readFileSync } from 'node:fs';
import * as THREE from '../js/vendor/three.module.js';
import { TRACKS } from '../js/tracks.js';
import { Track } from '../js/track.js';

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
  const ok = onRoad <= Math.max(3, d.b.length * 0.01) && wet <= t.n * 0.02;   // 20 m sea cells clip quayside stretches (Monaco harbour)
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${def.id}: ${onRoad}/${d.b.length} building centres on the road, ${wet}/${t.n} track samples in the sea`);
}
process.exit(bad ? 1 : 0);
