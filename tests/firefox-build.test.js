import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';

const ffRoot = new URL('../dist-firefox/', import.meta.url);
const manifestUrl = new URL('manifest.json', ffRoot);

test('Firefox MV2 manifest has valid Gecko, sidebar, permissions, and content scripts', {
  skip: !existsSync(manifestUrl) && 'Build dist-firefox before running Firefox integration tests'
}, () => {
  const manifest = JSON.parse(readFileSync(manifestUrl, 'utf8'));
  assert.equal(manifest.manifest_version, 2);
  assert.equal(manifest.background?.page, 'background-combined.html');
  assert.equal(manifest.browser_action?.default_popup, 'src/popup.html');
  assert.equal(manifest.sidebar_action?.default_panel, 'src/sidepanel.html');
  assert.ok(manifest.browser_specific_settings?.gecko?.id);
  assert.deepEqual(manifest.browser_specific_settings?.gecko?.data_collection_permissions?.required, ['none']);

  assert.ok(manifest.permissions.includes('downloads'));
  assert.ok(manifest.permissions.includes('downloads.open'));
  assert.ok(manifest.permissions.includes('webRequest'));
  assert.ok(manifest.permissions.includes('webRequestBlocking'));

  for (const forbidden of ['chrome://favicon/', 'sidePanel', 'tabCapture', 'offscreen', 'declarativeNetRequest']) {
    assert.equal(manifest.permissions.includes(forbidden), false, `Firefox manifest should not include ${forbidden}`);
  }

  const allContentJs = manifest.content_scripts.flatMap((cs) => cs.js || []);
  assert.ok(allContentJs.includes('injected.js'));
  assert.ok(allContentJs.includes('src/content.js'));
  assert.ok(allContentJs.includes('src/telegram.js'));
  assert.ok(allContentJs.includes('src/userscripts/tel_download.js'));

  assert.equal(existsSync(new URL('src/recorder.js', ffRoot)), false);
  assert.equal(existsSync(new URL('src/offscreen.html', ffRoot)), false);
});

