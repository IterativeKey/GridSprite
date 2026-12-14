const prefix = "gridsprite-" + self.registration.scope;
const cacheName = prefix + "v1";
const shell = [
  "./",
  "index.html",
  "app.js",
  "pipeline.js",
  "zip.js",
  "png.js",
  "studio-core.js",
  "studio.js",
  "recovery.js",
  "palette.js",
  "frames.js",
  "project.js",
  "animation.js",
  "studio.css",
  "worker.js",
  "manifest.webmanifest",
  "icon.svg",
];
self.addEventListener("install", (e) =>
  e.waitUntil(caches.open(cacheName).then((cache) => cache.addAll(shell))),
);
self.addEventListener("activate", (e) =>
  e.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k.startsWith(prefix) && k !== cacheName).map((k) => caches.delete(k)),
        ),
      ),
  ),
);
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  url.search = "";
  if (
    e.request.method === "GET" &&
    shell.some((path) => new URL(path, self.registration.scope).href === url.href)
  )
    e.respondWith(
      caches
        .open(cacheName)
        .then((cache) => cache.match(url.href))
        .then((hit) => hit || fetch(e.request)),
    );
});
