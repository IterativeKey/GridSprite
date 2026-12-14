"use strict";
let frameIds = [],
  timer = null,
  frameIndex = 0;
function restoreFrames() {
  try {
    const saved = JSON.parse(localStorage.getItem("gs-frames"));
    if (Array.isArray(saved)) frameIds = saved.filter((id) => sessions[id]);
  } catch {}
}
function refreshFrames() {
  frameIds = frameIds.filter((id) => sessions[id]);
  try {
    localStorage.setItem("gs-frames", JSON.stringify(frameIds));
  } catch {}
  $("playhead").width = 1;
  $("report").textContent = "";
  $("frameList").replaceChildren(
    ...frameIds.map((id, i) => new Option(i + 1 + " · " + sessions[id].name, id)),
  );
  $("frameList").value = current || "";
  $("frameCount").textContent = frameIds.length + " frames";
  $("playhead").hidden = !frameIds.length;
  if (!timer && frameIds.length) showFrame(Math.max(0, frameIds.indexOf(current)));
}
function frameOffset(w, h, s, pad) {
  const x = val("align") === "Origin" ? pad : Math.floor((w - s.ncols) / 2);
  const y =
    val("align") === "Base"
      ? h - pad - s.nrows
      : val("align") === "Origin"
        ? pad
        : Math.floor((h - s.nrows) / 2);
  return [x, y];
}
function trimmed(s) {
  return on("trimFrames") && s.mapping.some((r) => r.some((v) => v >= 0))
    ? S.crop(s, S.bounds(s.mapping))
    : s;
}
function showFrame(i) {
  if (!frameIds.length) return;
  frameIndex = i % frameIds.length;
  const s = trimmed(S.flatten(sessions[frameIds[frameIndex]]));
  const pad = $("gap").checkValidity() ? Number(val("gap")) : 0;
  const sizes = frameIds.map((id) => sessions[id]);
  const canvas = $("playhead");
  canvas.width = Math.max(...sizes.map((f) => f.ncols)) + 2 * pad;
  canvas.height = Math.max(...sizes.map((f) => f.nrows)) + 2 * pad;
  const [x, y] = frameOffset(canvas.width, canvas.height, s, pad);
  canvas.getContext("2d").drawImage(draw(s), x, y);
  $("frameCount").textContent = frameIndex + 1 + " / " + frameIds.length + " · " + sessionDims(s);
}
function stopPlayback() {
  clearInterval(timer);
  timer = null;
  $("play").textContent = "Play";
}
function moveFrame(step) {
  const i = frameIds.indexOf(current);
  S.check(i >= 0, "Select a frame");
  const j = i + step;
  if (j < 0 || j >= frameIds.length) return;
  [frameIds[i], frameIds[j]] = [frameIds[j], frameIds[i]];
  refreshFrames();
}
function splitSheet(auto) {
  const s = S.flatten(activeFile()),
    boxes = S.boxes(s, auto ? 0 : num("frameW"), auto ? 0 : num("frameH"));
  stopPlayback();
  frameIds = boxes.map((box, i) =>
    addSprite(newSprite(S.crop(s, box), "frame-" + (i + 1) + ".png"), false),
  );
  openSession(frameIds[0]);
}
function packFrames(frames, cols) {
  frames = frames.map(trimmed);
  return S.atlas(frames, cols, num("gap"), val("align"), { x: num("pivotX"), y: num("pivotY") });
}
async function exportSheet(tileMode) {
  let packed,
    extra = [];
  if (tileMode) {
    const data = S.tiles(S.flatten(activeFile()), num("frameW"), num("frameH"));
    packed = S.atlas(data.unique, num("columns"), 0, "Origin", { x: 0, y: 0 });
    extra = [
      { name: "tilemap.json", text: JSON.stringify(data.map) },
      { name: "tilemap.csv", text: data.map.map((r) => r.join(",")).join("\n") },
    ];
  } else
    packed = packFrames(
      frameIds.map((id) => S.flatten(sessions[id])),
      num("columns"),
    );
  const { sheet, records } = packed;
  const meta = {
    image: "sheet.png",
    width: sheet.ncols,
    height: sheet.nrows,
    fps: num("fps"),
    frames: records,
  };
  const godot = records.map(({ x, y, w, h }, i) => ({ frame: i, region: [x, y, w, h] }));
  const unity = records.map(({ x, y, w, h, pivot, name }) => ({
    name,
    rect: { x, y: sheet.nrows - y - h, width: w, height: h },
    pivot: { x: pivot.x, y: 1 - pivot.y },
  }));
  download(
    tileMode ? "tiles.zip" : "atlas.zip",
    makeZip([
      { name: "sheet.png", bytes: await pngOf(sheet) },
      ...Object.entries({ atlas: meta, godot, unity }).map(([name, data]) => ({
        name: name + ".json",
        text: JSON.stringify(data, null, 2),
      })),
      ...extra,
    ]),
    "application/zip",
  );
}
async function exportMovie(type) {
  const { sheet, records } = packFrames(
      frameIds.map((id) => S.flatten(sessions[id])),
      1,
    ),
    { w, h } = records[0];
  const buffers = records.map((r) => rgba(S.crop(sheet, r)));
  download("animation." + type, await AnimationIO[type](buffers, w, h, num("fps")), "image/" + type);
}
function consistency() {
  const list = frameIds.map((id) => S.flatten(sessions[id]));
  S.check(list.length, "Add frames first");
  const describe = (f) => {
    const mask = f.mapping.some((r) => r.some((v) => v >= 0)) ? S.bounds(f.mapping) : null;
    const edges = new Map(),
      colors = new Set();
    f.mapping.forEach((row, y) =>
      row.forEach((v, x) => {
        if (v < 0) return;
        const h = f.palette[v];
        colors.add(h);
        if ([row[x - 1], row[x + 1], f.mapping[y - 1]?.[x], f.mapping[y + 1]?.[x]].some((i) => !(i >= 0)))
          edges.set(h, (edges.get(h) || 0) + 1);
      }),
    );
    return {
      size: sessionDims(f),
      palette: [...colors].sort().join(),
      baseline: mask ? mask.y + mask.h : 0,
      outline: [...edges].sort((a, b) => b[1] - a[1])[0]?.[0],
    };
  };
  const base = describe(list[0]);
  $("report").textContent =
    list
      .slice(1)
      .map((f, i) => {
        const info = describe(f),
          diff = Object.keys(base).filter((k) => base[k] !== info[k]);
        return diff.length ? "Frame " + (i + 2) + " · " + diff.join(", ") : "";
      })
      .filter(Boolean)
      .join(" / ") || "Frames agree with frame 1.";
}
panel(
  "Sheets & animation",
  row(number("frameW", "W", 16), number("frameH", "H", 16)) +
    row(
      button("split", "Split grid", () => splitSheet(false)),
      button("detect", "Find sprites", () => splitSheet(true)),
    ) +
    note(
      "Split uses complete tiles. Find sprites follows connected opaque cells. Both create editable files.",
    ) +
    '<canvas hidden id="playhead" width="1" height="1" style="height:155px"></canvas><p id="frameCount">0 frames</p><select id="frameList" aria-label="Edit frame"></select>' +
    row(
      button("addFrame", "Add file", () => {
        if (!frameIds.includes(current)) frameIds.push(current);
        refreshFrames();
      }),
      button("allFrames", "Use all", () => {
        frameIds = Object.keys(sessions);
        refreshFrames();
      }),
      button("removeFrame", "Remove", () => {
        stopPlayback();
        frameIds = frameIds.filter((id) => id !== current);
        refreshFrames();
      }),
    ) +
    row(
      button("earlier", "Earlier", () => moveFrame(-1)),
      button("later", "Later", () => moveFrame(1)),
      button("play", "Play", () => {
        if (timer) return stopPlayback();
        S.check(frameIds.length, "Add frames first");
        timer = setInterval(() => showFrame(frameIndex + 1), 1000 / num("fps"));
        $("play").textContent = "Pause";
      }),
    ) +
    row(number("fps", "FPS", 8, 1, 60), input("onion", "Onion skin")) +
    row(
      button("consistency", "Check frames", consistency),
      button("share", "Share palette", () => {
        S.check(frameIds.length, "Add frames first");
        const palette = target.length ? target : activeFile().palette;
        remapFiles(frameIds, palette);
      }),
    ) +
    '<p id="report"></p>' +
    row(number("columns", "Columns", 4, 1, 1024), number("gap", "Pad", 0, 0, 64)) +
    row(number("pivotX", "Pivot X", 0.5, 0, 1, 0.01), number("pivotY", "Y", 0.5, 0, 1, 0.01)) +
    row(select("align", "Align", ["Origin", "Center", "Base"]), input("trimFrames", "Trim frames")) +
    row(
      button("atlas", "Atlas ZIP", () => exportSheet(false)),
      button("tiles", "Tiles ZIP", () => exportSheet(true)),
      button("gif", "GIF", () => exportMovie("gif")),
      button("apng", "APNG", () => exportMovie("apng")),
    ) +
    note(
      "Tiles deduplicates the active grid and writes a map. Atlas includes Godot and Unity coordinates. Share uses the target palette or the current file.",
    ),
);
$("frameList").onchange = () => openSession(val("frameList"));
for (const id of ["onion", "align", "gap", "trimFrames"])
  $(id).onchange = () => {
    if (current) {
      refreshFrames();
      renderCanvas();
    }
  };
