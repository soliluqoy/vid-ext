import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assignVideoThumbnails,
  classifyMedia,
  deriveTitle,
  extractMediaIds,
  formatBytes,
  formatDuration,
  getUrlExtension,
  parseTotalSize,
  sanitizeFilename
} from '../src/shared/media-utils.js';

test('getUrlExtension ignores query strings and hashes', () => {
  assert.equal(getUrlExtension('https://cdn.example.com/v/clip.MP4?token=abc#t=10'), 'mp4');
  assert.equal(getUrlExtension('https://cdn.example.com/hls/master.m3u8?exp=123'), 'm3u8');
  assert.equal(getUrlExtension('https://cdn.example.com/no-extension'), '');
});

test('parseTotalSize prefers Content-Range total for 206 partial responses', () => {
  assert.equal(parseTotalSize('bytes 0-65535/15482910', '65536'), 15482910);
  assert.equal(parseTotalSize('', '2048000'), 2048000);
  assert.equal(parseTotalSize('bytes 0-100/*', '101'), 101);
});

test('classifyMedia identifies video, audio, HLS, DASH and ignores raw segments', () => {
  const mp4 = classifyMedia({
    url: 'https://cdn.example.com/movie.mp4?sig=xyz',
    contentType: 'video/mp4; codecs="avc1.42E01E"',
    size: 5_000_000,
    statusCode: 206
  });
  assert.equal(mp4.kind, 'video');
  assert.equal(mp4.ext, 'mp4');

  const hls = classifyMedia({
    url: 'https://cdn.example.com/stream/playlist?id=9',
    contentType: 'application/vnd.apple.mpegurl',
    statusCode: 200
  });
  assert.equal(hls.kind, 'hls');
  assert.equal(hls.ext, 'm3u8');

  const dash = classifyMedia({
    url: 'https://cdn.example.com/video/manifest.mpd',
    contentType: 'application/dash+xml',
    statusCode: 200
  });
  assert.equal(dash.kind, 'dash');

  // Raw segments must be ignored
  assert.equal(
    classifyMedia({
      url: 'https://cdn.example.com/hls/seg001.ts',
      contentType: 'video/mp2t',
      size: 400_000,
      statusCode: 200
    }),
    null
  );
  assert.equal(
    classifyMedia({
      url: 'https://cdn.example.com/hls/chunk_01.m4s',
      contentType: 'video/mp4',
      size: 300_000,
      statusCode: 200
    }),
    null
  );
});

test('sanitizeFilename handles illegal Windows characters and reserved names', () => {
  assert.equal(sanitizeFilename('My: Video? <Test> / 2026..', 'mp4'), 'My Video Test 2026.mp4');
  assert.equal(sanitizeFilename('already.mp4', 'mp4'), 'already.mp4');
  assert.equal(sanitizeFilename('CON', 'ts'), 'media-CON.ts');
});

test('deriveTitle and formatting helpers work as expected', () => {
  assert.equal(deriveTitle('Demo Talk', 'https://example.com/a.mp4'), 'Demo Talk');
  assert.equal(deriveTitle('', 'https://example.com/path/my-clip.mp4'), 'my-clip');
  assert.equal(formatBytes(1536), '2 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatDuration(125), '2:05');
  assert.equal(formatDuration(3665), '1:01:05');
});

test('assignVideoThumbnails matches multi-video streams by shared media ID, duration, and order', () => {
  assert.deepEqual(
    extractMediaIds('https://video.twimg.com/amplify_video/213511233002/pl/master.m3u8'),
    ['213511233002']
  );

  // Two videos on the same post (out of order between network sniff and DOM slots)
  const items = [
    {
      url: 'https://video.twimg.com/amplify_video/213511233002/pl/a.m3u8',
      kind: 'hls',
      duration: 12.1,
      thumbnail: ''
    },
    {
      url: 'https://video.twimg.com/amplify_video/213511233001/pl/b.m3u8',
      kind: 'hls',
      duration: 11.2,
      thumbnail: ''
    }
  ];
  const slots = [
    {
      thumbnail: 'https://pbs.twimg.com/amplify_video_thumb/213511233001/img/thumb1.jpg',
      duration: 11.2,
      src: ''
    },
    {
      thumbnail: 'https://pbs.twimg.com/amplify_video_thumb/213511233002/img/thumb2.jpg',
      duration: 12.1,
      src: ''
    }
  ];

  const matched = assignVideoThumbnails(items, slots, 'https://fallback.example.com/og.jpg');
  assert.equal(matched[0].thumbnail, slots[1].thumbnail);
  assert.equal(matched[1].thumbnail, slots[0].thumbnail);

  // Duration fallback when URLs don't share IDs
  const genericItems = [
    { url: 'https://cdn.example.com/streamA.m3u8', kind: 'hls', duration: 30.2, thumbnail: '' },
    { url: 'https://cdn.example.com/streamB.m3u8', kind: 'hls', duration: 10.1, thumbnail: '' }
  ];
  const genericSlots = [
    { thumbnail: 'https://cdn.example.com/t10.jpg', duration: 10.0, src: '' },
    { thumbnail: 'https://cdn.example.com/t30.jpg', duration: 30.0, src: '' }
  ];
  const matchedByDur = assignVideoThumbnails(genericItems, genericSlots, '');
  assert.equal(matchedByDur[0].thumbnail, 'https://cdn.example.com/t30.jpg');
  assert.equal(matchedByDur[1].thumbnail, 'https://cdn.example.com/t10.jpg');
});

test('assignVideoThumbnails never stamps one fallback thumbnail across unrelated feed videos and applies per-post titles', () => {
  const feedItems = [
    { url: 'https://video.twimg.com/amplify_video/100000001/pl/a.m3u8', kind: 'hls', title: 'Home / X', duration: 18, thumbnail: '' },
    { url: 'https://video.twimg.com/amplify_video/100000002/pl/b.m3u8', kind: 'hls', title: 'Home / X', duration: 15, thumbnail: '' },
    { url: 'https://video.twimg.com/amplify_video/100000003/pl/c.m3u8', kind: 'hls', title: 'Home / X', duration: 8, thumbnail: '' },
    { url: 'https://video.twimg.com/amplify_video/100000004/pl/d.m3u8', kind: 'hls', title: 'Home / X', duration: 44, thumbnail: '' },
    { url: 'https://video.twimg.com/amplify_video/100000005/pl/e.m3u8', kind: 'hls', title: 'Home / X', duration: 56, thumbnail: '' }
  ];
  const slots = [
    {
      thumbnail: 'https://pbs.twimg.com/amplify_video_thumb/100000001/img/bball.jpg',
      duration: 18,
      src: '',
      title: 'NBA - Game winner clip'
    }
  ];

  const matched = assignVideoThumbnails(feedItems, slots, slots[0].thumbnail);
  assert.equal(matched[0].thumbnail, slots[0].thumbnail);
  assert.equal(matched[0].title, 'NBA - Game winner clip');
  // Unmatched videos must NOT inherit the basketball thumbnail
  assert.equal(matched[1].thumbnail, '');
  assert.equal(matched[2].thumbnail, '');
  assert.equal(matched[3].thumbnail, '');
  assert.equal(matched[4].thumbnail, '');
});
