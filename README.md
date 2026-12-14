# Gridsprite

<p align="center">
  <img src="sample_5.png" alt="Gridsprite logo" width="256"/>
</p>

Gridsprite takes upscaled, anti-aliased or JPEG-smeared pixel art and recovers the original sprite: the true pixel grid and the true palette. It exports the sprite as a clean SVG that's easy to recolor, plus a crisp PNG.

**Try it in the browser:** [iterativekey.github.io/GridSprite](https://iterativekey.github.io/GridSprite/). Everything runs locally and nothing is uploaded.

![Smeared input (left) and recovered sprite (right)](assets/hero.png)

## Browser studio

[Editor guide](STUDIO.md) · [Open locally](docs/index.html)

- Preview alternative grids, calibrate cell dimensions and origin, correct perspective and compare against the source.
- Draw on layers, transform selections, create outlines, remap shared palettes and save portable projects.
- Split sprite sheets, edit animation frames and export GIF, APNG, atlas metadata or deduplicated tiles.
- Check suspect pixels, run batch recipes and download the results in one ZIP.

These additions are in the browser editor. The Python CLI, HTTP API and default recovery pipeline retain their existing behavior.

## How it works

Clean pixel art skips steps 1–3. This means at most 256 colors, every pixel fully opaque or fully clear, drawn in even square blocks, at its true size or as a crisp nearest-neighbor upscale. Gridsprite reads it exactly: same colors, same transparency, one cell per art pixel. Everything else goes through the full pipeline:

1. **Grid detection:** scores every cell size by how well the image's edge lines share one phase, takes the largest size that fits (so an 8px sub-grid never beats the real 16px grid), refines it by least squares and snaps it to an even split of the image. Reports a confidence from 0 to 1.
2. **Rectification:** one color per cell, from the cell's center. A color shared by half the pixels is taken exactly; a noisy cell (JPEG, blur) gets the average of its main cluster, without the anti-aliasing halo. Mostly transparent cells stay transparent.
3. **Palette quantization:** merges near-identical colors in OKLab, so the tolerance (18 by default) means the same in darks, lights and across hues. Colors used by three cells or fewer fold into a near color; `--colors N` caps the palette.
4. **Background removal:** makes the border color transparent only where it touches the edge, so white eyes on a white background stay white. Near-background shades that reach the border go with it.
5. **Cleanup** (`--clean`): removes stray specks and background halo, fills pinholes and recolors off-shade orphan cells. Contrasting details such as eye highlights are kept. `--diff` writes a before/after image with the changed cells in magenta.
6. **SVG meshing:** merges cells into as few rectangles as possible, with one `<g fill="#hex">` group per color. To recolor, edit a single `fill`.

Every result comes with plain-language warnings when something looks off (a low grid confidence, non-square cells, a background that only covers part of the border), each naming the option to try.

Automatic grid detection remains unreliable for art resampled smoothly by a large factor with a wide kernel (bilinear ×16, Lanczos ×12). Every edge is then smeared over a whole cell and no longer peaks on the cell boundary.

## Usage

Requires Python 3.9+ with `numpy` and `pillow`:

```bash
python3 -m venv .venv && .venv/bin/pip install numpy pillow
```

| Tool | Command |
|---|---|
| CLI | `.venv/bin/python gridsprite.py sample_1.png -o out [--clean] [--punch-bg] [--colors N] [--diff] [--keep-bg] [--despeckle N] [--swap '#old=#new']` |
| Editor (global/region recoloring; rectangle select; brush, fill, erase and pick tools; one-click cleanup and color reduction; zoom and pan; pixel grid; undo, themes) | open `docs/index.html`, or serve `docs/` (see [Static site](#static-site)) |
| HTTP API for scripts and agents ([API.md](API.md)) | `.venv/bin/python gridsprite_api.py` → http://127.0.0.1:8643 |

The CLI processes every image in the current directory when you don't name any files. `gridsprite.py --help` lists every option.

The API listens on localhost only. To use it from other devices on your network, add `--host 0.0.0.0`. Anyone on that network can then use it.

## Static site

`docs/` is the editor with the pipeline ported to dependency-free JavaScript. It's served by GitHub Pages from `main` → `/docs` and also works from `file://`.

## Tests

The [studio tests](STUDIO.md#offline-use-and-development) cover browser workflows, exports and the optional recovery tools. Run the original recovery and cross-language parity checks below.

```bash
.venv/bin/python tools/test_recovery.py
# → 55/55 checks passed
.venv/bin/python tools/validate_static.py && node tools/validate_static.mjs
# → 562/562 checks passed — equivalence verified
```

`test_recovery.py` checks results against ground truth: synthetic sprites with a known grid, damaged the way real inputs are (blur, JPEG, noise, an offset canvas, a non-integer cell size, real alpha), must come back with the right cells; the samples must come back 64×64; the cleanup passes must fix planted defects and keep planted details. `validate_static.*` then checks that the JavaScript port gives the same results as the Python pipeline on the samples and on generated fixtures.

## License

[MIT](LICENSE) © 2026 Iterative Key LLC