$("fps").onchange = () => {
  if (timer) {
    stopPlayback();
    $("play").click();
  }
};
async function readGIF(f) {
  S.check(
    typeof ImageDecoder !== "undefined",
    "Animated GIF import needs ImageDecoder. Use Chrome on localhost or HTTPS.",
  );
  const decoder = new ImageDecoder({
    type: "image/gif",
    data: await f.arrayBuffer(),
    preferAnimation: true,
  });
  try {
    await decoder.tracks.ready;
    const n = decoder.tracks.selectedTrack.frameCount,
      frames = [];
    if (n === 1) return [];
    const cn = document.createElement("canvas"),
      ct = cn.getContext("2d", { willReadFrequently: true });
    for (let i = 0; i < n; i++) {
      const { image } = await decoder.decode({ frameIndex: i });
      try {
        const w = image.displayWidth,
          h = image.displayHeight;
        S.check(w * h * n <= 32000000, "Animation too large");
        cn.width = w;
        cn.height = h;
        ct.drawImage(image, 0, 0);
        frames.push(ct.getImageData(0, 0, w, h));
      } finally {
        image.close();
      }
    }
    return frames;
  } finally {
    decoder.close();
  }
}
async function importSpecial(file) {
  if (/\.gridsprite$/i.test(file.name)) {
    await loadProject(file);
    return true;
  }
  let images = [];
  if (/\.gif$/i.test(file.name) && typeof ImageDecoder !== "undefined") images = await readGIF(file);
  else if (/\.gif$/i.test(file.name))
    toast("This browser can open only the first GIF frame. Use Chrome over HTTPS for animation.");
  else if (/\.(a?png)$/i.test(file.name))
    images = await AnimationIO.readAPNG(new Uint8Array(await file.arrayBuffer()));
  if (!images.length) return false;
  S.check(images.length <= 1024, "Too many frames");
  const frames = [];
  // A blank or unusually simple frame must not set the scale for the rest.
  const native = images[0].width * images[0].height <= 262144;
  for (const [i, img] of images.entries()) {
    const opts = { name: file.name + "-" + (i + 1) + ".png" };
    if (native) {
      const { width: ncols, height: nrows } = img;
      const palette = [],
        indices = new Map();
      const mapping = S.matrix(ncols, nrows, (x, y) => {
        const p = 4 * (y * ncols + x);
        if (img.data[p + 3] < 128) return -1;
        const h = GridSprite.hexc(img.data.subarray(p, p + 3));
        if (!indices.has(h)) indices.set(h, palette.push(h) - 1);
        return indices.get(h);
      });
      S.check(palette.length <= 4096, "Too many colors in frame");
      const d = newSprite(S.raster({}, mapping, palette), opts.name);
      d.source = new Blob([await encodePNG(img.data, img.width, img.height)], { type: "image/png" });
      frames.push(d);
      continue;
    }
    if (i && !frames[0].exact) {
      const { ncols, nrows, x0, y0, cellW: sx, cellH: sy } = frames[0];
      opts.grid = { ncols, nrows, x0, y0, sx, sy };
    }
    const d = await initialAnalysis(img, opts);
    if (i && (d.ncols !== frames[0].ncols || d.nrows !== frames[0].nrows)) {
      const { ncols, nrows } = frames[0];
      Object.assign(
        d,
        await analyzeAsync(img, {
          ...opts,
          grid: { x0: 0, y0: 0, ncols, nrows, sx: img.width / ncols, sy: img.height / nrows },
          colorTol: 0,
          rare: 0,
        }),
      );
    }
    d.transparentOn = false;
    d.source = new Blob([await encodePNG(img.data, img.width, img.height)], { type: "image/png" });
    frames.push(d);
  }
  stopPlayback();
  frameIds = frames.map((d) => addSprite(d, false));
  openSession(frameIds[0]);
  return true;
}
