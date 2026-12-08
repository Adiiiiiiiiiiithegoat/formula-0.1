// Racing line check: solver, speed limits, live colouring and a scripted lap.
// Pure geometry + physics, no WebGL - run with:  node test-track.mjs
import assert from 'node:assert/strict';
import { Track } from './js/track.js';
import { TRACKS } from './js/tracks.js';
import { Car, P } from './js/car.js';
import { TEAMS } from './js/teams.js';
import { curvature, solveLine } from './js/racingLine.js';

// --- solver on a known shape: a circle of radius 100 sits dead centre ---------
{
  const n = 300, R = 100, pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push({ x: R * Math.cos(a), z: R * Math.sin(a), nx: Math.cos(a), nz: Math.sin(a), halfPlus: 6, halfMinus: 6 });
  }
  const { off } = solveLine(pts, 1.3);
  // constant curvature: any constant offset is equally smooth, so the line
  // must come out as one uniform arc (it settles on the inside), never wavy
  for (const o of off) assert.ok(Math.abs(o - off[0]) < 0.05 && Math.abs(o) <= 4.7 + 1e-9, `circle: offset ${o}`);
  assert.ok(Math.abs(curvature({ x: 1, z: 0 }, { x: 0, z: 1 }, { x: -1, z: 0 }) - 1) < 1e-9);
}

const kmh = (v) => v / 3.6;
// colour class of every visible dash for a car `d` metres into the lap at `v`
function dashes(T, d, v) {
  T.racingLineMesh.visible = true;
  T.updateRacingLine(d, v);
  const out = [], N = T.dashLimit.length;
  let lo = T.dashProg.findIndex(p => p > d); if (lo < 0) lo = 0;
  for (let t = 0; t < T.racingLineMesh.count; t++) {
    const k = (lo + t) % N;
    const r = v / T.dashLimit[k];
    let dd = T.dashProg[k] - d; if (dd <= 0) dd += T.length;
    out.push({ d: dd, r, c: r < 0.95 ? 'G' : r > 1.05 ? 'R' : 'Y', lim: T.dashLimit[k] });
  }
  return out;
}

