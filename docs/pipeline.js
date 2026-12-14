/* pipeline.js — static, in-browser port of gridsprite.py (GitHub Pages).
 *
 * Faithful 1:1 translation of the numpy pipeline: grid detection,
 * rectification, palette quantization, background flood fill, cleanup,
 * maximal-rectangle meshing, SVG generation. Validated against the Python
 * implementation on the repo's sample images and generated fixtures
 * (see tools/validate_static.py + tools/validate_static.mjs). The comments
 * here only cover what differs from gridsprite.py; the reasoning behind each
 * step is documented there.
 *
 * Image input: { width, height, data } with data = Uint8ClampedArray RGBA
 * (4 bytes per pixel, row-major), matching PIL's Image.convert("RGBA").
 * A mapping is an Int32Array of palette indices, row-major; CLEAR (-1) is a
 * transparent cell. A palette is a Uint8Array of r, g, b triples.
 *
 * Runs both in the browser (window.GridSprite) and under node
 * (module.exports) for validation.
 */
"use strict";

const ALIGN_TOL = 0.25;
const SMOOTH = [1, 8, 28, 56, 70, 56, 28, 8, 1];
const FREQ_STEP = 0.1;
const FIT_SHARE = 0.9;
const PEAK_SHARE = 0.08;
const MIN_PEAKS = 6;
const MIN_SCORE = 0.65;
const SNAP_PX = 0.5;
const SNAP_CELL = 0.06;
const SMEAR_CONF = 0.9;
const SMEAR_FLAT = 0.35;
const ALPHA_CUT = 128;
const MODE_SHARE = 0.5;
const CELL_TOL = 40;
const LAB_SCALE = 400.0;
const RARE_REACH = 2.0;
const BG_SHARE = 0.3;
const CLEAR = -1;           // mapping value of a transparent cell
const MAX_EXACT_COLORS = 256;
const N4 = [[-1, 0], [1, 0], [0, -1], [0, 1]];
const N8 = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
const CLEAN_DEFAULTS = { speck: 3, gap: 2, pinhole: 2, fringe: 3, orphanTol: 40, punchBg: false };
const BG_LIKE = 40;
const BLOB_TOL = 40;
const HALO_TOL = 90;
const ORPHAN_VOTES = 5;

/* ------------------------------------------------------------- math utils */

/* numpy-style rounding: half-to-even (banker's rounding). */
function rint(x){
  const f = Math.floor(x);
  const d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return (f % 2 === 0) ? f : f + 1;
}

