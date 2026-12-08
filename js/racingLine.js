// Driven racing line: a curvature-smoothing path solver plus a speed-limit
// profile. Pure maths, no three.js, so it runs (and is tested) in Node.
//
// pts: closed loop, evenly spaced, NO duplicated last point.
// Each: { x, z, nx, nz, halfPlus, halfMinus }
//   tangent (tx, tz) = normalised (next - previous), in XZ only
//   normal  (nx, nz) = (-tz, tx)
//   halfPlus / halfMinus = metres from centreline to track edge
//   on the +normal / -normal side
// Offsets and curvature are positive towards +normal.

export function curvature(a, b, c) {
  const abx = b.x - a.x, abz = b.z - a.z;
  const bcx = c.x - b.x, bcz = c.z - b.z;
  const acx = c.x - a.x, acz = c.z - a.z;
  const d = Math.hypot(abx, abz) * Math.hypot(bcx, bcz) * Math.hypot(acx, acz);
  return d < 1e-9 ? 0 : 2 * (abx * bcz - abz * bcx) / d;
}

export function solveLine(pts, margin, passes = 120) {
  const n = pts.length, off = new Float64Array(n);
  const P = pts.map(p => ({ x: p.x, z: p.z }));

  const put = (i, o) => {
    const p = pts[i];
    o = Math.max(-(p.halfMinus - margin), Math.min(p.halfPlus - margin, o));
    off[i] = o;
    P[i].x = p.x + p.nx * o;
    P[i].z = p.z + p.nz * o;
  };

  // Slide point i sideways until the arc a-i-c has curvature k
  const fit = (a, i, c, k) => {
    const p = pts[i], A = P[a], C = P[c];
    const dx = C.x - A.x, dz = C.z - A.z;
    const den = p.nx * dz - p.nz * dx;
    if (Math.abs(den) < 1e-6) return;
    const o0 = ((A.x - p.x) * dz - (A.z - p.z) * dx) / den; // zero curvature
    const e = 1e-3;
    const q = { x: p.x + p.nx * (o0 + e), z: p.z + p.nz * (o0 + e) };
    const s = curvature(A, q, C) / e;
    if (Math.abs(s) < 1e-9) return;
    put(i, o0 + k / s);
  };

  let top = 1;
  while (top * 2 <= n / 16 && top < 64) top *= 2;

  for (let step = top; step >= 1; step >>= 1) { // coarse to fine
    const ids = [];
    for (let i = 0; i + step / 2 < n; i += step) ids.push(i);
    const m = ids.length, at = j => ids[(j + m) % m];
    const dist = (a, b) => Math.hypot(P[a].x - P[b].x, P[a].z - P[b].z);

    for (let r = 0; r < passes * Math.sqrt(step); r++) {
      for (let j = 0; j < m; j++) {
        const a = at(j - 1), i = at(j), c = at(j + 1);
        const k0 = curvature(P[at(j - 2)], P[a], P[i]);
        const k1 = curvature(P[i], P[c], P[at(j + 2)]);
        const l0 = dist(a, i), l1 = dist(i, c);
        fit(a, i, c, (l1 * k0 + l0 * k1) / (l0 + l1));
      }
    }
    if (step > 1) {
      for (let j = 0; j < m; j++) { // fill gaps for the next level
        const a = at(j), b = at(j + 1), gap = (b - a + n) % n;
        for (let g = 1; g < gap; g++)
          put((a + g) % n, off[a] + (off[b] - off[a]) * g / gap);
      }
    }
  }
  return { off, P };
}

// Highest speed (m/s) at each point that still makes every corner ahead.
// cornerSpeed also receives the point index, so per-point effects (banking)
// can raise the limit; the maths is otherwise the reference version.
export function speedLimits(P, cornerSpeed, brakeDecel, vMax) {
  const n = P.length, v = new Float64Array(n), w = 3;
  for (let i = 0; i < n; i++) {
    const k = Math.abs(curvature(P[(i - w + n) % n], P[i], P[(i + w) % n]));
    v[i] = Math.min(vMax, cornerSpeed(k, i));
  }
  for (let j = 2 * n - 1; j >= 0; j--) { // backwards, two laps
    const i = j % n, q = (i + 1) % n;
    const ds = Math.hypot(P[q].x - P[i].x, P[q].z - P[i].z);
    v[i] = Math.min(v[i], Math.sqrt(v[q] * v[q] + 2 * brakeDecel(v[q]) * ds));
  }
  return v;
}
