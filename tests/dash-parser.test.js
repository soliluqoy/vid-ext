import test from 'node:test';
import assert from 'node:assert/strict';

import {
  expandDashTemplate,
  parseDashMpd,
  parseIsoDuration
} from '../src/shared/dash-parser.js';

test('parseIsoDuration parses standard ISO 8601 MPD durations', () => {
  assert.equal(parseIsoDuration('PT15.5S'), 15.5);
  assert.equal(parseIsoDuration('PT2M30S'), 150);
  assert.equal(parseIsoDuration('PT1H02M03.5S'), 3723.5);
  assert.equal(parseIsoDuration('invalid'), 0);
});

test('expandDashTemplate substitutes DASH placeholders including printf padding', () => {
  assert.equal(
    expandDashTemplate('chunk_$RepresentationID$_$Number%05d$.m4s', {
      RepresentationID: '1080p',
      Number: 7
    }),
    'chunk_1080p_00007.m4s'
  );
  assert.equal(
    expandDashTemplate('seg-$Time$-$$.m4s', { Time: 48000 }),
    'seg-48000-$.m4s'
  );
});

test('parseDashMpd parses SegmentTemplate + SegmentTimeline with repeat counts', () => {
  const mpd = `<?xml version="1.0" encoding="utf-8"?>
<MPD type="static" mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.m4s" media="seg-$RepresentationID$-$Number$.m4s" startNumber="1">
        <SegmentTimeline>
          <S t="0" d="4000" r="2"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="720" width="1280" height="720" bandwidth="2500000"/>
      <Representation id="1080" width="1920" height="1080" bandwidth="5000000"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <SegmentTemplate timescale="48000" initialization="audio-init.m4s" media="audio-$Time$.m4s">
        <SegmentTimeline>
          <S t="0" d="192000" r="2"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseDashMpd(mpd, 'https://cdn.example.com/dash/manifest.mpd');
  assert.equal(parsed.drmProtected, false);
  assert.equal(parsed.isLive, false);
  assert.equal(parsed.totalDuration, 12);
  assert.equal(parsed.videoVariants.length, 2);
  assert.equal(parsed.videoVariants[0].height, 1080);
  assert.equal(parsed.videoVariants[0].initSegment.url, 'https://cdn.example.com/dash/init-1080.m4s');
  assert.deepEqual(
    parsed.videoVariants[0].segments.map((s) => s.url),
    [
      'https://cdn.example.com/dash/seg-1080-1.m4s',
      'https://cdn.example.com/dash/seg-1080-2.m4s',
      'https://cdn.example.com/dash/seg-1080-3.m4s'
    ]
  );

  assert.equal(parsed.audioTracks.length, 1);
  assert.equal(parsed.audioTracks[0].segments.length, 3);
  assert.equal(parsed.audioTracks[0].segments[1].url, 'https://cdn.example.com/dash/audio-192000.m4s');
});

test('parseDashMpd parses fixed-duration SegmentTemplate and BaseURL', () => {
  const mpd = `
<MPD type="static" mediaPresentationDuration="PT10S">
  <BaseURL>https://media.example.com/v1/</BaseURL>
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="5000" startNumber="1" initialization="init.mp4" media="chunk_$Number$.m4s"/>
      <Representation id="v1" width="1280" height="720" bandwidth="1800000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseDashMpd(mpd, 'https://cdn.example.com/manifest.mpd');
  assert.equal(parsed.videoVariants.length, 1);
  assert.equal(parsed.videoVariants[0].segments.length, 2);
  assert.equal(parsed.videoVariants[0].initSegment.url, 'https://media.example.com/v1/init.mp4');
  assert.equal(parsed.videoVariants[0].segments[1].url, 'https://media.example.com/v1/chunk_2.m4s');
});

test('parseDashMpd parses SegmentList and single-file BaseURL representations', () => {
  const mpd = `
<MPD type="static" mediaPresentationDuration="PT8S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="direct" width="854" height="480" bandwidth="1200000">
        <BaseURL>https://cdn.example.com/video_480.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="alist" bandwidth="96000">
        <SegmentList timescale="1000" duration="4000">
          <Initialization sourceURL="a_init.mp4" range="0-511"/>
          <SegmentURL media="a_1.m4s"/>
          <SegmentURL media="a_2.m4s"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

  const parsed = parseDashMpd(mpd, 'https://cdn.example.com/dash/stream.mpd');
  assert.equal(parsed.videoVariants[0].singleFileUrl, 'https://cdn.example.com/video_480.mp4');
  assert.equal(parsed.audioTracks[0].initSegment.byteRange.end, 511);
  assert.equal(parsed.audioTracks[0].segments.length, 2);
});

test('parseDashMpd flags DRM (<ContentProtection>) and live (type="dynamic") manifests', () => {
  const drmMpd = `
<MPD type="static" mediaPresentationDuration="PT30S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="1" width="1280" height="720" bandwidth="2000000"><BaseURL>v.mp4</BaseURL></Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  assert.equal(parseDashMpd(drmMpd, 'https://example.com/a.mpd').drmProtected, true);

  const liveMpd = `<MPD type="dynamic"><Period></Period></MPD>`;
  assert.equal(parseDashMpd(liveMpd, 'https://example.com/live.mpd').isLive, true);
});
