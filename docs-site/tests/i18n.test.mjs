import assert from 'node:assert/strict';
import test from 'node:test';
import {
  STORAGE_KEY_USER_LANG,
  checkAndApplyLanguageRedirect,
  getTargetRedirectUrl,
  setupLanguageSwitcherListener,
  setupLanguageRouteQuery,
  syncLanguageOnRoute,
} from '../.vitepress/theme/i18n.ts';

function browser(t, pathname, { saved, languages = ['zh-CN'], blocked = false } = {}) {
  const url = new URL(pathname, 'https://docs.example');
  const storage = new Map(saved === undefined ? [] : [[STORAGE_KEY_USER_LANG, saved]]);
  const redirects = [], cleanups = [];
  let listener;
  const values = {
    window: { location: {
      origin: url.origin, href: url.href, pathname: url.pathname,
      search: url.search, hash: url.hash, replace: value => redirects.push(value),
    } },
    navigator: { languages, language: languages[0] },
    localStorage: {
      getItem(key) { if (blocked) throw new Error('storage unavailable'); return storage.get(key) ?? null; },
      setItem(key, value) { if (blocked) throw new Error('storage unavailable'); storage.set(key, String(value)); },
    },
    document: {
      addEventListener(type, callback) { assert.equal(type, 'click'); listener = callback; },
      removeEventListener(type, callback) { assert.equal(type, 'click'); if (listener === callback) listener = undefined; },
    },
  };
  const descriptors = new Map(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  t.after(() => {
    for (const cleanup of cleanups) cleanup();
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return {
    storage, redirects, cleanups,
    click(href, { translation = true, hreflang = '' } = {}) {
      const link = {
        closest: () => translation ? {} : null,
        getAttribute: key => ({ href, hreflang }[key] ?? null),
      };
      listener?.({ target: { closest: () => link } });
    },
  };
}

for (const base of ['/', '/pvsspw/']) {
  test(base + ': explicit English document keeps its URL despite Chinese preference', t => {
    const state = browser(t, base + 'en/docs/?q=one#section', { saved: 'zh' });
    assert.equal(checkAndApplyLanguageRedirect(base), false);
    assert.deepEqual(state.redirects, []);
    assert.equal(state.storage.get(STORAGE_KEY_USER_LANG), 'en');
  });

  test(base + ': explicit Chinese document keeps its URL despite English preference', t => {
    const state = browser(t, base + 'docs/?q=one#section', { saved: 'en', languages: ['en-US'] });
    assert.equal(checkAndApplyLanguageRedirect(base), false);
    assert.deepEqual(state.redirects, []);
    assert.equal(state.storage.get(STORAGE_KEY_USER_LANG), 'zh');
  });

  test(base + ': route synchronization recognizes the deployed English path', t => {
    const state = browser(t, base + 'en/docs/', { saved: 'zh' });
    syncLanguageOnRoute(base + 'en/docs/', base);
    assert.equal(state.storage.get(STORAGE_KEY_USER_LANG), 'en');
    assert.equal(checkAndApplyLanguageRedirect(base), false);
    assert.deepEqual(state.redirects, []);
  });

  test(base + ': neutral root preserves saved preference until automatic routing', t => {
    const state = browser(t, base + '?q=one#section', { saved: 'en' });
    syncLanguageOnRoute(base, base);
    assert.equal(state.storage.get(STORAGE_KEY_USER_LANG), 'en');
    assert.equal(checkAndApplyLanguageRedirect(base), true);
    assert.deepEqual(state.redirects, [base + 'en/?q=one#section']);
  });

  test(base + ': first neutral-root visit follows the browser language', t => {
    const state = browser(t, base, { languages: ['en-US'] });
    assert.equal(checkAndApplyLanguageRedirect(base), true);
    assert.deepEqual(state.redirects, [base + 'en/']);
    assert.equal(state.storage.get(STORAGE_KEY_USER_LANG), 'en');
  });
}

test('English home remains explicit even when the browser language is unsupported', t => {
  const state = browser(t, '/pvsspw/en/', { languages: ['fr-FR'] });
  assert.equal(checkAndApplyLanguageRedirect('/pvsspw/'), false);
  assert.deepEqual(state.redirects, []);
  assert.equal(state.storage.get(STORAGE_KEY_USER_LANG), 'en');
});

test('paths outside the configured base cannot redirect or overwrite shared preference', t => {
  const state = browser(t, '/elsewhere/en/docs/', { saved: 'en' });
  syncLanguageOnRoute('/elsewhere/en/docs/', '/pvsspw/');
  assert.equal(checkAndApplyLanguageRedirect('/pvsspw/'), false);
  assert.deepEqual(state.redirects, []);
  assert.equal(state.storage.get(STORAGE_KEY_USER_LANG), 'en');
});

test('language menu records only same-origin links within the configured project', t => {
  const state = browser(t, '/pvsspw/docs/?q=one#section', { saved: 'zh' });
  state.cleanups.push(setupLanguageSwitcherListener('/pvsspw/'));
  state.click('/pvsspw/en/docs/?q=one#section');
  assert.equal(state.storage.get(STORAGE_KEY_USER_LANG), 'en');
  state.click('/other/docs/', { hreflang: 'zh' });
  state.click('https://outside.example/docs/', { hreflang: 'zh' });
  state.click('/pvsspw/docs/', { translation: false });
  assert.equal(state.storage.get(STORAGE_KEY_USER_LANG), 'en');
  state.click('/pvsspw/docs/?q=one#section');
  assert.equal(state.storage.get(STORAGE_KEY_USER_LANG), 'zh');
});

test('explicit language links retain pathname, query and fragment in both directions', t => {
  browser(t, '/pvsspw/docs/?q=one%20two#part%2Fone');
  assert.equal(getTargetRedirectUrl('en', '/pvsspw/docs/', '/pvsspw/'), '/pvsspw/en/docs/?q=one%20two#part%2Fone');
  assert.equal(getTargetRedirectUrl('zh', '/pvsspw/en/docs/', '/pvsspw/'), '/pvsspw/docs/?q=one%20two#part%2Fone');
});

test('unavailable preference storage does not prevent an explicit page from remaining open', t => {
  const state = browser(t, '/pvsspw/en/docs/', { blocked: true });
  assert.doesNotThrow(() => syncLanguageOnRoute('/pvsspw/en/docs/', '/pvsspw/'));
  assert.equal(checkAndApplyLanguageRedirect('/pvsspw/'), false);
  assert.deepEqual(state.redirects, []);
});

function routerHarness(before) {
  const commits = [];
  const router = {
    onBeforeRouteChange: before,
    async go(to) {
      if (await this.onBeforeRouteChange?.(to) !== false) commits.push(to);
    },
  };
  return { router, commits };
}

for (const base of ['/', '/pvsspw/']) {
  for (const fromEnglish of [false, true]) {
    test(base + ': language route query keeps one navigation and the target fragment, English=' + fromEnglish, async t => {
      const current = base + (fromEnglish ? 'en/docs/' : 'docs/') + '?q=one%20two#source';
      browser(t, current);
      const calls = [];
      let binding;
      const { router, commits } = routerHarness(async function(to) { binding = this; calls.push(to); });
      setupLanguageRouteQuery(router, base);
      const to = base + (fromEnglish ? 'docs/' : 'en/docs/') + '#target';
      const expected = 'https://docs.example' + to.replace('#target', '?q=one%20two#target');
      await router.go(to);
      assert.deepEqual(commits, [expected]);
      assert.deepEqual(calls, [expected]);
      assert.equal(binding, router);
    });
  }
}

test('an existing asynchronous route veto still prevents the corrected language navigation', async t => {
  browser(t, '/pvsspw/docs/?q=one#source');
  const calls = [];
  const { router, commits } = routerHarness(async to => { calls.push(to); return false; });
  setupLanguageRouteQuery(router, '/pvsspw/');
  await router.go('/pvsspw/en/docs/#source');
  assert.deepEqual(commits, []);
  assert.deepEqual(calls, ['https://docs.example/pvsspw/en/docs/?q=one#source']);
});

test('explicit target queries, ordinary navigation, anchors and external destinations pass through unchanged', async t => {
  browser(t, '/pvsspw/docs/?q=one#source');
  const calls = [];
  const { router, commits } = routerHarness(to => { calls.push(to); });
  setupLanguageRouteQuery(router, '/pvsspw/');
  const targets = [
    '/pvsspw/en/docs/?own=two#target',
    '/pvsspw/en/',
    '/pvsspw/docs/#other',
    '#other',
    '/other/en/docs/',
    'https://outside.example/pvsspw/en/docs/',
  ];
  for (const to of targets) await router.go(to);
  assert.deepEqual(commits, targets);
  assert.deepEqual(calls, targets);
});

test('a current path outside the configured base cannot rewrite a destination', async t => {
  browser(t, '/other/docs/?q=one#source');
  const { router, commits } = routerHarness();
  setupLanguageRouteQuery(router, '/pvsspw/');
  await router.go('/pvsspw/en/docs/');
  assert.deepEqual(commits, ['/pvsspw/en/docs/']);
});
