import * as THREE from './vendor/three.module.js';
import { P, brakeDecel, lateralGrip } from './car.js';
import { curvature, solveLine, speedLimits } from './racingLine.js';

const UP = new THREE.Vector3(0, 1, 0);
const SPACING = 4;          // centreline sample spacing in metres
const CURB_CURV = 0.010;    // 1/R above which we paint kerbing on the inside
// Driven racing line (racingLine.js) and its F1-style dash overlay.
const DL_SUB = 2;           // solver samples per centreline sample (2 m)
const DASH_EVERY = 4;       // metres between dashes
const DASH_W = 0.8, DASH_L = 1.2, DASH_NOTCH = 0.22;
const DASH_LIFT = 0.05;     // asphalt sits at +0.02, so 3 cm above the road
const SAFETY = 0.95;        // line limits are slightly cautious
const G = 9.81;

// Terrain beside the circuit: [metres outside the barrier, blend toward the local
// landscape, blend on down to the distant ground plane]. Distances are scaled down
// per sample where a neighbouring part of the lap is close.
//
// Two stages matter. Easing straight to the global ground plane is what turns a
// circuit with real elevation (Spa climbs 100m) into a plateau ringed by cliffs;
// the near apron has to settle onto the hillside the track is actually cut into.
const TERRAIN = [[0, 0, 0], [30, 0, 0], [85, 0.45, 0], [155, 0.85, 0], [230, 1, 0], [310, 1, 1]];
const TERRAIN_MAX = 310;

// HUD legend colours (index.html #line-key), so the dashes match it exactly
const C_GREEN = new THREE.Color(0x2ad95c), C_AMBER = new THREE.Color(0xfac81a);
const C_RED = new THREE.Color(0xf0332a), C_ROAD = new THREE.Color(0x53585e);

function mixCh(g, a, r, road, toAmber, toRed, fade) {
  let c = g + (a - g) * toAmber;
  c += (r - c) * toRed;
  return c + (road - c) * fade;
}

// --- geometry helpers -------------------------------------------------------

function ribbonGeom(inner, outer, yOff, closed) {
  const n = inner.length;
  const pos = new Float32Array(n * 6);
  for (let i = 0; i < n; i++) {
    pos[i * 6 + 0] = inner[i].x; pos[i * 6 + 1] = inner[i].y + yOff; pos[i * 6 + 2] = inner[i].z;
    pos[i * 6 + 3] = outer[i].x; pos[i * 6 + 4] = outer[i].y + yOff; pos[i * 6 + 5] = outer[i].z;
  }
  const idx = [];
  const last = closed ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const j = (i + 1) % n;
    const a = i * 2, b = i * 2 + 1, c = j * 2, d = j * 2 + 1;
    idx.push(a, b, c, b, d, c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function ribbon(inner, outer, color, yOff = 0) {
  return new THREE.Mesh(ribbonGeom(inner, outer, yOff, true),
    new THREE.MeshLambertMaterial({ color, flatShading: true }));
}

// Vertical wall standing on `base`, `h` tall, closed loop.
function wall(base, h, color) {
  const n = base.length;
  const pos = new Float32Array(n * 6);
  for (let i = 0; i < n; i++) {
    pos[i * 6 + 0] = base[i].x; pos[i * 6 + 1] = base[i].y; pos[i * 6 + 2] = base[i].z;
    pos[i * 6 + 3] = base[i].x; pos[i * 6 + 4] = base[i].y + h; pos[i * 6 + 5] = base[i].z;
  }
  const idx = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a = i * 2, b = i * 2 + 1, c = j * 2, d = j * 2 + 1;
    idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color, flatShading: true, side: THREE.DoubleSide }));
}

function ribbonSpan(inner, outer, from, to, yOff) {
  const a = [], b = [];
  for (let i = from; i <= to; i++) { a.push(inner[i]); b.push(outer[i]); }
  return ribbonGeom(a, b, yOff, false);
}

