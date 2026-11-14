#!/usr/bin/env python3
"""gridsprite.py — recover true pixel-art structure from upscaled, smeared or
AI-generated images.

Pipeline: grid detection -> rectification (one color per cell) -> color
quantization -> background removal -> optional cleanup -> greedy rectangle
meshing -> SVG organized by palette color (one `<g>` per palette color, for
easy recoloring).

Clean pixel art (at most 256 colors, fully opaque or fully clear pixels,
drawn in even square blocks — at native size or a nearest-neighbor upscale)
skips detection and quantization: it is read exactly, and its clear pixels
become transparent cells (palette index -1 in the cell mapping).

Grid detection works per axis on the edge profile. It scores every candidate
cell size by how well the edge lines share one phase, takes the largest size
that fits (every sub-multiple of the true cell fits equally well, so the
largest is the cell), refines it by least squares and snaps it to an even
split of the image when that is what it amounts to.

Colors are compared in OKLab, so the palette tolerance means the same thing
in darks, lights and across hues. --clean removes what a generator leaves
behind: stray specks, background halo, pinholes and off-shade orphan cells.

Also writes a rectified PNG preview (palette colors, nearest-neighbor
upscale back to source resolution) so quality can be eyeballed per file.

Usage:
    python3 gridsprite.py [inputs...] [-o outdir] [--clean] [--colors N]
                          [--despeckle N] [--keep-bg] [--swap OLD=NEW] ...

With no inputs, processes .png/.jpg in the current directory.
`python3 gridsprite.py --help` lists every option.
"""

import argparse
import glob
import json
import math
import os
import sys

import numpy as np
from PIL import Image

ALIGN_TOL = 0.25            # a peak within 0.25*step of a grid line belongs to it
SMOOTH = (1, 8, 28, 56, 70, 56, 28, 8, 1)   # binomial kernel: integer math, so
                                            # the edge profile is exact in any language
FREQ_STEP = 0.1             # frequency scan resolution, in units of 1/image size
FIT_SHARE = 0.9             # a period "fits" when its score is this share of the best
PEAK_SHARE = 0.08           # an edge line rises this share of the tallest one
MIN_PEAKS = 6               # edge lines needed per axis
MIN_SCORE = 0.65            # below this even the best period is not a grid
SNAP_PX = 0.5               # snap to an even split of the image when the fitted
SNAP_CELL = 0.06            # lines move by at most max(SNAP_PX, SNAP_CELL*step)
SMEAR_CONF = 0.9            # see smeared_grid()
SMEAR_FLAT = 0.35
ALPHA_CUT = 128             # a pixel at or above this alpha counts as opaque
MODE_SHARE = 0.5            # a cell color shared by this many of its pixels is exact
CELL_TOL = 40               # RGB radius of the pixels averaged into a noisy cell's color
LAB_SCALE = 400.0           # OKLab distance * LAB_SCALE = the units of --color-tol
RARE_REACH = 2.0            # a rare color folds into one within RARE_REACH*color_tol

BG_SHARE = 0.3              # border share a color needs to be the background

N4 = ((-1, 0), (1, 0), (0, -1), (0, 1))
N8 = ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1))


def rint(x):
    """Round half to even on a plain float (same as numpy's and the JS port's)."""
    f = math.floor(x)
    d = x - f
    if d < 0.5:
        return int(f)
    if d > 0.5:
        return int(f) + 1
    return int(f) if f % 2 == 0 else int(f) + 1


# ---------------------------------------------------------------- grid setup

def edge_profile(rgba, axis):
    """Edge energy per pixel boundary along an axis, lightly smoothed.

    Each pixel is one integer, alpha * (r + g + b + 765), so a clear pixel
    differs from every opaque one and the colors under clear pixels are
    ignored. Entry i is the boundary between pixels i and i + 1."""
    a = rgba[:, :, 3].astype(np.int64)
    v = a * (rgba[:, :, :3].astype(np.int64).sum(axis=2) + 765)
    g = np.abs(np.diff(v, axis=axis)).sum(axis=1 - axis).astype(np.float64)
    n = len(g)
    out = np.zeros(n)
    for j, k in enumerate(SMOOTH):
        d = j - 4
        lo, hi = max(0, -d), min(n, n - d)
        out[lo:hi] += k * g[lo + d:hi + d]
    return out


def percentile(values, pct):
    """Linear-interpolated percentile (written out so the JS port matches)."""
    s = sorted(values)
    h = (len(s) - 1) * (pct / 100.0)
    lo = int(math.floor(h))
    hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (h - lo)


def find_strong_peaks(profile):
    """(positions, weights) of the edge lines in a profile.

    The profile's median is its floor (noise and texture add about the same
    to every boundary); a line is a local maximum rising at least PEAK_SHARE
    of the tallest one above that floor. Its weight is the square root of
    that rise, so a sprite's outline does not outvote all its inner edges.
    A position is the pixel coordinate of the boundary: profile index + 1."""
    prof = [float(v) for v in profile]
    floor = percentile(prof, 50.0)
    thr = floor + PEAK_SHARE * (max(prof) - floor)
    idx = [i for i in range(2, len(prof) - 2)
           if prof[i] > floor and prof[i] >= thr
           and prof[i] > prof[i - 1] and prof[i] >= prof[i + 1]]
    return [i + 1.0 for i in idx], [math.sqrt(prof[i] - floor) for i in idx]


def spectrum(pos, amps, min_scale, max_scale, span):
    """How well the peaks share one phase at each candidate period.

    Returns (score per candidate, first frequency, frequency step). The score
    is the strength-weighted resultant length of the peak phases: 1 when every
    peak sits on a line of the period, about 1/sqrt(peaks) when unrelated.
    Candidates are evenly spaced in frequency, so a fine grid of small cells is
    scanned as carefully as a coarse one."""
    df = FREQ_STEP / span
    f0 = 1.0 / max_scale
    n = int(math.floor((1.0 / min_scale - f0) / df + 1e-9)) + 1
    tf = 2 * math.pi * (f0 + df * np.arange(n))
    ang = tf[:, None] * np.array(pos)[None, :]
    a = np.array(amps)
    score = np.hypot((a * np.cos(ang)).sum(axis=1), (a * np.sin(ang)).sum(axis=1)) / a.sum()
    return score, f0, df


def pick_period(score):
    """Index of the largest period that fits: the lowest-frequency local
    maximum scoring within FIT_SHARE of the best. Every sub-multiple of the
    true cell size fits as well as it does (an 8px grid explains 16px cells),
    so the largest fitting period is the cell."""
    best = float(score.max())
    if best < MIN_SCORE:
        raise ValueError("no common grid phase fits the strong edges; "
                         "the image may mix resolutions or be floating art")
    n = len(score)
    for i in range(n):
        if (score[i] >= FIT_SHARE * best
                and (i == 0 or score[i] >= score[i - 1])
                and (i == n - 1 or score[i] > score[i + 1])):
            return i
    return int(score.argmax())


def period_fits(ax, step):
    """Does this period score within FIT_SHARE of the axis's best?"""
    score = ax["score"]
    i = rint((1.0 / step - ax["f0"]) / ax["df"])
    lo, hi = max(0, i - 2), min(len(score), i + 3)
    return lo < hi and float(score[lo:hi].max()) >= FIT_SHARE * float(score.max())


