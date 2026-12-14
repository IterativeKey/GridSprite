const assert = require("node:assert/strict");
const { test } = require("node:test");
const gs = require("../docs/pipeline.js"),
  S = require("../docs/studio-core.js");
const encodePNG = require("../docs/png.js");
const palette = ["#ffffff", "#000000", "#fc4001"];
const sprite = (rows) => S.raster({}, rows, palette);
test("background and enclosed white detail survive compositing", () => {
  const f = sprite(
    S.matrix(5, 5, (x, y) => (x === 0 || y === 0 || x === 4 || y === 4 || (x === 2 && y === 2) ? 0 : 1)),
  );
  f.transparent = 0;
  f.transparentOn = true;
  const layer = sprite(S.matrix(5, 5, (x, y) => (x === 3 && y === 3 ? 2 : -1)));
  layer.layers = [f];
  layer.active = 1;
  const flat = S.flatten(layer);
  assert.equal(flat.mapping[0][0], -1);
  assert.equal(flat.mapping[2][2], 0);
  assert.equal(flat.mapping[3][3], 2);
  assert.deepEqual(S.bounds(flat.mapping), { x: 1, y: 1, w: 3, h: 3 });
});
test("outline connectivity, inner width and shadow", () => {
  const f = sprite(S.matrix(5, 5, (x, y) => (x === 2 && y === 2 ? 0 : -1)));
  const count = (s) => s.mapping.flat().filter((v) => v === 1).length;
  assert.equal(count(S.border(f, palette[1], 1, false, false)), 4);
  assert.equal(count(S.border(f, palette[1], 1, false, true)), 8);
  assert.equal(count(S.border(f, palette[1], 2, false, true, true)), 1);
  assert.equal(count(S.border(sprite(S.matrix(5, 5, () => 0)), palette[1], 2, true, false)), 24);
});
test("palette round trips and dithering preserve clear and exact cells", () => {
  for (const type of ["json", "hex", "pal", "gpl", "css"])
    assert.deepEqual(S.parseColors(S.paletteText(palette, type)), palette);
  for (const method of ["Nearest", "Ordered", "Error diffusion"]) {
    const f = S.remap(sprite([[0, 1, 2, -1]]), palette.slice(0, 2), method);
    assert.deepEqual(f.mapping[0].slice(0, 2), [0, 1]);
    assert.equal(f.mapping[0][3], -1);
    assert.ok(f.mapping[0][2] < 2);
  }
});
test("tile IDs, alignment and irregular extraction", () => {
  const f = sprite([
    [0, 0, 1, 1, 0, 0],
    [-1, -1, -1, -1, -1, -1],
  ]);
  assert.deepEqual(S.tiles(f, 2, 2).map, [[0, 1, 0]]);
  const b = sprite([
    [0, -1, -1, 2],
    [-1, 0, -1, 2],
  ]);
  assert.deepEqual(S.boxes(b, 0, 0), [
    { x: 0, y: 0, w: 2, h: 2 },
    { x: 3, y: 0, w: 1, h: 2 },
  ]);
  const packed = S.atlas([f, sprite([[2]])], 2, 1, "Base", { x: 0.5, y: 1 });
  assert.equal(packed.sheet.mapping[2][11], 2);
  assert.equal(packed.records[1].x, 8);
});
test("indexed PNG preserves transparent and opaque versions of a color", async () => {
  const data = await encodePNG(Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 255]), 2, 1, true);
  assert.equal(data[25], 3);
  const bytes = Buffer.from(data);
  const offset = bytes.indexOf("tRNS");
  assert.deepEqual([...bytes.subarray(offset + 4, offset + 6)], [0, 255]);
  const many = Uint8Array.from({ length: 257 * 4 }, (_, i) =>
    i % 4 === 0 ? Math.floor(i / 4) : i % 4 === 1 ? Math.floor(i / 1024) : 255,
  );
  await assert.rejects(encodePNG(many, 257, 1, true), /256/);
});
test("bilinear correction recovers alternating colors on a known grid", () => {
  const w = 9,
    h = 7,
    k = 16,
    width = w * k,
    height = h * k;
  const data = new Uint8ClampedArray(width * height * 4);
  const color = (x, y) =>
    (Math.min(w - 1, Math.max(x, 0)) + Math.min(h - 1, Math.max(y, 0))) % 2 ? 220 : 20;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const a = (x + 0.5) / k - 0.5,
        b = (y + 0.5) / k - 0.5,
        i = Math.floor(a),
        j = Math.floor(b),
        u = a - i,
        v = b - j;
      const c =
        (1 - v) * ((1 - u) * color(i, j) + u * color(i + 1, j)) +
        v * ((1 - u) * color(i, j + 1) + u * color(i + 1, j + 1));
      data.set([c, c, c, 255], 4 * (y * width + x));
    }
  const options = { grid: { ncols: w, nrows: h, x0: 0, y0: 0, sx: k, sy: k }, colorTol: 0, rare: 0 };
  function error(blur) {
    const s = gs.analyzeImage(
      { data, width, height },
      { ...options, unmix: blur, inner: blur ? 0.43 : 0.15 },
    );
    return (
      s.mapping.reduce(
        (sum, row, y) =>
          sum + row.reduce((n, id, x) => n + Math.abs(S.rgb(s.palette[id])[0] - color(x, y)), 0),
        0,
      ) /
      (w * h)
    );
  }
  assert.ok(error(true) < 1);
  assert.ok(error(false) > error(true));
});
