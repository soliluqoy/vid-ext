import test from 'node:test';
import assert from 'node:assert/strict';
import { getQueueBadge, isItemDownloadable } from '../src/shared/media-utils.js';

test('active downloads take priority over unresolved failures', () => {
  const jobs = [{ status: 'complete' }, { status: 'cancelled' }];
  assert.equal(getQueueBadge(jobs), '');
  jobs.push({ status: 'error' });
  assert.equal(getQueueBadge(jobs), '●');
  jobs.push({ status: 'downloading' }, { status: 'downloading' });
  assert.equal(getQueueBadge(jobs), '2');
  assert.equal(getQueueBadge(Array(100).fill({ status: 'downloading' })), '99+');
});

test('unavailable media does not trigger the blue dot', () => {
  const items = [
    { kind: 'dash' },
    { kind: 'dash', dashInfo: { drmProtected: true } },
    { kind: 'dash', dashInfo: { isLive: true } },
    { kind: 'hls', hlsInfo: { encrypted: true } },
    { kind: 'hls', hlsInfo: { isLive: true } }
  ];
  assert.equal(items.some(isItemDownloadable), false);
  assert.equal(isItemDownloadable({ kind: 'video' }), true);
  assert.equal(isItemDownloadable({ kind: 'dash', dashInfo: {} }), true);
});
