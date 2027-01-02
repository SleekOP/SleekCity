// Sleek City service worker: makes repeat visits fast and lets the game open offline (single-player).
// Static files: network-first for the page (so updates arrive), cache-first for the big, rarely changing files in vendor/.
// API / WebSocket traffic is never touched.
const V = 'sleek-v120';
const CORE = ['./', 'vendor/three.min.js', 'vendor/city-night-3.webp', 'manifest.json'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(CORE)).catch(() => {}).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/') || u.pathname.startsWith('/ws/')) return;
  if (u.pathname.includes('/vendor/')) { e.respondWith(caches.match(r).then(h => h || fetch(r).then(n => { const c = n.clone(); caches.open(V).then(x => x.put(r, c)); return n; }))); return; }
  let tag = '', late = false;   // the saved copy was shown because the network was slow: tell the page when a newer one has arrived
  const id = h => (h && (h.headers.get('etag') || h.headers.get('last-modified'))) || '';
  const net = fetch(r).then(n => { if (n.ok) { const c = n.clone(), nw = late && r.mode === 'navigate' && tag && id(n) && id(n) !== tag; e.waitUntil(caches.open(V).then(x => x.put(r, c)).then(() => { if (nw) return self.clients.matchAll().then(l => l.forEach(q => q.postMessage({ t: 'new' }))); }).catch(() => {})); } return n; });
  e.respondWith(new Promise(res => {
    let done = false; const fin = v => { if (!done && v) { done = true; res(v); } };
    net.then(fin).catch(() => caches.match(r).then(h => fin(h)).then(() => caches.match('./')).then(h => fin(h)));
    setTimeout(() => caches.match(r).then(h => { if (!done && h) { late = true; tag = id(h); } fin(h); }), 5000);   // slow network: use the saved copy now
  }));
});
