"use strict";
const S = Studio;
const activeFile = () => sessions[current];
const val = (id) => $(id).value,
  on = (id) => $(id).checked;
function num(id) {
  const el = $(id);
  S.check(el.value !== "" && el.checkValidity(), "Check " + el.parentElement.textContent.trim());
  return Number(el.value);
}
function download(name, data, type = "application/octet-stream", keep = false) {
  const a = document.createElement("a");
  a.download = name;
  a.textContent = name;
  a.href = URL.createObjectURL(new Blob([data], { type }));
  if (keep) $("exports").append(a);
  a.click();
  if (!keep) setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function safe(fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      toast(e.message, 4500);
    }
  };
}
const actions = {};
function button(id, label, fn) {
  actions[id] = fn;
  return '<button type="button" class="btn" id="' + id + '">' + label + "</button>";
}
const row = (...items) => '<div class="row">' + items.join("") + "</div>";
const note = (t) => "<p>" + t + "</p>";
const input = (id, label, type = "checkbox", attrs = "") =>
  "<label>" + label + ' <input id="' + id + '" type="' + type + '" ' + attrs + "></label>";
const number = (id, label, v, min = 1, max = 2048, step = 1) =>
  input(id, label, "number", 'min="' + min + '" max="' + max + '" step="' + step + '" value="' + v + '"');
const select = (id, label, items) =>
  "<label>" +
  label +
  ' <select id="' +
  id +
  '">' +
  items.map((t) => "<option>" + t + "</option>").join("") +
  "</select></label>";
function panel(title, content, where = "studio", id = "") {
  id ||= title.toLowerCase().replace(/[^a-z]+/g, "-") + "-panel";
  $(where).insertAdjacentHTML(
    "beforeend",
    '<details id="' +
      id +
      '" class="studio ' +
      (where === "studio" ? "card" : "") +
      '"><summary>' +
      title +
      "</summary>" +
      content +
      "</details>",
  );
}
function replaceFile(next, sid = current) {
  snapshot(sid);
  sessions[sid] = { ...next, edited: true };
  sessionChanged(sid);
  if (sid === current) openSession(sid);
}
function addSprite(s, open = true) {
  const sid = newSid();
  sessions[sid] = { ...s, added: Date.now(), edited: false };
  addFileRow({ ...sessions[sid], sid });
  sessionChanged(sid);
  if (open) openSession(sid);
  return sid;
}
function newSprite(s, name) {
  return { ...S.layer(s), name, exact: true, sourceW: s.ncols, sourceH: s.nrows, cellW: 1, cellH: 1 };
}
function rgba(s) {
  const data = new Uint8ClampedArray(s.nrows * s.ncols * 4),
    colors = s.palette.map((h) => [...S.rgb(h), 255]);
  s.mapping.forEach((r, y) =>
    r.forEach((v, x) => {
      if (v >= 0) data.set(colors[v], 4 * (y * s.ncols + x));
    }),
  );
  return data;
}
function draw(s, canvas = document.createElement("canvas")) {
  canvas.width = s.ncols;
  canvas.height = s.nrows;
  canvas.getContext("2d").putImageData(new ImageData(rgba(s), s.ncols, s.nrows), 0, 0);
  return canvas;
}
const pngOf = (s) => encodePNG(rgba(s), s.ncols, s.nrows);
function noLayers(s) {
  S.check(!s.layers?.length, "Merge layers first to change canvas dimensions");
}
function studioClear() {
  stopPlayback();
  frameIds = [];
  refreshFrames();
  clearTimeout(debounce);
  previewToken++;
  preview = null;
  original?.close();
  original = null;
  reference?.close();
  $("palettePreview").hidden = true;
  $("recovered").hidden = true;
  $("choices").replaceChildren();
  $("report").textContent = $("quality").textContent = $("recoveryInfo").textContent = "";
  reference = null;
  clipboardCells = null;
  $("navigator").width = 1;
  $("recovered").width = 1;
}
function studioOpened(s) {
  hoverPos = null;
  flash = null;
  dragging = false;
  marquee = null;
  clearTimeout(debounce);
  $("palettePreview").hidden = true;
  $("compare").value = "Off";
  previewToken++;
  preview = null;
  original?.close();
  original = null;
  $("recovered").hidden = true;
  $("recovered").width = 1;
  $("recoveryInfo").textContent = s.fallback
    ? "Detection failed. This is an approximate grid. Set dimensions and preview."
    : s.source
      ? "Adjust the grid or run detection again."
      : "Reopen the source image to recalibrate.";
  if (s.fallback || (s.conf < 0.8 && !s.manual && !s.edited)) $("recovery").open = true;
  $("choices").replaceChildren();
  $("cols").value = s.ncols;
  $("rows").value = s.nrows;
  $("ox").value = s.x0 || 0;
  $("oy").value = s.y0 || 0;
  $("sx").value = s.cellW || 1;
  $("sy").value = s.cellH || 1;
  $("canvasW").value = s.ncols;
  $("canvasH").value = s.nrows;
  $("layerIndex").replaceChildren(...S.stack(s).map((_, i) => new Option("Layer " + (i + 1), i)));
  $("layerIndex").value = s.active || 0;
  $("quality").textContent = "";
  refreshFrames();
}
function studioRender(s) {
  const flat = s.layers?.length
    ? S.flatten(s)
    : S.raster(
        s,
        s.mapping.map((r, y) => r.map((v, x) => (isTransparent(y, x) ? -1 : v))),
      );
  if (!timer && frameIds.includes(current)) showFrame(frameIds.indexOf(current));
  if (s.layers?.length) {
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.drawImage(draw(flat), 0, 0, c.width, c.height);
  }
  draw(flat, $("navigator"));
  const source = val("compare"),
    ratio = num("mix") / 100;
  let other = null;
  if (source === "Reference") other = reference;
  if (source.startsWith("Original")) other = original;
  if (source === "Previous" || source === "Changes") {
    const before = undoStack.at(-1);
    if (before) other = draw(S.flatten(before));
  }
  if (on("onion") && frameIds.indexOf(current) > 0) {
    const prev = S.flatten(sessions[frameIds[frameIds.indexOf(current) - 1]]);
    const [dx, dy] = frameOffset(s.ncols, s.nrows, prev, 0);
    ctx.save();
    ctx.globalAlpha = 0.3;
    ctx.drawImage(
      draw(prev),
      dx * view.scale,
      dy * view.scale,
      prev.ncols * view.scale,
      prev.nrows * view.scale,
    );
    ctx.restore();
  }
  if (other) {
    ctx.save();
    if (source.endsWith("split") || source === "Previous") {
      ctx.beginPath();
      ctx.rect(0, 0, c.width * ratio, c.height);
      ctx.clip();
      ctx.clearRect(0, 0, c.width, c.height);
    } else if (source === "Changes") {
      const old = S.flatten(undoStack.at(-1));
      ctx.fillStyle = "#ff00aab0";
      flat.mapping.forEach((r, y) =>
        r.forEach((v, x) => {
          if (flat.palette[v] !== old.palette[old.mapping[y]?.[x]])
            ctx.fillRect(x * view.scale, y * view.scale, view.scale, view.scale);
        }),
      );
      ctx.restore();
      return;
    } else ctx.globalAlpha = ratio;
    ctx.drawImage(other, 0, 0, c.width, c.height);
    ctx.restore();
  }
}
let reference = null,
  original = null;
