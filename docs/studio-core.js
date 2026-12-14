"use strict";
const Studio = (() => {
  const gs = typeof require === "function" ? require("./pipeline.js") : GridSprite;
  function check(ok, message) {
    if (!ok) throw Error(message);
  }
  function matrix(w, h, fn = () => -1) {
    check(
      Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w * h <= 4194304,
      "Choose dimensions between 1 and 4 million cells total",
    );
    return Array.from({ length: h }, (_, y) => Array.from({ length: w }, (_, x) => fn(x, y)));
  }
  function raster(s, mapping, palette = s.palette) {
    return {
      ...s,
      mapping,
      palette,
      ncols: mapping[0].length,
      nrows: mapping.length,
      transparent: null,
      transparentOn: false,
      layers: [],
      active: 0,
    };
  }
  function visible(s) {
    if (!s.transparentOn || s.transparent == null) return s.mapping;
    const mask = gs.backgroundMask(s.mapping.flat(), s.nrows, s.ncols, s.transparent);
    return s.mapping.map((row, y) => row.map((v, x) => (mask[y * s.ncols + x] ? -1 : v)));
  }
  function layer(s) {
    const { mapping, palette, transparent, transparentOn, nrows, ncols } = s;
    return { mapping, palette, transparent, transparentOn, nrows, ncols };
  }
  function stack(s) {
    const layers = [...(s.layers || [])];
    layers.splice(s.active || 0, 0, layer(s));
    return layers;
  }
  function flatten(s) {
    if (!s.layers?.length) return raster(s, visible(s));
    const palette = [],
      index = new Map(),
      m = matrix(s.ncols, s.nrows);
    for (const l of stack(s)) {
      const lut = l.palette.map((h) => {
        if (!index.has(h)) index.set(h, palette.push(h) - 1);
        return index.get(h);
      });
      visible(l).forEach((row, y) =>
        row.forEach((v, x) => {
          if (v >= 0) m[y][x] = lut[v];
        }),
      );
    }
    return raster(s, m, palette);
  }
  function bounds(m, include = (v) => v >= 0) {
    let x = m[0].length,
      y = m.length,
      r = -1,
      b = -1;
    m.forEach((row, j) =>
      row.forEach((v, i) => {
        if (include(v, i, j)) {
          x = Math.min(x, i);
          y = Math.min(y, j);
          r = Math.max(r, i);
          b = Math.max(b, j);
        }
      }),
    );
    check(r >= 0, "No visible cells");
    return { x, y, w: r - x + 1, h: b - y + 1 };
  }
  function crop(s, { x, y, w, h }, p = 0) {
    return raster(
      s,
      matrix(w + 2 * p, h + 2 * p, (i, j) =>
        i < p || j < p || i >= w + p || j >= h + p ? -1 : (s.mapping[j + y - p]?.[i + x - p] ?? -1),
      ),
    );
  }
  function border(s, color, size, inner, diagonal, shadow = false) {
    const pal = [...s.palette];
    if (!pal.includes(color)) pal.push(color);
    const id = pal.indexOf(color);
    let m = s.mapping;
    for (let i = 0; i < size; i++) {
      const next = m.map((row, y) =>
        row.map((v, x) => {
          if (shadow) return v < 0 && m[y - size]?.[x - size] >= 0 ? id : v;
          if (v >= 0 !== inner || v === -2) return v;
          for (let j = -1; j <= 1; j++)
            for (let k = -1; k <= 1; k++) {
              if (j && k && !diagonal) continue;
              const n = m[y + j]?.[x + k] ?? -1;
              if (n >= 0 !== inner) return inner ? -2 : id;
            }
          return v;
        }),
      );
      m = next;
      if (shadow) break;
    }
    return raster(
      s,
      m.map((r) => r.map((v) => (v === -2 ? id : v))),
      pal,
    );
  }
  const rgb = (h) => Array.from(gs.unhex(h)),
    lab = (h) => gs.oklab(rgb(h));
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  function remap(s, colors, method = "Nearest") {
    const palette = [...new Set(colors)];
    check(palette.length && palette.length <= 4096, "Choose a palette of 1–4096 colors");
    const targets = palette.map(lab),
      source = s.palette.map(rgb);
    function nearest(l) {
      let best = Infinity,
        id = 0;
      targets.forEach((t, i) => {
        const d = (l[0] - t[0]) ** 2 + (l[1] - t[1]) ** 2 + (l[2] - t[2]) ** 2;
        if (d < best) {
          best = d;
          id = i;
        }
      });
      return id;
    }
    const lut = s.palette.map((h) => nearest(lab(h)));
    let errors = Array.from({ length: s.ncols + 2 }, () => [0, 0, 0]);
    const m = visible(s).map((row, y) => {
      const next = errors.map(() => [0, 0, 0]);
      const out = row.map((v, x) => {
        if (v < 0) return -1;
        if (method === "Nearest" || palette[lut[v]] === s.palette[v]) return lut[v];
        const ordered = method === "Ordered";
        const input = source[v].map((n, k) =>
          clamp(n + (ordered ? [-18, 6, 18, -6][2 * (y % 2) + (x % 2)] : errors[x + 1][k])),
        );
        const id = nearest(gs.oklab(input));
        if (!ordered)
          rgb(palette[id]).forEach((n, k) => {
            const e = (input[k] - n) / 16;
            errors[x + 2][k] += 7 * e;
            next[x][k] += 3 * e;
            next[x + 1][k] += 5 * e;
            next[x + 2][k] += e;
          });
        return id;
      });
      errors = next;
      return out;
    });
    return { ...s, mapping: m, palette, transparent: null, transparentOn: false };
  }
  function paletteText(colors, type) {
    const lines = colors.map((h) => rgb(h).join(" ")).join("\n");
    if (type === "gpl") return "GIMP Palette\nName: GridSprite\n#\n" + lines + "\n";
    if (type === "pal")
      return "JASC-PAL\r\n0100\r\n" + colors.length + "\r\n" + lines.replaceAll("\n", "\r\n") + "\r\n";
    if (type === "css")
      return ":root {\n" + colors.map((h, i) => "  --color-" + i + ": " + h + ";").join("\n") + "\n}";
    if (type === "json") return JSON.stringify(colors);
    return colors.join("\n");
  }
  function parseColors(text) {
    const colors = [];
    for (const line of text.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)(?:\s|$)/);
      if (m && m.slice(1).every((v) => +v <= 255)) colors.push(gs.hexc(m.slice(1).map(Number)));
      else for (const h of line.match(/\b[0-9a-f]{6}\b/gi) || []) colors.push("#" + h.toLowerCase());
    }
    check(colors.length, "No palette entries found");
    return [...new Set(colors)];
  }
  function boxes(s, w, h) {
    const m = s.mapping,
      boxes = [];
    if (w && h) {
      check(Math.floor(s.ncols / w) * Math.floor(s.nrows / h) <= 1024, "Too many tiles");
      for (let y = 0; y + h <= s.nrows; y += h)
        for (let x = 0; x + w <= s.ncols; x += w) boxes.push({ x, y, w, h });
    } else {
      const seen = new Set();
      m.forEach((row, y) =>
        row.forEach((v, x) => {
          if (v < 0 || seen.has(y * s.ncols + x)) return;
          const todo = [[x, y]];
          let left = x,
            top = y,
            right = x,
            bottom = y;
          while (todo.length) {
            const [a, b] = todo.pop(),
              id = b * s.ncols + a;
            if (!(m[b]?.[a] >= 0) || seen.has(id)) continue;
            seen.add(id);
            left = Math.min(left, a);
            right = Math.max(right, a);
            bottom = Math.max(bottom, b);
            for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) todo.push([a + i, b + j]);
          }
          boxes.push({ x: left, y: top, w: right - left + 1, h: bottom - top + 1 });
          check(boxes.length <= 1024, "Too many components. Try a fixed grid");
        }),
      );
    }
    check(boxes.length, "No frames found");
    return boxes;
  }
  function tiles(s, w, h) {
    const unique = [],
      ids = new Map(),
      map = [];
    for (const box of boxes(s, w, h)) {
      const tile = crop(s, box),
        key = tile.mapping
          .flat()
          .map((i) => s.palette[i] || "-")
          .join("");
      if (!ids.has(key)) ids.set(key, unique.push(tile) - 1);
      (map[box.y / h] ??= []).push(ids.get(key));
    }
    return { unique, map };
  }
  function atlas(frames, cols, pad, align, pivot) {
    check(frames.length, "Add frames first");
    cols = Math.min(cols, frames.length);
    const w = Math.max(...frames.map((f) => f.ncols)) + 2 * pad,
      h = Math.max(...frames.map((f) => f.nrows)) + 2 * pad;
    const m = matrix(cols * w, Math.ceil(frames.length / cols) * h),
      palette = [],
      lookup = new Map();
    const records = frames.map((f, i) => {
      const x = (i % cols) * w,
        y = Math.floor(i / cols) * h;
      const dx = align === "Origin" ? pad : Math.floor((w - f.ncols) / 2);
      const dy =
        align === "Base" ? h - pad - f.nrows : align === "Origin" ? pad : Math.floor((h - f.nrows) / 2);
      f.mapping.forEach((row, j) =>
        row.forEach((v, k) => {
          if (v < 0) return;
          const c = f.palette[v];
          if (!lookup.has(c)) lookup.set(c, palette.push(c) - 1);
          m[y + dy + j][x + dx + k] = lookup.get(c);
        }),
      );
      return { name: f.name, x, y, w, h, pivot, content: { x: dx, y: dy, w: f.ncols, h: f.nrows } };
    });
    return { sheet: raster(frames[0], m, palette), records };
  }
  function inspect(s) {
    const m = s.mapping,
      issues = [];
    m.forEach((row, y) =>
      row.forEach((v, x) => {
        const neighbors = [row[x - 1], row[x + 1], m[y - 1]?.[x], m[y + 1]?.[x]];
        const count = neighbors.filter((n) => n >= 0).length;
        if (v >= 0 && count === 0) issues.push([y, x, "isolated"]);
        if (v < 0 && count === 4) issues.push([y, x, "pinhole"]);
        if (
          v < 0 &&
          count === 2 &&
          ((neighbors[0] >= 0 && neighbors[0] === neighbors[1]) ||
            (neighbors[2] >= 0 && neighbors[2] === neighbors[3]))
        )
          issues.push([y, x, "gap"]);
        if (v >= 0 && count === 4 && !neighbors.includes(v) && neighbors.every((n) => n === neighbors[0]))
          issues.push([y, x, "shade"]);
      }),
    );
    return issues;
  }
  return {
    check,
    matrix,
    raster,
    visible,
    flatten,
    layer,
    stack,
    bounds,
    crop,
    border,
    rgb,
    lab,
    clamp,
    remap,
    paletteText,
    parseColors,
    boxes,
    tiles,
    atlas,
    inspect,
  };
})();
if (typeof module === "object") module.exports = Studio;