function mergeGeoms(list) {
  let vc = 0, ic = 0;
  for (const g of list) { vc += g.attributes.position.count; ic += g.index.count; }
  const pos = new Float32Array(vc * 3);
  const idx = new Uint32Array(ic);
  let vo = 0, io = 0;
  for (const g of list) {
    pos.set(g.attributes.position.array, vo * 3);
    const gi = g.index.array;
    for (let i = 0; i < gi.length; i++) idx[io + i] = gi[i] + vo;
    vo += g.attributes.position.count; io += gi.length;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  out.computeVertexNormals();
  return out;
}

// --- track ------------------------------------------------------------------

// Decode one height grid from data/surroundings (base64 Int16 decimetres).
function decodeGrid(g) {
  const bin = typeof atob === 'function' ? atob(g.data) : Buffer.from(g.data, 'base64').toString('binary');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { ...g, h16: new Int16Array(bytes.buffer) };
}

export class Track {
  // `terrain` is the real elevation from tools/build-surroundings.mjs, or null
  // for the generated landscape (a smoothed apron easing onto a flat plane).
  constructor(def, terrain = null) {
    this.def = def;
    this.terrain = terrain && { seaLevel: terrain.seaLevel, fine: decodeGrid(terrain.fine), coarse: decodeGrid(terrain.coarse) };
    this.halfWidth = def.halfWidth;
    this.runoff = def.runoff;
    this.wallDist = def.halfWidth + def.runoff;

    const sc = def.scale || 1;   // uniform, so designed gradients are preserved
    const ys = (def.yScale ?? 1) * sc;   // gradients tuned separately from plan scale
    // Three.js is right-handed, so with the car driving toward +z it is world -x
    // that lies to the driver's right: a lap is clockwise *as driven* when its
    // signed area in the xz plane is positive. Mirror x when that disagrees with
    // the direction the real circuit runs, so a layout can never come out reversed.
    let area = 0;
    for (let i = 0; i < def.points.length; i++) {
      const a = def.points[i], b = def.points[(i + 1) % def.points.length];
      area += a[0] * b[2] - b[0] * a[2];
    }
    const wantCW = (def.dir || 'cw') === 'cw';
    const mx = ((-area > 0) === wantCW) ? -1 : 1;
    this.direction = wantCW ? 'cw' : 'ccw';
    this.mx = mx; this.sc = sc; this.ys = ys;   // scenery.js maps OSM surroundings through the same transform
    const ctrl = def.points.map(p => new THREE.Vector3(p[0] * sc * mx, p[1] * ys, p[2] * sc));
    // Hand corrections where SRTM's 30 m grid flattens a famous climb: between
    // [from, to] lap metres the height is reshaped onto a smootherstep between
    // the surveyed end heights - same total climb, real peak gradient.
    if (def.climbs) {
      // lap metres along the control polygon (node 0 is the start line)
      const m = ctrl.length, d = new Float64Array(m);
      for (let i = 1; i < m; i++) d[i] = d[i - 1] + Math.hypot(ctrl[i].x - ctrl[i - 1].x, ctrl[i].z - ctrl[i - 1].z);
      const yAt = (x) => { let i = 1; while (i < m - 1 && d[i] < x) i++; const f = (x - d[i - 1]) / (d[i] - d[i - 1]); return ctrl[i - 1].y + (ctrl[i].y - ctrl[i - 1].y) * f; };
      for (const [from, to] of def.climbs) {
        const y0 = yAt(from), y1 = yAt(to);
        for (let i = 0; i < m; i++) {
          if (d[i] <= from || d[i] >= to) continue;
          const t = (d[i] - from) / (to - from);
          ctrl[i].y = y0 + (y1 - y0) * t * t * t * (t * (t * 6 - 15) + 10);
        }
      }
    }
    const curve = new THREE.CatmullRomCurve3(ctrl, true, 'centripetal', 0.5);
    // getSpacedPoints walks an arc-length table that defaults to 200 entries for
    // the WHOLE lap - about 17 m apart on a circuit this long - and interpolates
    // linearly inside each one. Sampling "evenly" off that gave steps anywhere
    // from 0.4 m to 13.6 m, so SPACING was a fiction: curvature, lap distance and
    // the AI's lookahead were all computed against a spacing the samples did not
    // have, and where the centreline crawled, the offset racing line folded back
    // through itself. One table entry per metre makes the spacing real.
    const rough = curve.getLength();
    curve.arcLengthDivisions = Math.max(1000, Math.round(rough));
    curve.updateArcLengths();
    const n = Math.max(64, Math.round(curve.getLength() / SPACING));

    this.curve = curve;
    this.pos = curve.getSpacedPoints(n);
    this.pos.pop();                     // getSpacedPoints repeats the first point
    this.n = this.pos.length;

    this.tan = []; this.right = [];
    this.curv = new Float32Array(this.n);
    this.dist = new Float32Array(this.n);
    this.length = 0;

    for (let i = 0; i < this.n; i++) {
      const a = this.pos[(i - 1 + this.n) % this.n], b = this.pos[(i + 1) % this.n];
      const t = new THREE.Vector3().subVectors(b, a).setY(0).normalize();
      this.tan.push(t);
      this.right.push(new THREE.Vector3().crossVectors(t, UP).normalize());
    }
    for (let i = 0; i < this.n; i++) {
      this.dist[i] = this.length;
      this.length += this.pos[i].distanceTo(this.pos[(i + 1) % this.n]);
    }
    // Signed curvature from the heading change over 4 samples. NEGATIVE is a
    // right-hander: `right` is the driver's right (world -x when driving +z), so
    // turning that way rotates the tangent the negative way round. A clockwise
    // lap integrates to -2*pi, which is the check in test-track.mjs.
    for (let i = 0; i < this.n; i++) {
      const a = this.tan[(i - 2 + this.n) % this.n], b = this.tan[(i + 2) % this.n];
      const cross = a.x * b.z - a.z * b.x;
      const dot = THREE.MathUtils.clamp(a.dot(b), -1, 1);
      this.curv[i] = Math.atan2(-cross, dot) / (4 * SPACING);
    }

    // start/finish distance from the nominated control point
    const sp = ctrl[def.start || 0];
    let best = 0, bestD = Infinity;
    for (let i = 0; i < this.n; i++) {
      const d = this.pos[i].distanceToSquared(sp);
      if (d < bestD) { bestD = d; best = i; }
    }
    this.startIndex = best;
    this.startS = this.dist[best];

    this.computeBanking();

    this.computeLandscape();

    this.computeTerrainReach();
    this.buildDriveLine();       // the racing line: shown to the driver, driven by the AI
    this.group = new THREE.Group();
    this.buildMeshes();
  }

  buildMeshes() {
    const n = this.n, hw = this.halfWidth;
    const inner = [], outer = [], wallL = [], wallR = [];
    for (let i = 0; i < n; i++) {
      inner.push(this.at(i, -hw));
      outer.push(this.at(i, hw));
      wallL.push(this.at(i, -this.wallDist, -0.15));
      wallR.push(this.at(i, this.wallDist, -0.15));
    }
    this.wallL = wallL; this.wallR = wallR;

    // Terrain: a flat apron beside the track easing down to ground level over a long
    // run. Built from the same TERRAIN table that grounds every prop, so nothing
    // floats and there is no cliff edge where the apron stops.
    const ringAt = (r, side) => this.pos.map((p, i) => {
      const clear = TERRAIN[r][0] * (this.reachAt(i, side) / TERRAIN_MAX);
      return new THREE.Vector3().copy(p)
        .addScaledVector(this.right[i], side * (this.wallDist + clear))
        .setY(this.terrainY(clear, i, side));
    });
    for (let r = 0; r < TERRAIN.length - 1; r++) {
      const shade = r === 0 ? this.def.hue : this.def.ground;
      for (const m of [ribbon(ringAt(r + 1, -1), ringAt(r, -1), shade, 0), ribbon(ringAt(r, 1), ringAt(r + 1, 1), shade, 0)]) {
        m.name = 'apron';
        this.group.add(m);
      }
    }

    // Runoff: the shoulder between the white line and the barrier. Nothing was
    // ever built here - the asphalt stopped at ±halfWidth and the apron only
    // started at the barrier - so you looked straight through the shoulder to
    // whatever was behind it: a 16 m hole each side at Silverstone, a narrow
    // slit at Monaco. The outer edge sits at terrainY(0) so it meets the barrier
    // foot and the apron beyond it with no seam.
    const runoff = (side) => {
      const a = [], b = [];
      for (let i = 0; i < n; i++) {
        a.push(this.at(i, side * hw));
        b.push(this.at(i, side * this.wallDist).setY(this.terrainY(0, i, side)));
      }
      const m = side < 0 ? ribbon(b, a, this.def.hue, 0) : ribbon(a, b, this.def.hue, 0);
      m.name = 'runoff';
      return m;
    };
    this.group.add(runoff(-1)); this.group.add(runoff(1));
    this.group.add(ribbon(inner, outer, 0x53585e, 0.02));   // asphalt

    const edgeLine = (side) => {
      const a = [], b = [];
      for (let i = 0; i < n; i++) {
        a.push(this.at(i, side * (hw - 0.5)));
        b.push(this.at(i, side * (hw - 0.08)));
      }
      return ribbon(a, b, 0xe8e8e8, 0.05);
    };
    this.group.add(edgeLine(-1)); this.group.add(edgeLine(1));

    this.buildKerbs();
    this.buildStartLine();

    const barrierCol = this.def.scenery === 'city' ? 0xdadde2 : 0xc2c7cf;
    this.group.add(wall(wallL, 1.15, barrierCol));
    this.group.add(wall(wallR, 1.15, barrierCol));
    const rail = (base, side) => {
      const a = base.map(v => new THREE.Vector3(v.x, v.y + 1.15, v.z));
      const b = a.map((v, i) => new THREE.Vector3().copy(v).addScaledVector(this.right[i], -side * 0.3));
      return ribbon(a, b, 0xcc2b2b, 0);
    };
    this.group.add(rail(wallL, -1)); this.group.add(rail(wallR, 1));

    this.buildDashes();
  }

  // Point `o` metres right of centreline sample i, on the (possibly banked)
  // road surface, raised by `lift`.
  at(i, o, lift = 0) {
    const p = this.pos[i], r = this.right[i];
    return new THREE.Vector3(p.x + r.x * o, p.y + o * Math.tan(this.bank[i]) + lift, p.z + r.z * o);
  }

  // Banking per centreline sample, radians, + = right side higher. Each band
  // in def.banks is [fromLapMetres, toLapMetres, degrees]; the high side is
  // always the outside of the corner, and it ramps in/out over 30 m.
  computeBanking() {
    const n = this.n;
    this.bank = new Float32Array(n);
    for (const [a, b, deg] of this.def.banks || []) {
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const d = this.lapProgress(this.dist[i]);
        if (d >= a && d <= b) sum += this.curv[i];
      }
      const sign = Math.sign(sum);   // left-hander (k > 0): right side is outside, so up
      const RAMP = 30, rad = deg * Math.PI / 180;
      for (let i = 0; i < n; i++) {
        const d = this.lapProgress(this.dist[i]);
        const t = Math.min(d - a + RAMP, b + RAMP - d) / RAMP;
        if (t <= 0) continue;
        const f = Math.min(1, t);
        this.bank[i] = sign * rad * f * f * (3 - 2 * f);
      }
    }
  }

  // The line shown to the driver: solved on a 2 m resample of the same curve
  // (every 2nd sample IS centreline sample i, so mapping back is exact), with a
  // speed limit at every point taken from the car's real physics.
  buildDriveLine() {
    const n = this.n * DL_SUB;
    const fine = this.curve.getSpacedPoints(n);
    fine.pop();
    const hw = this.halfWidth;
    const pts = fine.map((p, i) => {
      const a = fine[(i - 1 + n) % n], b = fine[(i + 1) % n];
      const l = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      const tx = (b.x - a.x) / l, tz = (b.z - a.z) / l;
      return { x: p.x, z: p.z, nx: -tz, nz: tx, halfPlus: hw, halfMinus: hw };
    });
    const { off, P: LP } = solveLine(pts, P.halfWidth + 0.3);
    const bankF = (j) => this.bank[Math.floor(j / DL_SUB) % this.n];
    // Cornering: v^2 k <= grip(v) + g sin(bank), and yaw rate v k <= yawMax.
    const corner = (k, j) => {
      const g0 = P.gripOn * SAFETY, a = P.aeroGrip, b = G * Math.abs(Math.sin(bankF(j)));
      const den = k - g0 * a;
      const vGrip = den <= 1e-9 ? 1e9 : Math.sqrt((g0 + b) / den);
      return Math.min(vGrip, k > 1e-6 ? P.yawMax / k : 1e9);
    };
    const limit = speedLimits(LP, corner, (v) => brakeDecel(v) * SAFETY, P.topSpeed);

    // 3D points of the line, on the (banked) road surface
    const y = new Float64Array(n);
    for (let j = 0; j < n; j++) y[j] = fine[j].y + off[j] * Math.tan(bankF(j));
    this.dl = { n, off, P: LP, y, limit, pts };

    // Centreline-indexed view for the AI, ghost and resets: sample 2i of the
    // fine solve IS centreline sample i.
    this.lineOffset = new Float32Array(this.n);
    this.line = [];
    const raw = new Float32Array(this.n);
    for (let i = 0; i < this.n; i++) {
      const j = i * DL_SUB;
      this.lineOffset[i] = off[j];
      this.line.push(new THREE.Vector3(LP[j].x, y[j], LP[j].z));
      raw[i] = Math.abs(curvature(LP[(j - 3 + n) % n], LP[j], LP[(j + 3) % n]));
    }
    this.lineCurv = new Float32Array(this.n);
    for (let i = 0; i < this.n; i++) {
      this.lineCurv[i] = (raw[(i - 1 + this.n) % this.n] + raw[i] + raw[(i + 1) % this.n]) / 3;
    }
  }

  // F1-game style chevrons: fixed to the track every DASH_EVERY metres, only
  // drawn ahead of the car, coloured each frame from the car's own speed.
  buildDashes() {
    const { n, P: LP, y, limit, pts } = this.dl;
    const s3 = new Float64Array(n + 1);          // 3D arc length along the line
    for (let j = 0; j < n; j++) {
      const q = (j + 1) % n;
      s3[j + 1] = s3[j] + Math.hypot(LP[q].x - LP[j].x, y[q] - y[j], LP[q].z - LP[j].z);
    }
    const len = s3[n];
    const count = Math.max(8, Math.round(len / DASH_EVERY));
    const sp = len / count;                      // even spacing, no seam at the line
    const j0 = (this.startIndex * DL_SUB) % n;

    this.dashM = new Float32Array(count * 16);
    this.dashLimit = new Float32Array(count);
    this.dashProg = new Float32Array(count);
    const X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3();
    let j = j0;
    for (let k = 0; k < count; k++) {
      let want = s3[j0] + k * sp; if (want >= len) want -= len;
      while (!(s3[j] <= want && want < s3[j + 1])) j = (j + 1) % n;
      const q = (j + 1) % n, f = (want - s3[j]) / Math.max(1e-6, s3[j + 1] - s3[j]);
      const px = LP[j].x + (LP[q].x - LP[j].x) * f;
      const pz = LP[j].z + (LP[q].z - LP[j].z) * f;
      const py = y[j] + (y[q] - y[j]) * f + DASH_LIFT;
      Z.set(LP[q].x - LP[j].x, y[q] - y[j], LP[q].z - LP[j].z).normalize();
      const b = this.bank[Math.floor(j / DL_SUB)];
      // local x = driver's left, tilted with the camber; y = road normal
      X.set(-pts[j].nx * Math.cos(b), -Math.sin(b), -pts[j].nz * Math.cos(b));
      X.addScaledVector(Z, -X.dot(Z)).normalize();
      Y.crossVectors(Z, X);
      this.dashM.set([X.x, X.y, X.z, 0, Y.x, Y.y, Y.z, 0, Z.x, Z.y, Z.z, 0, px, py, pz, 1], k * 16);
      this.dashLimit[k] = limit[j] + (limit[q] - limit[j]) * f;
      // centreline lap distance, which is what the car's progress is measured in
      const ci = j / DL_SUB + f / DL_SUB, i0 = Math.floor(ci) % this.n, i1 = (i0 + 1) % this.n;
      const seg = (i1 === 0 ? this.length : this.dist[i1]) - this.dist[i0];
      const pr = this.lapProgress(this.dist[i0] + seg * (ci - Math.floor(ci)));
      this.dashProg[k] = k === 0 ? 0 : (pr < this.dashProg[k - 1] - 1 ? pr + this.length : pr);
    }

    // show 1.3x the braking distance from top speed
    let dist = 0;
    for (let v = P.topSpeed; v > 0.5; v -= 0.25) dist += v * 0.25 / (brakeDecel(v) * SAFETY);
    this.dashRange = dist * 1.3;

    // shallow chevron pointing forward (+z), flat on y = 0
    const w = DASH_W / 2, l = DASH_L / 2, c = DASH_NOTCH;
    const v = [-w, -l, 0, -l + c, w, -l, w, l - c, 0, l, -w, l - c];
    const pos = new Float32Array(18);
    for (let i = 0; i < 6; i++) { pos[i * 3] = v[i * 2]; pos[i * 3 + 2] = v[i * 2 + 1]; }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setIndex([0, 1, 4, 0, 4, 5, 1, 2, 3, 1, 3, 4]);
    const cap = Math.ceil(this.dashRange / sp) + 2;
    const mesh = new THREE.InstancedMesh(geo,
      new THREE.MeshBasicMaterial({ toneMapped: false, side: THREE.DoubleSide }), cap);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;   // instances move; the base bounds mean nothing
    mesh.renderOrder = 2;
    mesh.count = 0;
    this.racingLineMesh = mesh;
    this.group.add(mesh);
  }

  // Per frame: ratio = car speed / limit at each dash ahead. Green below 0.95,
  // amber at 1.0, red above 1.05; the far 30% fades into the road colour.
  updateRacingLine(lapDist, speed) {
    const mesh = this.racingLineMesh;
    if (!mesh || !mesh.visible) return;
    const N = this.dashLimit.length, L = this.length, range = this.dashRange;
    const prog = this.dashProg;
    // first dash ahead of the car
    let lo = 0, hi = N;
    while (lo < hi) { const m = (lo + hi) >> 1; if (prog[m] <= lapDist) lo = m + 1; else hi = m; }
    const M = mesh.instanceMatrix.array, C = mesh.instanceColor.array;
    const cap = mesh.instanceMatrix.count;
    let out = 0;
    for (let t = 0; t < N && out < cap; t++) {
      const k = (lo + t) % N;
      let d = prog[k] - lapDist;
      if (d <= 0) d += L;
      if (d > range) break;
      const src = k * 16, dst = out * 16;
      for (let e = 0; e < 16; e++) M[dst + e] = this.dashM[src + e];
      const ratio = speed / Math.max(0.1, this.dashLimit[k]);
      const toAmber = Math.min(1, Math.max(0, (ratio - 0.95) / 0.05));
      const toRed = Math.min(1, Math.max(0, (ratio - 1.0) / 0.05));
      const fade = Math.min(1, Math.max(0, (d / range - 0.7) / 0.3));
      const o = out * 3;
      C[o] = mixCh(C_GREEN.r, C_AMBER.r, C_RED.r, C_ROAD.r, toAmber, toRed, fade);
      C[o + 1] = mixCh(C_GREEN.g, C_AMBER.g, C_RED.g, C_ROAD.g, toAmber, toRed, fade);
      C[o + 2] = mixCh(C_GREEN.b, C_AMBER.b, C_RED.b, C_ROAD.b, toAmber, toRed, fade);
      out++;
    }
    mesh.count = out;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor.needsUpdate = true;
  }

  buildKerbs() {
    const n = this.n, hw = this.halfWidth;
    const reds = [], whites = [];
    for (const s of [-1, 1]) {
      const inn = [], out = [];
      for (let i = 0; i < n; i++) {
        inn.push(this.at(i, s * (hw - 0.15)));
        out.push(this.at(i, s * (hw + 1.3)));
      }
      // kerb only where the corner turns toward this side (the apex side)
      const active = (j) => (s > 0 ? this.curv[j] < -CURB_CURV : this.curv[j] > CURB_CURV);
      let i = 0, block = 0;
      while (i < n) {
        if (!active(i)) { i++; continue; }
        let j = i;
        while (j + 1 < n && active(j + 1)) j++;
        if (j - i >= 2) {
          for (let k = i; k < j; k += 3, block++) {
            (block % 2 ? whites : reds).push(ribbonSpan(inn, out, k, Math.min(k + 3, j), 0.06));
          }
        }
        i = j + 1;
      }
    }
    if (reds.length) this.group.add(new THREE.Mesh(mergeGeoms(reds), new THREE.MeshLambertMaterial({ color: 0xd42b2b, flatShading: true })));
    if (whites.length) this.group.add(new THREE.Mesh(mergeGeoms(whites), new THREE.MeshLambertMaterial({ color: 0xf2f2f2, flatShading: true })));
  }

  buildStartLine() {
    const hw = this.halfWidth;
    const i = this.startIndex, p = this.pos[i], r = this.right[i], t = this.tan[i];
    const a = [], b = [];
    for (const k of [-1.1, 1.1]) {
      const c = new THREE.Vector3().copy(p).addScaledVector(t, k);
      a.push(new THREE.Vector3().copy(c).addScaledVector(r, -hw));
      b.push(new THREE.Vector3().copy(c).addScaledVector(r, hw));
    }
    this.group.add(new THREE.Mesh(ribbonSpan(a, b, 0, 1, 0.07),
      new THREE.MeshBasicMaterial({ color: 0xffa519 })));
    // white grid boxes, one per starting slot
    const boxes = [];
    for (let k = 0; k < 22; k++) {
      const slot = this.gridSlot(k);
      const j = this.indexAtLapDist(((slot.d % this.length) + this.length) % this.length);
      const q = this.pos[j], qr = this.right[j], qt = this.tan[j];
      const lat = slot.lateral;
      const c = new THREE.Vector3().copy(q).addScaledVector(qr, lat);
      const inn = [], out = [];
      for (const s of [-2.9, 2.9]) {
        const e = new THREE.Vector3().copy(c).addScaledVector(qt, s);
        inn.push(new THREE.Vector3().copy(e).addScaledVector(qr, -1.3));
        out.push(new THREE.Vector3().copy(e).addScaledVector(qr, 1.3));
      }
      boxes.push(ribbonSpan(inn, out, 0, 1, 0.06));
    }
    this.group.add(new THREE.Mesh(mergeGeoms(boxes), new THREE.MeshBasicMaterial({ color: 0xf2f2f2 })));
  }

  // --- queries --------------------------------------------------------------

  nearestIndex(p, hint = -1) {
    let best = 0, bestD = Infinity;
    if (hint >= 0) {
      for (let d = -24; d <= 24; d++) {
        const i = ((hint + d) % this.n + this.n) % this.n;
        const dd = this.pos[i].distanceToSquared(p);
        if (dd < bestD) { bestD = dd; best = i; }
      }
      if (bestD < 3600) return best;
    }
    bestD = Infinity;
    for (let i = 0; i < this.n; i++) {
      const dd = this.pos[i].distanceToSquared(p);
      if (dd < bestD) { bestD = dd; best = i; }
    }
    return best;
  }

  // { i, offset (signed, + = right of centre), s (metres round the lap), surfaceY }
  frame(p, hint = -1) {
    const i = this.nearestIndex(p, hint);
    const c = this.pos[i], t = this.tan[i], r = this.right[i];
    const dx = p.x - c.x, dz = p.z - c.z;
    const along = dx * t.x + dz * t.z;
    const offset = dx * r.x + dz * r.z;
    const j = (i + (along >= 0 ? 1 : -1) + this.n) % this.n;
    const f = Math.min(1, Math.abs(along) / SPACING);
    const bank = this.bank[i] + (this.bank[j] - this.bank[i]) * f;
    const surfaceY = c.y + (this.pos[j].y - c.y) * f + offset * Math.tan(bank);
    let s = this.dist[i] + along;
    if (s < 0) s += this.length;
    if (s >= this.length) s -= this.length;
    return { i, offset, s, along, surfaceY, bank };
  }

  // metres travelled since the start/finish line
  lapProgress(s) {
    let v = s - this.startS;
    if (v < 0) v += this.length;
    return v;
  }

  // How far the terrain beside sample `i` may spread before it would run into
  // another part of the circuit. Monaco stacks the Casino section above the
  // tunnel run; without this the upper road's apron roofs over the lower one and
  // the car ends up driving underneath the ground.
  // The hillside the circuit is cut into: its own elevation, smoothed over half a
  // kilometre and dropped a few metres. The apron settles onto this rather than
  // onto one flat plane, so elevation reads as terrain instead of as a plateau.
  computeLandscape() {
    const n = this.n;
    const win = Math.max(3, Math.round(500 / SPACING)) | 1;
    const half = win >> 1;
    const pre = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + this.pos[i].y;
    const sum = (a, b) => {
      a = ((a % n) + n) % n; b = ((b % n) + n) % n;
      return a > b ? pre[n] - pre[a] + pre[b] : pre[b] - pre[a];
    };
    this.land = new Float32Array(n);
    let lo = Infinity;
    for (let i = 0; i < n; i++) {
      const avg = sum(i - half, i + half + 1) / win;
      this.land[i] = Math.min(this.pos[i].y - 1.5, avg - 7);
      lo = Math.min(lo, this.land[i]);
    }
    this.groundY = lo - 5;
  }

  computeTerrainReach() {
    const n = this.n;
    const raw = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let best = Infinity;
      for (let j = 0; j < n; j++) {
        let arc = Math.abs(this.dist[j] - this.dist[i]);
        arc = Math.min(arc, this.length - arc);
        if (arc < 140) continue;
        const d = this.pos[i].distanceToSquared(this.pos[j]);
        if (d < best) best = d;
      }
      const sep = best === Infinity ? 1e4 : Math.sqrt(best);
      // 0.45 of the room left between the two barriers, so any two samples that
      // face each other can never total more than the gap between them
      raw[i] = THREE.MathUtils.clamp((sep - 2 * this.wallDist) * 0.45, 0, TERRAIN_MAX);
    }
    // smooth, and only ever downhill from the neighbours, so the apron tapers
    // into a pinch point instead of stepping
    this.reach = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let m = raw[i];
      for (let d = -12; d <= 12; d++) m = Math.min(m, raw[(i + d + n) % n] + Math.abs(d) * 6);
      this.reach[i] = m;
    }
    // The 140 m skip above ignores the corner itself, so on the inside of a tight
    // corner the apron ran past its centre and folded back over the road (the
    // green slab at La Source once it followed the real hillside). Per side, shrink
    // until the apron's far edge is no nearer any centreline sample than its own,
    // and outside every barrier (a chicane's other half).
    const side = (s) => {
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let c = this.reach[i];
        for (; c > 1; c *= 0.8) {
          const o = s * (this.wallDist + c), p = this.pos[i], r = this.right[i];
          const x = p.x + r.x * o, z = p.z + r.z * o, lim = Math.max(0.97 * Math.abs(o), this.wallDist + 1) ** 2;
          let ok = true;
          for (let j = 0; j < n && ok; j++) ok = (this.pos[j].x - x) ** 2 + (this.pos[j].z - z) ** 2 >= lim;
          if (ok) break;
        }
        out[i] = c > 1 ? c : 0;
      }
      const sm = new Float32Array(n);   // same taper as above
      for (let i = 0; i < n; i++) {
        let m = out[i];
        for (let d = -12; d <= 12; d++) m = Math.min(m, out[(i + d + n) % n] + Math.abs(d) * 6);
        sm[i] = m;
      }
      return sm;
    };
    this.reachL = side(-1); this.reachR = side(1);
  }

  reachAt(i, side) { return side < 0 ? this.reachL[i] : side > 0 ? this.reachR[i] : this.reach[i]; }

  // Real ground height at world (x, z), or null outside the elevation data.
  demAt(x, z) {
    if (!this.terrain) return null;
    const sx = x / (this.sc * this.mx), sz = z / this.sc;
    for (const g of [this.terrain.fine, this.terrain.coarse]) {
      const fc = (sx - g.x0) / g.cell, fr = (sz - g.z0) / g.cell;
      const c = Math.floor(fc), r = Math.floor(fr);
      if (c < 0 || r < 0 || c >= g.w - 1 || r >= g.h - 1) continue;
      const tx = fc - c, tz = fr - r, i = r * g.w + c, H = g.h16;
      const v = (H[i] * (1 - tx) + H[i + 1] * tx) * (1 - tz) + (H[i + g.w] * (1 - tx) + H[i + g.w + 1] * tx) * tz;
      return v / 10 * this.ys;
    }
    return null;
  }

  // Height of the ground `clear` metres outside the barrier beside sample `i`.
  // Piecewise linear over TERRAIN so the rendered ribbons and the props standing
  // on them agree exactly.
  terrainY(clear, i, side = 0) {
    // -0.15 is the barrier foot (see wallL/wallR), so the runoff strip, the
    // apron and the bottom of the wall all land on exactly the same height.
    // On a banked corner the barrier foot is raised/lowered with the road.
    const base = this.pos[i].y - 0.15 + side * this.wallDist * Math.tan(this.bank[i]);
    if (clear <= 0) return base;
    const land = this.land[i];
    const k = this.reachAt(i, side) / TERRAIN_MAX;
    let seg = TERRAIN.length - 1;
    for (let t = 1; t < TERRAIN.length; t++) if (clear < TERRAIN[t][0] * k) { seg = t; break; }
    const [d0, l0, g0] = TERRAIN[seg - 1], [d1, l1, g1] = TERRAIN[seg];
    const a = d0 * k, b = d1 * k;
    const f = clear >= b ? 1 : (b - a < 1e-4 ? 1 : (clear - a) / (b - a));
    const tl = l0 + (l1 - l0) * f, tg = g0 + (g1 - g0) * f;
    if (this.terrain) {
      // with real elevation the apron eases from the barrier foot onto the actual
      // ground at that spot, so the outer edge meets the terrain mesh exactly
      const p = this.pos[i], r = this.right[i], d = side * (this.wallDist + clear);
      const dem = this.demAt(p.x + r.x * d, p.z + r.z * d);
      if (dem != null) return base + (dem - base) * Math.min(1, tl + tg);
    }
    return base + (land - base) * tl + (this.groundY - land) * tg;
  }

  // Where car `k` (0 = pole) sits on the grid: metres before the line, and how
  // far off centre. Used both to paint the boxes and to place the cars.
  gridSlot(k) {
    return { d: -12 - k * 9, lateral: (k % 2 === 0 ? -1 : 1) * this.halfWidth * 0.42 };
  }

  // Centreline sample straddling `d` metres past the start line, plus how far
  // into that segment we are. Everything downstream indexes off the CENTRELINE
  // arc length — the racing line has its own, different arc length, and mixing
  // the two silently drags the AI's aim point tens of metres out of place.
  segmentAtLapDist(d) {
    let s = this.startS + d;
    s = ((s % this.length) + this.length) % this.length;
    let lo = 0, hi = this.n - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (this.dist[m] <= s) lo = m; else hi = m - 1; }
    const end = lo + 1 < this.n ? this.dist[lo + 1] : this.length;
    const span = end - this.dist[lo];
    return { i: lo, j: (lo + 1) % this.n, f: span > 1e-5 ? (s - this.dist[lo]) / span : 0 };
  }

  indexAtLapDist(d) { return this.segmentAtLapDist(d).i; }

  // Point on the racing line `d` metres past the start line.
  linePointAtLapDist(d) {
    const { i, j, f } = this.segmentAtLapDist(d);
    return { p: new THREE.Vector3().lerpVectors(this.line[i], this.line[j], f), i, j, f };
  }

  setRacingLineVisible(v) { this.racingLineMesh.visible = v; }
}
