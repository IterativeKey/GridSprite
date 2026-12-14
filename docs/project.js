"use strict";
const recipeKeys = [
  ...recoveryKeys,
  ...outputKeys,
  "dithering",
  "punchBg",
  "maxColors",
  "doRecover",
  "doClean",
  "doMerge",
  "doPalette",
  "doExport",
  "doRepair",
];
function saveRecipe() {
  return { options: settings(recipeKeys), colors: target };
}
function restoreRecipe(recipe) {
  previewToken++;
  preview = null;
  clearTimeout(debounce);
  loadSettings(recipe.options, recipeKeys);
  if (recipe.colors.length) setTarget(recipe.colors);
  else {
    target = [];
    $("targetChips").replaceChildren();
  }
}
function repair(s) {
  const f = S.flatten(s),
    m = f.mapping.map((r) => r.slice());
  for (const [y, x, kind] of S.inspect(f)) {
    if (kind === "gap")
      m[y][x] =
        f.mapping[y][x - 1] >= 0 && f.mapping[y][x - 1] === f.mapping[y][x + 1]
          ? f.mapping[y][x - 1]
          : f.mapping[y - 1][x];
    if (kind === "shade") m[y][x] = f.mapping[y][x - 1];
  }
  return { ...f, mapping: m };
}
async function runRecipe(all) {
  const ids = all ? Object.keys(sessions) : [current],
    pending = [];
  const recipe = saveRecipe(),
    start = current;
  if (on("doPalette")) S.check(target.length, "Load a target palette");
  for (const id of ids) {
    const s = sessions[id];
    noLayers(s);
    const last = histories.get(id)?.[0].at(-1);
    let f = on("doRecover") ? await recoverSource(s) : s;
    if (on("doClean"))
      f = {
        ...f,
        mapping: GridSprite.cleanCells(f.palette, f.mapping, f.transparent, {
          keepBg: !f.transparentOn,
          punchBg: on("punchBg"),
        }).mapping,
      };
    if (on("doRepair")) f = repair(f);
    if (on("doMerge") && f.mapping.some((row) => row.some((v) => v >= 0))) {
      f = S.flatten(f);
      const reduced = GridSprite.reduceColors(f.palette, f.mapping, num("maxColors"));
      const colors = [...new Set([...(f.locks || []), ...reduced.palette])].slice(0, num("maxColors"));
      S.check((f.locks?.length || 0) <= num("maxColors"), "Too many locked colors");
      f = S.remap(f, colors, val("dithering"));
    }
    if (on("doPalette")) f = mapTarget(f);
    pending.push({ id, s, last, f });
  }
  S.check(
    current === start && JSON.stringify(recipe) === JSON.stringify(saveRecipe()),
    "Settings changed. Run again.",
  );
  S.check(
    pending.every(({ id, s, last }) => sessions[id] === s && histories.get(id)?.[0].at(-1) === last),
    "Files changed during processing. Run again.",
  );
  for (const { id, s, f } of pending) if (f !== s) replaceFile(f, id);
  loadSettings(recipe.options, recoveryKeys);
  if (on("doExport")) $(all ? "exportAll" : "exportBtn").click();
  toast("Processed " + pending.length + " files");
}
function validatePixels() {
  const issues = S.inspect(S.flatten(activeFile())),
    counts = {};
  for (const [, , kind] of issues) counts[kind] = (counts[kind] || 0) + 1;
  $("quality").textContent =
    Object.entries(counts)
      .map(([k, n]) => n + " " + k)
      .join(" · ") || "No suspect cells";
  setMode("select");
  selection = new Set(issues.map(([y, x]) => y + "," + x));
  updateShimmer();
}
panel(
  "Check & batch process",
  row(button("checkPixels", "Check pixels", validatePixels)) +
    '<p id="quality"></p>' +
    note(
      "Check highlights possible gaps, isolated pixels, pinholes and unusual shades. Review highlights before editing.",
    ) +
    row(
      input("doRecover", "Recover from source"),
      input("doClean", "Clean", "checkbox", "checked"),
      input("doRepair", "Bridge gaps and smooth single shades"),
      input("doMerge", "Reduce colors"),
      input("doPalette", "Remap to target"),
      input("doExport", "Export"),
    ) +
    note(
      "Runs checked steps in order with current settings. Gap and shade repair can remove intentional details.",
    ) +
    row(
      button("runOne", "Run here", () => runRecipe(false)),
      button("runAll", "Run all", () => runRecipe(true)),
    ) +
    row(
      button("saveRecipe", "Save recipe", () => {
        localStorage.setItem("gs-recipe", JSON.stringify(saveRecipe()));
        toast("Recipe saved");
      }),
      button("loadRecipe", "Load recipe", () => {
        const r = localStorage.getItem("gs-recipe");
        S.check(r, "Save a recipe first");
        restoreRecipe(JSON.parse(r));
      }),
    ),
);
async function projectData() {
  const ids = Object.keys(sessions),
    files = ids.map((id) => captureState(sessions[id]));
  const project = {
    version: 1,
    files,
    frames: frameIds.map((id) => ids.indexOf(id)),
    active: ids.indexOf(current),
    recipe: saveRecipe(),
    timeline: settings(["fps", "align", "gap", "columns", "pivotX", "pivotY", "trimFrames"]),
  };
  for (const f of files)
    if (f.source)
      f.source = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(",")[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(f.source);
      });
  return project;
}
function validateFile(s) {
  const hex = (h) => typeof h === "string" && /^#[a-f0-9]{6}$/i.test(h);
  S.check(
    typeof s.name === "string" &&
      [s.ncols, s.nrows, s.sourceW, s.sourceH].every((n) => Number.isInteger(n) && n > 0 && n <= 32768) &&
      s.ncols * s.nrows <= 4194304 &&
      s.sourceW * s.sourceH <= 32000000,
    "Invalid file dimensions",
  );
  S.check(
    (!s.layers || Array.isArray(s.layers)) &&
      Number.isInteger(s.active ?? 0) &&
      (s.active ?? 0) >= 0 &&
      (s.active ?? 0) <= (s.layers?.length || 0) &&
      (!s.locks || s.locks.every(hex)),
    "Invalid layers",
  );
  for (const l of S.stack(s)) {
    S.check(
      l.ncols === s.ncols &&
        l.nrows === s.nrows &&
        Array.isArray(l.palette) &&
        l.palette.every(hex) &&
        Array.isArray(l.mapping) &&
        l.mapping.length === s.nrows &&
        l.mapping.every(
          (row) =>
            Array.isArray(row) &&
            row.length === s.ncols &&
            row.every((i) => Number.isInteger(i) && i >= -1 && i < l.palette.length),
        ),
      "Invalid pixels",
    );
    S.check(
      l.transparent == null ||
        (Number.isInteger(l.transparent) && l.transparent >= 0 && l.transparent < l.palette.length),
      "Invalid background",
    );
  }
  if (!s.exact && !s.manual) S.check(Array.isArray(s.alignment), "Missing alignment");
}
async function loadProject(file) {
  const p = JSON.parse(await file.text());
  S.check(
    p.version === 1 &&
      p.files.length &&
      [...p.frames, p.active].every((i) => Number.isInteger(i) && p.files[i]),
    "Invalid project",
  );
  S.check(
    p.recipe?.options &&
      Array.isArray(p.recipe.colors) &&
      p.recipe.colors.every((h) => /^#[a-f0-9]{6}$/i.test(h)) &&
      p.recipe.colors.length <= 4096 &&
      p.timeline,
    "Invalid settings",
  );
  for (const f of p.files) {
    validateFile(f);
    if (f.source) f.source = new Blob([Uint8Array.from(atob(f.source), (c) => c.charCodeAt(0))]);
  }
  loadSettings(
    p.timeline,
    Object.keys(p.timeline).filter((k) =>
      ["fps", "align", "gap", "columns", "pivotX", "pivotY", "trimFrames"].includes(k),
    ),
  );
  const ids = p.files.map((f) => addSprite(f, false));
  stopPlayback();
  frameIds = p.frames.map((i) => ids[i]);
  openSession(ids[p.active]);
  restoreRecipe(p.recipe);
}
panel(
  "Project",
  note(
    "Save all files, layers, source images, frame order and settings. Drop a .gridsprite file to add it to this workspace.",
  ) +
    row(
      button("saveProject", "Save project", async () =>
        download("workspace.gridsprite", JSON.stringify(await projectData()), "application/json"),
      ),
    ),
);
for (const [id, action] of Object.entries(actions))
  $(id).onclick = safe(async () => {
    S.check(current, "Open a file first");
    await action();
  });
if ("serviceWorker" in navigator && location.protocol !== "file:")
  navigator.serviceWorker.register("./sw.js").catch(() => toast("Offline caching unavailable"));

$("studio").prepend($("recovery"));
restoreSessions();
