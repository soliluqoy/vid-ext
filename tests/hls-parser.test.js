import test from 'node:test';
import assert from 'node:assert/strict';

import { inspectDashManifest, parseByteRange, parseM3u8 } from '../src/shared/hls-parser.js';

test('parseM3u8 parses master playlist with separate audio renditions and childUris (X/Twitter style)', () => {
  const m3u8 = `
#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-128",NAME="Audio",DEFAULT=YES,URI="/vid/mp4a/128000/audio.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",URI="/vid/pl/s0/subs.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=480x640,AUDIO="audio-128"
/vid/480x640/video.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1080x1440,AUDIO="audio-128"
/vid/1080x1440/video.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2100000,RESOLUTION=720x960,AUDIO="audio-128"
/vid/720x960/video.m3u8
`;
  const parsed = parseM3u8(m3u8, 'https://video.twimg.com/vid/pl/master.m3u8');
  assert.equal(parsed.type, 'master');
  assert.equal(parsed.encrypted, false);
  assert.equal(parsed.variants.length, 3);

  // Highest pixel area first (1080x1440)
  assert.equal(parsed.variants[0].width, 1080);
  assert.equal(parsed.variants[0].height, 1440);
  assert.equal(parsed.variants[0].hasSeparateAudio, true);
  assert.equal(parsed.variants[0].audioUri, 'https://video.twimg.com/vid/mp4a/128000/audio.m3u8');

  // All child URIs collected for deduplication
  assert.ok(parsed.childUris.includes('https://video.twimg.com/vid/mp4a/128000/audio.m3u8'));
  assert.ok(parsed.childUris.includes('https://video.twimg.com/vid/pl/s0/subs.m3u8'));
  assert.ok(parsed.childUris.includes('https://video.twimg.com/vid/1080x1440/video.m3u8'));
});

test('parseM3u8 parses BYTERANGE on #EXT-X-MAP and consecutive segments', () => {
  const m3u8 = `
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MAP:URI="video.mp4",BYTERANGE="720@0"
#EXTINF:3.0,
#EXT-X-BYTERANGE:5000@720
video.mp4
#EXTINF:3.0,
#EXT-X-BYTERANGE:4000
video.mp4
#EXT-X-ENDLIST
`;
  const parsed = parseM3u8(m3u8, 'https://cdn.example.com/hls/index.m3u8');
  assert.equal(parsed.type, 'media');
  assert.equal(parsed.isFmp4, true);
  assert.deepEqual(parsed.initSegment.byteRange, { start: 0, end: 719, length: 720 });
  assert.deepEqual(parsed.segments[0].byteRange, { start: 720, end: 5719, length: 5000 });
  assert.deepEqual(parsed.segments[1].byteRange, { start: 5720, end: 9719, length: 4000 });
});

test('parseM3u8 detects subtitle (.vtt) and audio-only playlists accurately', () => {
  const subs = `
#EXTM3U
#EXTINF:15.0,
sub0.vtt
#EXT-X-ENDLIST
`;
  const parsedSubs = parseM3u8(subs, 'https://video.twimg.com/pl/s0/sub.m3u8');
  assert.equal(parsedSubs.mediaKind, 'subtitle');

  const audio = `
#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
seg0.m4s
#EXT-X-ENDLIST
`;
  const parsedAudio = parseM3u8(audio, 'https://video.twimg.com/mp4a/128000/audio.m3u8');
  assert.equal(parsedAudio.mediaKind, 'audio');
  assert.equal(parsedAudio.containerExt, 'm4a');
});

test('parseM3u8 flags encrypted / DRM playlists as unsupported', () => {
  const m3u8 = `
#EXTM3U
#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key"
#EXTINF:6.0,
seg0.ts
#EXT-X-ENDLIST
`;
  const parsed = parseM3u8(m3u8, 'https://cdn.example.com/protected/index.m3u8');
  assert.equal(parsed.encrypted, true);
  assert.equal(parsed.encryptionMethod, 'AES-128');
});

test('parseByteRange handles explicit and implicit offsets', () => {
  assert.deepEqual(parseByteRange('100@50'), { start: 50, end: 149, length: 100 });
  assert.deepEqual(parseByteRange('200', 149), { start: 150, end: 349, length: 200 });
});

test('inspectDashManifest detects DRM ContentProtection tags', () => {
  const drmXml = `<MPD><Period><AdaptationSet><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/></AdaptationSet></Period></MPD>`;
  const clearXml = `<MPD><Period><AdaptationSet mimeType="video/mp4"></AdaptationSet></Period></MPD>`;
  assert.equal(inspectDashManifest(drmXml).drmProtected, true);
  assert.equal(inspectDashManifest(clearXml).drmProtected, false);
});
