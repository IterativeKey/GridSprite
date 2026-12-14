"use strict";
async function initialAnalysis(img, opts) {
  try {
    return await analyzeAsync(img, opts);
  } catch (e) {
    if (!/not enough edge|no common grid/.test(e.message)) throw e;
    const step = Math.max(1, Math.max(img.width, img.height) / 64);
    const ncols = Math.max(1, Math.round(img.width / step)),
      nrows = Math.max(1, Math.round(img.height / step));
    const grid = { ncols, nrows, sx: img.width / ncols, sy: img.height / nrows, x0: 0, y0: 0 };
    const d = await analyzeAsync(img, { ...opts, grid, colorTol: step === 1 ? 0 : 18, rare: 0 });
    return { ...d, fallback: true, transparent: null };
  }
}
function analyzeAsync(image, opts) {
  if (location.protocol === "file:" || !window.Worker)
    return Promise.resolve(
      opts.candidates
        ? GridSprite.gridCandidates(image, opts.minScale, opts.maxScale)
        : GridSprite.analyzeImage(image, opts),
    );
  return new Promise((resolve, reject) => {
    const worker = new Worker("worker.js");
    worker.onmessage = ({ data }) => {
      worker.terminate();
      data.error ? reject(Error(data.error)) : resolve(data.result);
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(Error(e.message || "Worker failed"));
    };
    worker.postMessage({ image, opts });
  });
}
function warp(img, points) {
  // Map a unit square to the four corners with a projective transform.
  const [a, b, c, d, e, f, g, h] = points;
  S.check(
    points.length === 8 && points.every((v) => Number.isFinite(v) && v >= 0 && v <= 100),
    "Enter four x,y percentage pairs",
  );
  const det = (c - e) * (h - f) - (g - e) * (d - f);
  S.check(Math.abs(det) > 1e-6, "Check corner order");
  const p = ((a - c + e - g) * (h - f) - (b - d + f - h) * (g - e)) / det;
  const q = ((c - e) * (b - d + f - h) - (d - f) * (a - c + e - g)) / det;
  S.check(Math.min(1 + p, 1 + q, 1 + p + q) > 0, "Corners must form a convex shape");
  const { width: w, height: H, data } = img,
    out = new Uint8ClampedArray(data.length);
  for (let j = 0; j < H; j++)
    for (let i = 0; i < w; i++) {
      const u = (i + 0.5) / w,
        v = (j + 0.5) / H,
        t = 100 * (1 + p * u + q * v);
      const x = Math.min(w - 1, Math.floor((w * (a + (c - a + p * c) * u + (g - a + q * g) * v)) / t));
      const y = Math.min(H - 1, Math.floor((H * (b + (d - b + p * d) * u + (h - b + q * h) * v)) / t));
      const k = 4 * (y * w + x);
      out.set(data.subarray(k, k + 4), 4 * (j * w + i));
    }
  return { ...img, data: out };
}
let preview = null,
  previewToken = 0,
  debounce;
