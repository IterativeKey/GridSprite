# GridSprite browser editor

Open [the editor](docs/index.html) and drop an image. The left panels handle recovery, comparison, canvas operations, frames and projects. The right panels handle drawing, color, cleanup and output. Images stay on your device.

## Recover a difficult image

1. Open **Recover grid**. When automatic detection fails, the editor shows an approximate grid with a warning. **Rank grids by edge fit** suggests full-canvas square grids from peaks on both axes. The percentage measures edge agreement. It isn't a probability.
2. If you know the sprite size, choose **Dimensions** and enter columns and rows. For a sprite inside a larger canvas, choose **Cell size**, enter both counts and both pixel steps, then set X and Y to the top-left grid boundary in source pixels. **Detect** uses the minimum and maximum scale fields.
3. For perspective correction, enter four source corners in percentages, clockwise from the top left. For example, `10,5 90,10 95,90 5,95` straightens a skewed quadrilateral into the full source rectangle. Set the intended dimensions after correcting perspective.
4. Change the color and background tolerances to preview a new palette. Smaller values preserve more distinctions. **Correct bilinear blur** samples near cell centers and compensates for mixing between neighboring opaque cells. It works best with a known grid and a bilinear upscale. It can amplify noise. Transparent art uses center sampling alone.
5. **Apply** replaces the current edit with the preview recovered from the original. Undo restores the prior state. Sessions created before source retention and frames extracted from a sheet have no original file. Reopen the image to recalibrate those.

**Compare & navigate** offers an original split, overlay, reference image, previous edit and persistent pink change markers for the latest edit. Adjust the slider for split position or opacity. Comparisons fit the images to the same canvas. After trimming or rotating, their coordinates may differ. Click the navigator to pan.

## Draw and edit

- Select **Brush** or **Erase** and open **Brush & shapes** for freehand, line, rectangle, ellipse, checker and mirror options. Choose colors from the palette or color picker.
- **Magic wand** activates Region mode. Select connected cells using 4 or 8 neighbors. For every occurrence of one color, click a chip in Global mode and choose **Select color**.
- Use **Selection & canvas** for copy, cut, paste, move, duplicate and crop. The internal clipboard works across files. ΔX and ΔY set the displacement from the original location. A zero offset pastes in place. Resize uses the same offsets. Content outside the destination is clipped.
- Flips and rotation affect the whole canvas. Trim removes clear margins. Merge layers before changing canvas size or applying an outline, shadow or sticker. Layer 1 is at the bottom. Tools edit the active layer, and exports combine the stack. Transforming or remapping visible pixels bakes the background mask into transparency.
- Ctrl or Command with Z undoes, Shift+Z redoes, and C, X and V copy, cut and paste. Customize the five single-letter tool shortcuts under **Keyboard shortcuts**. History belongs to each file and is bounded by memory and a 100-edit limit. Refreshing clears history.

## Recolor a collection

Open **Palette studio**. Load a preset, the current palette, a reference image, a swatch PNG, a GIMP GPL, a JASC-PAL text file or a hex list. Images with more than 256 distinct colors are sampled and reduced. Choose nearest-color mapping in OKLab, ordered dithering or error diffusion. Shift-click chips to lock colors during reduction.

**Preview** shows the swap. **Save variant** exports a native PNG without changing the file. **Apply to all** gives the active layers of all open files a common palette including their locked colors. **Share palette** limits this to the frame list. **Save palette** writes the current or target colors to GPL, HEX, JASC-PAL, PNG, CSS or JSON.

## Sheets, tiles and animation

1. Open **Sheets & animation**. Set W and H in recovered cells and use **Split grid** for complete fixed-size frames. Partial rows and columns are skipped. **Find sprites** extracts bounding boxes of 8-connected opaque components. Disconnected pieces can become separate sprites. Touching sprites may be grouped. Check the transparency setting first.
2. Extracted frames are new editable files. Alternatively, use **Add file**, **Use all**, or drop a GIF or APNG. GIF frame decoding requires browser ImageDecoder support. Without it, only the first GIF frame opens. Imported frames use binary transparency and a single playback rate. Original variable delays and loop counts are discarded. For small animations the native pixel grid is preserved. Larger frames share the first frame's recovered dimensions.
3. Select a frame to edit or reorder it. **Remove** takes it out of the timeline and keeps its file. **Onion skin** shows the preceding frame. **Check frames** compares dimensions, used colors, bottom edge and dominant outline color with frame 1. These are review hints.
4. Set FPS, alignment, padding and optional trimming. For a consistent animation origin, leave trimming off. GIF supports up to 255 visible colors per frame plus transparency. APNG retains full RGB. Both exports loop.
5. **Atlas ZIP** includes a sheet, a top-left coordinate JSON manifest, Godot region arrays and Unity bottom-left rectangles with converted normalized pivots. These JSON files are inputs for import scripts. **Tiles ZIP** splits the active file by W and H, combines duplicate tiles and includes zero-based CSV and JSON maps.

The editor limits extraction to 1,024 pieces and generated grids, including packed sheets, to 4,194,304 cells. Very large batches can still exceed browser memory.

## Check, automate and save

**Check pixels** selects potential pinholes, gaps, isolated cells and unusual shades. The repair tools use local pixel rules. For generated art, try recalibrating the grid, cleaning, bridging gaps and reducing the palette. Review a single file first. Intentional eye highlights and open outlines can trigger these checks.

**Check & batch process** runs the selected steps in order. Save or load a recipe locally. Recovery starts from the original file and uses the same settings across the batch. Choose Detect for unrelated source sizes. Files must be single-layer for recipes. Each changed file has its own undo.

**Output settings** controls trimming, padding, effects, SVG rectangles, row runs or individual cells, filename tokens and indexed PNG. Indexed output allows 256 distinct RGBA entries. The native PNG stays at 1×. Preview scale 0 uses the original source size. Use 1–64 for an integer multiple of the output grid. **Export all** downloads one ZIP with numbered directories so duplicate names stay separate. Failed files are marked in the list. Clipboard image export requires browser support.

**Project → Save project** writes a portable JSON file with the .gridsprite extension. It includes source images where available, layers, frame order, timeline settings and the current recipe. Dropping a project adds its files and replaces the timeline and recipe. The project excludes undo history and temporary comparison references. Save a project before clearing browser data or switching devices. Browser autosave uses IndexedDB for files and local storage for frame order.

## Offline use and development

Open docs/index.html directly for local editing. For worker-based analysis and offline caching, serve the folder over HTTPS or localhost.

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory docs
```

Open http://127.0.0.1:8000/ once while connected. Use the browser's install option where available. The service worker caches only the application files. When changing the deployed app, update the cache version and file list in docs/sw.js.

The editor has no runtime package dependencies. The browser smoke test uses Playwright Core and a local Chrome installation. Set CHROME to the browser executable outside the default macOS location. Run from the repository root.

```sh
node --test tools/test_studio_core.cjs
deps=$(mktemp -d)
npm install --prefix "$deps" playwright-core
NODE_PATH="$deps/node_modules" node tools/test_studio.cjs
```

Set GS_OUTPUT to a temporary directory to retain the browser screenshot and sample downloads.