def circular_phase(amps, pos, step):
    """Strength-weighted phase of the peaks modulo step, via circular mean."""
    s = c = 0.0
    for p, a in zip(pos, amps):
        ang = 2 * math.pi * p / step
        s += a * math.sin(ang)
        c += a * math.cos(ang)
    return (math.atan2(s, c) * step / (2 * math.pi)) % step


def fit_lines(pos, amps, step):
    """Least-squares grid (step, phase) through the peaks, starting from a
    scanned period. Each peak is assigned to its nearest line and the lines are
    refitted; peaks further than ALIGN_TOL*step from a line are left out, so a
    stray edge does not tilt the grid. Past the first pass the result depends
    only on the peaks, not on the starting guess."""
    phase = circular_phase(amps, pos, step)
    for _ in range(4):
        sw = sk = sp = skk = skp = 0.0
        for p, a in zip(pos, amps):
            k = rint((p - phase) / step)
            if abs(p - (phase + k * step)) > ALIGN_TOL * step:
                continue
            sw += a
            sk += a * k
            sp += a * p
            skk += a * k * k
            skp += a * k * p
        den = sw * skk - sk * sk
        if den <= 0:
            break
        step = (sw * skp - sk * sp) / den
        phase = (sp - step * sk) / sw
    return step, phase


def snap_grid(step, phase, size):
    """(step, origin) of the grid on one axis; origin lies within half a cell
    of 0 and is where cell 0 starts. When the fitted lines are within
    max(SNAP_PX, SNAP_CELL*step) of an even split of the image into whole
    cells, the even split is used: it is what a generator or an upscaler
    produced, and the fit only has the precision of the peak positions."""
    origin = phase - rint(phase / step) * step
    n = rint(size / step)
    if n >= 2:
        end = phase + rint((size - phase) / step) * step - size
        if max(abs(origin), abs(end)) <= max(SNAP_PX, SNAP_CELL * step):
            return size / n, 0.0
    return step, origin


def line_deviation(pos, step, origin):
    """Distance of each peak to the nearest grid line."""
    return np.array([abs(p - (origin + rint((p - origin) / step) * step)) for p in pos])


def line_confidence(pos, amps, step, origin):
    """Score (0..1) of the final grid on its peaks; see spectrum()."""
    s = c = w = 0.0
    for p, a in zip(pos, amps):
        ang = 2 * math.pi * (p - origin) / step
        s += a * math.sin(ang)
        c += a * math.cos(ang)
        w += a
    return math.sqrt(s * s + c * c) / w


def detect_grid(rgba, min_scale, max_scale):
    """Cell size and origin per axis.

    Each axis picks the largest period its strong edges fit (pick_period).
    When the two axes disagree, the larger period that fits both is used for
    both, so one axis whose edges happen to skip lines does not stretch the
    cells. The period is then refined by least squares and snapped to an even
    split of the image when that is what it amounts to."""
    H, W = rgba.shape[:2]
    axes = []
    for axis, size in ((1, W), (0, H)):
        pos, amps = find_strong_peaks(edge_profile(rgba, axis))
        if len(pos) < MIN_PEAKS:
            raise ValueError("not enough edge structure to detect a grid")
        score, f0, df = spectrum(pos, amps, min_scale, max_scale, size)
        ax = {"pos": pos, "amps": amps, "size": size, "score": score, "f0": f0, "df": df}
        ax["step"] = 1.0 / (f0 + df * pick_period(score))
        axes.append(ax)
    steps = [ax["step"] for ax in axes]
    if abs(steps[0] - steps[1]) > 0.02 * max(steps):
        for cand in (max(steps), min(steps)):
            if all(period_fits(ax, cand) for ax in axes):
                for ax in axes:
                    ax["step"] = cand
                break
    out = []
    for ax in axes:
        step, phase = fit_lines(ax["pos"], ax["amps"], ax["step"])
        step, origin = snap_grid(step, phase, ax["size"])
        out.append((step, origin, line_deviation(ax["pos"], step, origin),
                    line_confidence(ax["pos"], ax["amps"], step, origin)))
    (sx, x0, dev_x, conf_x), (sy, y0, dev_y, conf_y) = out
    ncols = max(2, rint((W - x0) / sx))
    nrows = max(2, rint((H - y0) / sy))
    return Grid(sx, x0, sy, y0, ncols, nrows, dev_x, dev_y, conf=min(conf_x, conf_y))


class Grid:
    def __init__(self, sx, x0, sy, y0, ncols, nrows, score_x, score_y, exact=False, conf=1.0):
        self.sx, self.x0, self.sy, self.y0 = sx, x0, sy, y0
        self.ncols, self.nrows = ncols, nrows
        self.score_x, self.score_y = score_x, score_y
        self.exact = exact
        self.conf = conf            # 0..1, how well the strong edges sit on the grid


# ------------------------------------------------------------- exact pixel art

CLEAR = -1                  # mapping value of a transparent cell
MAX_EXACT_COLORS = 256


def exact_grid(rgba):
    """Clean pixel art read exactly: (grid, palette, mapping), or None.

    The art must have only fully opaque or fully clear pixels, at most
    MAX_EXACT_COLORS colors, and be made of even square blocks from the
    top-left corner; the largest such block is one cell. Palette is ordered
    by cell count (ties by color value); clear cells map to CLEAR."""
    alpha = rgba[:, :, 3]
    if not np.isin(alpha, (0, 255)).all():
        return None
    rgb = rgba[:, :, :3].astype(np.int64)
    key = np.where(alpha == 255, (rgb[:, :, 0] << 16) | (rgb[:, :, 1] << 8) | rgb[:, :, 2], CLEAR)
    H, W = key.shape
    side = int(np.gcd(H, W))
    for block in range(side, 0, -1):
        if side % block:
            continue
        small = key[::block, ::block]
        if (np.repeat(np.repeat(small, block, axis=0), block, axis=1) == key).all():
            break
    nrows, ncols = small.shape
    if nrows < 2 or ncols < 2:
        return None
    opaque = small != CLEAR
    colors, inverse, counts = np.unique(small[opaque], return_inverse=True, return_counts=True)
    if not 0 < len(colors) <= MAX_EXACT_COLORS:
        return None
    order = np.argsort(-counts, kind="stable")
    rank = np.empty(len(order), dtype=np.int64)
    rank[order] = np.arange(len(order))
    mapping = np.full(small.shape, CLEAR, dtype=np.int64)
    mapping[opaque] = rank[inverse.ravel()]
    colors = colors[order]
    palette = np.stack([(colors >> 16) & 255, (colors >> 8) & 255, colors & 255], axis=1)
    zero = np.zeros(1)
    return Grid(float(block), 0.0, float(block), 0.0, ncols, nrows, zero, zero, exact=True), palette, mapping


def image_spread(rgba):
    """Spread of the opaque pixels around their mean color, on the scale of
    rectify()'s rmse: what the rmse would be with the whole image as one cell."""
    px = rgba.astype(np.int64)
    opaque = px[:, :, 3] >= ALPHA_CUT
    n = int(opaque.sum())
    if not n:
        return 0.0
    num = 0.0
    for ch in range(3):
        c = px[:, :, ch][opaque]
        s = int(c.sum())
        num += int((c * c).sum()) - s * s / n
    return math.sqrt(num / n)


