#!/usr/bin/env python3
"""tools/test_recovery.py — does the pipeline recover pixel art it should?

tools/validate_static.* only prove that the JS port matches gridsprite.py; a
bug shared by both passes there. This checks the results against ground
truth instead:

  * synthetic sprites with a known grid are upscaled and damaged the way real
    inputs are (smooth resampling, blur, JPEG, noise, an offset canvas, a
    non-integer cell size, real alpha) and must come back with the right cell
    size and the right color in nearly every cell. Not covered, because it is
    not recovered reliably: art resampled smoothly by a large factor with a
    wide kernel (bilinear x16, Lanczos x12), where every edge is smeared over
    a whole cell and no longer peaks on the cell boundary;
  * the repo's sample_*.png (64x64 art at 16px per cell) must come back 64x64;
  * the cleanup passes must fix planted defects and leave planted details.

usage: python3 tools/test_recovery.py        (exit status 1 on any failure)
"""
import io
import os
import sys

import numpy as np
from PIL import Image, ImageFilter

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import gridsprite as gs

BG = (250, 240, 216)
COLORS = [(40, 30, 50), (230, 120, 90), (120, 100, 200), (250, 200, 90),
          (90, 170, 120), (255, 255, 255), (170, 60, 70), (60, 90, 160)]

failures = 0
checks = 0


def check(name, ok, detail=""):
    global failures, checks
    checks += 1
    if not ok:
        failures += 1
    print(f"  {'ok  ' if ok else 'FAIL'} {name}{' — ' + detail if detail else ''}")


def sprite(seed, n=32):
    """n x n cells: outlined blobs of flat color on a solid background."""
    rng = np.random.default_rng(seed)
    art = np.full((n, n), -1, dtype=np.int64)
    for _ in range(7):
        h, w = rng.integers(4, n // 2, size=2)
        y, x = rng.integers(3, n - 3 - h), rng.integers(3, n - 3 - w)
        art[y:y + h, x:x + w] = 0                              # outline
        art[y + 1:y + h - 1, x + 1:x + w - 1] = rng.integers(1, len(COLORS))
    rgb = np.empty((n, n, 3), dtype=np.uint8)
    rgb[:] = BG
    for k, c in enumerate(COLORS):
        rgb[art == k] = c
    return rgb


def upscale(rgb, cell, resample=Image.NEAREST):
    n = rgb.shape[0]
    size = int(round(n * cell))
    return Image.fromarray(rgb).resize((size, size), resample)


def jpeg(img, quality):
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=quality)
    return Image.open(io.BytesIO(buf.getvalue())).convert("RGB")


def noisy(img, sigma, seed=1):
    a = np.asarray(img).astype(np.float64)
    a += np.random.default_rng(seed).normal(0, sigma, a.shape)
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))


def on_canvas(img, dx, dy, pad):
    canvas = Image.new("RGB", (img.width + pad, img.height + pad), BG)
    canvas.paste(img, (dx, dy))
    return canvas


def rgba_of(img):
    return np.asarray(img.convert("RGBA"))


def accuracy(truth, cell, grid, palette, mapping, dx=0, dy=0):
    """Share of recovered cells whose color is the true color of the art
    cell under the recovered cell's center."""
    n = truth.shape[0]
    good = total = 0
    for i in range(grid.nrows):
        for j in range(grid.ncols):
            cy = (grid.y0 + (i + 0.5) * grid.sy - dy) / cell
            cx = (grid.x0 + (j + 0.5) * grid.sx - dx) / cell
            if not (0 <= cy < n and 0 <= cx < n):
                want = BG
            else:
                want = truth[int(cy), int(cx)]
            total += 1
            got = palette[mapping[i, j]] if mapping[i, j] >= 0 else None
            if got is not None and np.abs(np.array(got) - np.array(want)).max() <= 40:
                good += 1
    return good / max(1, total)


