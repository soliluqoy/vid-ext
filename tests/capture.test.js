import test from 'node:test';
import assert from 'node:assert/strict';
import { canRecordTab, captureConstraints } from '../src/shared/capture.js';

const tab = { id: 12, url: 'http://localhost:8000/video', status: 'complete' };

test('capture requires a fully loaded web tab', () => {
  assert.ok(canRecordTab(tab));
  assert.ok(canRecordTab({ ...tab, url: 'https://example.com' }));
  for (const change of [
    { status: 'loading' }, { pendingUrl: 'https://example.org/' },
    { id: -1 }, { url: 'chrome://settings' }, { url: 'bad-url' }, { url: undefined }
  ]) assert.equal(canRecordTab({ ...tab, ...change }), false);
});

test('Telegram stays on its native viewer workflow', () => {
  for (const url of ['https://web.telegram.org/a/', 'https://web.telegram.org/k/',
    'https://WEB.TELEGRAM.ORG./', 'https://t.me/video', 'https://telegram.me/']) {
    assert.equal(canRecordTab({ ...tab, url }), false);
  }
});

test('audio and video require the same tab stream and never default to input devices', () => {
  assert.throws(() => captureConstraints(''));
  const constraints = captureConstraints('test-id');
  for (const key of ['audio', 'video']) {
    assert.deepEqual(constraints[key].mandatory, { chromeMediaSource: 'tab', chromeMediaSourceId: 'test-id' });
  }
});