/* linear-interpolated percentile of an ascending array */
function percentile(sorted, pct){
  const n = sorted.length;
  const h = (n - 1) * (pct / 100);
  const lo = Math.floor(h);
  const hi = Math.min(lo + 1, n - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (h - lo);
}

function median(sorted){
  const n = sorted.length;
  if (n % 2 === 1) return sorted[(n - 1) / 2];
  return (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

/* ------------------------------------------------------------------ colors */

function hexc(rgb){ // rgb: array/tuple of 3 ints
  return "#" + ((1 << 24) | (rgb[0] << 16) | (rgb[1] << 8) | rgb[2])
    .toString(16).slice(1);
}

function unhex(h){
  const n = parseInt(h.replace(/^#/, ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/* "%.3f" then rstrip("0").rstrip(".") */
function fmt(v){
  let s = v.toFixed(3);
  s = s.replace(/0+$/, "");
  if (s.endsWith(".")) s = s.slice(0, -1);
  return s;
}

/* ------------------------------------------------------------ grid setup */

function edgeProfile(image, axis){
  const H = image.height, W = image.width, d = image.data;
  const v = new Float64Array(W * H);
  for (let i = 0; i < W * H; i++){
    v[i] = d[i*4+3] * (d[i*4] + d[i*4+1] + d[i*4+2] + 765);
  }
  const n = axis === 1 ? W - 1 : H - 1;
  const g = new Float64Array(n);
  if (axis === 1){
    for (let y = 0; y < H; y++){
      for (let x = 0; x < n; x++) g[x] += Math.abs(v[y * W + x + 1] - v[y * W + x]);
    }
  } else {
    for (let y = 0; y < n; y++){
      let s = 0;
      for (let x = 0; x < W; x++) s += Math.abs(v[(y + 1) * W + x] - v[y * W + x]);
      g[y] = s;
    }
  }
  // integer kernel on integer sums: exact, whatever the order of additions
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++){
    let s = 0;
    for (let j = 0; j < 9; j++){
      const gi = i + j - 4;
      if (gi >= 0 && gi < n) s += SMOOTH[j] * g[gi];
    }
    out[i] = s;
  }
  return out;
}

function findStrongPeaks(profile){
  const sorted = Float64Array.from(profile).sort();
  const floor = percentile(sorted, 50.0);
  const thr = floor + PEAK_SHARE * (sorted[sorted.length - 1] - floor);
  const pos = [], amps = [];
  for (let i = 2; i < profile.length - 2; i++){
    if (profile[i] > floor && profile[i] >= thr &&
        profile[i] > profile[i-1] && profile[i] >= profile[i+1]){
      pos.push(i + 1.0);
      amps.push(Math.sqrt(profile[i] - floor));
    }
  }
  return { pos, amps };
}

function spectrum(pos, amps, minScale, maxScale, span){
  const df = FREQ_STEP / span;
  const f0 = 1.0 / maxScale;
  const n = Math.floor((1.0 / minScale - f0) / df + 1e-9) + 1;
  let total = 0;
  for (const a of amps) total += a;
  const score = new Float64Array(n);
  for (let i = 0; i < n; i++){
    const tf = 2 * Math.PI * (f0 + df * i);
    let c = 0, s = 0;
    for (let k = 0; k < pos.length; k++){
      const ang = tf * pos[k];
      c += amps[k] * Math.cos(ang);
      s += amps[k] * Math.sin(ang);
    }
    score[i] = Math.hypot(c, s) / total;
  }
  return { score, f0, df };
}

function maxOf(arr, lo, hi){
  let m = -Infinity;
  for (let i = lo; i < hi; i++) if (arr[i] > m) m = arr[i];
  return m;
}

function pickPeriod(score){
  const n = score.length;
  const best = maxOf(score, 0, n);
  if (best < MIN_SCORE)
    throw new Error("no common grid phase fits the strong edges; " +
                    "the image may mix resolutions or be floating art");
  for (let i = 0; i < n; i++){
    if (score[i] >= FIT_SHARE * best &&
        (i === 0 || score[i] >= score[i-1]) &&
        (i === n - 1 || score[i] > score[i+1])) return i;
  }
  let arg = 0;
  for (let i = 1; i < n; i++) if (score[i] > score[arg]) arg = i;
  return arg;
}

function periodFits(ax, step){
  const n = ax.score.length;
  const i = rint((1.0 / step - ax.f0) / ax.df);
  const lo = Math.max(0, i - 2), hi = Math.min(n, i + 3);
  return lo < hi && maxOf(ax.score, lo, hi) >= FIT_SHARE * maxOf(ax.score, 0, n);
}

function circularPhase(amps, pos, step){
  let s = 0, c = 0;
  for (let i = 0; i < pos.length; i++){
    const ang = 2 * Math.PI * pos[i] / step;
    s += amps[i] * Math.sin(ang);
    c += amps[i] * Math.cos(ang);
  }
  let ph = (Math.atan2(s, c) * step / (2 * Math.PI)) % step;
  if (ph < 0) ph += step;          // python % semantics (result sign = divisor)
  return ph;
}

function fitLines(pos, amps, step){
  let phase = circularPhase(amps, pos, step);
  for (let pass = 0; pass < 4; pass++){
    let sw = 0, sk = 0, sp = 0, skk = 0, skp = 0;
    for (let i = 0; i < pos.length; i++){
      const p = pos[i], a = amps[i];
      const k = rint((p - phase) / step);
      if (Math.abs(p - (phase + k * step)) > ALIGN_TOL * step) continue;
      sw += a;
      sk += a * k;
      sp += a * p;
      skk += a * k * k;
      skp += a * k * p;
    }
    const den = sw * skk - sk * sk;
    if (den <= 0) break;
    step = (sw * skp - sk * sp) / den;
    phase = (sp - step * sk) / sw;
  }
  return { step, phase };
}

function snapGrid(step, phase, size){
  const origin = phase - rint(phase / step) * step;
  const n = rint(size / step);
  if (n >= 2){
    const end = phase + rint((size - phase) / step) * step - size;
    if (Math.max(Math.abs(origin), Math.abs(end)) <= Math.max(SNAP_PX, SNAP_CELL * step))
      return { step: size / n, origin: 0.0 };
  }
  return { step, origin };
}

function lineDeviation(pos, step, origin){
  const dev = new Float64Array(pos.length);
  for (let i = 0; i < pos.length; i++){
    dev[i] = Math.abs(pos[i] - (origin + rint((pos[i] - origin) / step) * step));
  }
  return dev;
}

function lineConfidence(pos, amps, step, origin){
  let s = 0, c = 0, w = 0;
  for (let i = 0; i < pos.length; i++){
    const ang = 2 * Math.PI * (pos[i] - origin) / step;
    s += amps[i] * Math.sin(ang);
    c += amps[i] * Math.cos(ang);
    w += amps[i];
  }
  return Math.sqrt(s * s + c * c) / w;
}

// Rank full-canvas square grids by support from edge peaks on both axes.
function gridCandidates(image,minScale=4,maxScale=64){
  const span=Math.max(image.width,image.height);
  const axes=[1,0].map(axis=>findStrongPeaks(edgeProfile(image,axis)));
  if(axes.some(a=>a.pos.length<2))return [];
  const [x,y]=axes.map(a=>spectrum(a.pos,a.amps,minScale,maxScale,span));
  const scores=x.score.map((v,i)=>Math.min(v,y.score[i]));
  const peaks=[];
  scores.forEach((score,i)=>{
    if(score<.15||score<(scores[i-1]??0)||score<=(scores[i+1]??0))return;
    const f=x.f0+i*x.df;
    const ncols=Math.round(image.width*f),nrows=Math.round(image.height*f);
    if(ncols&&nrows&&ncols*nrows<=1048576)peaks.push({ncols,nrows,score});
  });
  const choices=[];
  for(const p of peaks.sort((a,b)=>b.score-a.score)){
    if(!choices.some(q=>Math.abs(q.ncols-p.ncols)<2&&Math.abs(q.nrows-p.nrows)<2))choices.push(p);
    if(choices.length===5)break;
  }
  return choices;
}

function detectGrid(image, minScale, maxScale){
  const W = image.width, H = image.height;
  const axes = [];
  for (const [axis, size] of [[1, W], [0, H]]){
    const { pos, amps } = findStrongPeaks(edgeProfile(image, axis));
    if (pos.length < MIN_PEAKS)
      throw new Error("not enough edge structure to detect a grid");
    const { score, f0, df } = spectrum(pos, amps, minScale, maxScale, size);
    axes.push({ pos, amps, size, score, f0, df,
                step: 1.0 / (f0 + df * pickPeriod(score)) });
  }
  const s0 = axes[0].step, s1 = axes[1].step;
  if (Math.abs(s0 - s1) > 0.02 * Math.max(s0, s1)){
    for (const cand of [Math.max(s0, s1), Math.min(s0, s1)]){
      if (axes.every(ax => periodFits(ax, cand))){
        for (const ax of axes) ax.step = cand;
        break;
      }
    }
  }
  const out = axes.map(ax => {
    const fit = fitLines(ax.pos, ax.amps, ax.step);
    const { step, origin } = snapGrid(fit.step, fit.phase, ax.size);
    return { step, origin, dev: lineDeviation(ax.pos, step, origin),
             conf: lineConfidence(ax.pos, ax.amps, step, origin) };
  });
  const [gx, gy] = out;
  return {
    sx: gx.step, x0: gx.origin, sy: gy.step, y0: gy.origin,
    ncols: Math.max(2, rint((W - gx.origin) / gx.step)),
    nrows: Math.max(2, rint((H - gy.origin) / gy.step)),
    devX: gx.dev, devY: gy.dev, exact: false, conf: Math.min(gx.conf, gy.conf),
  };
}

/* -------------------------------------------------------- exact pixel art */

/* Clean pixel art read exactly: {grid, palette, mapping}, or null. Port of
 * exact_grid: only fully opaque or fully clear pixels, at most
 * MAX_EXACT_COLORS colors, even square blocks from the top-left corner (the
 * largest such block is one cell). Palette ordered by cell count, ties by
 * color value; clear cells map to CLEAR. */
function exactGrid(image){
  const W = image.width, H = image.height, d = image.data;
  const key = new Int32Array(W * H);
  for (let i = 0; i < W * H; i++){
    const a = d[i*4+3];
    if (a !== 0 && a !== 255) return null;
    key[i] = a === 255 ? (d[i*4] << 16) | (d[i*4+1] << 8) | d[i*4+2] : CLEAR;
  }
  let side = W, b = H;
  while (b){ [side, b] = [b, side % b]; }
  let block = side;
  for (; block >= 1; block--){
    if (side % block) continue;
    let even = true;
    for (let y = 0; y < H && even; y++){
      const row = Math.floor(y / block) * block * W;
      for (let x = 0; x < W; x++){
        if (key[y * W + x] !== key[row + Math.floor(x / block) * block]){ even = false; break; }
      }
    }
    if (even) break;
  }
  const nrows = H / block, ncols = W / block;
  if (nrows < 2 || ncols < 2) return null;
  const counts = new Map();
  const small = new Int32Array(nrows * ncols);
  for (let y = 0; y < nrows; y++){
    for (let x = 0; x < ncols; x++){
      const k = key[y * block * W + x * block];
      small[y * ncols + x] = k;
      if (k !== CLEAR) counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  if (counts.size === 0 || counts.size > MAX_EXACT_COLORS) return null;
  const colors = [...counts.keys()].sort((p, q) => p - q)
    .sort((p, q) => counts.get(q) - counts.get(p));   // stable: ties by value
  const rank = new Map(colors.map((c, k) => [c, k]));
  const mapping = new Int32Array(nrows * ncols);
  for (let i = 0; i < mapping.length; i++){
    mapping[i] = small[i] === CLEAR ? CLEAR : rank.get(small[i]);
  }
  const palette = new Uint8Array(colors.length * 3);
  colors.forEach((c, k) => {
    palette[k*3] = (c >> 16) & 255; palette[k*3+1] = (c >> 8) & 255; palette[k*3+2] = c & 255;
  });
  const zero = new Float64Array(1);
  return {
    grid: { sx: block, x0: 0, sy: block, y0: 0, ncols, nrows, devX: zero, devY: zero, exact: true },
    palette, mapping,
  };
}

/* A few-color image that reads as 1px clean pixel art but is really a
 * smeared upscale: {grid, cells, clear, rmse}, or null. */
function imageSpread(image){
  const d = image.data, total = image.width * image.height;
  let n = 0;
  const s = [0, 0, 0], q = [0, 0, 0];
  for (let i = 0; i < total; i++){
    if (d[i*4+3] < ALPHA_CUT) continue;
    n++;
    for (let ch = 0; ch < 3; ch++){ const v = d[i*4+ch]; s[ch] += v; q[ch] += v * v; }
  }
  if (!n) return 0.0;
  let num = 0.0;
  for (let ch = 0; ch < 3; ch++) num += q[ch] - s[ch] * s[ch] / n;
  return Math.sqrt(num / n);
}

function smearedGrid(image, minScale, maxScale){
  let grid;
  try { grid = detectGrid(image, minScale, maxScale); }
  catch (e){ return null; }
  if (grid.conf < SMEAR_CONF) return null;
  const { cells, clear, rmse } = rectify(image, grid);
  if (rmse > SMEAR_FLAT * imageSpread(image)) return null;
  return { grid, cells, clear, rmse };
}

/* ----------------------------------------------------------- rectification */

function cellSpan(origin, step, i, size, inner){
  let a = Math.max(0, Math.floor(origin + i * step + inner * step));
  let b = Math.min(size, Math.ceil(origin + (i + 1) * step - inner * step));
  if (b <= a){
    a = Math.min(size - 1, Math.max(0, Math.floor(origin + (i + 0.5) * step)));
    b = a + 1;
  }
  return [a, b];
}

/* keys: packed 0xRRGGBB of the cell's opaque pixels -> [r, g, b] */
function cellColor(keys){
  const n = keys.length;
  const counts = new Map();
  for (const k of keys) counts.set(k, (counts.get(k) || 0) + 1);
  let top = -1, topCount = 0;                // most common, smallest key on ties
  for (const [k, c] of counts){
    if (c > topCount || (c === topCount && k < top)){ top = k; topCount = c; }
  }
  if (topCount >= n * MODE_SHARE) return [(top >> 16) & 255, (top >> 8) & 255, top & 255];
  const ch = [new Int32Array(n), new Int32Array(n), new Int32Array(n)];
  for (let i = 0; i < n; i++){
    ch[0][i] = (keys[i] >> 16) & 255; ch[1][i] = (keys[i] >> 8) & 255; ch[2][i] = keys[i] & 255;
  }
  let cur = ch.map(c => Int32Array.from(c).sort()[(n - 1) >> 1]);
  for (let pass = 0; pass < 2; pass++){
    const sum = [0, 0, 0];
    let m = 0;
    for (let i = 0; i < n; i++){
      const dr = ch[0][i] - cur[0], dg = ch[1][i] - cur[1], db = ch[2][i] - cur[2];
      if (dr * dr + dg * dg + db * db > CELL_TOL * CELL_TOL) continue;
      m++;
      sum[0] += ch[0][i]; sum[1] += ch[1][i]; sum[2] += ch[2][i];
    }
    if (!m) break;
    cur = sum.map(v => rint(v / m));
  }
  return cur;
}

function rectify(image, grid, inner){
  if (inner === undefined) inner = 0.15;
  const H = image.height, W = image.width, d = image.data;
  const { nrows, ncols, sx, sy, x0, y0 } = grid;
  const cells = new Uint8Array(nrows * ncols * 3);
  const clear = new Uint8Array(nrows * ncols);
  let rmseNum = 0.0, rmseDen = 0;
  for (let i = 0; i < nrows; i++){
    const [ya, yb] = cellSpan(y0, sy, i, H, inner);
    for (let j = 0; j < ncols; j++){
      const [xa, xb] = cellSpan(x0, sx, j, W, inner);
      const keys = [];
      for (let y = ya; y < yb; y++){
        for (let x = xa; x < xb; x++){
          const p = (y * W + x) * 4;
          if (d[p+3] >= ALPHA_CUT) keys.push((d[p] << 16) | (d[p+1] << 8) | d[p+2]);
        }
      }
      const n = keys.length;
      if (n * 2 < (yb - ya) * (xb - xa)){ clear[i * ncols + j] = 1; continue; }
      const rgb = cellColor(keys);
      cells.set(rgb, (i * ncols + j) * 3);
      for (const shift of [16, 8, 0]){
        let s = 0, q = 0;
        for (const k of keys){ const v = (k >> shift) & 255; s += v; q += v * v; }
        rmseNum += q - s * s / n;
      }
      rmseDen += n;
    }
  }
  return { cells, clear, rmse: Math.sqrt(rmseNum / Math.max(1, rmseDen)) };
}

/* ------------------------------------------------------------ quantization */

/* sRGB 0..255 -> OKLab, as a Float64Array of L, a, b triples */
function oklab(rgb){
  const n = rgb.length / 3;
  const out = new Float64Array(n * 3);
  const lin = v => {
    const c = v / 255.0;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  for (let i = 0; i < n; i++){
    const r = lin(rgb[i*3]), g = lin(rgb[i*3+1]), b = lin(rgb[i*3+2]);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    out[i*3]   = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
    out[i*3+1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
    out[i*3+2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  }
  return out;
}

/* squared OKLab distance between entry i of a and entry j of b */
function labD2(a, i, b, j){
  const d0 = a[i*3] - b[j*3], d1 = a[i*3+1] - b[j*3+1], d2 = a[i*3+2] - b[j*3+2];
  return d0 * d0 + d1 * d1 + d2 * d2;
}

function tolD2(tol){
  const t = tol / LAB_SCALE;
  return t * t;
}

function buildPalette(cells, clear, nrows, ncols, tol){
  const N = nrows * ncols;
  const mapping = new Int32Array(N).fill(CLEAR);
  const countOf = new Map();
  for (let i = 0; i < N; i++){
    if (clear && clear[i]) continue;
    const key = (cells[i*3] << 16) | (cells[i*3+1] << 8) | cells[i*3+2];
    countOf.set(key, (countOf.get(key) || 0) + 1);
  }
  const ukeys = [...countOf.keys()].sort((a, b) => a - b);
  const U = ukeys.length;
  if (!U) return { palette: new Uint8Array(0), mapping };
  const indexOf = new Map(ukeys.map((k, u) => [k, u]));
  const counts = ukeys.map(k => countOf.get(k));
  const uniq = new Uint8Array(U * 3);
  ukeys.forEach((k, u) => {
    uniq[u*3] = (k >> 16) & 255; uniq[u*3+1] = (k >> 8) & 255; uniq[u*3+2] = k & 255;
  });
  const lab = oklab(uniq);
  const limit = tolD2(tol);

  // nearest cluster within tol, else a new one; most-used colors first
  const order = ukeys.map((_, u) => u).sort((a, b) => (counts[b] - counts[a]) || (a - b));
  let cents = [];                             // flat L, a, b
  const assign = new Int32Array(U);
  const nearest = u => {
    let best = 0, bestD = Infinity;
    for (let k = 0; k < cents.length / 3; k++){
      const dd = labD2(cents, k, lab, u);
      if (dd < bestD){ bestD = dd; best = k; }
    }
    return [best, bestD];
  };
  for (const u of order){
    if (cents.length){
      const [k, dd] = nearest(u);
      if (dd <= limit){ assign[u] = k; continue; }
    }
    assign[u] = cents.length / 3;
    cents.push(lab[u*3], lab[u*3+1], lab[u*3+2]);
  }
  const K = cents.length / 3;
  for (let pass = 0; pass < 2; pass++){
    const sums = new Float64Array(K * 3), tot = new Float64Array(K);
    for (let u = 0; u < U; u++){
      const k = assign[u];
      sums[k*3] += lab[u*3] * counts[u];
      sums[k*3+1] += lab[u*3+1] * counts[u];
      sums[k*3+2] += lab[u*3+2] * counts[u];
      tot[k] += counts[u];
    }
    for (let k = 0; k < K; k++){
      if (tot[k] > 0){
        cents[k*3] = sums[k*3] / tot[k];
        cents[k*3+1] = sums[k*3+1] / tot[k];
        cents[k*3+2] = sums[k*3+2] / tot[k];
      }
    }
    for (let u = 0; u < U; u++) assign[u] = nearest(u)[0];
  }

  // one color per cluster, clusters sharing a color merged
  const palKeys = [], index = new Map();
  const clusterToPal = new Int32Array(K).fill(-1);
  for (let k = 0; k < K; k++){
    let total = 0, top = -1, topW = 0;
    const sum = [0, 0, 0];
    for (let u = 0; u < U; u++){
      if (assign[u] !== k) continue;
      const w = counts[u];
      total += w;
      if (w > topW){ topW = w; top = u; }
      sum[0] += uniq[u*3] * w; sum[1] += uniq[u*3+1] * w; sum[2] += uniq[u*3+2] * w;
    }
    if (top < 0) continue;
    const rgb = topW * 2 >= total
      ? [uniq[top*3], uniq[top*3+1], uniq[top*3+2]]
      : sum.map(v => rint(v / total));
    const key = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
    if (!index.has(key)){ index.set(key, palKeys.length); palKeys.push(key); }
    clusterToPal[k] = index.get(key);
  }
  const palette = new Uint8Array(palKeys.length * 3);
  palKeys.forEach((k, i) => {
    palette[i*3] = (k >> 16) & 255; palette[i*3+1] = (k >> 8) & 255; palette[i*3+2] = k & 255;
  });
  for (let i = 0; i < N; i++){
    if (clear && clear[i]) continue;
    const key = (cells[i*3] << 16) | (cells[i*3+1] << 8) | cells[i*3+2];
    mapping[i] = clusterToPal[assign[indexOf.get(key)]];
  }
  return { palette, mapping };
}

function paletteCounts(palette, mapping){
  const counts = new Array(palette.length / 3).fill(0);
  for (let i = 0; i < mapping.length; i++) if (mapping[i] !== CLEAR) counts[mapping[i]]++;
  return counts;
}

/* {palette, mapping, remap}: unused entries dropped (in `order`, default as
 * they are); remap[old index] = new index, or -1 when the entry is gone. */
function dropUnused(palette, mapping, order){
  const K = palette.length / 3;
  const counts = paletteCounts(palette, mapping);
  const keep = (order || counts.map((_, k) => k)).filter(k => counts[k]);
  const remap = new Int32Array(K).fill(CLEAR);
  const pal = new Uint8Array(keep.length * 3);
  keep.forEach((k, i) => {
    remap[k] = i;
    pal[i*3] = palette[k*3]; pal[i*3+1] = palette[k*3+1]; pal[i*3+2] = palette[k*3+2];
  });
  const map = new Int32Array(mapping.length);
  for (let i = 0; i < mapping.length; i++) map[i] = mapping[i] === CLEAR ? CLEAR : remap[mapping[i]];
  return { palette: pal, mapping: map, remap };
}

function sortPalette(palette, mapping){
  const counts = paletteCounts(palette, mapping);
  const key = k => (palette[k*3] << 16) | (palette[k*3+1] << 8) | palette[k*3+2];
  const order = counts.map((_, k) => k)
    .sort((a, b) => (counts[b] - counts[a]) || (key(a) - key(b)));
  return dropUnused(palette, mapping, order);
}

function foldRare(palette, mapping, rare, tol){
  const map = Int32Array.from(mapping);
  const K = palette.length / 3;
  const counts = paletteCounts(palette, map);
  const lab = oklab(palette);
  const limit = tolD2(RARE_REACH * tol);
  const order = counts.map((_, k) => k).sort((a, b) => (counts[a] - counts[b]) || (a - b));
  for (const k of order){
    if (!(counts[k] > 0 && counts[k] <= rare)) continue;
    let j = -1, bestD = Infinity;
    for (let o = 0; o < K; o++){
      if (o === k || counts[o] === 0) continue;
      const dd = labD2(lab, o, lab, k);
      if (dd < bestD){ bestD = dd; j = o; }
    }
    if (j >= 0 && bestD <= limit){
      for (let i = 0; i < map.length; i++) if (map[i] === k) map[i] = j;
      counts[j] += counts[k];
      counts[k] = 0;
    }
  }
  return dropUnused(palette, map);
}

function reducePalette(palette, mapping, maxColors){
  const map = Int32Array.from(mapping);
  const counts = paletteCounts(palette, map);
  const lab = oklab(palette);
  const alive = counts.map((_, k) => k).filter(k => counts[k]);
  while (alive.length > Math.max(1, maxColors)){
    let bestD = Infinity, bi = -1, bj = -1;
    for (let n = 0; n < alive.length - 1; n++){
      for (let m = n + 1; m < alive.length; m++){
        const dd = labD2(lab, alive[m], lab, alive[n]);
        if (dd < bestD){ bestD = dd; bi = alive[n]; bj = alive[m]; }
      }
    }
    const [gone, kept] = counts[bi] >= counts[bj] ? [bj, bi] : [bi, bj];
    for (let i = 0; i < map.length; i++) if (map[i] === gone) map[i] = kept;
    counts[kept] += counts[gone];
    counts[gone] = 0;
    alive.splice(alive.indexOf(gone), 1);
  }
  return dropUnused(palette, map);
}

/* ----------------------------------------------------------------- cleanup */

/* Connected components of the cells where member(i) is true, as arrays of
 * cell indices in discovery order (row-major seeds, depth-first). */
function components(member, nrows, ncols, nbrs){
  const seen = new Uint8Array(nrows * ncols);
  const out = [];
  for (let s = 0; s < nrows * ncols; s++){
    if (seen[s] || !member(s)) continue;
    seen[s] = 1;
    const stack = [s], comp = [];
    while (stack.length){
      const i = stack.pop();
      comp.push(i);
      const y = Math.floor(i / ncols), x = i % ncols;
      for (const [dy, dx] of nbrs){
        const ny = y + dy, nx = x + dx;
        if (ny < 0 || nx < 0 || ny >= nrows || nx >= ncols) continue;
        const j = ny * ncols + nx;
        if (seen[j] || !member(j)) continue;
        seen[j] = 1;
        stack.push(j);
      }
    }
    out.push(comp);
  }
  return out;
}

function rgbDist(palette, i, j){
  const dr = palette[i*3] - palette[j*3], dg = palette[i*3+1] - palette[j*3+1],
        db = palette[i*3+2] - palette[j*3+2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/* Returns a new mapping; palette + tol > 0 turn on the color gate. */
function despeckle(mapping, nrows, ncols, maxSize, skipIdx, palette, tol){
  const map = Int32Array.from(mapping);
  const skip = skipIdx instanceof Set ? skipIdx : new Set(skipIdx || []);
  const gated = tol > 0 && palette;
  // same-color regions, 8-connected, ordered by their first cell
  const seen = new Uint8Array(nrows * ncols);
  const regions = [];
  for (let s = 0; s < nrows * ncols; s++){
    if (seen[s]) continue;
    const c = map[s];
    seen[s] = 1;
    const stack = [s], comp = [];
    while (stack.length){
      const i = stack.pop();
      comp.push(i);
      const y = Math.floor(i / ncols), x = i % ncols;
      for (const [dy, dx] of N8){
        const ny = y + dy, nx = x + dx;
        if (ny < 0 || nx < 0 || ny >= nrows || nx >= ncols) continue;
        const j = ny * ncols + nx;
        if (seen[j] || map[j] !== c) continue;
        seen[j] = 1;
        stack.push(j);
      }
    }
    if (c !== CLEAR && !skip.has(c) && comp.length < maxSize) regions.push({ c, comp });
  }
  let removedRegions = 0, removedCells = 0;
  for (const { c, comp } of regions){
    const inside = new Set(comp);
    const votes = new Map();
    for (const i of comp){
      const y = Math.floor(i / ncols), x = i % ncols;
      for (const [dy, dx] of N4){
        const ny = y + dy, nx = x + dx;
        if (ny < 0 || nx < 0 || ny >= nrows || nx >= ncols) continue;
        const j = ny * ncols + nx;
        if (inside.has(j)) continue;
        const cc = map[j];
        if (cc === c) continue;
        if (gated && (cc === CLEAR || rgbDist(palette, cc, c) > tol)) continue;
        votes.set(cc, (votes.get(cc) || 0) + 1);
      }
    }
    if (votes.size === 0) continue;
    let best = -1, bestCount = -1;
    for (const [cc, cnt] of votes){         // Map preserves insertion order
      if (cnt > bestCount){ bestCount = cnt; best = cc; }
    }
    for (const i of comp) map[i] = best;
    removedRegions++;
    removedCells += comp.length;
  }
  return { mapping: map, removedRegions, removedCells };
}

/* [most common opaque index among the 8 neighbors, how many have it] */
function majority(m, nrows, ncols, i){
  const y = Math.floor(i / ncols), x = i % ncols;
  const counts = new Map();
  for (const [dy, dx] of N8){
    const ny = y + dy, nx = x + dx;
    if (ny < 0 || nx < 0 || ny >= nrows || nx >= ncols) continue;
    const v = m[ny * ncols + nx];
    if (v >= 0) counts.set(v, (counts.get(v) || 0) + 1);
  }
  let best = null, bestCount = 0;
  for (const [v, cnt] of counts){
    if (cnt > bestCount){ bestCount = cnt; best = v; }
  }
  return [best, bestCount];
}

function luminance(palette, i){
  return 0.299 * palette[i*3] + 0.587 * palette[i*3+1] + 0.114 * palette[i*3+2];
}

/* opts: {bgIdx, keepBg, speck, gap, pinhole, fringe, orphanTol, punchBg};
 * missing values take CLEAN_DEFAULTS. Returns {mapping (new), report}. */
function clean(mapping, nrows, ncols, palette, opts){
  const o = Object.assign({}, CLEAN_DEFAULTS, opts || {});
  const bgIdx = (o.bgIdx === null || o.bgIdx === undefined) ? null : o.bgIdx;
  const N = nrows * ncols;
  const mask = bgIdx !== null ? backgroundMask(mapping, nrows, ncols, bgIdx) : null;
  const m = Int32Array.from(mapping);
  if (mask) for (let i = 0; i < N; i++) if (mask[i]) m[i] = CLEAR;
  const rep = { specks: 0, speck_cells: 0, fringe: 0, fringe_cells: 0,
                pinholes: 0, orphans: 0, punched: 0 };
  const punched = new Uint8Array(N);          // emptied on purpose: never refilled
  if (o.punchBg && bgIdx !== null){
    for (let i = 0; i < N; i++) if (m[i] === bgIdx){ m[i] = CLEAR; punched[i] = 1; rep.punched++; }
  }
  const onBorder = i => {
    const y = Math.floor(i / ncols), x = i % ncols;
    return y === 0 || y === nrows - 1 || x === 0 || x === ncols - 1;
  };
  const bgLike = idx => bgIdx !== null && rgbDist(palette, idx, bgIdx) <= BG_LIKE;

  if (o.speck > 0){
    const islands = components(i => m[i] >= 0, nrows, ncols, N8);
    const anchor = new Uint8Array(N);
    let any = false;
    for (const comp of islands){
      if (comp.length > o.speck){ any = true; for (const i of comp) anchor[i] = 1; }
    }
    if (any){
      for (const comp of islands){
        if (comp.length > o.speck) continue;
        const near = comp.some(i => {
          const y = Math.floor(i / ncols), x = i % ncols;
          for (let ny = Math.max(0, y - o.gap); ny < Math.min(nrows, y + o.gap + 1); ny++){
            for (let nx = Math.max(0, x - o.gap); nx < Math.min(ncols, x + o.gap + 1); nx++){
              if (anchor[ny * ncols + nx]) return true;
            }
          }
          return false;
        });
        if (near && !comp.every(i => bgLike(m[i]))) continue;
        for (const i of comp) m[i] = CLEAR;
        rep.specks++;
        rep.speck_cells += comp.length;
      }
    }
  }

  if (o.fringe > 0){
    const seen = new Uint8Array(N);
    for (let s = 0; s < N; s++){
      if (seen[s] || m[s] < 0) continue;
      const seed = m[s];
      seen[s] = 1;
      const stack = [s], blob = [];
      while (stack.length){
        const i = stack.pop();
        blob.push(i);
        const y = Math.floor(i / ncols), x = i % ncols;
        for (const [dy, dx] of N8){
          const ny = y + dy, nx = x + dx;
          if (ny < 0 || nx < 0 || ny >= nrows || nx >= ncols) continue;
          const j = ny * ncols + nx;
          if (seen[j] || m[j] < 0 || rgbDist(palette, m[j], seed) > BLOB_TOL) continue;
          seen[j] = 1;
          stack.push(j);
        }
      }
      if (blob.length > o.fringe) continue;
      const inside = new Set(blob), around = new Set();
      for (const i of blob){
        const y = Math.floor(i / ncols), x = i % ncols;
        for (const [dy, dx] of N8){
          const ny = y + dy, nx = x + dx;
          if (ny < 0 || nx < 0 || ny >= nrows || nx >= ncols) continue;
          const j = ny * ncols + nx;
          if (!inside.has(j)) around.add(j);
        }
      }
      const ring = [...around].filter(j => m[j] >= 0).map(j => m[j]);
      const onEdge = [...around].some(j => m[j] < 0) || blob.some(onBorder);
      if (!onEdge || !ring.length) continue;
      let halo;
      if (bgIdx !== null){
        halo = rgbDist(palette, seed, bgIdx) <= HALO_TOL &&
               ring.every(c => rgbDist(palette, c, bgIdx) > HALO_TOL);
      } else {
        const light = luminance(palette, seed);
        halo = light >= 150 && ring.every(c => light - luminance(palette, c) >= 70);
      }
      if (!halo) continue;
      for (const i of blob){
        const [idx, n] = majority(m, nrows, ncols, i);
        m[i] = n >= 4 ? idx : CLEAR;
      }
      rep.fringe++;
      rep.fringe_cells += blob.length;
    }
  }

  if (o.pinhole > 0){
    for (const comp of components(i => m[i] < 0, nrows, ncols, N4)){
      if (comp.length > o.pinhole || comp.some(i => onBorder(i) || punched[i])) continue;
      const fills = comp.map(i => majority(m, nrows, ncols, i)[0]);
      comp.forEach((i, k) => { if (fills[k] !== null) m[i] = fills[k]; });
      rep.pinholes++;
    }
  }

  if (o.orphanTol > 0){
    const snap = Int32Array.from(m);
    for (let y = 1; y < nrows - 1; y++){
      for (let x = 1; x < ncols - 1; x++){
        const i = y * ncols + x, c = snap[i];
        if (c < 0) continue;
        if (N8.some(([dy, dx]) => {
          const v = snap[(y + dy) * ncols + x + dx];
          return v === c || v < 0;
        })) continue;
        const [idx, n] = majority(snap, nrows, ncols, i);
        if (n >= ORPHAN_VOTES && rgbDist(palette, c, idx) <= o.orphanTol){
          m[i] = idx;
          rep.orphans++;
        }
      }
    }
  }

  // write back: empty cells that were background or clear stay as they were
  const out = Int32Array.from(mapping);
  const emptyValue = (o.keepBg && bgIdx !== null) ? bgIdx : CLEAR;
  let changed = 0;
  for (let i = 0; i < N; i++){
    if (m[i] >= 0) out[i] = m[i];
    else if (mapping[i] !== CLEAR && !(mask && mask[i])) out[i] = emptyValue;
    if (out[i] !== mapping[i]) changed++;
  }
  rep.changed = changed;
  return { mapping: out, report: rep };
}

/* -------------------------------------------------------------- background */

function detectBackground(mapping, nrows, ncols){
  // transparent cells never count as the background color
  const counts = new Map();
  let ringLen = 0;
  const visit = (y, x) => {
    const v = mapping[y * ncols + x];
    if (v !== CLEAR) counts.set(v, (counts.get(v) || 0) + 1);
    ringLen++;
  };
  for (let x = 0; x < ncols; x++){ visit(0, x); visit(nrows - 1, x); }
  for (let y = 0; y < nrows; y++){ visit(y, 0); visit(y, ncols - 1); }
  // bincount + argmax = first index holding the max count
  let maxIdx = -1, maxCount = -1;
  for (const idx of [...counts.keys()].sort((a, b) => a - b)){
    const cnt = counts.get(idx);
    if (cnt > maxCount){ maxCount = cnt; maxIdx = idx; }
  }
  if (maxIdx < 0) return { idx: 0, share: 0 };
  return { idx: maxIdx, share: maxCount / ringLen };
}

function backgroundMask(mapping, nrows, ncols, bgIdx){
  const mask = new Uint8Array(nrows * ncols);
  const stack = [];
  const visit = (y, x) => {
    const i = y * ncols + x;
    if (mapping[i] === bgIdx && !mask[i]){
      mask[i] = 1;
      stack.push([y, x]);
    }
  };
  for (let x = 0; x < ncols; x++){ visit(0, x); visit(nrows - 1, x); }
  for (let y = 0; y < nrows; y++){ visit(y, 0); visit(y, ncols - 1); }
  while (stack.length){
    const [cy, cx] = stack.pop();
    const neigh = [[cy-1, cx], [cy+1, cx], [cy, cx-1], [cy, cx+1]];
    for (const [ny, nx] of neigh){
      if (ny < 0 || nx < 0 || ny >= nrows || nx >= ncols) continue;
      visit(ny, nx);
    }
  }
  return mask;
}

/* Flatten near-background shades that reach the border into the background
 * index, in place. Returns the cells changed. */
function absorbBackground(palette, mapping, nrows, ncols, tol){
  const { idx, share } = detectBackground(mapping, nrows, ncols);
  if (share < BG_SHARE) return 0;
  const lab = oklab(palette), limit = tolD2(tol);
  const near = new Uint8Array(palette.length / 3);
  for (let k = 0; k < near.length; k++) near[k] = labD2(lab, k, lab, idx) <= limit ? 1 : 0;
  const flat = new Int32Array(mapping.length);
  for (let i = 0; i < flat.length; i++){
    flat[i] = (mapping[i] !== CLEAR && near[mapping[i]]) ? idx : CLEAR;
  }
  const region = backgroundMask(flat, nrows, ncols, idx);
  let changed = 0;
  for (let i = 0; i < flat.length; i++){
    if (!region[i]) continue;
    if (mapping[i] !== idx) changed++;
    mapping[i] = idx;
  }
  return changed;
}

function connectedRegions(mapping, nrows, ncols){
  const seen = new Uint8Array(nrows * ncols);
  let regions = 0;
  for (let y = 0; y < nrows; y++){
    for (let x = 0; x < ncols; x++){
      if (seen[y * ncols + x]) continue;
      regions++;
      const c = mapping[y * ncols + x];
      const stack = [[y, x]];
      seen[y * ncols + x] = 1;
      while (stack.length){
        const [cy, cx] = stack.pop();
        const neigh = [[cy-1, cx], [cy+1, cx], [cy, cx-1], [cy, cx+1]];
        for (const [ny, nx] of neigh){
          if (ny < 0 || nx < 0 || ny >= nrows || nx >= ncols) continue;
          if (seen[ny * ncols + nx] || mapping[ny * ncols + nx] !== c) continue;
          seen[ny * ncols + nx] = 1;
          stack.push([ny, nx]);
        }
      }
    }
  }
  return regions;
}

/* --------------------------------------------------------------- meshing */

function mesh(mapping, nrows, ncols, freeMask, style){
  // free = all cells, minus transparent ones and free_mask cells (background)
  const free = new Uint8Array(nrows * ncols);
  for (let i = 0; i < free.length; i++){
    free[i] = mapping[i] === CLEAR || (freeMask && freeMask[i]) ? 0 : 1;
  }
  const rects = [];
  for (let y = 0; y < nrows; y++){
    for (let x = 0; x < ncols; x++){
      const i = y * ncols + x;
      if (!free[i]) continue;
      const c = mapping[i];
      let w = 1;
      while (style !== "Cells" && x + w < ncols && free[y * ncols + x + w] && mapping[y * ncols + x + w] === c) w++;
      let h = 1;
      grow: while (style !== "Rows" && style !== "Cells" && y + h < nrows){
        for (let k = 0; k < w; k++){
          const j = (y + h) * ncols + x + k;
          if (!free[j] || mapping[j] !== c) break grow;
        }
        h++;
      }
      for (let dy = 0; dy < h; dy++){
        free.fill(0, (y + dy) * ncols + x, (y + dy) * ncols + x + w);
      }
      rects.push([x, y, w, h, c]);
    }
  }
  return rects;
}

/* -------------------------------------------------------------- SVG / PNG */

function svgString(palette, rects, ncols, nrows, transparentIdx){
  const K = palette.length / 3;
  const cellsUsed = new Array(K).fill(0);
  for (const [, , w, h, c] of rects) cellsUsed[c] += w * h;
  const sorted = rects.slice().sort((a, b) => a[4] - b[4]); // stable
  const lines = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ncols} ${nrows}" ` +
    `width="${ncols * 16}" height="${nrows * 16}" shape-rendering="crispEdges">`);
  lines.push('  <!-- Palette: one <g> per color. To recolor, change the fill of the');
  lines.push('       matching g element (hex values are unique to the whole file). -->');
  const col = k => hexc([palette[k*3], palette[k*3+1], palette[k*3+2]]);
  for (let k = 0; k < K; k++){
    if (k === transparentIdx){
      lines.push(`  <!-- pc${k} ${col(k)} (${cellsUsed[k]} cells) ` +
                 `-> background color; edge-connected region is transparent ` +
                 `-->`);
    } else if (cellsUsed[k] > 0){
      lines.push(`  <!-- pc${k} ${col(k)} (${cellsUsed[k]} cells) -->`);
    }
  }
  for (let k = 0; k < K; k++){
    const group = sorted.filter(r => r[4] === k);
    if (!group.length) continue;
    lines.push(`  <g id="pc${k}" fill="${col(k)}">`);
    for (const [x, y, w, h] of group){
      lines.push(`    <rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(w)}" height="${fmt(h)}"/>`);
    }
    lines.push('  </g>');
  }
  lines.push('</svg>');
  return lines.join("\n") + "\n";
}

function coloredRGBA(palette, mapping, nrows, ncols, bgMask){
  const rgba = new Uint8Array(nrows * ncols * 4);
  for (let i = 0; i < nrows * ncols; i++){
    if (mapping[i] === CLEAR) continue;   // clear black
    const p = mapping[i] * 3, q = i * 4;
    rgba[q] = palette[p];
    rgba[q+1] = palette[p+1];
    rgba[q+2] = palette[p+2];
    rgba[q+3] = (bgMask && bgMask[i]) ? 0 : 255;
  }
  return rgba;
}

/* nearest-neighbor upscale to the source resolution (preview PNG).
 * Source indices are accumulated the way Pillow's resize does it (start at
 * half a step, add one step per pixel), so the two agree on every pixel,
 * also when a destination pixel center falls exactly on a cell boundary. */
function nearestIndex(n, size){
  const step = n / size, out = new Int32Array(size);
  let at = step * 0.5;
  for (let i = 0; i < size; i++){
    out[i] = Math.min(n - 1, Math.floor(at));
    at += step;
  }
  return out;
}

function scaleNearest(rgba, nrows, ncols, W, H){
  const out = new Uint8Array(W * H * 4);
  const xs = nearestIndex(ncols, W), ys = nearestIndex(nrows, H);
  for (let y = 0; y < H; y++){
    for (let x = 0; x < W; x++){
      const s = (ys[y] * ncols + xs[x]) * 4, t = (y * W + x) * 4;
      out[t] = rgba[s]; out[t+1] = rgba[s+1];
      out[t+2] = rgba[s+2]; out[t+3] = rgba[s+3];
    }
  }
  return out;
}

function paletteFiles(palette, mapping, nrows, ncols, transparentIdx){
  const K = palette.length / 3;
  const counts = new Array(K).fill(0);
  for (let i = 0; i < nrows * ncols; i++) if (mapping[i] !== CLEAR) counts[mapping[i]]++;
  const entries = [];
  for (let k = 0; k < K; k++){
    entries.push({
      index: k,
      hex: hexc([palette[k*3], palette[k*3+1], palette[k*3+2]]),
      cells: counts[k],
      transparent: k === transparentIdx,
    });
  }
  const palJson = JSON.stringify({ grid: [nrows, ncols], palette: entries }, null, 2);
  let palTxt = "";
  for (const e of entries){
    palTxt += e.hex + (e.transparent ? " (transparent)" : "") + "\n";
  }
  return { palJson, palTxt };
}

/* --------------------------------------------------------- pipeline entry */

function to2D(mapping, nrows, ncols){
  const rows = [];
  for (let y = 0; y < nrows; y++){
    rows.push(Array.from(mapping.slice(y * ncols, (y + 1) * ncols)));
  }
  return rows;
}

function flatten(rows){
  const nrows = rows.length, ncols = rows[0].length;
  const mapping = new Int32Array(nrows * ncols);
  for (let y = 0; y < nrows; y++)
    for (let x = 0; x < ncols; x++) mapping[y * ncols + x] = rows[y][x];
  return { mapping, nrows, ncols };
}

function paletteBytes(hexList){
  const pal = new Uint8Array(hexList.length * 3);
  hexList.forEach((h, i) => pal.set(unhex(h), i * 3));
  return pal;
}

function paletteHex(palette){
  const out = [];
  for (let k = 0; k < palette.length / 3; k++){
    out.push(hexc([palette[k*3], palette[k*3+1], palette[k*3+2]]));
  }
  return out;
}

// At a bilinearly resized cell center, the nearest source samples can still
// contain neighboring colors. Invert this small tridiagonal mixing matrix
// along each axis. The two passes are separable. Skip partially clear art.
function unmixCenters(image, grid, result){
  if (result.clear.some(Boolean) || Math.min(grid.sx, grid.sy) < 3) return;
  const {ncols:w,nrows:h}=grid;
  const values=new Float64Array(w*h*3);
  function weights(n,origin,step,limit){
    return Array.from({length:n},(_,i)=>{
      const center=origin+(i+.5)*step-.5;
      const lo=Math.floor(center), t=center-lo;
      const a=Math.max(0,Math.min(limit-1,lo)),b=Math.max(0,Math.min(limit-1,lo+1));
      const leak=a===b?0:t*(1-t)/step;
      return {a,b,t,left:i?leak:0,right:i<n-1?leak:0};
    });
  }
  const xs=weights(w,grid.x0,grid.sx,image.width),ys=weights(h,grid.y0,grid.sy,image.height);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const u=xs[x],v=ys[y];
    for(const [i,wx] of [[u.a,1-u.t],[u.b,u.t]]){
      for(const [j,wy] of [[v.a,1-v.t],[v.b,v.t]]){
        const p=(j*image.width+i)*4;
        if(image.data[p+3]!==255)return;
        for(let k=0;k<3;k++)values[3*(y*w+x)+k]+=wx*wy*image.data[p+k];
      }
    }
  }
  function solve(axis,count,step,stride){
    const upper=new Float64Array(axis.length);
    for(let row=0;row<count;row++)for(let k=0;k<3;k++){
      const base=row*stride+k;
      for(let i=0;i<axis.length;i++){
        const {left,right}=axis[i],p=base+i*step;
        const diag=1-left-right-(i?left*upper[i-1]:0);
        upper[i]=right/diag;
        values[p]=(values[p]-(i?left*values[p-step]:0))/diag;
      }
      for(let i=axis.length-2;i>=0;i--){
        const p=base+i*step;values[p]-=upper[i]*values[p+step];
      }
    }
  }
  solve(xs,h,3,w*3);solve(ys,w,w*3,3);
  result.cells.set(new Uint8ClampedArray(values));
}

/* Port of recover(): image -> {grid, rmse, palette, mapping}.
 * opts: {colorTol, minScale, maxScale, maxColors, rare, bgTol} */
function recover(image, opts){
  opts = opts || {};
  const colorTol = opts.colorTol !== undefined ? opts.colorTol : 18.0;
  const minScale = opts.minScale !== undefined ? opts.minScale : 4.0;
  const maxScale = opts.maxScale !== undefined ? opts.maxScale : 64.0;
  const maxColors = opts.maxColors || 0;
  const rare = opts.rare !== undefined ? opts.rare : 3;
  const bgTol = (opts.bgTol === undefined || opts.bgTol === null) ? colorTol : opts.bgTol;
  let exact = opts.grid || opts.force ? null : exactGrid(image), found = null;
  if(opts.grid){
    const grid = {...opts.grid,devX:[0],devY:[0],conf:0};
    found = {grid,...rectify(image,grid,opts.inner)};
    if(opts.unmix)unmixCenters(image,grid,found);
  }
  if (exact && exact.grid.sx === 1){
    found = smearedGrid(image, minScale, maxScale);
    if (found) exact = null;
  }
  let grid, rmse, palette, mapping;
  if (exact){
    grid = exact.grid; rmse = 0;
    palette = exact.palette; mapping = exact.mapping;
  } else {
    if (!found){
      const g = detectGrid(image, minScale, maxScale);
      found = Object.assign({ grid: g }, rectify(image, g));
    }
    grid = found.grid; rmse = found.rmse;
    ({ palette, mapping } = buildPalette(found.cells, found.clear, grid.nrows, grid.ncols, colorTol));
    if (rare > 0) ({ palette, mapping } = foldRare(palette, mapping, rare, colorTol));
    if (bgTol > 0) absorbBackground(palette, mapping, grid.nrows, grid.ncols, bgTol);
  }
  if (maxColors > 0) ({ palette, mapping } = reducePalette(palette, mapping, maxColors));
  if (!exact || maxColors > 0) ({ palette, mapping } = sortPalette(palette, mapping));
  return { grid, rmse, palette, mapping };
}

/* Equivalent of the server's /analyze.
 * image: {width, height, data (RGBA bytes)}; opts: recover()'s, plus name */
function analyzeImage(image, opts){
  opts = opts || {};
  const { grid, rmse, palette, mapping } = recover(image, opts);
  const { idx: bgIdx, share } = detectBackground(mapping, grid.nrows, grid.ncols);
  const transparent = share >= BG_SHARE ? bgIdx : null;
  const sortedX = Float64Array.from(grid.devX).sort();
  const sortedY = Float64Array.from(grid.devY).sort();
  return {
    name: opts.name || "dropped.png",
    sourceW: image.width, sourceH: image.height, x0:grid.x0, y0:grid.y0, manual:!!opts.grid,
    ncols: grid.ncols, nrows: grid.nrows, exact: !!grid.exact,
    cellW: Math.round(grid.sx * 100) / 100,
    cellH: Math.round(grid.sy * 100) / 100,
    conf: grid.exact ? 1 : Math.round(grid.conf * 100) / 100,
    rmse: Math.round(rmse * 100) / 100,
    alignment: [Math.round(median(sortedX) * 100) / 100,
                Math.round(median(sortedY) * 100) / 100],
    bgShare: Math.round(share * 1000) / 1000,
    palette: paletteHex(palette),
    mapping: to2D(mapping, grid.nrows, grid.ncols),
    transparent,
  };
}

/* The cleanup pass on an editor/API state. palette: hex list, mapping: 2D
 * rows, bgIdx: background palette index or null, opts: clean()'s.
 * Returns {mapping (2D rows), report}. */
function cleanCells(paletteHexList, rows, bgIdx, opts){
  const { mapping, nrows, ncols } = flatten(rows);
  const res = clean(mapping, nrows, ncols, paletteBytes(paletteHexList),
                    Object.assign({}, opts || {}, { bgIdx }));
  return { mapping: to2D(res.mapping, nrows, ncols), report: res.report };
}

/* Cap a state's palette at maxColors. Returns {palette (hex list), mapping
 * (2D rows), remap}: remap[old index] = new index, -1 when merged away. */
function reduceColors(paletteHexList, rows, maxColors){
  const { mapping, nrows, ncols } = flatten(rows);
  const res = reducePalette(paletteBytes(paletteHexList), mapping, maxColors);
  // a merged-away color points at the color that took its cells
  const remap = Array.from(res.remap);
  for (let i = 0; i < mapping.length; i++){
    if (mapping[i] !== CLEAR && remap[mapping[i]] === CLEAR) remap[mapping[i]] = res.mapping[i];
  }
  return { palette: paletteHex(res.palette), mapping: to2D(res.mapping, nrows, ncols), remap };
}

/* Equivalent of the server's /export.
 * state: {name, palette (hex list), mapping (2D rows), transparentOn,
 *         transparent, sourceW, sourceH}
 * opts: {despeckleTol (default 60, 0 = any color)}
 * Returns strings/binary arrays; the caller turns them into files. */
function exportArtifacts(state, despeckleSize, opts){
  despeckleSize = despeckleSize || 0;
  const despeckleTol = opts && opts.despeckleTol !== undefined ? opts.despeckleTol : 60.0;
  let { mapping, nrows, ncols } = flatten(state.mapping);
  const paletteFlat = paletteBytes(state.palette);
  const transparent = (state.transparentOn && state.transparent !== null &&
                       state.transparent !== undefined) ? state.transparent : null;

  let removed = 0;
  if (despeckleSize > 1){
    const res = despeckle(mapping, nrows, ncols, despeckleSize,
                          transparent !== null ? new Set([transparent]) : [],
                          paletteFlat, despeckleTol);
    mapping = res.mapping;
    removed = res.removedRegions;
  }

  const bgMask = transparent !== null
    ? backgroundMask(mapping, nrows, ncols, transparent) : null;
  const rects = mesh(mapping, nrows, ncols, bgMask, opts && opts.mesh);
  const regions = connectedRegions(mapping, nrows, ncols);
  const svg = svgString(paletteFlat, rects, ncols, nrows, transparent);
  const pngNative = coloredRGBA(paletteFlat, mapping, nrows, ncols, bgMask);
  const preview = scaleNearest(pngNative, nrows, ncols, state.sourceW, state.sourceH);
  const { palJson, palTxt } = paletteFiles(paletteFlat, mapping, nrows, ncols, transparent);

  const base = (state.name || "sprite").replace(/\.[^.]*$/, "")
    .replace(/[^A-Za-z0-9_.-]/g, "_");
  return {
    base,
    files: [
      { name: base + ".svg", type: "image/svg+xml", text: svg },
      { name: base + ".png", type: "image/png", rgba: pngNative,
        width: ncols, height: nrows },
      { name: base + ".rect.png", type: "image/png", rgba: preview,
        width: state.sourceW, height: state.sourceH },
      { name: base + ".palette.json", type: "application/json", text: palJson },
      { name: base + ".palette.txt", type: "text/plain", text: palTxt },
    ],
    stats: { despeckled: removed, rects: rects.length, regions },
  };
}

/* --------------------------------------------------------------- exports */

const GridSprite = {
  CLEAR, CLEAN_DEFAULTS, rint, percentile, median,
  edgeProfile, findStrongPeaks, spectrum, pickPeriod, fitLines, snapGrid,
  gridCandidates, detectGrid, exactGrid, smearedGrid, rectify, oklab, buildPalette,
  paletteCounts, dropUnused, sortPalette, foldRare, reducePalette,
  components, despeckle, clean,
  detectBackground, backgroundMask, absorbBackground, connectedRegions, mesh,
  hexc, unhex, svgString, coloredRGBA, scaleNearest, paletteFiles,
  recover, analyzeImage, cleanCells, reduceColors, exportArtifacts,
};

if (typeof module === "object" && module.exports) module.exports = GridSprite;
if (typeof window !== "undefined") window.GridSprite = GridSprite;
