var C = 'cf321-v0.5.3-up1230-hub1230-td1230-gp1230-tp1230-srch1231';
var FILES = ['./', './index.html', './eco321.js', './manifest.json', './icon-192.png', './icon-512.png', './apple-touch-icon.png', './cover.jpg'];
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(C).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.map(function (k) { if (k !== C && k.indexOf('cf321-') === 0) { return caches['delete'](k); } }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') { return; }
  e.respondWith(caches.match(e.request).then(function (hit) {
    var net = fetch(e.request).then(function (r) {
      if (r && r.status === 200 && r.type === 'basic') { var cp = r.clone(); caches.open(C).then(function (c) { c.put(e.request, cp); }); }
      return r;
    })['catch'](function () { return hit; });
    return hit || net;
  }));
});