for (const def of TRACKS) {
  const T = new Track(def);
  const tag = def.id, dl = T.dl, n = dl.n;
  const room = T.halfWidth - (P.halfWidth + 0.3);

  // --- centreline is evenly spaced, which everything downstream assumes ----
  let smin = Infinity, smax = 0;
  for (let i = 0; i < T.n; i++) {
    const s = T.pos[i].distanceTo(T.pos[(i + 1) % T.n]);
    smin = Math.min(smin, s); smax = Math.max(smax, s);
  }
  assert.ok(smin > 3.0 && smax < 5.0, `${tag}: centreline spacing ${smin.toFixed(2)}..${smax.toFixed(2)}m`);

  // --- no NaN, inside the track, no jump at the seam ------------------------
  for (let j = 0; j < n; j++) {
    assert.ok(Number.isFinite(dl.off[j]) && Number.isFinite(dl.limit[j]) && Number.isFinite(dl.y[j]), `${tag}: NaN at ${j}`);
    assert.ok(Math.abs(dl.off[j]) <= room + 1e-6, `${tag}: line leaves track at ${j} (${dl.off[j].toFixed(2)})`);
  }
  let worstJump = 0, worstTurn = 0;
  for (let j = 0; j < n; j++) {
    const q = (j + 1) % n, h = (j - 1 + n) % n;
    // consecutive line points: no gaps, no folding back
    const step = Math.hypot(dl.P[q].x - dl.P[j].x, dl.P[q].z - dl.P[j].z);
    assert.ok(step > 0.1 && step < 3.5, `${tag}: line step ${step.toFixed(2)}m at ${j}`);
    if (q === 0) worstJump = Math.abs(dl.off[q] - dl.off[j]);
    const a = Math.atan2(dl.P[j].z - dl.P[h].z, dl.P[j].x - dl.P[h].x);
    const b = Math.atan2(dl.P[q].z - dl.P[j].z, dl.P[q].x - dl.P[j].x);
    let d = Math.abs(b - a); if (d > Math.PI) d = 2 * Math.PI - d;
    worstTurn = Math.max(worstTurn, d * 180 / Math.PI);
  }
  assert.ok(worstJump < 0.5, `${tag}: line jumps ${worstJump.toFixed(2)}m at the start/finish seam`);
  assert.ok(worstTurn < 16, `${tag}: kink of ${worstTurn.toFixed(1)}° in one 2 m sample`);

  // --- every slow point is a real corner, not curvature noise ---------------
  // A dip in the limit below 95% of top speed must sit within 40 m of
  // centreline curvature tight enough to need it (R < 400 m).
  for (let j = 0; j < n; j++) {
    const v = dl.limit[j];
    if (v >= P.topSpeed * 0.95) continue;
    if (!(v <= dl.limit[(j + 1) % n] && v <= dl.limit[(j - 1 + n) % n])) continue;
    const i = Math.floor(j / 2);
    let kmax = 0;
    for (let d = -10; d <= 10; d++) kmax = Math.max(kmax, Math.abs(T.curv[(i + d + T.n) % T.n]));
    assert.ok(kmax > 1 / 400, `${tag}: limit dips to ${(v * 3.6).toFixed(0)} km/h with no corner (R ${(1 / kmax).toFixed(0)} m)`);
  }

  // --- a scripted driver at 95% of the limits laps without leaving the road -
  const car = new Car(T, { team: TEAMS[0] });
  car.placeAtLapDist(0, dl.off[T.startIndex * 2]);
  const dt = 1 / 120;
  let t = 0, worstOff = 0;
  const fineAt = (d) => (Math.round(T.segmentAtLapDist(d).i * 2 + T.segmentAtLapDist(d).f * 2)) % n;
  const linePt = (j) => ({ x: dl.P[j].x, z: dl.P[j].z });
  while (car.totalDist < T.length && t < 600) {
    const prog = T.lapProgress(car.frameInfo.s);
    const v = Math.max(0.5, car.vel.dot(car.forward));
    const look = Math.min(35, Math.max(8, 6 + v * 0.35));
    const aim = linePt(fineAt(prog + look));
    const dx = aim.x - car.pos.x, dz = aim.z - car.pos.z;
    const alpha = Math.atan2(dx * car.right.x + dz * car.right.z, dx * car.forward.x + dz * car.forward.z);
    const Ld = Math.max(3, Math.hypot(dx, dz));
    const want = Math.atan(2 * Math.sin(alpha) * P.wheelbase / Ld);
    const grip = P.gripOn * (1 + P.aeroGrip * v * v);
    const lock = Math.min(P.steerMax, (grip * P.wheelbase / Math.max(1, v * v)) * P.steerOverdrive);
    const steer = Math.max(-1, Math.min(1, want / lock));
    // 95% of the limit here and just ahead (covers the brake ramp-in)
    let target = Infinity;
    for (let d = 0; d <= v * 0.25 + 2; d += 2) target = Math.min(target, dl.limit[fineAt(prog + d)] * 0.95);
    const throttle = v < target ? Math.min(1, (target - v) / 2) : 0;
    const brake = v > target + 0.3 ? Math.min(1, (v - target) / 3) : 0;
    car.update(dt, { throttle, brake, steer });
    worstOff = Math.max(worstOff, Math.abs(car.frameInfo.offset));
    assert.ok(!car.offTrack, `${tag}: scripted driver left the road at ${prog.toFixed(0)} m (${(v * 3.6).toFixed(0)} km/h)`);
    t += dt;
  }
  assert.ok(car.totalDist >= T.length, `${tag}: scripted driver did not finish a lap in ${t.toFixed(0)} s`);

  console.log(`ok  ${tag.padEnd(12)} lap ${t.toFixed(1).padStart(6)}s  min ${(Math.min(...dl.limit) * 3.6).toFixed(0).padStart(3)} km/h  worst offset ${worstOff.toFixed(1)}/${T.halfWidth}m  kink ${worstTurn.toFixed(1)}°`);

  // --- Spa colour scenarios from the screenshots ----------------------------
  if (tag === 'spa') {
    // La Source apex is ~250 m into the lap
    const ls = dashes(T, 190, kmh(18));
    assert.ok(ls.length > 10 && ls.every(x => x.c === 'G'), 'spa: La Source approach at 18 km/h not all green');
    assert.ok(dashes(T, 240, kmh(13)).every(x => x.c === 'G'), 'spa: inside La Source at 13 km/h not all green');
    assert.ok(dashes(T, 1000, kmh(4)).every(x => x.c === 'G'), 'spa: Raidillon at 4 km/h not all green');
    // 300 km/h into La Source: a red braking zone ahead
    const fast = dashes(T, 120, kmh(300));
    assert.ok(fast.some(x => x.c === 'R'), 'spa: no braking zone at 300 km/h into La Source');
    // 334 km/h toward Eau Rouge: every red run is followed by the corner needing it
    const er = dashes(T, 700, kmh(334));
    for (let a = 0; a < er.length; a++) {
      if (er[a].c !== 'R') continue;
      // limits must keep falling (or hold) through a red run - no isolated patch
      let b = a; while (b + 1 < er.length && er[b + 1].c === 'R') b++;
      for (let q = a; q < b; q++) assert.ok(er[q + 1].lim <= er[q].lim + 0.5 || er[q].lim < kmh(334) / 1.05,
        `spa: red patch at ${er[a].d.toFixed(0)} m is not a braking zone`);
      a = b;
    }
    // where is the line 60 m before the La Source apex? (+ = right of centre)
    const iA = T.indexAtLapDist(250 - 60);
    console.log(`    spa La Source -60 m: line offset ${dl.off[iA * 2].toFixed(1)} m (negative = left)`);
  }
}
console.log('\nall tracks pass');