def smeared_grid(rgba, min_scale, max_scale):
    """Detection for an image that also reads as 1px-per-cell clean pixel art:
    (grid, cells, clear, rmse) when it is really a smeared upscale, else None.

    A blurred or resampled sprite saved with few colors passes the clean
    pixel art test at one pixel per cell. It is an upscale when a grid fits
    its edges with confidence SMEAR_CONF and the cells of that grid are flat
    (rmse at most SMEAR_FLAT of the image's spread). Native pixel art with a
    regular layout (a tileset) has a grid too, but its cells are full of
    detail, so it stays exact."""
    try:
        grid = detect_grid(rgba, min_scale, max_scale)
    except ValueError:
        return None
    if grid.conf < SMEAR_CONF:
        return None
    cells, clear, rmse = rectify(rgba, grid)
    if rmse > SMEAR_FLAT * image_spread(rgba):
        return None
    return grid, cells, clear, rmse


def recover(rgba, color_tol, min_scale, max_scale, max_colors=0, rare=3, bg_tol=None):
    """Image (H, W, 4 uint8) -> (grid, cells, rmse, palette, mapping).

    Clean pixel art is read exactly (exact_grid); anything else goes through
    grid detection, rectification, palette quantization, rare-color folding
    (rare, 0 = off) and background flattening (bg_tol, default color_tol,
    0 = off). max_colors > 0 then caps the palette, for either kind of input.
    cells holds each cell's source color, for fidelity checks."""
    exact = exact_grid(rgba)
    found = None
    if exact is not None and exact[0].sx == 1:
        found = smeared_grid(rgba, min_scale, max_scale)
        if found is not None:
            exact = None
    if exact is not None:
        grid, palette, mapping = exact
        cells, rmse = palette[np.maximum(mapping, 0)], 0.0
    else:
        if found is None:
            grid = detect_grid(rgba, min_scale, max_scale)
            found = (grid,) + rectify(rgba, grid)
        grid, cells, clear, rmse = found
        palette, mapping = build_palette(cells, color_tol, clear)
        if rare > 0:
            palette, mapping, _ = fold_rare(palette, mapping, rare, color_tol)
        tol = color_tol if bg_tol is None else bg_tol
        if tol > 0:
            absorb_background(palette, mapping, tol)
    if max_colors > 0:
        palette, mapping, _ = reduce_palette(palette, mapping, max_colors)
    if exact is None or max_colors > 0:
        palette, mapping, _ = sort_palette(palette, mapping)
    return grid, cells, rmse, palette, mapping


def load_rgba(source):
    """Path or file object -> (H, W, 4) uint8 array."""
    return np.asarray(Image.open(source).convert("RGBA"))


# ------------------------------------------------------------- rectification

def cell_span(origin, step, i, size, inner):
    """Pixel range [a, b) sampled for cell i: its central (1 - 2*inner) part."""
    a = max(0, int(math.floor(origin + i * step + inner * step)))
    b = min(size, int(math.ceil(origin + (i + 1) * step - inner * step)))
    if b <= a:
        a = min(size - 1, max(0, int(math.floor(origin + (i + 0.5) * step))))
        b = a + 1
    return a, b


def cell_color(keys):
    """Color of one cell from its opaque pixels (packed 0xRRGGBB, sorted).

    A color shared by at least MODE_SHARE of the pixels is the cell's color,
    exactly. Otherwise the pixels are noisy (JPEG, dithering, a smeared
    upscale) and no value repeats enough to trust: start from the per-channel
    median and average the pixels within CELL_TOL of it, twice, which settles
    on the main cluster and leaves anti-aliasing halos out."""
    n = len(keys)
    vals, counts = np.unique(keys, return_counts=True)
    top = int(counts.argmax())
    if counts[top] >= n * MODE_SHARE:
        k = int(vals[top])
        return (k >> 16) & 255, (k >> 8) & 255, k & 255
    ch = [(keys >> 16) & 255, (keys >> 8) & 255, keys & 255]
    cur = [int(np.sort(c)[(n - 1) >> 1]) for c in ch]
    for _ in range(2):
        d2 = (ch[0] - cur[0]) ** 2 + (ch[1] - cur[1]) ** 2 + (ch[2] - cur[2]) ** 2
        near = d2 <= CELL_TOL * CELL_TOL
        m = int(near.sum())
        if not m:
            break
        cur = [rint(int(c[near].sum()) / m) for c in ch]
    return tuple(cur)


def rectify(rgba, grid, inner=0.15):
    """One color per cell, from the central (1-2*inner) part of the cell so
    small alignment drift does not spill across boundaries.

    Returns (cells, clear, rmse): clear marks cells whose sampled pixels are
    mostly transparent (alpha below ALPHA_CUT); rmse is the spread of the
    opaque pixels around their cell mean, a measure of how much smear the
    grid removed (and of a wrong grid, when it is large)."""
    H, W, _ = rgba.shape
    px = rgba.astype(np.int64)
    key = (px[:, :, 0] << 16) | (px[:, :, 1] << 8) | px[:, :, 2]
    opaque = px[:, :, 3] >= ALPHA_CUT
    cells = np.zeros((grid.nrows, grid.ncols, 3), dtype=np.int64)
    clear = np.zeros((grid.nrows, grid.ncols), dtype=bool)
    rmse_num, rmse_den = 0.0, 0
    for i in range(grid.nrows):
        ya, yb = cell_span(grid.y0, grid.sy, i, H, inner)
        for j in range(grid.ncols):
            xa, xb = cell_span(grid.x0, grid.sx, j, W, inner)
            keep = opaque[ya:yb, xa:xb]
            keys = key[ya:yb, xa:xb][keep]      # row-major, like the JS port
            n = len(keys)
            if n * 2 < keep.size:
                clear[i, j] = True
                continue
            cells[i, j] = cell_color(keys)
            for shift in (16, 8, 0):
                c = (keys >> shift) & 255
                s = int(c.sum())
                rmse_num += int((c * c).sum()) - s * s / n
            rmse_den += n
    rmse = math.sqrt(rmse_num / max(1, rmse_den))
    return cells, clear, rmse


# ------------------------------------------------------------- quantization

def oklab(rgb):
    """sRGB 0..255 (..., 3) -> OKLab (..., 3). Distances in OKLab follow what
    the eye sees: equal steps look equally different in darks, lights and
    across hues, which RGB distance does not give."""
    c = np.asarray(rgb, dtype=np.float64) / 255.0
    lin = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
    r, g, b = lin[..., 0], lin[..., 1], lin[..., 2]
    l = np.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    m = np.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    s = np.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    return np.stack([0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
                     1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
                     0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s], axis=-1)


def lab_d2(lab, point):
    """Squared OKLab distance from each row of lab to one point."""
    d = lab - point
    return d[:, 0] * d[:, 0] + d[:, 1] * d[:, 1] + d[:, 2] * d[:, 2]


def tol_d2(tol):
    """A --color-tol value as a squared OKLab distance."""
    t = tol / LAB_SCALE
    return t * t


