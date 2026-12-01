// SPDX-License-Identifier: AGPL-3.0-only
// Static hosting bootstrap; the normal player UI starts after the isolation decision.
const key = 'pvsspw.public.coi.attempts';
async function isolate() {
  if (crossOriginIsolated) {
    try { sessionStorage.removeItem(key); } catch {}
    return false;
  }
  if (!isSecureContext || !('serviceWorker' in navigator)) return false;
  try {
    const attempts = Number(sessionStorage.getItem(key) || 0);
    if (!Number.isInteger(attempts) || attempts < 0 || attempts >= 3) return false;
    sessionStorage.setItem(key, String(attempts + 1));
  } catch { return false; }
  let timer, changed;
  try {
    const controlled = new Promise(resolve => {
      changed = () => { if (navigator.serviceWorker.controller) resolve(true); };
      navigator.serviceWorker.addEventListener('controllerchange', changed);
      changed();
    });
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), 15000); });
    const registered = navigator.serviceWorker.register('/coi.js', {scope:'/'})
      .then(async () => { await navigator.serviceWorker.ready; changed(); return controlled; })
      .catch(() => false);
    if (await Promise.race([registered, timeout])) {
      location.reload();
      return true;
    }
  } finally {
    clearTimeout(timer);
    if (changed) navigator.serviceWorker.removeEventListener('controllerchange', changed);
  }
  return false;
}
if (!(await isolate())) {
  document.getElementById('engine').src = '/engine.html';
  await import('/ui/shell.js');
}
