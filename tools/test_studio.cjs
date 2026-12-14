const { chromium } = require("playwright-core");
const path = require("node:path"),
  http = require("node:http"),
  fs = require("node:fs"),
  assert = require("node:assert/strict");
const root = path.resolve(__dirname, "../docs");
const server = http.createServer((req, res) => {
  const name = req.url === "/" ? "index.html" : req.url.slice(1);
  if (!/^[\w.-]+$/.test(name) || !fs.existsSync(path.join(root, name)) || name.startsWith(".")) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.setHeader(
    "Content-Type",
    {
      js: "text/javascript",
      css: "text/css",
      html: "text/html",
      svg: "image/svg+xml",
      webmanifest: "application/manifest+json",
    }[name.split(".").pop()] || "application/octet-stream",
  );
  fs.createReadStream(path.join(root, name)).pipe(res);
});
(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({
    executablePath: process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on("pageerror", (e) => {
      errors.push(e);
      console.error(e);
    });
    page.setDefaultTimeout(8000);
    await page.goto("http://127.0.0.1:" + server.address().port);
    const run = (fn) => page.evaluate(fn);
    await page.setInputFiles("#fileinput", ["sample_1.png", "sample_2.png"]);
    await page.waitForFunction(() => Object.keys(sessions).length === 2);
    if (process.env.GS_OUTPUT)
      await page.screenshot({ path: path.join(process.env.GS_OUTPUT, "editor.png") });
    const click = (id) => page.evaluate((id) => document.getElementById(id).click(), id);
    const download = async (id, save = true) => {
      const pending = page.waitForEvent("download");
      await click(id);
      const item = await pending;
      const name = item.suggestedFilename();
      console.log(name);
      if (process.env.GS_OUTPUT && save) await item.saveAs(path.join(process.env.GS_OUTPUT, name));
      return { name, buffer: fs.readFileSync(await item.path()), mimeType: "application/octet-stream" };
    };
    await run(() => {
      const first = Object.keys(sessions)[0];
      openSession(first);
      $("rotate").click();
      openSession(Object.keys(sessions)[1]);
      openSession(first);
    });
    assert.equal(await run(() => undoStack.length), 1);
    await page.keyboard.press("Control+z");
    assert.equal(await run(() => redoStack.length), 1);
    await page.keyboard.press("Control+Shift+z");
    assert.equal(await run(() => undoStack.length), 1);
    await run(() => {
      $("recovery").open = true;
    });
    await click("findGrids");
    await page.waitForFunction(() => $("choices").childElementCount > 0);
    assert.ok(await run(() => $("choices").textContent.includes("64×64")));
    await run(() => {
      $("corners").value = "0,0 100,0 100,100 0,100";
    });
    await click("previewGrid");
    await page.waitForFunction(() => preview !== null);
    assert.equal(await run(() => preview.ncols), 64);
    await click("applyGrid");
    await click("undo");
    await click("layerAdd");
    assert.equal(await run(() => activeFile().layers.length), 1);
    await click("mergeLayers");
    await click("usePreset");
    await click("palPreview");
    await click("swapPalette");
    await click("outline");
    assert.equal(await run(() => activeFile().ncols), 66);
    await click("undo");
    await click("allFrames");
    const gif = await download("gif"),
      apng = await download("apng");
    for (const id of ["atlas", "tiles", "exportAll"]) await download(id);
    const project = await download("saveProject");
    await run(() => {
      const first = Object.values(sessions)[0];
      first.sourceW = 100000;
    });
    await download("exportAll", false);
    assert.ok(await run(() => $("toasts").textContent.includes("1 of 2 files · 1 failed")));
    await click("clearFiles");
    for (const movie of [gif, apng]) {
      await page.setInputFiles("#fileinput", movie);
      await page.waitForFunction(() => frameIds.length === 2);
      assert.equal(await run(() => activeFile().ncols), 64);
      await click("clearFiles");
    }
    await page.setInputFiles("#fileinput", project);
    await page.waitForFunction(() => frameIds.length === 2);
    await click("split");
    assert.equal(await run(() => frameIds.length), 16);
    await click("checkPixels");
    await click("runOne");
    await run(() => navigator.serviceWorker.ready.then(() => true));
    await page.context().setOffline(true);
    await page.reload();
    await page.waitForFunction(() => !!current);
    assert.equal(await run(() => Object.keys(sessions).length), 18);
    assert.equal(await run(() => frameIds.length), 16);
    await run(() => {
      setMode("brush");
      brushColor = ensureColor("#bb3399");
      $("shape").value = "Rectangle";
      $("mirrorX").checked = true;
    });
    const box = await page.locator("#c").boundingBox();
    await page.mouse.move(box.x + box.width / 32, box.y + box.height / 32);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.up();
    assert.equal(await run(() => activeFile().palette[activeFile().mapping[0][15]]), "#bb3399");
    await run(() => {
      setMode("select");
      selection = new Set(["0,0"]);
      $("dx").value = 1;
      $("moveCells").click();
    });
    assert.equal(await run(() => activeFile().mapping[0][0]), -1);
    await run(() => {
      $("indexed").checked = true;
      $("scaleOut").value = 2;
    });
    await click("exportBtn");
    await page.waitForSelector("#exports a");
    const indexed = await run(async () => {
      const a = document.querySelectorAll("#exports a")[2];
      const data = await (await fetch(a.href)).arrayBuffer();
      return [new DataView(data).getUint32(16), new Uint8Array(data)[25]];
    });
    assert.deepEqual(indexed, [32, 3]);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await run(() => document.documentElement.scrollWidth <= innerWidth), true);
    const fallback = await run(async () =>
      initialAnalysis({ width: 16, height: 16, data: new Uint8ClampedArray(1024) }, {}),
    );
    assert.equal(fallback.fallback, true);
    await run(() => {
      const s = activeFile();
      toggleLock(s.palette[0]);
      $("maxColors").value = "4";
      $("reduceBtn").click();
    });
    assert.ok(await run(() => activeFile().palette.includes(activeFile().locks[0])));
    await run(() => {
      $("targetPreset").value = "Handheld";
      $("usePreset").click();
      $("share").click();
    });
    assert.ok(
      await run(() => frameIds.every((id) => sessions[id].palette.join() === activeFile().palette.join())),
    );
    await run(() => {
      $("doPalette").checked = true;
      $("saveRecipe").click();
      $("doPalette").checked = false;
      $("loadRecipe").click();
    });
    assert.equal(await run(() => on("doPalette")), true);
    const local = await browser.newPage();
    local.on("pageerror", (err) => errors.push(err));
    await local.goto(require("node:url").pathToFileURL(path.join(root, "index.html")).href);
    await local.setInputFiles("#fileinput", "sample_1.png");
    await local.waitForFunction(() => !!current);
    assert.equal(await local.evaluate(() => activeFile().ncols), 64);
    await local.close();
    assert.deepEqual(errors, []);
    console.log("Browser checks passed");
  } finally {
    await browser.close();
  }
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => server.close());