panel(
  "Compare & navigate",
  '<canvas id="navigator"></canvas>' +
    row(
      select("compare", "View", [
        "Off",
        "Original split",
        "Original overlay",
        "Previous",
        "Changes",
        "Reference",
      ]),
    ) +
    input("mix", "Split / opacity", "range", 'value="50" min="0" max="100"') +
    row(input("ref", "Reference", "file", 'accept="image/*"')) +
    row(
      button("fullScreen", "Full screen", () =>
        document.fullscreenElement
          ? document.exitFullscreen()
          : document.documentElement.requestFullscreen(),
      ),
    ) +
    note(
      "Click the navigator to pan. Previous compares the last edit. Changes marks altered cells in pink.",
    ),
);
$("navigator").onclick = (e) => {
  const r = e.target.getBoundingClientRect();
  canvasScroll.scrollTo(
    ((e.clientX - r.left) / r.width) * c.width - canvasScroll.clientWidth / 2,
    ((e.clientY - r.top) / r.height) * c.height - canvasScroll.clientHeight / 2,
  );
};
$("ref").onchange = safe(async (e) => {
  reference = await createImageBitmap(e.target.files[0]);
  $("compare").value = "Reference";
  if (current) renderCanvas();
});
$("compare").onchange = safe(async () => {
  const s = activeFile();
  if (!s) return;
  if (val("compare").startsWith("Original") && !original) {
    S.check(s.source, "Reopen the source image for comparison");
    const img = await createImageBitmap(s.source);
    if (s !== activeFile()) return;
    original = img;
  }
  if (val("compare") === "Reference") S.check(reference, "Choose a reference image");
  if (["Previous", "Changes"].includes(val("compare"))) S.check(undoStack.length, "Make an edit first");
  renderCanvas();
});
$("mix").oninput = () => current && renderCanvas();
$("redo").onclick = () => undo(true);
let strokeStart, strokeBase;
panel(
  "Brush & shapes",
  row(
    select("shape", "Stroke", ["Freehand", "Line", "Rectangle", "Ellipse"]),
    number("size", "Size", 1, 1, 32),
  ) +
    row(input("mirrorX", "Mirror X"), input("mirrorY", "Mirror Y"), input("ditherBrush", "Checker")) +
    note("Choose Brush or Erase, then drag to draw."),
  "brushTools",
);
function stamp(y, x) {
  const s = activeFile(),
    n = Number(val("size")),
    off = Math.floor(n / 2);
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const a = x + i - off,
        b = y + j - off;
      if (a < 0 || a >= s.ncols || b < 0 || b >= s.nrows || (on("ditherBrush") && (a + b) % 2)) continue;
      for (const xx of on("mirrorX") ? [a, s.ncols - 1 - a] : [a])
        for (const yy of on("mirrorY") ? [b, s.nrows - 1 - b] : [b]) paintPoint(yy, xx);
    }
}
function startStroke(pos) {
  strokeStart = pos;
  strokeBase = undoStack.at(-1).mapping;
  stamp(...pos);
}
function moveStroke(last, pos) {
  const shape = val("shape");
  if (shape === "Freehand") return paintLine(last, pos);
  const s = activeFile();
  s.mapping = strokeBase.map((r) => r.slice());
  renderCanvas();
  const [a, b] = strokeStart,
    [y, x] = pos;
  if (shape !== "Ellipse") stamp(a, b);
  if (shape === "Line") return paintLine(strokeStart, pos);
  if (shape === "Rectangle") {
    paintLine([a, b], [y, b]);
    paintLine([a, x], [y, x]);
    paintLine([a, b], [a, x]);
    paintLine([y, b], [y, x]);
    return;
  }
  const steps = 8 * Math.max(1, Math.abs(y - a), Math.abs(x - b));
  for (let i = 0; i < steps; i++) {
    const t = (2 * Math.PI * i) / steps;
    stamp(Math.round((y + a + (y - a) * Math.sin(t)) / 2), Math.round((x + b + (x - b) * Math.cos(t)) / 2));
  }
}
let clipboardCells = null;
function copyCells(cut = false) {
  S.check(hasSelection(), "Select cells first");
  const s = activeFile(),
    box = S.bounds(s.mapping, (_, x, y) => selection.has(y + "," + x));
  clipboardCells = {
    ...box,
    cells: [...selection].map((k) => {
      const [y, x] = k.split(",").map(Number);
      return [x - box.x, y - box.y, isTransparent(y, x) ? undefined : s.palette[s.mapping[y][x]]];
    }),
  };
  if (cut) eraseSelection();
  else toast("Copied " + selection.size + " cells");
}
function pasteCells(move = false) {
  S.check(clipboardCells, "Copy cells first");
  const s = activeFile(),
    clip = clipboardCells;
  const x = clip.x + num("dx"),
    y = clip.y + num("dy");
  S.check(
    clip.cells.some(([a, b]) => s.mapping[y + b]?.[x + a] !== undefined),
    "Destination outside canvas",
  );
  snapshot();
  if (move) for (const [a, b] of clip.cells) s.mapping[b + clip.y][a + clip.x] = -1;
  setMode("select");
  for (const [a, b, h] of clip.cells) {
    if (s.mapping[y + b]?.[x + a] === undefined) continue;
    s.mapping[y + b][x + a] = h ? ensureColor(h) : -1;
    selection.add([y + b, x + a].join(","));
  }
  s.edited = true;
  sessionChanged(current);
  renderCanvas();
  renderPalette();
}
function transform(kind) {
  const s = activeFile();
  noLayers(s);
  const base = S.flatten(s),
    m = base.mapping,
    w = s.ncols,
    h = s.nrows;
  let out;
  if (kind === "trim") out = S.crop(base, S.bounds(m));
  else if (kind === "selection")
    out = S.crop(
      base,
      S.bounds(m, (_, x, y) => selection.has(y + "," + x)),
    );
  else if (kind === "resize")
    out = S.crop(base, { x: -num("dx"), y: -num("dy"), w: num("canvasW"), h: num("canvasH") });
  else if (kind === "rotate")
    out = S.raster(
      s,
      S.matrix(h, w, (x, y) => m[h - 1 - x][y]),
    );
  else out = S.raster(s, kind === "x" ? m.map((r) => r.slice().reverse()) : m.slice().reverse());
  replaceFile(out);
}
function layerAction(action) {
  const s = activeFile(),
    layers = S.stack(s);
  let active = Number(val("layerIndex"));
  if (action === "merge") return replaceFile(S.flatten(s));
  if (action === "new") {
    active = layers.length;
    layers.push(S.layer(S.raster(s, S.matrix(s.ncols, s.nrows), [...s.palette])));
  }
  if (action === "delete") {
    S.check(layers.length > 1, "Keep one layer");
    layers.splice(active, 1);
    active = Math.min(active, layers.length - 1);
  }
  const [l] = layers.splice(active, 1);
  replaceFile({ ...s, ...l, layers, active });
}
panel(
  "Selection & canvas",
  row(
    button("allColor", "Select color", () => {
      const s = activeFile(),
        i = selColor >= 0 ? selColor : brushColor;
      S.check(i != null, "Choose a palette color");
      setMode("select");
      s.mapping.forEach((r, y) =>
        r.forEach((v, x) => {
          if (v === i) selection.add(y + "," + x);
        }),
      );
      updateShimmer();
    }),
    button("wand", "Magic wand", () => setMode("region")),
  ) +
    row(
      button("copyCells", "Copy", () => copyCells()),
      button("cutCells", "Cut", () => copyCells(true)),
      button("pasteCells", "Paste", () => pasteCells()),
    ) +
    row(number("dx", "ΔX", 0, -4096, 4096), number("dy", "ΔY", 0, -4096, 4096)) +
    row(
      button("moveCells", "Move", () => {
        copyCells();
        pasteCells(true);
      }),
      button("duplicate", "Duplicate", () => {
        copyCells();
        pasteCells();
      }),
    ) +
    note("Offsets apply to paste, move, duplicate and resize. Cells outside the canvas are clipped.") +
    row(
      button("flipX", "Flip X", () => transform("x")),
      button("flipY", "Flip Y", () => transform("y")),
      button("rotate", "Rotate 90°", () => transform("rotate")),
    ) +
    row(
      button("trim", "Trim", () => transform("trim")),
      button("crop", "Crop selection", () => transform("selection")),
    ) +
    row(
      number("canvasW", "W", 32),
      number("canvasH", "H", 32),
      button("resizeCanvas", "Resize", () => transform("resize")),
    ),
);
panel(
  "Layers & outlines",
  row(
    '<select id="layerIndex" aria-label="Active layer"></select>',
    button("layerAdd", "New", () => layerAction("new")),
    button("layerDel", "Delete", () => layerAction("delete")),
    button("mergeLayers", "Merge", () => layerAction("merge")),
  ) +
    note("Layer 1 is the base. Edits affect the active layer. Export combines all layers.") +
    row(input("edgeColor", "Color", "color", 'value="#20232a"'), number("edgeWidth", "Width", 1, 1, 16)) +
    row(select("edge", "Style", ["Outer", "Inner", "Shadow", "Sticker"]), input("diag", "Diagonals")) +
    row(button("outline", "Apply effect", () => replaceFile(effect(activeFile(), val("edge"))))),
);
$("layerIndex").onchange = safe(() => layerAction("select"));
function effect(s, kind) {
  noLayers(s);
  let f = S.flatten(s);
  const n = num("edgeWidth");
  if (kind !== "Inner") f = S.crop(f, { x: 0, y: 0, w: f.ncols, h: f.nrows }, n);
  return S.border(
    f,
    kind === "Sticker" ? "#ffffff" : val("edgeColor"),
    n,
    kind === "Inner",
    on("diag") || kind === "Sticker",
    kind === "Shadow",
  );
}
panel(
  "Keyboard shortcuts",
  note("Brush, Fill, Erase, Pick, Select in order. Use five distinct letters.") +
    input("keys", "Tool keys", "text", 'maxlength="5" value="bfeim"') +
    note("Ctrl / ⌘ + Z undoes. Add Shift to redo. Ctrl / ⌘ + C, X and V edit a selection."),
);
try {
  $("keys").value = localStorage.getItem("gs-keys") || "bfeim";
} catch {}
$("keys").onchange = safe(() => {
  const k = val("keys").toLowerCase();
  S.check(/^[a-z]{5}$/.test(k) && new Set(k).size === 5, "Use five distinct letters");
  localStorage.setItem("gs-keys", k);
});
function studioKey(e) {
  const key = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey) {
    if (!current || !((["c", "x"].includes(key) && hasSelection()) || (key === "v" && clipboardCells)))
      return false;
    e.preventDefault();
    safe(() => (key === "v" ? pasteCells() : copyCells(key === "x")))();
    return true;
  }
  if (e.altKey) return false;
  const i = val("keys").toLowerCase().indexOf(key);
  if (i >= 0) {
    setMode(["brush", "fill", "erase", "pick", "select"][i]);
    return true;
  }
  return !!MODE_KEYS[key];
}