test('Firefox MV2 combined background handles browser Promises, VM isolation, in-process offscreen, and Referer rules', {
  skip: !existsSync(manifestUrl) && 'Build dist-firefox before running Firefox integration tests',
  timeout: 3000
}, async (t) => {
  const messageListeners = [];
  const headersReceivedListeners = [];
  let beforeSendHeadersListener = null;
  const event = { addListener() {} };
  const sent = [];
  const badgeUpdates = [];

  const browser = {
    runtime: {
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
      sendMessage: async (msg) => { sent.push(msg.type); },
      getManifest: () => ({ browser_action: { default_icon: { 16: 'icons/icon16.png' } } }),
      getURL: (p) => `moz-extension://test-uuid/${p}`
    },
    tabs: {
      onRemoved: event,
      onUpdated: event,
      query: async () => [],
      get: async () => ({ title: 'Demo Page', url: 'https://video.example.com/watch/1', favIconUrl: '' }),
      sendMessage: async (_tabId, msg) => { sent.push(msg.type); }
    },
    webRequest: {
      onHeadersReceived: { addListener: (fn) => headersReceivedListeners.push(fn) },
      onBeforeSendHeaders: { addListener: (fn) => { beforeSendHeadersListener = fn; } }
    },
    downloads: {
      onChanged: event,
      download: async () => 42
    },
    storage: {}, // No storage.session in Firefox MV2
    browserAction: {
      setBadgeBackgroundColor: (v) => badgeUpdates.push(['bg', v]),
      setBadgeTextColor: (v) => badgeUpdates.push(['fg', v]),
      setBadgeText: (v) => badgeUpdates.push(['text', v]),
      setIcon: async () => {}
    }
  };

  const context = vm.createContext({
    browser,
    crypto,
    URL,
    setTimeout: () => 1,
    console
  });
  context.globalThis = context;

  for (const script of ['vidext-ff-env.js', 'vidext-bg.js', 'vidext-vm-guard.js']) {
    vm.runInContext(readFileSync(new URL(script, ffRoot), 'utf8'), context);
  }

  // Simulate Violentmonkey's MV2 listener returning a Promise during startup for any message.
  browser.runtime.onMessage.addListener((msg) => Promise.resolve(msg.cmd ? `vm:${msg.cmd}` : 'vm:startup'));

  // Load the real media module with Firefox's background globals and a local playlist.
  const request = { tabId: -1, originUrl: 'moz-extension://test-uuid/background-combined.html' };
  let observedRefererHeaders;
  let marker;
  const globals = {
    browser,
    __VIDEXT_IN_PROCESS_OFFSCREEN__: true,
    __VIDEXT_RESOLVE_OFFSCREEN__: context.__VIDEXT_RESOLVE_OFFSCREEN__,
    __VIDEXT_OFFSCREEN_DISPATCH__: undefined,
    fetch: async (url, { headers }) => {
      marker = { name: 'x-vidext-rule', value: headers['X-VidExt-Rule'] };
      assert.ok(marker.value);
      assert.equal(beforeSendHeadersListener(request), undefined);
      assert.equal(beforeSendHeadersListener({ tabId: -1, requestHeaders: [marker] }), undefined);
      const modified = beforeSendHeadersListener({
        ...request,
        requestHeaders: [marker, { name: 'Accept', value: '*/*' }]
      });
      observedRefererHeaders = modified.requestHeaders;
      const text = '#EXTM3U\n#EXTINF:9,\nsegment.ts\n#EXT-X-ENDLIST';
      return { ok: true, url, text: async () => text };
    }
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
    globalThis[key] = value;
  }
  await import(new URL('src/offscreen.js', ffRoot));

  // Dispatch like Firefox native browser.runtime.onMessage (first listener returning a Promise wins).
  const send = (msg, sender = { tab: { id: 9, url: 'https://video.example.com/watch/1' } }) => {
    for (const listener of messageListeners) {
      const res = listener(msg, sender);
      if (res !== undefined) return res;
    }
    return undefined;
  };

  // Telegram originUrl must be ignored by network sniffer.
  headersReceivedListeners[0]({
    tabId: 9,
    originUrl: 'https://web.telegram.org/a/',
    url: 'https://cdn.example.com/tg.mp4',
    statusCode: 200,
    responseHeaders: [{ name: 'content-type', value: 'video/mp4' }]
  });
  // Extension-initiated moz-extension:// request must also be ignored.
  headersReceivedListeners[0]({
    tabId: 9,
    originUrl: 'moz-extension://test-uuid/background-combined.html',
    url: 'https://cdn.example.com/self.mp4',
    statusCode: 200,
    responseHeaders: [{ name: 'content-type', value: 'video/mp4' }]
  });
  // Normal HLS stream from a webpage should be detected and auto-inspected in-process.
  headersReceivedListeners[0]({
    tabId: 9,
    originUrl: 'https://video.example.com/watch/1',
    url: 'https://cdn.example.com/stream.m3u8',
    statusCode: 200,
    responseHeaders: [{ name: 'content-type', value: 'application/vnd.apple.mpegurl' }]
  });

  // Let async addMediaItem + autoInspectHlsItem microtasks finish.
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const state = await send({ target: 'background', type: 'GET_TAB_STATE', tabId: 9 });
  assert.equal(state.ok, true);
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].url, 'https://cdn.example.com/stream.m3u8');
  assert.equal(state.items[0].hlsInfo?.segmentCount, 1);

  // Verify Referer/Origin injection happened during inspection and was cleaned up afterward.
  assert.ok(observedRefererHeaders?.some((h) => h.name === 'Referer' && h.value === 'https://video.example.com/watch/1'));
  assert.ok(observedRefererHeaders?.some((h) => h.name === 'Origin' && h.value === 'https://video.example.com'));
  assert.ok(!observedRefererHeaders.some(h => h.name.toLowerCase() === 'x-vidext-rule'));
  const afterCleanup = beforeSendHeadersListener({ ...request, requestHeaders: [marker] });
  assert.equal(afterCleanup.requestHeaders.length, 0);

  // Verify VM messages still reach Violentmonkey cleanly.
  assert.equal(await send({ cmd: 'GetOptions' }), 'vm:GetOptions');
  assert.ok(sent.includes('STATE_UPDATED'));
});
