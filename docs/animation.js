"use strict";
const AnimationIO = (() => {
  const join = (parts) => {
    const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let i = 0;
    for (const part of parts) {
      bytes.set(part, i);
      i += part.length;
    }
    return bytes;
  };
  const be = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  function chunk(tag, data) {
    const body = join([new TextEncoder().encode(tag), data]);
    return join([be(data.length), body, be(zipCRC32(body))]);
  }
  function* chunks(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    for (let i = 8; i + 12 <= bytes.length;) {
      const n = view.getUint32(i);
      Studio.check(n <= bytes.length - i - 12, "Truncated PNG");
      yield [String.fromCharCode(...bytes.slice(i + 4, i + 8)), bytes.subarray(i + 8, i + 8 + n)];
      i += 12 + n;
    }
  }
  async function apng(frames, w, h, fps) {
    const parts = [];
    let seq = 0;
    for (const frame of frames) {
      const png = await encodePNG(frame, w, h);
      if (!parts.length) parts.push(png.slice(0, 33), chunk("acTL", [...be(frames.length), 0, 0, 0, 0]));
      parts.push(chunk("fcTL", [...be(seq++), ...be(w), ...be(h), ...be(0), ...be(0), 0, 1, 0, fps, 0, 0]));
      for (const [tag, data] of chunks(png))
        if (tag === "IDAT")
          parts.push(seq === 1 ? chunk(tag, data) : chunk("fdAT", join([be(seq++), data])));
    }
    return join([...parts, chunk("IEND", [])]);
  }
  // Decode APNG subframes using the browser's PNG decoder, honoring blend and disposal.
  async function readAPNG(bytes) {
    const common = [],
      frames = [];
    let header, f;
    for (const [tag, data] of chunks(bytes)) {
      if (tag === "IHDR") header = data;
      if (tag === "PLTE" || tag === "tRNS") common.push(chunk(tag, data));
      if (tag === "fcTL") {
        const v = new DataView(data.buffer, data.byteOffset, data.length);
        f = {
          w: v.getUint32(4),
          h: v.getUint32(8),
          x: v.getUint32(12),
          y: v.getUint32(16),
          dispose: data[24],
          blend: data[25],
          parts: [],
        };
        frames.push(f);
      }
      if (f && (tag === "IDAT" || tag === "fdAT"))
        f.parts.push(chunk("IDAT", tag === "fdAT" ? data.subarray(4) : data));
    }
    if (frames.length < 2) return [];
    const size = new DataView(header.buffer, header.byteOffset, header.length);
    const w = size.getUint32(0),
      h = size.getUint32(4);
    Studio.check(w * h * frames.length <= 32000000, "Animation too large");
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext("2d", { willReadFrequently: true }),
      result = [];
    for (const frame of frames) {
      const { x, y, w: fw, h: fh, dispose, blend, parts } = frame;
      Studio.check(fw && fh && x + fw <= w && y + fh <= h, "Invalid APNG frame");
      const prev = dispose === 2 ? context.getImageData(x, y, fw, fh) : null;
      const png = join([
        bytes.slice(0, 8),
        chunk("IHDR", join([be(fw), be(fh), header.slice(8)])),
        ...common,
        ...parts,
        chunk("IEND", []),
      ]);
      const bmp = await createImageBitmap(new Blob([png], { type: "image/png" }));
      if (!blend) context.clearRect(x, y, fw, fh);
      context.drawImage(bmp, x, y);
      bmp.close();
      result.push(context.getImageData(0, 0, w, h));
      if (dispose === 1) context.clearRect(x, y, fw, fh);
      if (prev) context.putImageData(prev, x, y);
    }
    return result;
  }
  function gif(frames, w, h, fps) {
    const le = (n) => [n & 255, n >> 8],
      txt = (s) => new TextEncoder().encode(s);
    const parts = [
      txt("GIF89a"),
      [...le(w), ...le(h), 247, 0, 0],
      new Uint8Array(768),
      [33, 255, 11],
      txt("NETSCAPE2.0"),
      [3, 1, 0, 0, 0],
    ];
    for (const frame of frames) {
      const colors = new Uint8Array(768),
        ids = new Map(),
        pixels = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) {
        const j = i * 4;
        if (!frame[j + 3]) continue;
        const key = (frame[j] << 16) | (frame[j + 1] << 8) | frame[j + 2];
        if (!ids.has(key)) {
          Studio.check(ids.size < 255, "Reduce to 255 visible colors per GIF frame or use APNG");
          ids.set(key, ids.size + 1);
          colors.set(frame.subarray(j, j + 3), ids.size * 3);
        }
        pixels[i] = ids.get(key);
      }
      parts.push(
        [
          33,
          249,
          4,
          9,
          ...le(Math.max(1, Math.round(100 / fps))),
          0,
          0,
          44,
          0,
          0,
          0,
          0,
          ...le(w),
          ...le(h),
          135,
        ],
        colors,
        [8],
      );
      // Reset before the dictionary grows to 10-bit codes.
      const bytes = new Uint8Array(
        Math.ceil(((pixels.length + Math.ceil(pixels.length / 250) + 1) * 9) / 8),
      );
      let bit = 0;
      function write(code) {
        const i = bit >> 3;
        bytes[i] |= code << (bit % 8);
        bytes[i + 1] |= code >> (8 - (bit % 8));
        bit += 9;
      }
      pixels.forEach((v, i) => {
        if (i % 250 === 0) write(256);
        write(v);
      });
      write(257);
      for (let k = 0; k < bytes.length; k += 255) {
        const block = bytes.subarray(k, k + 255);
        parts.push([block.length], block);
      }
      parts.push([0]);
    }
    return join([...parts, [59]]);
  }
  return { gif, apng, readAPNG };
})();