def build_palette(cells, tol, clear=None):
    """Cluster the cell colors into a palette. Returns (palette, mapping).

    Distances are OKLab. Colors are visited most-used first; each joins the
    nearest existing cluster within tol or starts a new one, then two k-means
    passes settle the assignment. A cluster whose most-used color covers at
    least half of it keeps that exact color; otherwise it takes the weighted
    mean. Clear cells map to CLEAR."""
    if clear is None:
        clear = np.zeros(cells.shape[:2], dtype=bool)
    mapping = np.full(cells.shape[:2], CLEAR, dtype=np.int64)
    colored = ~clear
    if not colored.any():
        return np.zeros((0, 3), dtype=np.int64), mapping
    flat = cells[colored]
    keys = (flat[:, 0] << 16) | (flat[:, 1] << 8) | flat[:, 2]
    ukeys, inv, counts = np.unique(keys, return_inverse=True, return_counts=True)
    uniq = np.stack([(ukeys >> 16) & 255, (ukeys >> 8) & 255, ukeys & 255], axis=1)
    lab = oklab(uniq)
    U = len(ukeys)
    limit = tol_d2(tol)

    cents = np.zeros((0, 3))
    assign = np.zeros(U, dtype=np.int64)
    for u in np.argsort(-counts, kind="stable"):
        if len(cents):
            d2 = lab_d2(cents, lab[u])
            k = int(d2.argmin())
            if d2[k] <= limit:
                assign[u] = k
                continue
        assign[u] = len(cents)
        cents = np.vstack([cents, lab[u]])
    K = len(cents)
    for _ in range(2):
        sums = np.zeros((K, 3))
        tot = np.zeros(K)
        for u in range(U):
            sums[assign[u]] += lab[u] * counts[u]
            tot[assign[u]] += counts[u]
        for k in range(K):
            if tot[k] > 0:
                cents[k] = sums[k] / tot[k]
        for u in range(U):
            assign[u] = int(lab_d2(cents, lab[u]).argmin())

    # one color per cluster, clusters sharing a color merged
    pal_keys, index = [], {}
    cluster_to_pal = np.full(K, -1, dtype=np.int64)
    for k in range(K):
        members = np.where(assign == k)[0]
        if not len(members):
            continue
        w = counts[members]
        total = int(w.sum())
        top = int(w.argmax())
        if int(w[top]) * 2 >= total:
            rgb = [int(v) for v in uniq[members[top]]]
        else:
            rgb = [rint(int((uniq[members, ch] * w).sum()) / total) for ch in range(3)]
        key = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]
        if key not in index:
            index[key] = len(pal_keys)
            pal_keys.append(key)
        cluster_to_pal[k] = index[key]
    pk = np.array(pal_keys, dtype=np.int64)
    palette = np.stack([(pk >> 16) & 255, (pk >> 8) & 255, pk & 255], axis=1)
    mapping[colored] = cluster_to_pal[assign[inv.ravel()]]
    return palette, mapping


def drop_unused(palette, mapping, order=None):
    """Palette without its unused entries (in `order`, default as they are),
    the mapping renumbered to match, and remap: old index -> new, -1 = gone."""
    counts = palette_counts(palette, mapping)
    keep = [int(k) for k in (range(len(palette)) if order is None else order) if counts[k]]
    remap = np.full(len(palette) + 1, CLEAR, dtype=np.int64)   # last slot: CLEAR
    remap[keep] = np.arange(len(keep))
    return palette[keep], remap[mapping], remap[:-1]


def sort_palette(palette, mapping):
    """Most-used color first (ties by color value), unused entries dropped."""
    counts = palette_counts(palette, mapping)
    key = (palette[:, 0] << 16) | (palette[:, 1] << 8) | palette[:, 2]
    order = sorted(range(len(palette)), key=lambda k: (-int(counts[k]), int(key[k])))
    return drop_unused(palette, mapping, order)


def fold_rare(palette, mapping, rare, tol):
    """Fold colors used by at most `rare` cells into their nearest palette
    color, when one lies within RARE_REACH*tol (OKLab). These are the off
    shades a generator leaves on a few cells; a rare color far from every
    other one (an eye glint) is a detail and stays.
    Returns (palette, mapping, remap), see drop_unused."""
    mapping = mapping.copy()
    counts = palette_counts(palette, mapping)
    lab = oklab(palette)
    limit = tol_d2(RARE_REACH * tol)
    for k in sorted(range(len(palette)), key=lambda k: (int(counts[k]), k)):
        if not 0 < counts[k] <= rare:
            continue
        d2 = lab_d2(lab, lab[k])
        d2[k] = np.inf
        d2[counts == 0] = np.inf
        j = int(d2.argmin())
        if d2[j] <= limit:
            mapping[mapping == k] = j
            counts[j] += counts[k]
            counts[k] = 0
    return drop_unused(palette, mapping)


def reduce_palette(palette, mapping, max_colors):
    """Merge the two closest colors (OKLab) until at most max_colors are in
    use. The less-used color of a pair becomes the more-used one, so the
    palette keeps colors that are in the art rather than blends.
    Returns (palette, mapping, remap), see drop_unused."""
    mapping = mapping.copy()
    counts = palette_counts(palette, mapping)
    lab = oklab(palette)
    alive = [int(k) for k in range(len(palette)) if counts[k]]
    while len(alive) > max(1, max_colors):
        best = None
        for n, i in enumerate(alive[:-1]):
            rest = alive[n + 1:]
            d2 = lab_d2(lab[rest], lab[i])
            m = int(d2.argmin())
            if best is None or d2[m] < best[0]:
                best = (float(d2[m]), i, rest[m])
        _, i, j = best
        gone, kept = (j, i) if counts[i] >= counts[j] else (i, j)
        mapping[mapping == gone] = kept
        counts[kept] += counts[gone]
        counts[gone] = 0
        alive.remove(gone)
    return drop_unused(palette, mapping)


# ------------------------------------------------------------------- cleanup