def recovery_case(name, truth, cell, img, dx=0, dy=0, min_acc=0.98):
    try:
        grid, _, _, palette, mapping = gs.recover(rgba_of(img), 18.0, 4.0, 64.0)
    except ValueError as e:
        check(name, False, f"raised: {e}")
        return
    step_ok = abs(grid.sx - cell) <= 0.01 * cell and abs(grid.sy - cell) <= 0.01 * cell
    acc = accuracy(truth, cell, grid, palette, mapping, dx, dy)
    check(name, step_ok and acc >= min_acc,
          f"cell {grid.sx:.3f}x{grid.sy:.3f} (want {cell}), {grid.ncols}x{grid.nrows}, "
          f"{acc:.1%} cells right, {len(palette)} colors, confidence {grid.conf:.2f}")


def synthetic():
    print("synthetic sprites:")
    for seed in (1, 2, 3):
        t = sprite(seed)
        recovery_case(f"s{seed} x16 bicubic", t, 16, upscale(t, 16, Image.BICUBIC))
        recovery_case(f"s{seed} x16 blurred", t, 16,
                      upscale(t, 16).filter(ImageFilter.GaussianBlur(2.0)))
        recovery_case(f"s{seed} x16 soft + jpeg q50", t, 16,
                      jpeg(upscale(t, 16).filter(ImageFilter.GaussianBlur(1.5)), 50))
        recovery_case(f"s{seed} x16 noise", t, 16, noisy(upscale(t, 16), 8.0))
        recovery_case(f"s{seed} x8 bilinear+jpeg", t, 8, jpeg(upscale(t, 8, Image.BILINEAR), 70))
        recovery_case(f"s{seed} x5 bicubic", t, 5, upscale(t, 5, Image.BICUBIC))
        recovery_case(f"s{seed} x12.5 soft (non-integer cell)", t, 12.5,
                      upscale(t, 12.5).filter(ImageFilter.GaussianBlur(1.5)))
        recovery_case(f"s{seed} x9.7 soft + noise (non-integer cell)", t, 9.7,
                      noisy(upscale(t, 9.7).filter(ImageFilter.GaussianBlur(1.0)), 5.0))
        recovery_case(f"s{seed} x16 offset canvas", t, 16,
                      on_canvas(upscale(t, 16, Image.BICUBIC), 5, 11, 16), dx=5, dy=11)
        recovery_case(f"s{seed} x24 blur+jpeg+noise", t, 24,
                      noisy(jpeg(upscale(t, 24).filter(ImageFilter.GaussianBlur(3.0)), 60), 4.0))


def alpha_input():
    print("alpha input:")
    t = sprite(4)
    big = np.asarray(upscale(t, 16, Image.NEAREST))
    alpha = np.where((big == BG).all(axis=2), 0, 255).astype(np.uint8)
    rgba = np.dstack([big, alpha])
    # soften so it is not "clean pixel art" and goes through detection
    img = Image.fromarray(rgba).filter(ImageFilter.GaussianBlur(1.2))
    grid, _, _, palette, mapping = gs.recover(np.asarray(img), 18.0, 4.0, 64.0)
    want_clear = (t == BG).all(axis=2)
    ok_shape = (grid.nrows, grid.ncols) == (32, 32)
    agree = float(((mapping == gs.CLEAR) == want_clear).mean()) if ok_shape else 0.0
    check("transparent background survives as clear cells", ok_shape and agree >= 0.98,
          f"{grid.ncols}x{grid.nrows}, {agree:.1%} of cells agree on clear/opaque")


def native_art():
    print("native pixel art stays exact:")
    rng = np.random.default_rng(5)
    # a tileset: 8 distinct 16x16 tiles of busy detail, laid out on a grid
    tiles = rng.integers(0, 6, size=(8, 16, 16))
    pal = np.array(COLORS[:6], dtype=np.uint8)
    sheet = np.concatenate([np.concatenate(list(tiles[r * 4:r * 4 + 4]), axis=1)
                            for r in range(2)], axis=0)
    rgba = np.dstack([pal[sheet], np.full(sheet.shape, 255, dtype=np.uint8)])
    grid, _, _, palette, mapping = gs.recover(rgba, 18.0, 4.0, 64.0)
    check("tileset with a 16px layout is read 1:1", grid.exact and
          (grid.nrows, grid.ncols) == sheet.shape, f"{grid.ncols}x{grid.nrows}")
    t = sprite(6)
    grid, _, _, palette, mapping = gs.recover(rgba_of(Image.fromarray(t)), 18.0, 4.0, 64.0)
    check("native sprite is read 1:1", grid.exact and (grid.nrows, grid.ncols) == (32, 32))
    grid, _, _, palette, mapping = gs.recover(rgba_of(upscale(t, 7)), 18.0, 4.0, 64.0)
    check("crisp x7 upscale is read exactly", grid.exact and (grid.nrows, grid.ncols) == (32, 32)
          and len(palette) == len({tuple(c) for c in t.reshape(-1, 3)}))


