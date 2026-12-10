'use strict';
/*
 * The sand-bucket volume control.
 * A falling-sand world with a bucket in it. The sand in the bucket is the volume.
 * Physics is deliberately cheap: sand adds weight to the bucket but never pushes it.
 *
 * window.EarfulSand.mount({ volume, onChange }) -> { el, panel, open(), destroy() }
 */
window.EarfulSand = (() => {
  const W = 120;
  const H = 84; // world size in grid cells
  const EMPTY = 0;
  const SAND = 1;
  const SOLID = 2; // a tool's wall, re-drawn into the grid every frame
  const G = 240; // gravity for the tools, cells/s²
  const SUB = 4; // physics substeps per frame
  const DT = 1 / 60;
  const GRAIN_MASS = 0.004; // bucket mass is 1
  const FILL_CAP = 0.9; // a bucket this full counts as 100 %
  const SAND_COLORS = [[226, 184, 102], [214, 168, 84], [236, 199, 126], [204, 156, 70]];
  const DIRS = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const NEAR = []; // cell offsets within 16 cells, nearest first (and upward first on ties)
  for (let dy = -16; dy <= 16; dy++) for (let dx = -16; dx <= 16; dx++) if (dx || dy) NEAR.push([dx, dy]);
  NEAR.sort((p, q) => p[0] * p[0] + p[1] * p[1] - (q[0] * q[0] + q[1] * q[1]) || p[1] - q[1]);
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const rnd = Math.random;

  /* ---------- tool shapes (local coordinates, y down, rects are [x0, y0, x1, y1]) ---------- */
  const BUCKET = {
    name: 'bucket',
    walls: [[-13, -14, -11, 14], [11, -14, 13, 14], [-13, 12, 13, 14]],
    pocket: { x0: -11, y0: -14, w: 22, h: 26 },
    box: [-13, -14, 13, 14],
    cm: [0, 6],
    mass: 1,
  };

  function makeBody(def, x, y, a) {
    const p = def.pocket;
    const b = {
      ...def, x, y, a, vx: 0, vy: 0, va: 0, sleep: 0,
      grid: new Uint8Array(p.w * p.h), shade: new Uint8Array(p.w * p.h), moved: new Uint8Array(p.w * p.h), count: 0,
      samples: [], wallPts: [], orders: [],
    };
    const seen = new Set();
    const addSample = (sx, sy) => { const k = `${sx},${sy}`; if (!seen.has(k)) { seen.add(k); b.samples.push([sx, sy]); } };
    for (const [x0, y0, x1, y1] of def.walls) {
      for (let sx = x0; sx <= x1 + 1e-6; sx += 1) { addSample(sx, y0); addSample(sx, y1); }
      for (let sy = y0; sy <= y1 + 1e-6; sy += 1) { addSample(x0, sy); addSample(x1, sy); }
      for (let wx = x0 + 0.25; wx < x1; wx += 0.5) for (let wy = y0 + 0.25; wy < y1; wy += 0.5) b.wallPts.push([wx, wy]);
    }
    const bw = def.box[2] - def.box[0];
    const bh = def.box[3] - def.box[1];
    b.I0 = (bw * bw + bh * bh) / 12;
    // Update order for each of the 8 gravity directions: cells furthest "down" first.
    for (let k = 0; k < 8; k++) {
      const [dx, dy] = DIRS[k];
      const dot = (n) => (n % p.w) * dx + Math.floor(n / p.w) * dy;
      b.orders.push(Int32Array.from([...Array(p.w * p.h).keys()].sort((m, n) => dot(n) - dot(m))));
    }
    return b;
  }

  function mount(opts) {
    const onChange = opts.onChange || (() => {});
    const world = new Uint8Array(W * H);
    const shade = new Uint8Array(W * H);
    const fresh = new Uint8Array(W * H); // grains that moved last step: still falling, not ground yet
    const solidList = [];
    const inside = new Uint8Array(W * H); // cells inside the bucket this frame
    const insideList = [];
    let flip = false;
    let raf = 0;
    let calm = 0;
    let drag = null;
    let silent = true;
    let lastV = -1;
    let destroyed = false;

    /* ---------- DOM ---------- */
    const root = document.createElement('div');
    root.className = 'sand';
    root.innerHTML = `
      <div class="sand-panel" role="group" aria-label="Sand bucket volume control">
        <div class="sand-head">
          <span>Volume <b class="sand-val">0%</b></span>
          <button type="button" class="sand-done">Done</button>
        </div>
        <canvas class="sand-canvas" aria-hidden="true"></canvas>
        <p class="sand-hint">The sand in the bucket is the volume. Dip its opening into the sand to fill it, tip it over to empty it.</p>
        <input type="range" class="sand-a11y" min="0" max="100" step="1" aria-label="Volume">
      </div>`;
    document.body.append(root);
    const panel = root.querySelector('.sand-panel');
    const canvas = root.querySelector('.sand-canvas');
    const ctx = canvas.getContext('2d');
    const off = document.createElement('canvas');
    off.width = W; off.height = H;
    const offCtx = off.getContext('2d');
    const img = offCtx.createImageData(W, H);
    const valEl = root.querySelector('.sand-val');
    const a11y = root.querySelector('.sand-a11y');
    const mqDock = window.matchMedia('(min-width: 1100px)');
    const mqDark = window.matchMedia('(prefers-color-scheme: dark)');
    let theme = { sky: [255, 250, 241], bucket: '#ff5a36', handle: '#6f675c', bucketInside: '#8a3420' };

    /* ---------- world ---------- */
    // A different beach every time: random ground, a tall dune to dig in, maybe a couple of smaller ones.
    const bx = Math.round(18 + rnd() * (W - 36)); // where the bucket stands
    const base = 8 + rnd() * 7;
    const wave = { amp: 1 + rnd() * 3, freq: 1 / (6 + rnd() * 8), phase: rnd() * 6.3 };
    const dunes = [];
    const far = () => { let x; do x = 10 + rnd() * (W - 20); while (Math.abs(x - bx) < 34); return x; };
    dunes.push({ x: far(), h: 20 + rnd() * 14, w: 9 + rnd() * 7 }); // tall enough to bury the opening in
    for (let n = (rnd() * 3) | 0; n > 0; n--) dunes.push({ x: rnd() * W, h: 4 + rnd() * 12, w: 5 + rnd() * 10 });
    for (let x = 0; x < W; x++) {
      let h = base + wave.amp * Math.sin(x * wave.freq + wave.phase) + rnd() * 1.2;
      for (const d of dunes) h += d.h * Math.exp(-(((x - d.x) / d.w) ** 2));
      if (Math.abs(x - bx) < 20) h = Math.min(h, 20); // keep the sand next to the bucket below its rim
      h = clamp(Math.round(h), 3, H - 16);
      for (let y = H - h; y < H; y++) { world[y * W + x] = SAND; shade[y * W + x] = (rnd() * 4) | 0; }
    }
    const bucket = makeBody(BUCKET, bx, H - 14, 0); // standing on the floor, sand banked up around it
    for (let y = H - 29; y < H; y++) for (let x = bx - 14; x <= bx + 14; x++) world[y * W + x] = EMPTY;
    const bodies = [bucket];
    const cap = Math.floor(bucket.pocket.w * bucket.pocket.h * FILL_CAP);

    /* ---------- tools ---------- */
    const mass = (b) => b.mass + b.count * GRAIN_MASS;
    function centerOfMass(b) {
      const p = b.pocket;
      let sx = 0; let sy = 0;
      if (b.count) {
        for (let i = 0; i < b.grid.length; i++) if (b.grid[i]) { sx += p.x0 + (i % p.w) + 0.5; sy += p.y0 + ((i / p.w) | 0) + 0.5; }
        sx /= b.count; sy /= b.count;
      }
      const gm = b.count * GRAIN_MASS;
      const m = b.mass + gm;
      return [(b.cm[0] * b.mass + sx * gm) / m, (b.cm[1] * b.mass + sy * gm) / m];
    }
    function toLocal(b, wx, wy) {
      const c = Math.cos(b.a); const s = Math.sin(b.a); const dx = wx - b.x; const dy = wy - b.y;
      return [c * dx + s * dy, -s * dx + c * dy];
    }

    function stepBody(b, dt, cm) {
      const m = mass(b);
      const I = b.I0 * m;
      const c = Math.cos(b.a); const s = Math.sin(b.a);
      let fx = 0; let fy = m * G;
      const rcx = c * cm[0] - s * cm[1]; const rcy = s * cm[0] + c * cm[1];
      let tq = rcx * fy - rcy * fx; // gravity pulls at the centre of mass
      if (drag && drag.body === b) {
        // A stiff damped spring from the grab point to the pointer: grab low and it swings upside down.
        const rx = c * drag.lx - s * drag.ly; const ry = s * drag.lx + c * drag.ly;
        const vpx = b.vx - b.va * ry; const vpy = b.vy + b.va * rx;
        const k = 900 * m; const d = 54 * m;
        const dfx = k * (drag.tx - (b.x + rx)) - d * vpx;
        const dfy = k * (drag.ty - (b.y + ry)) - d * vpy;
        fx += dfx; fy += dfy; tq += rx * dfy - ry * dfx;
      }
      b.vx = (b.vx + (fx / m) * dt) * (1 - 0.4 * dt);
      b.vy = (b.vy + (fy / m) * dt) * (1 - 0.4 * dt);
      const held = drag && drag.body === b;
      if (held) b.va += (rnd() - 0.5) * 0.04; // a hand is never perfectly steady
      b.va = clamp((b.va + (tq / I) * dt) * (1 - (held ? 0.8 : 1.6) * dt), -25, 25);
      const sp = Math.hypot(b.vx, b.vy);
      if (sp > 400) { b.vx *= 400 / sp; b.vy *= 400 / sp; }
      b.x += b.vx * dt; b.y += b.vy * dt; b.a += b.va * dt;
      collide(b, m, I, held, dt);
    }

    const contacts = [...Array(9)].map((_, k) => ({ nx: (k % 3) - 1, ny: ((k / 3) | 0) - 1, n: 0, rx: 0, ry: 0 }));
    function collide(b, m, I, held, dt) {
      const c = Math.cos(b.a); const s = Math.sin(b.a);
      // Push out by the deepest contact on each side, not the sum of every contact.
      let up = 0; let down = 0; let left = 0; let right = 0; let sandUp = 0;
      const vy0 = b.vy; // this step's fall, before any bounce changes it
      let low = -Infinity;
      for (const [lx, ly] of b.samples) low = Math.max(low, s * lx + c * ly);
      for (const [lx, ly] of b.samples) {
        const rx = c * lx - s * ly; const ry = s * lx + c * ly;
        const px = b.x + rx; const py = b.y + ry;
        let nx = 0; let ny = 0; let depth = 0;
        if (py > H) { ny = -1; depth = py - H; up = Math.max(up, depth); } else if (px < 0) { nx = 1; depth = -px; right = Math.max(right, depth); } else if (px > W) { nx = -1; depth = px - W; left = Math.max(left, depth); } else if (py < 0) { ny = 1; depth = -py; down = Math.max(down, depth); } else {
          // A tool in hand ploughs through sand (its walls shove the grains aside); a dropped one lands on it.
          // Test a point just inside the outline, so grains merely touching the outside don't count.
          const rl = Math.hypot(rx, ry) || 1;
          const gx = (px - (rx / rl) * 0.45) | 0; const gy = (py - (ry / rl) * 0.45) | 0;
          // Only the tool's underside rests on sand: sand banked against its sides doesn't lift it.
          if (held || ry < low - 3 || world[gy * W + gx] !== SAND || fresh[gy * W + gx]) continue;
          ny = -1; depth = py - gy + 0.5;
          sandUp = Math.max(sandUp, depth);
        }
        if (depth <= 0) continue;
        const g = contacts[nx + 1 + (ny + 1) * 3];
        g.n++; g.rx += rx; g.ry += ry;
      }
      // One impulse per side, at the average contact point: many small ones stack up into a bounce.
      for (const g of contacts) {
        if (!g.n) continue;
        const rx = g.rx / g.n; const ry = g.ry / g.n; const { nx, ny } = g;
        g.n = 0; g.rx = 0; g.ry = 0;
        const vn = (b.vx - b.va * ry) * nx + (b.vy + b.va * rx) * ny;
        if (vn >= 0) continue;
        const rn = rx * ny - ry * nx;
        const j = (-1.1 * vn) / (1 / m + (rn * rn) / I);
        b.vx += (j * nx) / m; b.vy += (j * ny) / m; b.va += (rn * j) / I;
        const tx = -ny; const ty = nx;
        const vt = (b.vx - b.va * ry) * tx + (b.vy + b.va * rx) * ty;
        const rt = rx * ty - ry * tx;
        const jt = clamp(-vt / (1 / m + (rt * rt) / I), -0.6 * j, 0.6 * j);
        b.vx += (jt * tx) / m; b.vy += (jt * ty) / m; b.va += (rt * jt) / I;
      }
      if (sandUp > 0) {
        // Sand stops a falling bucket where it is: undo this step's sinking, and never lift it back out.
        if (vy0 > 0) b.y -= vy0 * dt;
        b.vy = Math.min(b.vy, 0);
        b.vx *= 0.9; b.va *= 0.9;
      }
      b.supported = up > 0 || sandUp > 0;
      b.x += right - left;
      b.y += down - up;
    }

    function displace(gx, gy, b) {
      // A wall moved onto this grain: push it to the nearest free cell outside the bucket, so ploughed sand
      // heaps up around it. (Never into the bucket: sand only gets in by falling through the opening.)
      const i = gy * W + gx; const sh = shade[i];
      world[i] = EMPTY;
      const c = Math.cos(b.a); const s = Math.sin(b.a);
      const [x0, y0, x1, y1] = b.box;
      for (const [dx, dy] of NEAR) {
        const x = gx + dx; const y = gy + dy;
        if (x < 0 || x >= W || y < 0 || y >= H) continue;
        const j = y * W + x;
        if (world[j] !== EMPTY) continue;
        const rx = x + 0.5 - b.x; const ry = y + 0.5 - b.y;
        const lx = c * rx + s * ry; const ly = -s * rx + c * ry;
        if (lx > x0 - 0.8 && lx < x1 + 0.8 && ly > y0 - 0.8 && ly < y1 + 0.8) continue;
        world[j] = SAND; shade[j] = sh;
        return;
      }
      // Nothing free nearby (dug in deep, with the bucket leaning over the spot): heap the grain onto the
      // sand surface beside the bucket, on the side it was pushed towards.
      const side = gx + 0.5 >= b.x ? 1 : -1;
      for (let k = 1; k < 2 * W; k++) {
        const x = gx + (k < W ? side * k : -side * (k - W + 1));
        if (x < 0 || x >= W) continue;
        let y = 0;
        while (y < H && world[y * W + x] === EMPTY) y++;
        y--;
        if (y < 0) continue;
        const rx = x + 0.5 - b.x; const ry = y + 0.5 - b.y;
        const lx = c * rx + s * ry; const ly = -s * rx + c * ry;
        if (lx > x0 - 0.8 && lx < x1 + 0.8 && ly > y0 - 0.8 && ly < y1 + 0.8) continue;
        world[y * W + x] = SAND; shade[y * W + x] = sh;
        return;
      }
    }

    function plough(b) {
      // Clear sand out of the walls' way. Run every substep, so a fast drag can't jump the walls past
      // sand and land the open inside of the bucket on top of it. Only a bucket in hand ploughs: left alone,
      // it would push away the very grains it rests on and burrow down to the floor.
      if (!drag || drag.body !== b) return;
      const c = Math.cos(b.a); const s = Math.sin(b.a);
      for (const [lx, ly] of b.wallPts) {
        const gx = Math.floor(b.x + c * lx - s * ly); const gy = Math.floor(b.y + s * lx + c * ly);
        if (gx < 0 || gx >= W || gy < 0 || gy >= H) continue;
        if (world[gy * W + gx] === SAND) displace(gx, gy, b);
      }
    }

    function rasterize(b) {
      const c = Math.cos(b.a); const s = Math.sin(b.a);
      for (const [lx, ly] of b.wallPts) {
        const gx = Math.floor(b.x + c * lx - s * ly); const gy = Math.floor(b.y + s * lx + c * ly);
        if (gx < 0 || gx >= W || gy < 0 || gy >= H) continue;
        const i = gy * W + gx;
        if (world[i] === SAND) {
          if (!drag || drag.body !== b) continue; // a resting bucket just sits on the sand it touches
          displace(gx, gy, b);
        }
        if (world[i] !== SOLID) { world[i] = SOLID; solidList.push(i); }
      }
      // The sand already in the bucket is solid to sand outside it: new sand piles up on the load
      // instead of sliding in on top of grains that are already there.
      // Mark it at the same four points per cell that capture() looks at, so there are no gaps to slip through.
      // Also note which cells are inside the bucket at all (see stepWorld).
      const p = b.pocket;
      for (let k = 0; k < b.grid.length; k++) {
        const ci = k % p.w; const cj = (k / p.w) | 0;
        for (let q = 0; q < 4; q++) {
          const lx = p.x0 + ci + (q & 1) * 0.5 + 0.25; const ly = p.y0 + cj + (q >> 1) * 0.5 + 0.25;
          const gx = Math.floor(b.x + c * lx - s * ly); const gy = Math.floor(b.y + s * lx + c * ly);
          if (gx < 0 || gx >= W || gy < 0 || gy >= H) continue;
          const i = gy * W + gx;
          if (!inside[i]) { inside[i] = 1; insideList.push(i); }
          if (b.grid[k] && world[i] === EMPTY) { world[i] = SOLID; solidList.push(i); }
        }
      }
    }

    function capture(b) {
      // Sand that has come in through the opening becomes part of the bucket's load, whichever way the
      // bucket faces. (Sand can't get in any other way: the walls push it outside.)
      const p = b.pocket; const c = Math.cos(b.a); const s = Math.sin(b.a);
      for (let j = 0; j < p.h * 2; j++) {
        for (let i = 0; i < p.w * 2; i++) {
          const lx = p.x0 + i / 2 + 0.25; const ly = p.y0 + j / 2 + 0.25;
          const gx = Math.floor(b.x + c * lx - s * ly); const gy = Math.floor(b.y + s * lx + c * ly);
          if (gx < 0 || gx >= W || gy < 0 || gy >= H) continue;
          const wi = gy * W + gx;
          if (world[wi] !== SAND) continue;
          let k = (j >> 1) * p.w + (i >> 1);
          if (b.grid[k]) k = freeNear(b, i >> 1, j >> 1);
          if (k < 0) continue; // the bucket is full: the grain just stays where it is (moving it would loop forever)
          b.grid[k] = 1; b.shade[k] = shade[wi]; b.count++; world[wi] = EMPTY;
        }
      }
    }

    function freeNear(b, i, j) {
      // A grain ended up where the load already is (the bucket moved onto it): settle it in a gap right next
      // to that spot. If there's none, it stays put outside the load. (Sending it to some far-off gap, like
      // one by the opening, would just spill it straight back out, forever.)
      const p = b.pocket;
      for (let d = 1; d <= 2; d++) {
        for (let dj = -d; dj <= d; dj++) {
          for (let di = -d; di <= d; di++) {
            const ni = i + di; const nj = j + dj;
            if (ni < 0 || ni >= p.w || nj < 0 || nj >= p.h) continue;
            const k = nj * p.w + ni;
            if (!b.grid[k]) return k;
          }
        }
      }
      return -1;
    }

    function exitGrain(b, idx, ni, nj) {
      // A grain spilling out of the opening goes to the first world cell that's clearly outside the bucket.
      // (With the bucket turned, the cell just past the rim can still overlap the inside, and the grain
      // would be scooped straight back in, over and over.)
      const p = b.pocket; const c = Math.cos(b.a); const s = Math.sin(b.a);
      const lx = p.x0 + ni + 0.5;
      for (let ly = p.y0 + nj + 0.5; ly > p.y0 - 3; ly -= 0.5) {
        const gx = Math.floor(b.x + c * lx - s * ly); const gy = Math.floor(b.y + s * lx + c * ly);
        if (gx < 0 || gx >= W || gy < 0 || gy >= H) return false;
        const wi = gy * W + gx;
        if (world[wi] !== EMPTY) return false;
        // the cell's centre in the bucket's frame: is it out past the rim, by more than half a cell's diagonal?
        const rx = gx + 0.5 - b.x; const ry = gy + 0.5 - b.y;
        if (-s * rx + c * ry > p.y0 - 0.72) continue;
        if (gy + 1 < H && inside[wi + W]) continue; // it would only drop straight back in, so it stays put
        world[wi] = SAND; shade[wi] = b.shade[idx]; fresh[wi] = 1; b.grid[idx] = 0; b.count--;
        return true;
      }
      return false;
    }

    function stepPocket(b) {
      // Sand inside a tool falls the way gravity points relative to the tool, and spills out of the open top.
      if (!b.count) return 0;
      const p = b.pocket;
      let k = Math.round(Math.atan2(Math.cos(b.a), Math.sin(b.a)) / (Math.PI / 4));
      k = ((k % 8) + 8) % 8;
      const order = b.orders[k];
      const d0 = DIRS[k]; const d1 = DIRS[(k + 1) % 8]; const d2 = DIRS[(k + 7) % 8];
      b.moved.fill(0);
      let n = 0;
      for (let o = 0; o < order.length; o++) {
        const idx = order[o];
        if (!b.grid[idx] || b.moved[idx]) continue;
        const i = idx % p.w; const j = (idx / p.w) | 0;
        const tries = rnd() < 0.5 ? [d0, d1, d2] : [d0, d2, d1];
        for (const [dx, dy] of tries) {
          const ni = i + dx; const nj = j + dy;
          if (nj < 0) { if (exitGrain(b, idx, ni, nj)) { n++; break; } continue; }
          if (ni < 0 || ni >= p.w || nj >= p.h) continue;
          const t = nj * p.w + ni;
          if (b.grid[t]) continue;
          b.grid[t] = 1; b.shade[t] = b.shade[idx]; b.grid[idx] = 0; b.moved[t] = 1; n++;
          break;
        }
      }
      return n;
    }

    function stepWorld() {
      let n = 0;
      flip = !flip;
      for (let y = H - 2; y >= 0; y--) {
        for (let xi = 0; xi < W; xi++) {
          const x = flip ? xi : W - 1 - xi;
          const i = y * W + x;
          if (world[i] !== SAND) continue;
          const below = i + W;
          if (world[below] === EMPTY) { world[below] = SAND; shade[below] = shade[i]; fresh[below] = 1; world[i] = EMPTY; n++; continue; }
          // Sand can drop straight into the bucket's opening, but not slide sideways in through it: otherwise
          // a grain spilling over the lip slides straight back in, gets spilled again, and so on forever.
          const dl = x > 0 && world[below - 1] === EMPTY && (!inside[below - 1] || inside[i]);
          const dr = x < W - 1 && world[below + 1] === EMPTY && (!inside[below + 1] || inside[i]);
          if (!dl && !dr) continue;
          const t = dl && dr ? (rnd() < 0.5 ? below - 1 : below + 1) : dl ? below - 1 : below + 1;
          world[t] = SAND; shade[t] = shade[i]; fresh[t] = 1; world[i] = EMPTY; n++;
        }
      }
      return n;
    }

    function setFill(target) {
      const p = bucket.pocket;
      target = clamp(Math.round(target), 0, p.w * p.h);
      for (let j = p.h - 1; j >= 0 && bucket.count < target; j--) {
        for (let i = 0; i < p.w && bucket.count < target; i++) {
          const k = j * p.w + i;
          if (!bucket.grid[k]) { bucket.grid[k] = 1; bucket.shade[k] = (rnd() * 4) | 0; bucket.count++; }
        }
      }
      for (let j = 0; j < p.h && bucket.count > target; j++) {
        for (let i = 0; i < p.w && bucket.count > target; i++) {
          const k = j * p.w + i;
          if (bucket.grid[k]) { bucket.grid[k] = 0; bucket.count--; }
        }
      }
    }

    const volume = () => Math.round(Math.min(1, bucket.count / cap) * 100);
    function report() {
      const v = volume();
      if (v === lastV) return;
      lastV = v;
      valEl.textContent = `${v}%`;
      a11y.value = String(v);
      a11y.setAttribute('aria-valuetext', `${v}%`);
      if (!silent) onChange(v);
    }

    /* ---------- loop ---------- */
    function simulate() {
      for (const i of solidList) if (world[i] === SOLID) world[i] = EMPTY;
      solidList.length = 0;
      for (const i of insideList) inside[i] = 0;
      insideList.length = 0;
      for (const b of bodies) {
        // Always step the bucket: if it "slept", sand sliding out from under it would leave it hanging in the air.
        const held = drag && drag.body === b;
        const cm = centerOfMass(b);
        for (let k = 0; k < SUB; k++) { stepBody(b, DT / SUB, cm); plough(b); }
        const still = Math.hypot(b.vx, b.vy) < 2 && Math.abs(b.va) < 0.1;
        b.sleep = !held && still && b.supported ? b.sleep + 1 : 0;
      }
      for (const b of bodies) rasterize(b);
      for (const b of bodies) capture(b);
      fresh.fill(0);
      let moves = stepWorld() + stepWorld();
      for (const b of bodies) moves += stepPocket(b) + stepPocket(b);
      return moves > 0 || !!drag || bodies.some((b) => b.sleep <= 30);
    }

    // Fixed 60 steps a second whatever the screen's refresh rate: otherwise it's double speed at 120 Hz
    // and slow motion (floaty) whenever the browser throttles frames.
    let last = 0;
    let acc = 0;
    function frame(now) {
      raf = 0;
      if (destroyed) return;
      acc = Math.min(acc + (last ? (now - last) / 1000 : DT), 4 * DT);
      last = now;
      while (acc >= DT) { acc -= DT; calm = simulate() ? 0 : calm + 1; }
      report();
      draw();
      if (calm < 30) raf = requestAnimationFrame(frame); else last = 0;
    }
    function wake() {
      calm = 0;
      if (!raf && !destroyed) raf = requestAnimationFrame(frame);
    }

    /* ---------- drawing ---------- */
    function readTheme() {
      const cs = getComputedStyle(root);
      const sky = cs.getPropertyValue('--sky').trim().match(/\d+/g);
      if (sky) theme.sky = sky.slice(0, 3).map(Number);
      const accent = cs.getPropertyValue('--accent').trim();
      if (accent) theme.bucket = accent;
      const handle = cs.getPropertyValue('--muted').trim();
      if (handle) theme.handle = handle;
    }

    function drawBucket() {
      ctx.fillStyle = theme.bucket;
      ctx.beginPath();
      ctx.moveTo(-13, -14); ctx.lineTo(-11, -14); ctx.lineTo(-11, 12); ctx.lineTo(11, 12); ctx.lineTo(11, -14);
      ctx.lineTo(13, -14); ctx.lineTo(13, 14); ctx.lineTo(-13, 14); ctx.closePath();
      ctx.fill();
      ctx.fillStyle = 'rgba(0,0,0,.18)';
      ctx.fillRect(-14, -15, 4, 2); ctx.fillRect(10, -15, 4, 2); ctx.fillRect(-13, 12, 26, 2);
      ctx.fillStyle = 'rgba(255,255,255,.28)';
      ctx.fillRect(-12.6, -12, 0.8, 22);
      ctx.strokeStyle = theme.handle; ctx.lineWidth = 0.9;
      ctx.beginPath(); ctx.arc(0, -13, 12.5, Math.PI, 2 * Math.PI); ctx.stroke();
    }

    function draw() {
      const d = img.data;
      const [sr, sg, sb] = theme.sky;
      for (let i = 0, o = 0; i < W * H; i++, o += 4) {
        if (world[i] === SAND) { const c = SAND_COLORS[shade[i]]; d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; } else { d[o] = sr; d[o + 1] = sg; d[o + 2] = sb; }
        d[o + 3] = 255;
      }
      offCtx.putImageData(img, 0, 0);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(off, 0, 0, canvas.width, canvas.height);
      const sc = canvas.width / W;
      for (const b of bodies) {
        const c = Math.cos(b.a) * sc; const s = Math.sin(b.a) * sc;
        ctx.setTransform(c, s, -s, c, b.x * sc, b.y * sc);
        const p = b.pocket;
        // The inside of the tool: drawn only, so it never touches the sand simulation.
        ctx.fillStyle = theme.bucketInside;
        ctx.fillRect(-11.1, -14, 22.2, 26.1);
        for (let col = 0; col < 4; col++) {
          const [r, g, bl] = SAND_COLORS[col];
          ctx.fillStyle = `rgb(${r},${g},${bl})`;
          for (let k = 0; k < b.grid.length; k++) {
            if (b.grid[k] && b.shade[k] === col) ctx.fillRect(p.x0 + (k % p.w) - 0.02, p.y0 + ((k / p.w) | 0) - 0.02, 1.04, 1.04);
          }
        }
        drawBucket();
      }
    }

    function layout() {
      const sheet = !mqDock.matches;
      root.dataset.mode = sheet ? 'sheet' : 'dock';
      const cssW = sheet ? Math.min(window.innerWidth - 32 - 20, 480) : 240;
      const cssH = Math.round((cssW * H) / W);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      readTheme();
      draw();
    }

    /* ---------- input ---------- */
    function toGrid(e) {
      const r = canvas.getBoundingClientRect();
      return [clamp(((e.clientX - r.left) / r.width) * W, 0, W), clamp(((e.clientY - r.top) / r.height) * H, 0, H)];
    }
    function pick(wx, wy, margin) {
      for (const b of bodies) {
        const [lx, ly] = toLocal(b, wx, wy);
        const [x0, y0, x1, y1] = b.box;
        if (lx >= x0 - margin && lx <= x1 + margin && ly >= y0 - margin && ly <= y1 + margin) return { b, lx: clamp(lx, x0, x1), ly: clamp(ly, y0, y1) };
        if (b === bucket && ly < -13 && Math.abs(Math.hypot(lx, ly + 13) - 12.5) < 1.5 + margin) return { b, lx, ly };
      }
      return null;
    }
    const onDown = (e) => {
      const [wx, wy] = toGrid(e);
      const hit = pick(wx, wy, e.pointerType === 'mouse' ? 1 : 3);
      if (!hit || e.button > 0) return;
      e.preventDefault();
      try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      drag = { body: hit.b, lx: hit.lx, ly: hit.ly, tx: wx, ty: wy, id: e.pointerId };
      for (const b of bodies) b.sleep = 0;
      canvas.style.cursor = 'grabbing';
      wake();
    };
    const onMove = (e) => {
      const [wx, wy] = toGrid(e);
      if (drag && e.pointerId === drag.id) { drag.tx = wx; drag.ty = wy; wake(); return; }
      if (e.pointerType === 'mouse') canvas.style.cursor = pick(wx, wy, 1) ? 'grab' : 'default';
    };
    const onUp = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      canvas.style.cursor = 'grab';
      wake();
    };
    const onWheel = (e) => {
      const [wx, wy] = toGrid(e);
      const hit = drag ? { b: drag.body } : pick(wx, wy, 1);
      if (!hit) return;
      e.preventDefault();
      hit.b.va += Math.sign(e.deltaY) * 1.5;
      hit.b.sleep = 0;
      wake();
    };
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    // If the browser drops the drag without a pointerup (released outside the window, etc.), let go.
    canvas.addEventListener('lostpointercapture', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });

    a11y.addEventListener('input', () => {
      setFill((Number(a11y.value) / 100) * cap);
      report();
      draw();
    });

    const close = () => root.classList.remove('open');
    root.querySelector('.sand-done').addEventListener('click', close);
    root.addEventListener('click', (e) => { if (e.target === root) close(); });
    const onKey = (e) => { if (e.key === 'Escape' && root.classList.contains('open')) close(); };
    const onTheme = () => { readTheme(); draw(); };
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', layout);
    mqDock.addEventListener('change', layout);
    mqDark.addEventListener('change', onTheme);


    /* ---------- start ---------- */
    const start = (clamp(Number(opts.volume) || 0, 0, 100) / 100) * cap;
    setFill(start);
    for (let i = 0; i < 90; i++) simulate(); // let everything settle out of sight
    setFill(start);
    report();
    silent = false;
    layout();
    wake();

    return {
      el: root,
      panel,
      open() {
        if (root.dataset.mode === 'sheet') {
          root.classList.add('open');
          layout();
          root.querySelector('.sand-done').focus({ preventScroll: true });
        } else {
          root.classList.remove('pulse');
          void root.offsetWidth; // restart the animation
          root.classList.add('pulse');
        }
        wake();
      },
      destroy() {
        destroyed = true;
        cancelAnimationFrame(raf);
        document.removeEventListener('keydown', onKey);
        window.removeEventListener('resize', layout);
        mqDock.removeEventListener('change', layout);
        mqDark.removeEventListener('change', onTheme);
        root.remove();
      },
    };
  }

  return { mount };
})();