def components(member, nbrs):
    """Connected components of the True cells of a 2-D mask, as lists of
    (y, x) in discovery order (row-major seeds, depth-first)."""
    H, W = member.shape
    seen = np.zeros(member.shape, dtype=bool)
    out = []
    for sy in range(H):
        for sx in range(W):
            if seen[sy, sx] or not member[sy, sx]:
                continue
            seen[sy, sx] = True
            stack, comp = [(sy, sx)], []
            while stack:
                y, x = stack.pop()
                comp.append((y, x))
                for dy, dx in nbrs:
                    ny, nx = y + dy, x + dx
                    if 0 <= ny < H and 0 <= nx < W and not seen[ny, nx] and member[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((ny, nx))
            out.append(comp)
    return out


def rgb_dist(c1, c2):
    return math.sqrt(sum((int(p) - int(q)) ** 2 for p, q in zip(c1, c2)))


def despeckle(mapping, max_size, skip_idx=(), palette=None, tol=0):
    """Reassign same-color regions smaller than max_size cells to the color
    most common among the cells around them (4-adjacent). In place.

    Regions are 8-connected, so a one-cell-wide diagonal line is one region
    and not a row of specks. With a palette and tol > 0 a region only takes a
    color within tol (RGB distance) of its own and is otherwise kept: off
    shades are smoothed away while contrasting details (eye highlights)
    survive. With tol = 0 any neighbor color wins, clear included.
    Returns (regions removed, cells changed)."""
    H, W = mapping.shape
    regions = []
    for c in np.unique(mapping):
        if c == CLEAR or c in skip_idx:
            continue
        regions += [(int(c), comp) for comp in components(mapping == c, N8)
                    if len(comp) < max_size]
    regions.sort(key=lambda r: r[1][0])          # row-major by first cell
    removed_regions = removed_cells = 0
    for c, cells_ in regions:
        inside = set(cells_)
        votes = {}
        for (cy, cx) in cells_:
            for dy, dx in N4:
                ny, nx = cy + dy, cx + dx
                if not (0 <= ny < H and 0 <= nx < W) or (ny, nx) in inside:
                    continue
                cc = int(mapping[ny, nx])
                if cc == c:
                    continue
                if tol > 0 and palette is not None and (
                        cc == CLEAR or rgb_dist(palette[cc], palette[c]) > tol):
                    continue
                votes[cc] = votes.get(cc, 0) + 1
        if not votes:
            continue
        new = max(votes, key=votes.get)
        for (cy, cx) in cells_:
            mapping[cy, cx] = new
        removed_regions += 1
        removed_cells += len(cells_)
    return removed_regions, removed_cells


def majority(m, y, x):
    """Most common opaque index among the 8 neighbors of (y, x) and how many
    of them have it; (None, 0) when all are empty."""
    H, W = m.shape
    counts = {}
    for dy, dx in N8:
        ny, nx = y + dy, x + dx
        if 0 <= ny < H and 0 <= nx < W and m[ny, nx] >= 0:
            v = int(m[ny, nx])
            counts[v] = counts.get(v, 0) + 1
    if not counts:
        return None, 0
    best = max(counts, key=counts.get)
    return best, counts[best]


def luminance(c):
    return 0.299 * int(c[0]) + 0.587 * int(c[1]) + 0.114 * int(c[2])


CLEAN_DEFAULTS = {"speck": 3, "gap": 2, "pinhole": 2, "fringe": 3,
                  "orphan_tol": 40, "punch_bg": False}
BG_LIKE = 40                # RGB distance: a speck this close to the background is noise
BLOB_TOL = 40               # RGB distance joining cells into one fringe blob
HALO_TOL = 90               # RGB distance: a halo is this close to the background,
                            # and everything around it is further away
ORPHAN_VOTES = 5            # neighbors (of 8) that must agree to recolor an orphan


def clean(mapping, palette, bg_idx=None, keep_bg=False, speck=3, gap=2, pinhole=2,
          fringe=3, orphan_tol=40, punch_bg=False):
    """Tidy a cell mapping in place. Returns a report of what changed.

    bg_idx is the background palette index (or None): its edge-connected
    region counts as empty space, like clear cells. A cell this pass empties
    becomes CLEAR, or the background color when keep_bg is set.

    specks:   8-connected islands of at most `speck` cells with no larger
              island within `gap` cells (Chebyshev distance) are removed.
              Fragments next to the sprite (a broken whisker) are kept,
              unless every cell is within BG_LIKE of the background: noise.
    fringe:   light blobs of at most `fringe` cells on the silhouette edge
              that look like the background while nothing around them does:
              the halo anti-aliasing leaves. Filled with the surrounding
              color, or emptied where they stick out.
    pinholes: enclosed empty regions of at most `pinhole` cells are filled
              with the surrounding color. A hole punch_bg made stays empty.
    orphans:  single cells whose color no neighbor shares, where at least
              ORPHAN_VOTES of the 8 neighbors share one color within
              orphan_tol (RGB distance), take that color. Distinct details
              (eye highlights) are further away and stay.
    punch_bg: enclosed regions of the background color are emptied too
              (see-through gaps between limbs), before the other passes.
              They were emptied on purpose, so no later pass fills them.
    Each of speck, fringe, pinhole and orphan_tol is off at 0."""
    H, W = mapping.shape
    before = mapping.copy()
    mask = background_mask(mapping, bg_idx) if bg_idx is not None else None
    m = mapping.copy()
    if mask is not None:
        m[mask] = CLEAR
    rep = {"specks": 0, "speck_cells": 0, "fringe": 0, "fringe_cells": 0,
           "pinholes": 0, "orphans": 0, "punched": 0}
    punched = np.zeros(m.shape, dtype=bool)
    if punch_bg and bg_idx is not None:
        punched = m == bg_idx
        rep["punched"] = int(punched.sum())
        m[punched] = CLEAR
    bg = palette[bg_idx] if bg_idx is not None else None

    def bg_like(idx):
        return bg is not None and rgb_dist(palette[idx], bg) <= BG_LIKE

    if speck > 0:
        islands = components(m >= 0, N8)
        anchor = np.zeros(m.shape, dtype=bool)
        for comp in islands:
            if len(comp) > speck:
                for y, x in comp:
                    anchor[y, x] = True
        if anchor.any():
            for comp in islands:
                if len(comp) > speck:
                    continue
                near = any(anchor[max(0, y - gap):y + gap + 1,
                                  max(0, x - gap):x + gap + 1].any() for y, x in comp)
                if near and not all(bg_like(m[y, x]) for y, x in comp):
                    continue
                for y, x in comp:
                    m[y, x] = CLEAR
                rep["specks"] += 1
                rep["speck_cells"] += len(comp)

    if fringe > 0:
        seen = np.zeros(m.shape, dtype=bool)
        for sy in range(H):
            for sx in range(W):
                if seen[sy, sx] or m[sy, sx] < 0:
                    continue
                # 8-connected blob of similar color (within BLOB_TOL of the seed)
                seed = palette[m[sy, sx]]
                seen[sy, sx] = True
                stack, blob = [(sy, sx)], []
                while stack:
                    y, x = stack.pop()
                    blob.append((y, x))
                    for dy, dx in N8:
                        ny, nx = y + dy, x + dx
                        if (0 <= ny < H and 0 <= nx < W and not seen[ny, nx]
                                and m[ny, nx] >= 0
                                and rgb_dist(palette[m[ny, nx]], seed) <= BLOB_TOL):
                            seen[ny, nx] = True
                            stack.append((ny, nx))
                if len(blob) > fringe:
                    continue
                inside = set(blob)
                around = []
                for y, x in blob:
                    for dy, dx in N8:
                        p = (y + dy, x + dx)
                        if 0 <= p[0] < H and 0 <= p[1] < W and p not in inside \
                                and p not in around:
                            around.append(p)
                ring = [palette[m[y, x]] for y, x in around if m[y, x] >= 0]
                on_edge = any(m[y, x] < 0 for y, x in around) or any(
                    y in (0, H - 1) or x in (0, W - 1) for y, x in blob)
                if not on_edge or not ring:
                    continue
                if bg is not None:
                    halo = rgb_dist(seed, bg) <= HALO_TOL and all(
                        rgb_dist(c, bg) > HALO_TOL for c in ring)
                else:
                    light = luminance(seed)
                    halo = light >= 150 and all(light - luminance(c) >= 70 for c in ring)
                if not halo:
                    continue
                for y, x in blob:
                    idx, n = majority(m, y, x)
                    m[y, x] = idx if n >= 4 else CLEAR
                rep["fringe"] += 1
                rep["fringe_cells"] += len(blob)

    if pinhole > 0:
        for comp in components(m < 0, N4):
            if len(comp) > pinhole or any(
                    y in (0, H - 1) or x in (0, W - 1) or punched[y, x] for y, x in comp):
                continue
            fills = [majority(m, y, x)[0] for y, x in comp]
            for (y, x), idx in zip(comp, fills):
                if idx is not None:
                    m[y, x] = idx
            rep["pinholes"] += 1

    if orphan_tol > 0:
        snap = m.copy()
        for y in range(1, H - 1):
            for x in range(1, W - 1):
                c = snap[y, x]
                if c < 0:
                    continue
                around = [snap[y + dy, x + dx] for dy, dx in N8]
                if any(v == c or v < 0 for v in around):
                    continue
                idx, n = majority(snap, y, x)
                if n >= ORPHAN_VOTES and rgb_dist(palette[c], palette[idx]) <= orphan_tol:
                    m[y, x] = idx
                    rep["orphans"] += 1

    # write back: empty cells that were background or clear stay as they were
    emptied = (m < 0) & (before != CLEAR)
    if mask is not None:
        emptied &= ~mask
    mapping[m >= 0] = m[m >= 0]
    mapping[emptied] = bg_idx if (keep_bg and bg_idx is not None) else CLEAR
    rep["changed"] = int((mapping != before).sum())
    return rep


# ---------------------------------------------------------------- background

def detect_background(mapping):
    """Dominant palette index along the border ring -> background candidate.
    Transparent cells never count as the background color."""
    ring = np.concatenate([mapping[0], mapping[-1], mapping[:, 0], mapping[:, -1]])
    colored = ring[ring != CLEAR]
    if not len(colored):
        return 0, 0.0
    counts = np.bincount(colored)
    return int(counts.argmax()), float(counts.max() / len(ring))


def background_mask(mapping, bg_idx):
    """4-connected flood fill of `bg_idx` cells reachable from the border ring.

    Returns a boolean mask marking only the edge-connected background region.
    Interior islands of the same palette color are NOT part of the mask and
    therefore stay opaque."""
    H, W = mapping.shape
    mask = np.zeros(mapping.shape, dtype=bool)
    stack = []
    for x in range(W):
        for y in (0, H - 1):
            if mapping[y, x] == bg_idx and not mask[y, x]:
                mask[y, x] = True
                stack.append((y, x))
    for y in range(H):
        for x in (0, W - 1):
            if mapping[y, x] == bg_idx and not mask[y, x]:
                mask[y, x] = True
                stack.append((y, x))
    while stack:
        cy, cx = stack.pop()
        for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
            if (0 <= ny < H and 0 <= nx < W and not mask[ny, nx]
                    and mapping[ny, nx] == bg_idx):
                mask[ny, nx] = True
                stack.append((ny, nx))
    return mask


def absorb_background(palette, mapping, tol):
    """Flatten near-background shades into the background color, in place.

    A generator's "solid" background is rarely one color. Cells whose color is
    within tol (OKLab, --color-tol units) of the background color, and that
    reach the border through such cells, take the background index, so they
    are removed with it instead of surviving as a fringe of specks. Enclosed
    cells of those shades are untouched. Returns the cells changed."""
    idx, share = detect_background(mapping)
    if share < BG_SHARE:
        return 0
    near = np.where(lab_d2(oklab(palette), oklab(palette[idx])) <= tol_d2(tol))[0]
    region = background_mask(np.where(np.isin(mapping, near), idx, CLEAR), idx)
    changed = int((region & (mapping != idx)).sum())
    mapping[region] = idx
    return changed


def find_background(mapping):
    """(index, border share, mask) of the background, or (None, share, None)
    when no color covers BG_SHARE of the border ring."""
    idx, share = detect_background(mapping)
    if share < BG_SHARE:
        return None, share, None
    return idx, share, background_mask(mapping, idx)


# --------------------------------------------------------------- meshing/SVG

def connected_regions(mapping):
    """Count 4-connected same-palette-color components."""
    seen = np.zeros(mapping.shape, dtype=bool)
    regions = 0
    stack = []
    for y in range(mapping.shape[0]):
        for x in range(mapping.shape[1]):
            if seen[y, x]:
                continue
            regions += 1
            c = mapping[y, x]
            stack.append((y, x))
            seen[y, x] = True
            while stack:
                cy, cx = stack.pop()
                for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                    if (0 <= ny < mapping.shape[0] and 0 <= nx < mapping.shape[1]
                            and not seen[ny, nx] and mapping[ny, nx] == c):
                        seen[ny, nx] = True
                        stack.append((ny, nx))
    return regions


def mesh(mapping, free_mask=None):
    """Greedy maximal-rectangle decomposition (merged per color region).

    Cells where free_mask is True are skipped entirely (e.g. the transparent
    background region), as are transparent (CLEAR) cells; interior cells of
    the same palette color that are not part of that mask still produce
    rects."""
    free = mapping != CLEAR
    if free_mask is not None:
        free &= ~np.asarray(free_mask, dtype=bool)
    rects = []
    H, W = mapping.shape
    for y in range(H):
        for x in range(W):
            if not free[y, x]:
                continue
            c = mapping[y, x]
            w = 1
            while x + w < W and free[y, x + w] and mapping[y, x + w] == c:
                w += 1
            h = 1
            while (y + h < H and free[y + h, x:x + w].all()
                   and (mapping[y + h, x:x + w] == c).all()):
                h += 1
            free[y:y + h, x:x + w] = False
            rects.append((x, y, w, h, c))
    return rects


def hexc(rgb):
    return "#%02x%02x%02x" % tuple(int(v) for v in rgb)


def fmt(v):
    return ("%.3f" % v).rstrip("0").rstrip(".")


def svg_string(palette, rects, ncols, nrows, transparent_idx=None):
    """Build the SVG document as a string (one <g> per palette color)."""
    cells_used = np.zeros(len(palette), dtype=np.int64)
    for (_, _, w, h, c) in rects:
        cells_used[c] += w * h
    rects.sort(key=lambda r: r[4])
    lines = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {ncols} {nrows}" '
        f'width="{ncols * 16}" height="{nrows * 16}" shape-rendering="crispEdges">',
        '  <!-- Palette: one <g> per color. To recolor, change the fill of the',
        '       matching g element (hex values are unique to the whole file). -->',
    ]
    for k, c in enumerate(palette):
        if k == transparent_idx:
            lines.append(f'  <!-- pc{k} {hexc(c)} ({int(cells_used[k])} cells) '
                         f'-> background color; edge-connected region is transparent '
                         f'-->')
        elif cells_used[k] > 0:
            lines.append(f'  <!-- pc{k} {hexc(c)} ({int(cells_used[k])} cells) -->')
    for k in range(len(palette)):
        group = [r for r in rects if r[4] == k]
        if not group:
            continue
        lines.append(
            f'  <g id="pc{k}" fill="{hexc(palette[k])}">')
        lines.extend(f'    <rect x="{fmt(x)}" y="{fmt(y)}" width="{fmt(w)}" height="{fmt(h)}"/>'
                     for (x, y, w, h, _) in group)
        lines.append('  </g>')
    lines.append('</svg>')
    return "\n".join(lines) + "\n"


