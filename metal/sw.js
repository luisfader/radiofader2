/* Fader Metal — service worker приложения.
 * Оболочка страницы (HTML, стили, скрипты, картинки, шрифты) хранится в кэше, чтобы приложение открывалось быстро.
 * Программа (schedule.json, station.json) — всегда сначала из сети, чтобы эфир был свежим.
 * MP3 не кэшируются: эфир идёт из сети, как у настоящего радио.
 */
const CACHE = "fader-metal-v2";
const SHELL = [
  "./", "metal.css?v=slides1", "themes.js?v=temas1", "install.js?v=app1", "slides.js?v=slides1", "motociclista.webp", "portada.webp", "portada2.webp", "portada3.webp",
  "icons/icon-192.png", "../player/style.css", "../player/player.js?v=20261208d", "../player/listeners.js",
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith("fader-metal-") && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // аудио и всё, что запрашивается кусками (Range), — мимо кэша
  // чужие сайты (кроме шрифтов Google) — без участия service worker
  if (url.origin !== location.origin && !/^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) return;
  if (req.headers.has("range") || /\.mp3$/i.test(url.pathname)) return;
  const fresh = req.mode === "navigate" || /\.json$/i.test(url.pathname);
  if (fresh) {
    e.respondWith(fetch(req).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return r;
    }).catch(() => caches.match(req, { ignoreSearch: req.mode === "navigate" })));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => {
    if (r.ok) {
      const copy = r.clone(); caches.open(CACHE).then(c => c.put(req, copy));
    }
    return r;
  })));
});
