// Keep only this message in the worker itself. Never replay a queue or a decision.
const offline = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TinSnips</title>
<style>body{background:#101216;color:#f4f5f8;font:18px/1.5 system-ui;margin:10vh auto;padding:1rem;max-width:30rem}</style>
<main>No connection. TinSnips shows cards only when it is connected.</main></html>`

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', event => {
  const request = event.request
  if (request.mode !== 'navigate' || request.method !== 'GET') return
  if (!/^\/tinsnips(?:\/|\.html)?$/.test(new URL(request.url).pathname)) return
  event.respondWith(fetch(request, { cache: 'no-store' }).catch(() =>
    new Response(offline, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })))
})
