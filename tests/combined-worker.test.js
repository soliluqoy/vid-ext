import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';

const entry = new URL('../dist/sw-combined.js', import.meta.url);
test('combined worker returns media to the popup without VM wrapping the reply', {
  skip: !existsSync(entry) && 'Build dist before running the integration test', timeout: 3000
}, async () => {
  const listeners = [];
  const event = { addListener() {} };
  const sent = [];
  const chrome = {
    runtime: {
      onMessage: { addListener: fn => listeners.push(fn) },
      sendMessage: async msg => sent.push(msg.type),
      getManifest: () => ({ action: { default_icon: {} } })
    },
    tabs: { onRemoved: event, onUpdated: event, query: async () => [], sendMessage: async (_, msg) => sent.push(msg.type) },
    webRequest: { onHeadersReceived: event }, downloads: { onChanged: event },
    storage: { session: { get: async () => ({
      vidext_jobs: Object.fromEntries(['complete', 'downloading', 'cancelled', 'error'].map(status => [status, { status }]))
    }) } },
    action: { setBadgeBackgroundColor() {}, setBadgeTextColor() {}, setBadgeText() {}, setIcon() {} }
  };
  const context = vm.createContext({ chrome, URL, setTimeout: () => 1, importScripts });
  function importScripts(...paths) {
    for (const path of paths) {
      if (path !== 'sw.js') {
        vm.runInContext(readFileSync(new URL(path, entry), 'utf8'), context);
        continue;
      }
      // Model VM's startup reply and two-argument listener codec.
      const add = chrome.runtime.onMessage.addListener;
      chrome.runtime.onMessage.addListener = fn => add((msg, sender, reply) => reply([fn(msg, sender)]));
      chrome.runtime.onMessage.addListener(msg => msg.cmd || 'starting');
      chrome.runtime.sendMessage = chrome.tabs.sendMessage = async () => {};
    }
  }
  vm.runInContext(readFileSync(entry, 'utf8'), context);
  const send = msg => new Promise(resolve => {
    for (const listener of listeners) listener(msg, { tab: { id: 7 } }, resolve);
  });
  const request = type => send({ target: 'background', type, tabId: 7 });
  const items = ['one', 'two'].map(name => ({ url: `https://example.org/${name}.mp4` }));
  await send({ target: 'background', type: 'DOM_MEDIA_FOUND', items });
  await request('RESCAN_TAB');
  const state = await request('GET_TAB_STATE');
  assert.equal(state.ok, true);
  assert.equal(state.items.length, 2);
  assert.equal((await request('CLEAR_COMPLETED_JOBS')).cleared, 1);
  const after = await request('GET_TAB_STATE');
  assert.equal(after.items.length, 2);
  assert.deepEqual(Array.from(after.jobs, job => job.status).sort(), ['cancelled', 'downloading', 'error']);
  assert.equal((await request('CLEAR_COMPLETED_JOBS')).cleared, 0);
  assert.ok(sent.includes('SCAN_DOM'));
  assert.ok(sent.includes('STATE_UPDATED'));
  assert.deepEqual(await send({ cmd: 'GetOptions' }), ['GetOptions']);
});