def write_svg(path, palette, mapping, rects, ncols, nrows, transparent_idx=None):
    with open(path, "w") as f:
        f.write(svg_string(palette, rects, ncols, nrows,
                           transparent_idx=transparent_idx))


def colored_rgba(palette, mapping, bg_mask=None):
    """RGBA uint8 image at native logical resolution.

    bg_mask: boolean mask of cells to make fully transparent (the
    edge-connected background region). Interior cells of the same palette
    color stay opaque. Transparent (CLEAR) cells are clear black."""
    clear = mapping == CLEAR
    q = palette[np.maximum(mapping, 0)].astype(np.uint8)
    h, w = mapping.shape
    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    rgba[:, :, :3] = q
    rgba[:, :, 3] = 255
    rgba[clear] = 0
    if bg_mask is not None:
        rgba[np.asarray(bg_mask, dtype=bool), 3] = 0
    return rgba


def palette_counts(palette, mapping):
    """Cells per palette entry; transparent cells count for none."""
    return np.bincount(mapping[mapping != CLEAR], minlength=len(palette))


def write_palette(path_json, path_txt, palette, mapping, transparent_idx=None):
    counts = palette_counts(palette, mapping)
    entries = [{"index": int(k), "hex": hexc(c), "cells": int(counts[k]),
                "transparent": k == transparent_idx}
               for k, c in enumerate(palette)]
    with open(path_json, "w") as f:
        json.dump({"grid": [int(mapping.shape[0]), int(mapping.shape[1])],
                   "palette": entries}, f, indent=2)
    with open(path_txt, "w") as f:
        for e in entries:
            name = " (transparent)" if e["transparent"] else ""
            f.write(f'{e["hex"]}{name}\n')