const recoveryKeys = [
  "gridMode",
  "cols",
  "rows",
  "sx",
  "sy",
  "ox",
  "oy",
  "colorTol",
  "bgTol",
  "minScale",
  "maxScale",
  "blur",
  "corners",
];
function options(img) {
  const opts = {
    colorTol: num("colorTol"),
    bgTol: num("bgTol"),
    minScale: num("minScale"),
    maxScale: num("maxScale"),
    force: true,
  };
  S.check(opts.maxScale > opts.minScale, "Maximum scale must exceed minimum");
  if (val("gridMode") !== "Detect") {
    const ncols = num("cols"),
      nrows = num("rows"),
      x0 = num("ox"),
      y0 = num("oy"),
      bySize = val("gridMode") === "Cell size";
    const sx = bySize ? num("sx") : (img.width - x0) / ncols,
      sy = bySize ? num("sy") : (img.height - y0) / nrows;
    S.check(
      ncols * nrows <= 1048576 &&
        sx >= 1 &&
        sy >= 1 &&
        x0 + sx * 0.5 >= 0 &&
        y0 + sy * 0.5 >= 0 &&
        x0 + (ncols - 0.5) * sx < img.width &&
        y0 + (nrows - 0.5) * sy < img.height,
      "Fit cell centers inside the source",
    );
    opts.grid = { ncols, nrows, x0, y0, sx, sy };
  }
  if (on("blur")) {
    opts.inner = 0.43;
    opts.unmix = true;
  }
  return opts;
}
async function recoverSource(s) {
  S.check(s.source, "Reopen the original image to run recovery");
  let img = await decodeToRGBA(s.source);
  if (val("corners").trim())
    img = warp(
      img,
      val("corners")
        .trim()
        .split(/[,\s]+/)
        .map(Number),
    );
  const opts = options(img);
  opts.name = s.name;
  if (on("blur") && !opts.grid) {
    const auto = await analyzeAsync(img, opts);
    opts.grid = {
      ncols: auto.ncols,
      nrows: auto.nrows,
      x0: auto.x0,
      y0: auto.y0,
      sx: auto.cellW,
      sy: auto.cellH,
    };
  }
  const d = await analyzeAsync(img, opts);
  return {
    ...d,
    source: s.source,
    transparentOn: d.transparent != null && (s.transparent == null || s.transparentOn),
    added: s.added,
    locks: s.locks,
  };
}
async function previewGrid() {
  clearTimeout(debounce);
  const ticket = ++previewToken,
    s = activeFile();
  preview = null;
  $("recovered").hidden = true;
  $("recoveryInfo").textContent = "Recovering…";
  try {
    const d = await recoverSource(s);
    if (ticket !== previewToken) return;
    preview = d;
    $("recovered").hidden = false;
    draw(S.flatten(d), $("recovered"));
    $("recoveryInfo").textContent = sessionDims(d) + " · " + d.palette.length + " colors · RMSE " + d.rmse;
  } catch (e) {
    if (ticket === previewToken) $("recoveryInfo").textContent = e.message;
  }
}
async function findGrids() {
  const s = activeFile();
  S.check(s.source, "Reopen the original image first");
  const minScale = num("minScale"),
    maxScale = num("maxScale");
  S.check(minScale < maxScale, "Check the scale range");
  let img = await decodeToRGBA(s.source);
  if (val("corners").trim())
    img = warp(
      img,
      val("corners")
        .trim()
        .split(/[,\s]+/)
        .map(Number),
    );
  const candidates = await analyzeAsync(img, { candidates: true, minScale, maxScale });
  if (activeFile() !== s) return;
  $("choices").replaceChildren(
    ...candidates.map(({ ncols, nrows, score }) => {
      const b = document.createElement("button");
      b.className = "btn";
      b.textContent = ncols + "×" + nrows + " · " + Math.round(score * 100) + "%";
      b.onclick = () => {
        $("gridMode").value = "Dimensions";
        $("cols").value = ncols;
        $("rows").value = nrows;
        $("ox").value = $("oy").value = 0;
        previewGrid();
      };
      return b;
    }),
  );
  if (!candidates.length) toast("No strong grid candidates. Try manual dimensions.");
}
function candidate(mult) {
  const s = activeFile();
  $("gridMode").value = "Dimensions";
  $("cols").value = Math.max(1, Math.round(s.ncols * mult));
  $("rows").value = Math.max(1, Math.round(s.nrows * mult));
  $("ox").value = $("oy").value = 0;
  previewGrid();
}
panel(
  "Recover grid",
  '<p id="recoveryInfo"></p><canvas hidden id="recovered" width="1" height="1" style="height:145px"></canvas>' +
    row(select("gridMode", "Grid", ["Dimensions", "Cell size", "Detect"])) +
    row(number("cols", "Cols", 32), number("rows", "Rows", 32)) +
    row(number("sx", "Cell W", 8, 1, 8192, "any"), number("sy", "H", 8, 1, 8192, "any")) +
    row(number("ox", "X", 0, -8192, 8192, "any"), number("oy", "Y", 0, -8192, 8192, "any")) +
    row(
      button("half", "½ grid", () => candidate(0.5)),
      button("same", "1×", () => candidate(1)),
      button("twice", "2×", () => candidate(2)),
    ) +
    row(button("findGrids", "Rank grids by edge fit", findGrids)) +
    '<div id="choices" class="row"></div>' +
    note(
      "Dimensions fit the source from X and Y. Cell size uses explicit pixel steps. Detect searches the scale range.",
    ) +
    row(number("minScale", "Min", 4, 1, 255), number("maxScale", "Max", 64, 2, 256)) +
    row(
      number("colorTol", "Color", 18, 0, 255),
      number("bgTol", "BG", 18, 0, 255),
      input("blur", "Correct bilinear blur"),
    ) +
    note("Perspective corners in percent, clockwise from top left.") +
    '<textarea id="corners" rows="2" aria-label="Perspective corners" placeholder="0,0 100,0 100,100 0,100"></textarea>' +
    row(
      button("previewGrid", "Preview", previewGrid),
      button("applyGrid", "Apply", () => {
        noLayers(activeFile());
        S.check(preview, "Preview a valid grid first");
        replaceFile(preview);
      }),
    ) +
    note("Apply replaces edits from the original. Undo restores them."),
  "studio",
  "recovery",
);
for (const id of recoveryKeys)
  $(id).oninput = () => {
    preview = null;
    previewToken++;
    clearTimeout(debounce);
    if (current) debounce = setTimeout(previewGrid, 350);
  };
