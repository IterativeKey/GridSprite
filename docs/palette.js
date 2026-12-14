"use strict";
let target = [];
function setTarget(colors) {
  const unique = [...new Set(colors.map((h) => h.toLowerCase()))];
  S.check(
    unique.length && unique.length <= 4096 && unique.every((h) => /^#[a-f0-9]{6}$/.test(h)),
    "Choose 1–4096 valid colors",
  );
  target = unique;
  $("palettePreview").hidden = true;
  $("targetChips").replaceChildren(
    ...target.map((h) => {
      const el = document.createElement("span");
      el.title = h;
      el.style.background = h;
      return el;
    }),
  );
}
function paletteOrder(s, counts) {
  const order = s.palette.map((_, i) => i);
  if (val("sortColors") === "Usage") return order.sort((a, b) => (counts[b] || 0) - (counts[a] || 0));
  if (val("sortColors") === "Original") return order;
  const rank = s.palette.map((h) => {
    const [l, a, b] = S.lab(h);
    return val("sortColors") === "Hue" ? Math.atan2(b, a) : l;
  });
  return order.sort((a, b) => rank[a] - rank[b]);
}
function toggleLock(h) {
  const s = activeFile();
  snapshot();
  const set = new Set(s.locks);
  if (set.has(h)) set.delete(h);
  else set.add(h);
  s.locks = [...set];
  sessionChanged(current);
  renderPalette();
}
function reduceLocked(s, max) {
  safe(() => {
    const locks = (s.locks || []).filter((h) => s.palette.includes(h));
    S.check(locks.length <= max, "Unlock colors or increase the limit");
    const reduced = GridSprite.reduceColors(s.palette, s.mapping, max);
    const colors = [...new Set([...locks, ...reduced.palette])].slice(0, max);
    replaceFile(S.remap(s, colors, val("dithering")));
  })();
}
function remapFiles(ids, colors) {
  // Include every lock in one shared swatch list so the same index has the
  // same meaning across all files. Prepare every result before committing.
  const palette = [...new Set([...colors, ...ids.flatMap((id) => sessions[id].locks || [])])];
  const results = ids.map((id) => S.remap(sessions[id], palette, val("dithering")));
  ids.forEach((id, i) => replaceFile(results[i], id));
}
function mapTarget(s) {
  return S.remap(s, [...target, ...(s.locks || [])], val("dithering"));
}
function previewPalette() {
  S.check(target.length, "Choose a target palette");
  draw(S.flatten(mapTarget(activeFile())), $("palettePreview"));
  $("palettePreview").hidden = false;
}
async function savePalette() {
  const s = activeFile(),
    colors = on("saveTarget")
      ? target
      : paletteOrder(
          s,
          s.mapping.flat().reduce((o, v) => {
            o[v] = (o[v] || 0) + 1;
            return o;
          }, {}),
        ).map((i) => s.palette[i]);
  S.check(colors.length, "Choose a palette");
  const type = val("palFormat");
  download(
    "palette." + type,
    type === "png"
      ? await pngOf(S.raster({}, [colors.map((_, i) => i)], colors))
      : S.paletteText(colors, type),
  );
}
panel(
  "Palette studio",
  row(
    select("sortColors", "Sort", ["Original", "Usage", "Hue", "Brightness"]),
    input("lockMode", "Lock chips"),
  ) +
    note("Shift-click chips to lock colors during reduction. Choose a target below to preview a swap.") +
    row(
      select("targetPreset", "Target", ["Current", "Handheld", "Home micro", ...Object.keys(PRESETS)]),
      button("usePreset", "Load", () => {
        const k = val("targetPreset");
        setTarget(
          k === "Current"
            ? activeFile().palette
            : k === "Handheld"
              ? ["#0f380f", "#306230", "#8bac0f", "#9bbc0f"]
              : k === "Home micro"
                ? S.parseColors(
                    "000000 ffffff 813338 75cec8 8e3c97 56ac4d 2e2c9b edf171 8e5029 553800 c46c71 4a4a4a 7b7b7b a9ff9f 706deb b2b2b2",
                  )
                : PRESETS[k].map((c) => c[1]),
        );
      }),
    ) +
    row(input("palFile", "Palette or reference", "file", 'accept=".gpl,.hex,.pal,.json,.txt,image/*"')) +
    row(
      button("shades", "Shades of custom color", () =>
        setTarget(
          [0.4, 0.7, 1, 1.3, 1.6].map((n) =>
            GridSprite.hexc(
              S.rgb(val("custom")).map((v) => S.clamp(n <= 1 ? v * n : v + (255 - v) * (n - 1))),
            ),
          ),
        ),
      ),
    ) +
    '<div id="targetChips"></div><canvas hidden id="palettePreview"></canvas>' +
    row(select("dithering", "Dither", ["Nearest", "Ordered", "Error diffusion"])) +
    row(
      button("palPreview", "Preview", previewPalette),
      button("swapPalette", "Apply", () => {
        S.check(target.length, "Load a palette");
        replaceFile(mapTarget(activeFile()));
      }),
      button("swapAll", "Apply to all", () => {
        S.check(target.length, "Load a palette");
        remapFiles(Object.keys(sessions), target);
      }),
      button("variant", "Save variant", async () => {
        S.check(target.length, "Load a palette");
        download("variant.png", await pngOf(S.flatten(mapTarget(activeFile()))), "image/png");
      }),
    ) +
    row(
      select("palFormat", "Format", ["gpl", "hex", "pal", "png", "css", "json"]),
      input("saveTarget", "Use target"),
      button("savePalette", "Save palette", savePalette),
    ),
  "paletteTools",
);
$("sortColors").onchange = () => current && renderPalette();
$("palFile").onchange = safe(async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  if (!f.type.startsWith("image/") && !/\.png$/i.test(f.name))
    return setTarget(S.parseColors(await f.text()));
  const img = await decodeToRGBA(f),
    colors = new Set();
  for (let i = 0; i < img.data.length && colors.size <= 256; i += 4)
    if (img.data[i + 3] >= 128) colors.add(GridSprite.hexc(img.data.subarray(i, i + 3)));
  if (colors.size <= 256) return setTarget([...colors]);
  const thumb = document.createElement("canvas");
  thumb.width = thumb.height = 32;
  const bmp = await createImageBitmap(f),
    ct = thumb.getContext("2d");
  ct.drawImage(bmp, 0, 0, 32, 32);
  bmp.close();
  const grid = { x0: 0, y0: 0, ncols: 32, nrows: 32, sx: 1, sy: 1 };
  setTarget((await analyzeAsync(ct.getImageData(0, 0, 32, 32), { maxColors: 32, grid })).palette);
});
const outputKeys = [
  "scaleOut",
  "padOut",
  "trimOut",
  "indexed",
  "meshStyle",
  "pattern",
  "fxOut",
  "edgeColor",
  "edgeWidth",
  "diag",
  "desp",
];
function settings(keys) {
  return Object.fromEntries(keys.map((k) => [k, $(k).type === "checkbox" ? on(k) : val(k)]));
}
function loadSettings(data, keys) {
  for (const k of keys)
    if (Object.hasOwn(data, k)) {
      const el = $(k);
      if (el.type === "checkbox") el.checked = data[k];
      else el.value = data[k];
    }
}
function exportState(s, sid) {
  let out = s.layers?.length ? S.flatten(s) : { ...s };
  if (on("trimOut")) {
    out = S.flatten(out);
    out = S.crop(out, S.bounds(out.mapping));
  }
  const pad = num("padOut");
  if (pad) out = S.crop(S.flatten(out), { x: 0, y: 0, w: out.ncols, h: out.nrows }, pad);
  if (val("fxOut") !== "None") out = effect(out, val("fxOut"));
  const scale = num("scaleOut");
  if (scale) {
    out.sourceW = scale * out.ncols;
    out.sourceH = scale * out.nrows;
  }
  S.check(out.sourceW * out.sourceH <= 32000000, "Reduce PNG scale");
  const name = s.name.replace(/\.[^.]*$/, "");
  out.name =
    (val("pattern") || "{name}")
      .replaceAll("{name}", () => name)
      .replaceAll("{n}", Object.keys(sessions).indexOf(sid) + 1)
      .replaceAll("{w}", out.ncols)
      .replaceAll("{h}", out.nrows)
      .slice(0, 150) + ".png";
  return out;
}
panel(
  "Output settings",
  row(number("scaleOut", "Preview ×", 0, 0, 64), number("padOut", "Padding", 0, 0, 128)) +
    note("0 preserves source preview size. Native PNG stays 1×.") +
    row(input("trimOut", "Trim"), input("indexed", "Indexed PNG")) +
    row(
      select("meshStyle", "SVG", ["Rectangles", "Rows", "Cells"]),
      select("fxOut", "Effect", ["None", "Shadow", "Outer", "Sticker"]),
    ) +
    note("Effects use the outline settings. Filename tokens include {name}, {n}, {w} and {h}.") +
    input("pattern", "Filename", "text", 'value="{name}" maxlength="100"') +
    row(
      button("presetSave", "Save preset", () => {
        localStorage.setItem("gs-output", JSON.stringify(settings(outputKeys)));
        toast("Preset saved");
      }),
      button("presetLoad", "Load preset", () => {
        const data = localStorage.getItem("gs-output");
        S.check(data, "No saved preset");
        loadSettings(JSON.parse(data), outputKeys);
      }),
      button("copyPNG", "Copy PNG", async () => {
        const f = await pngOf(S.flatten(exportState(activeFile(), current)));
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": new Blob([f], { type: "image/png" }) }),
        ]);
        toast("Native PNG copied");
      }),
    ),
  "outputOptions",
);
