// Smoke check for the racing line and the runoff shoulder. Pure geometry, no
// WebGL - run with:  node test-track.mjs
import assert from 'node:assert/strict';
import { Track } from './js/track.js';
import { TRACKS } from './js/tracks.js';

const LINE_MARGIN = 1.5;   // must match track.js

for (const def of TRACKS) {
  const T = new Track(def);
  const tag = def.id;
  const maxOff = Math.max(0.5, T.halfWidth - LINE_MARGIN);

  // --- the line is a real line, not a centreline -----------------------------
  assert.ok(T.corners >= 4, `${tag}: only ${T.corners} corners found`);

  let lo = Infinity, hi = -Infinity;
  for (const o of T.lineOffset) { lo = Math.min(lo, o); hi = Math.max(hi, o); }
  assert.ok(lo >= -maxOff - 1e-3 && hi <= maxOff + 1e-3,
    `${tag}: line leaves the track (${lo.toFixed(2)}..${hi.toFixed(2)}, max ${maxOff.toFixed(2)})`);
  // it must actually use the width, on both sides - a centreline would be ~0
  assert.ok(hi > maxOff * 0.6 && lo < -maxOff * 0.6,
    `${tag}: line hugs the centre (${lo.toFixed(2)}..${hi.toFixed(2)} of ±${maxOff.toFixed(2)})`);

  // --- the centreline is evenly spaced, which everything downstream assumes ---
  let smin = Infinity, smax = 0;
  for (let i = 0; i < T.n; i++) {
    const d = T.pos[i].distanceTo(T.pos[(i + 1) % T.n]);
    smin = Math.min(smin, d); smax = Math.max(smax, d);
  }
  assert.ok(smin > 2.5 && smax < 6,
    `${tag}: centreline spacing ${smin.toFixed(2)}..${smax.toFixed(2)}m, expected ~4m`);

  // --- smooth: heading change per render sample ------------------------------
  // p99 is the real smoothness measure. The max is only a fold guard - the bug
  // this replaced folded the line back through itself at 166°, and the tightest
  // genuine hairpins (Fairmont, Red Bull turn 1) sit near 18° legitimately.
  const M = T.lineProg.length;
  assert.equal(M, T.n * 3, `${tag}: unexpected render sample count`);
  const pos = T.racingLineMesh.geometry.attributes.position.array;
  const mid = (q) => {                       // centre of the ribbon at sample q
    const o = q * 6;
    return [(pos[o] + pos[o + 3]) / 2, (pos[o + 2] + pos[o + 5]) / 2];
  };
  const angs = [];
  for (let q = 0; q < M; q++) {
    const p0 = mid((q - 1 + M) % M), p1 = mid(q), p2 = mid((q + 1) % M);
    const ax = p1[0] - p0[0], az = p1[1] - p0[1];
    const bx = p2[0] - p1[0], bz = p2[1] - p1[1];
    const la = Math.hypot(ax, az), lb = Math.hypot(bx, bz);
    angs.push(la < 1e-4 || lb < 1e-4 ? 0
      : Math.abs(Math.atan2(ax * bz - az * bx, ax * bx + az * bz)) * 180 / Math.PI);
  }
  angs.sort((a, b) => a - b);
  const p99 = angs[Math.floor(M * 0.99)], worst = angs[M - 1];
  assert.ok(p99 < 10, `${tag}: line is rough, p99 ${p99.toFixed(1)}° per sample`);
  assert.ok(worst < 25, `${tag}: kink or fold in the line, ${worst.toFixed(1)}° in one sample`);

  // --- colours are baked, finite, and not all one shade ----------------------
  T.racingLineMesh.visible = true;
  T.updateRacingLine(0, 0);                  // stationary: pure baked colours
  const col = T.racingLineMesh.geometry.attributes.color.array;
  let red = 0, green = 0;
  for (let q = 0; q < M; q++) {
    const o = q * 6;
    for (let t = 0; t < 3; t++) {
      const v = col[o + t];
      assert.ok(Number.isFinite(v) && v >= 0 && v <= 1, `${tag}: bad colour ${v}`);
    }
    if (col[o] > 0.7 && col[o + 1] < 0.5) red++;        // reddish
    if (col[o + 1] > 0.7 && col[o] < 0.5) green++;      // greenish
  }
  assert.ok(red > M * 0.02, `${tag}: no braking zones painted (${red}/${M} red)`);
  assert.ok(green > M * 0.05, `${tag}: no throttle zones painted (${green}/${M} green)`);

  // Arriving somewhere too fast must force red ahead of it. Probe round the lap
  // rather than from the line: at Monza there is honestly nothing to brake for
  // within the override's reach of the start/finish.
  let reacted = 0;
  for (let d = 0; d < T.length; d += T.length / 24) {
    T.updateRacingLine(d, 0);
    const base = T.racingLineMesh.geometry.attributes.color.array.slice();
    T.updateRacingLine(d, 95);
    if (T.racingLineMesh.geometry.attributes.color.array.some((v, i) => v !== base[i])) reacted++;
  }
  assert.ok(reacted > 12, `${tag}: line ignores driver speed (${reacted}/24 probes reacted)`);
  const dyn = T.racingLineMesh.geometry.attributes.color.array;

  // --- hiding it costs nothing ----------------------------------------------
  T.racingLineMesh.visible = false;
  const snapshot = dyn.slice();
  T.updateRacingLine(500, 40);
  assert.deepEqual(Array.from(dyn), Array.from(snapshot), `${tag}: recoloured while hidden`);

  // --- the runoff shoulder exists and meets the barrier foot -----------------
  const shoulders = T.group.children.filter(c => c.name === 'runoff');
  assert.equal(shoulders.length, 2, `${tag}: runoff shoulder missing`);
  for (let i = 0; i < T.n; i += 37) {
    assert.ok(Math.abs(T.terrainY(0, i) - T.wallL[i].y) < 1e-6,
      `${tag}: runoff does not meet the barrier foot at ${i}`);
  }

  console.log(`ok  ${tag.padEnd(13)} ${String(T.corners).padStart(2)} corners  `
    + `width ${lo.toFixed(1)}..${hi.toFixed(1)}m  `
    + `p99 ${p99.toFixed(1)}° max ${worst.toFixed(1)}°  `
    + `${(100 * red / M).toFixed(0)}% brake / ${(100 * green / M).toFixed(0)}% throttle`);
}
console.log('\nall tracks pass');