def samples():
    print("repo samples (64x64 art at 16px):")
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for n in range(1, 7):
        path = os.path.join(root, f"sample_{n}.png")
        grid, _, rmse, palette, _ = gs.recover(gs.load_rgba(path), 18.0, 4.0, 64.0)
        check(f"sample_{n}", (grid.ncols, grid.nrows) == (64, 64) and rmse < 15,
              f"{grid.ncols}x{grid.nrows}, cell {grid.sx:.2f}x{grid.sy:.2f}, "
              f"rmse {rmse:.1f}, {len(palette)} colors")


def cleanup():
    print("cleanup:")
    pal = np.array([BG, (40, 30, 50), (230, 120, 90), (236, 132, 100), (120, 220, 255),
                    (244, 232, 210)], dtype=np.int64)
    m = np.zeros((24, 24), dtype=np.int64)
    m[6:18, 6:18] = 1                 # outlined square
    m[7:17, 7:17] = 2
    m[10, 10] = 3                     # near-shade orphan       -> recolored
    m[13, 13] = 4                     # cyan glint (a detail)   -> kept
    m[12, 9] = 0                      # enclosed background     -> see punch_bg
    m[15, 15] = gs.CLEAR              # pinhole                 -> filled
    m[2, 2] = 2                       # stray speck far away    -> removed
    m[5, 12] = 5                      # halo cell on the edge   -> removed
    for i in range(5):                # one-cell diagonal line  -> kept by despeckle
        m[19 + i, 1 + i] = 1

    a = m.copy()
    rep = gs.clean(a, pal, bg_idx=0)
    check("orphan near-shade cell recolored", a[10, 10] == 2, str(rep))
    check("contrasting glint kept", a[13, 13] == 4)
    check("stray speck removed", a[2, 2] == gs.CLEAR)
    check("background halo cell removed", a[5, 12] != 5)
    check("diagonal line kept by clean", all(a[19 + i, 1 + i] == 1 for i in range(5)))
    check("enclosed background cell untouched without punch_bg", a[12, 9] == 0)

    check("pinhole filled", a[15, 15] == 2)

    b = m.copy()
    gs.clean(b, pal, bg_idx=0, punch_bg=True, pinhole=2)
    check("punch_bg clears the enclosed background cell and it stays clear",
          b[12, 9] == gs.CLEAR)
    check("punch_bg still fills an ordinary pinhole", b[15, 15] == 2)

    c = m.copy()
    gs.clean(c, pal, bg_idx=0, keep_bg=True)
    check("keep_bg: removed speck becomes background, not clear", c[2, 2] == 0)

    d = m.copy()
    gs.despeckle(d, 3, skip_idx=(0,), palette=pal, tol=60.0)
    check("despeckle keeps a one-cell diagonal line",
          all(d[19 + i, 1 + i] == 1 for i in range(5)))
    check("despeckle recolors the near-shade cell", d[10, 10] == 2)
    check("despeckle keeps the contrasting glint", d[13, 13] == 4)

    p, mm, _ = gs.reduce_palette(pal, m, 4)
    check("reduce_palette caps the palette", len(p) == 4 and mm.max() == 3,
          f"{len(p)} colors")
    p, mm, _ = gs.fold_rare(pal, m, 3, 18.0)
    kept = {gs.hexc(c) for c in p}
    check("fold_rare folds the off shade, keeps the glint",
          "#ec8464" not in kept and "#78dcff" in kept, f"{sorted(kept)}")


def main():
    synthetic()
    alpha_input()
    native_art()
    samples()
    cleanup()
    print(f"\n{checks - failures}/{checks} checks passed"
          + (f", {failures} FAILED" if failures else ""))
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
