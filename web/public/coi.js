// SPDX-License-Identifier: AGPL-3.0-only
// Adapted from the MIT-licensed Vitaslop COI worker; see /licenses/vitaslop-license.txt.
// No cache, cross-origin interception or dynamic endpoint.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return;
  event.respondWith((async () => {
    const response = await fetch(request);
    if (response.type === 'opaque' || response.type === 'opaqueredirect' || response.redirected) return response;
    const headers = new Headers(response.headers);
    headers.set('Cross-Origin-Opener-Policy','same-origin');
    headers.set('Cross-Origin-Embedder-Policy','require-corp');
    headers.set('Cross-Origin-Resource-Policy','same-origin');
    const noBody = [204,205,304].includes(response.status);
    return new Response(noBody ? null : response.body, {status:response.status,statusText:response.statusText,headers});
  })());
});