def parse_swap(s):
    try:
        old, new = s.split("=")
    except ValueError:
        raise SystemExit(f"bad --swap '{s}', expected '#oldhex=#newhex'")
    old = old.lstrip("#").upper()
    new = new.lstrip("#").upper()
    if len(old) != 6 or len(new) != 6:
        raise SystemExit(f"bad --swap '{s}': both colors must be 6 hex digits")
    return tuple(int(old[i:i + 2], 16) for i in (0, 2, 4)), \
           tuple(int(new[i:i + 2], 16) for i in (0, 2, 4))


def apply_swaps(palette, swaps):
    palette = palette.copy()
    applied = []
    for old, new in swaps:
        d = np.abs(palette - np.array(old)).sum(axis=1)
        hits = np.where(d == d.min())[0].tolist()
        if d.min() <= 6:
            for k in hits:
                palette[k] = new
            applied.append((hexc(old), hexc(new)))
        else:
            print(f"  ! swap target {hexc(old)} not in palette (closest "
                  f"{hexc(palette[np.argmin(d)])}, dist {int(d.min())}) — skipped")
    return palette, applied


# ------------------------------------------------------------------- reports

def fidelity(palette, mapping, cells, bg_mask, color_tol):
    """Share of opaque cells whose final color is noticeably off the color
    sampled from the source: what quantization and cleanup cost."""
    final = palette[np.maximum(mapping, 0)] if len(palette) else cells
    far = ((np.abs(final - cells) > max(24, color_tol)).any(axis=2) & (mapping != CLEAR))
    if bg_mask is not None:
        far &= ~bg_mask
    return float(far.mean())


def advice(grid, bg_share, transparent, interior, cleanup=None, punch_bg=False):
    """Plain-language warnings about a result that probably needs a second
    look, each naming the option to try (--name on the command line, name=
    in the API). An empty list means nothing looked off."""
    out = []
    if not grid.exact:
        if grid.conf < 0.8:
            out.append(f"grid confidence {grid.conf:.2f}: the edges do not sit cleanly on one "
                       "grid; check the result, or set min-scale and max-scale tightly "
                       "around the expected cell size")
        if abs(grid.sx - grid.sy) > 0.02 * max(grid.sx, grid.sy):
            out.append(f"cells are not square ({grid.sx:.2f}x{grid.sy:.2f} px): if the art "
                       "has square pixels, set min-scale and max-scale tightly around "
                       "the expected cell size")
    if transparent and bg_share < 0.9:
        out.append(f"background removed but it covers only {bg_share:.0%} of the border: "
                   "for a tile, texture or full-bleed image use keep-bg")
    if transparent and interior >= 20 and not punch_bg:
        out.append(f"{interior} enclosed cells of the background color stayed opaque: if "
                   "they are see-through gaps (not white fur, eyes or highlights), "
                   "use punch-bg")
    if cleanup and cleanup["specks"] >= 20:
        out.append(f"{cleanup['specks']} specks removed: the background was noisy; "
                   "larger leftovers need speck 6 or more")
    return out


def diff_rgba(palette, before, after, bg_mask_before, bg_mask_after):
    """Before | after, side by side, with the changed cells in magenta."""
    a = colored_rgba(palette, before, bg_mask_before)
    b = colored_rgba(palette, after, bg_mask_after)
    b[before != after] = (255, 0, 255, 255)
    gap = np.zeros((a.shape[0], 2, 4), dtype=np.uint8)
    return np.concatenate([a, gap, b], axis=1)


# ---------------------------------------------------------------------- main

def process(path, outdir, color_tol, min_scale, max_scale, swaps=(),
            keep_bg=False, despeckle_size=1, despeckle_tol=60.0, max_colors=0,
            rare=3, bg_tol=None, clean_opts=None, diff=False):
    """clean_opts: keyword arguments for clean() (None = no cleanup pass)."""
    rgba = load_rgba(path)
    H, W, _ = rgba.shape
    grid, cells, raw_rmse, palette, mapping = recover(
        rgba, color_tol, min_scale, max_scale, max_colors=max_colors, rare=rare,
        bg_tol=bg_tol)

    # Background: dominant color on the border ring; only its edge-connected
    # region is dropped.
    bg_idx, bg_share, _ = find_background(mapping)
    transparent_idx = None if keep_bg else bg_idx
    original = mapping.copy()
    mask_before = background_mask(mapping, transparent_idx) \
        if transparent_idx is not None else None

    removed_regions = removed_cells = 0
    if despeckle_size > 1:
        removed_regions, removed_cells = despeckle(
            mapping, despeckle_size, palette=palette, tol=despeckle_tol,
            skip_idx=(bg_idx,) if bg_idx is not None else ())
    cleanup = None
    if clean_opts is not None:
        cleanup = clean(mapping, palette, bg_idx=bg_idx, keep_bg=keep_bg, **clean_opts)
    bg_mask = background_mask(mapping, transparent_idx) \
        if transparent_idx is not None else None

    if swaps:
        palette, applied = apply_swaps(palette, swaps)

    rects = mesh(mapping, free_mask=bg_mask)
    regions = connected_regions(mapping)
    lossy = fidelity(palette, mapping, cells, bg_mask, color_tol)

    base = os.path.splitext(os.path.basename(path))[0]
    svg_path = os.path.join(outdir, base + ".svg")
    big_path = os.path.join(outdir, base + ".rect.png")
    png_path = os.path.join(outdir, base + ".png")
    pal_json = os.path.join(outdir, base + ".palette.json")
    pal_txt = os.path.join(outdir, base + ".palette.txt")
    write_svg(svg_path, palette, mapping, rects, grid.ncols, grid.nrows,
              transparent_idx=transparent_idx)
    native = colored_rgba(palette, mapping, bg_mask)
    Image.fromarray(native).save(png_path)
    Image.fromarray(native).resize((W, H), Image.NEAREST).save(big_path)
    write_palette(pal_json, pal_txt, palette, mapping, transparent_idx)
    wrote = [f"{png_path} (native {grid.ncols}x{grid.nrows})", f"{big_path} (preview {W}x{H})",
             svg_path, pal_json, pal_txt]
    if diff:
        diff_path = os.path.join(outdir, base + ".diff.png")
        d = diff_rgba(palette, original, mapping, mask_before, bg_mask)
        scale = max(1, 512 // max(d.shape[0], 1))
        Image.fromarray(d).resize((d.shape[1] * scale, d.shape[0] * scale),
                                  Image.NEAREST).save(diff_path)
        wrote.append(f"{diff_path} (before | after, changes in magenta)")

    print(f"{os.path.basename(path)}:")
    print(f"  source       : {W}x{H}")
    if swaps:
        print("  swaps        : " + (", ".join(f"{o}->{n}" for o, n in applied) or "(no targets found in palette)"))
    if grid.exact:
        print(f"  logical grid : {grid.ncols}x{grid.nrows} "
              f"(clean pixel art, {int(grid.sx)}px blocks, read exactly)")
    else:
        print(f"  logical grid : {grid.ncols}x{grid.nrows} "
              f"(cell {grid.sx:.2f}x{grid.sy:.2f} px, origin {grid.x0:.2f},{grid.y0:.2f}, "
              f"confidence {grid.conf:.2f})")
        print(f"  alignment    : x median {np.median(grid.score_x):.2f}px / max "
              f"{grid.score_x.max():.2f}px | y median {np.median(grid.score_y):.2f}px / max "
              f"{grid.score_y.max():.2f}px (0 = edges exactly on grid)")
        print(f"  raw RMSE     : {raw_rmse:.2f} (anti-aliasing/noise removed per cell)")
    print(f"  palette      : {len(palette)} colors")
    interior = 0
    if transparent_idx is not None:
        interior = int((mapping == transparent_idx).sum()) - int(bg_mask.sum())
        print(f"  background   : {hexc(palette[transparent_idx])} dropped "
              f"({bg_share:.0%} of border ring)")
        if interior:
            print(f"  bg interior  : {interior} interior cells of the same color "
                  f"kept opaque")
    if despeckle_size > 1:
        print(f"  despeckle    : {removed_regions} regions / {removed_cells} cells "
              f"(< {despeckle_size} cells) cleaned")
    if cleanup is not None:
        print(f"  cleanup      : {cleanup['specks']} specks, {cleanup['fringe']} halo blobs, "
              f"{cleanup['pinholes']} pinholes, {cleanup['orphans']} orphans"
              + (f", {cleanup['punched']} enclosed background cells" if cleanup["punched"] else "")
              + f" ({cleanup['changed']} cells changed)")
    print(f"  fidelity     : {lossy:.1%} of cells deviate noticeably from source "
          f"dominant color")
    if lossy > 0.15:
        print("                 ! high loss — consider lowering --color-tol or "
              "checking grid detection for this image")
    print(f"  shapes       : {len(rects)} rects / {regions} connected regions")
    for w in advice(grid, bg_share, transparent_idx is not None, interior, cleanup,
                    bool(clean_opts and clean_opts.get("punch_bg"))):
        print(f"  ! {w}")
    print("  wrote        : " + ", ".join(wrote))
    return grid, palette, rects


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("inputs", nargs="*", help="images (default: *.png/*.jpg here)")
    ap.add_argument("-o", "--outdir", default="out")
    ap.add_argument("--color-tol", type=float, default=18.0,
                    help="palette merge tolerance, perceptual (default 18; "
                    "higher = fewer colors)")
    ap.add_argument("--colors", type=int, default=0, metavar="N",
                    help="cap the palette at N colors by merging the closest pairs "
                    "(default 0 = no cap)")
    ap.add_argument("--rare", type=int, default=3, metavar="N",
                    help="fold colors used by at most N cells into a near color "
                    "(default 3, 0 = off)")
    ap.add_argument("--bg-tol", type=float, default=None,
                    help="near-background shades within this tolerance are removed "
                    "with the background (default: --color-tol, 0 = off)")
    ap.add_argument("--min-scale", type=float, default=4.0)
    ap.add_argument("--max-scale", type=float, default=64.0)
    ap.add_argument("--swap", action="append", default=[],
                    metavar="OLD=NEW", help="recolor palette hex OLD to NEW "
                    "(6-digit hex, repeatable)")
    ap.add_argument("--keep-bg", action="store_true",
                    help="keep detected background as opaque canvas "
                    "(default: drop it, transparent)")
    ap.add_argument("--despeckle", type=int, default=1,
                    help="recolor connected regions smaller than N cells to the "
                    "color around them (default 1 = off, try 2 or 3)")
    ap.add_argument("--despeckle-tol", type=float, default=60.0,
                    help="--despeckle only recolors to a color within this RGB "
                    "distance, so contrasting details survive (default 60, 0 = any)")
    ap.add_argument("--clean", action="store_true",
                    help="cleanup pass: remove stray specks and background halo, "
                    "fill pinholes, fix near-shade orphan cells")
    ap.add_argument("--speck", type=int, default=CLEAN_DEFAULTS["speck"],
                    help="--clean: largest stray island to remove (default 3, 0 = off)")
    ap.add_argument("--speck-gap", type=int, default=CLEAN_DEFAULTS["gap"],
                    help="--clean: keep small islands within this many cells of the "
                    "sprite (default 2)")
    ap.add_argument("--pinhole", type=int, default=CLEAN_DEFAULTS["pinhole"],
                    help="--clean: largest enclosed hole to fill (default 2, 0 = off)")
    ap.add_argument("--fringe", type=int, default=CLEAN_DEFAULTS["fringe"],
                    help="--clean: largest light halo blob on the edge to fix "
                    "(default 3, 0 = off)")
    ap.add_argument("--orphan-tol", type=float, default=CLEAN_DEFAULTS["orphan_tol"],
                    help="--clean: RGB distance for orphan-cell fixes (default 40, 0 = off)")
    ap.add_argument("--punch-bg", action="store_true",
                    help="--clean: also clear enclosed regions of the background color")
    ap.add_argument("--diff", action="store_true",
                    help="also write <name>.diff.png: before | after cleanup, "
                    "changed cells in magenta")
    args = ap.parse_args()

    files = args.inputs
    if not files:
        files = sorted(glob.glob("*.png") + glob.glob("*.jpg") + glob.glob("*.jpeg"))
    files = [f for f in files
             if not os.path.dirname(os.path.abspath(f)).endswith("out")]
    if not files:
        sys.exit("no input images found")
    os.makedirs(args.outdir, exist_ok=True)
    swaps = [parse_swap(s) for s in args.swap]
    clean_opts = None
    if args.clean or args.punch_bg:
        clean_opts = {"speck": args.speck, "gap": args.speck_gap, "pinhole": args.pinhole,
                      "fringe": args.fringe, "orphan_tol": args.orphan_tol,
                      "punch_bg": args.punch_bg}
    for f in files:
        try:
            process(f, args.outdir, args.color_tol, args.min_scale, args.max_scale,
                    swaps=swaps, keep_bg=args.keep_bg,
                    despeckle_size=args.despeckle, despeckle_tol=args.despeckle_tol,
                    max_colors=args.colors, rare=args.rare, bg_tol=args.bg_tol,
                    clean_opts=clean_opts, diff=args.diff)
        except ValueError as e:
            print(f"{os.path.basename(f)}: FAILED — {e}")


if __name__ == "__main__":
    main()
