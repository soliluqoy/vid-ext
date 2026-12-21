import test from 'node:test';
import assert from 'node:assert/strict';

import {
  concatBuffers,
  iterateBoxes,
  looksLikeTextPayload,
  muxFmp4Streams
} from '../src/shared/mp4-muxer.js';
import { remuxTsToMp4 } from '../src/shared/ts-remuxer.js';

function box(type, ...parts) {
  let len = 8;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(len);
  const v = new DataView(out.buffer);
  v.setUint32(0, len, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  let pos = 8;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function fullBox(type, version, flags, ...parts) {
  const hdr = new Uint8Array([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
  return box(type, hdr, ...parts);
}

/**
 * Synthesize a minimal valid fMP4 init + 1-fragment segment for testing.
 */
function makeSyntheticFmp4({ trackId, handlerType, timescale, samplePayloads, sampleDuration }) {
  // tkhd v0 (80 bytes after fullBox header)
  const tkhdPayload = new Uint8Array(80);
  const tv = new DataView(tkhdPayload.buffer);
  tv.setUint32(8, trackId, false);
  if (handlerType === 'vide') {
    tv.setUint32(72, 1080 << 16, false);
    tv.setUint32(76, 1440 << 16, false);
  }
  const tkhd = fullBox('tkhd', 0, 3, tkhdPayload);

  // mdhd v0
  const mdhdPayload = new Uint8Array(20);
  new DataView(mdhdPayload.buffer).setUint32(8, timescale, false);
  const mdhd = fullBox('mdhd', 0, 0, mdhdPayload);

  // hdlr
  const hdlrPayload = new Uint8Array(25);
  for (let i = 0; i < 4; i += 1) hdlrPayload[4 + i] = handlerType.charCodeAt(i);
  const hdlr = fullBox('hdlr', 0, 0, hdlrPayload);

  // stsd (minimal sample entry)
  const sampleEntry = box(handlerType === 'vide' ? 'avc1' : 'mp4a', new Uint8Array(16));
  const stsdCount = new Uint8Array([0, 0, 0, 1]);
  const stsd = fullBox('stsd', 0, 0, stsdCount, sampleEntry);
  const stbl = box('stbl', stsd);
  const minf = box('minf', stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  const trak = box('trak', tkhd, mdia);

  const trexPayload = new Uint8Array(20);
  const trv = new DataView(trexPayload.buffer);
  trv.setUint32(0, trackId, false);
  trv.setUint32(4, 1, false);
  trv.setUint32(8, sampleDuration, false);
  const trex = fullBox('trex', 0, 0, trexPayload);
  const mvex = box('mvex', trex);

  const init = concatBuffers([
    box('ftyp', new Uint8Array(16)),
    box('moov', trak, mvex)
  ]);

  // Build moof + mdat
  const tfhdPayload = new Uint8Array(4);
  new DataView(tfhdPayload.buffer).setUint32(0, trackId, false);
  const tfhd = fullBox('tfhd', 0, 0x020000, tfhdPayload);

  // trun with data_offset (0x1), sample_duration (0x100), sample_size (0x200)
  const trunFlags = 0x000001 | 0x000100 | 0x000200;
  const trunBody = new Uint8Array(8 + samplePayloads.length * 8);
  const trunView = new DataView(trunBody.buffer);
  trunView.setUint32(0, samplePayloads.length, false);
  // data_offset patched after moof size known
  let p = 8;
  for (const sp of samplePayloads) {
    trunView.setUint32(p, sampleDuration, false);
    trunView.setUint32(p + 4, sp.byteLength, false);
    p += 8;
  }

  const probeMoof = box('moof', box('traf', tfhd, fullBox('trun', 0, trunFlags, trunBody)));
  trunView.setInt32(4, probeMoof.byteLength + 8, false);
  const moof = box('moof', box('traf', tfhd, fullBox('trun', 0, trunFlags, trunBody)));
  const mdat = box('mdat', ...samplePayloads);

  return [init, concatBuffers([moof, mdat])];
}

test('muxFmp4Streams merges separate video + audio fMP4 streams into valid standard MP4 with exact byte offsets', () => {
  const vSample1 = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0x11]);
  const vSample2 = new Uint8Array([0x22, 0x33, 0x44, 0x55]);
  const aSample1 = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
  const aSample2 = new Uint8Array([0xfe, 0xed, 0xfa, 0xce]);

  const videoChunks = makeSyntheticFmp4({
    trackId: 1,
    handlerType: 'vide',
    timescale: 90000,
    samplePayloads: [vSample1, vSample2],
    sampleDuration: 3000
  });
  const audioChunks = makeSyntheticFmp4({
    trackId: 1,
    handlerType: 'soun',
    timescale: 48000,
    samplePayloads: [aSample1, aSample2],
    sampleDuration: 1024
  });

  const result = muxFmp4Streams(videoChunks, audioChunks);
  assert.equal(result.isAudioOnly, false);

  const mp4 = concatBuffers(result.parts);
  const topBoxes = iterateBoxes(mp4);
  assert.deepEqual(topBoxes.map((b) => b.type), ['ftyp', 'moov', 'mdat']);

  const moov = topBoxes[1];
  const moovChildren = iterateBoxes(mp4, moov.dataStart, moov.end);
  const traks = moovChildren.filter((b) => b.type === 'trak');
  assert.equal(traks.length, 2, 'Expected both video and audio tracks in output MP4');

  // Verify stco + stsz point to the EXACT sample bytes in mdat for both tracks
  const extracted = [];
  for (const trak of traks) {
    const mdia = iterateBoxes(mp4, trak.dataStart, trak.end).find((b) => b.type === 'mdia');
    const minf = iterateBoxes(mp4, mdia.dataStart, mdia.end).find((b) => b.type === 'minf');
    const stbl = iterateBoxes(mp4, minf.dataStart, minf.end).find((b) => b.type === 'stbl');
    const stblBoxes = iterateBoxes(mp4, stbl.dataStart, stbl.end);

    const stsz = stblBoxes.find((b) => b.type === 'stsz');
    const stco = stblBoxes.find((b) => b.type === 'stco');
    assert.ok(stsz && stco);

    const dv = new DataView(mp4.buffer, mp4.byteOffset, mp4.byteLength);
    const sampleCount = dv.getUint32(stsz.dataStart + 8, false);
    const chunkOffset = dv.getUint32(stco.dataStart + 8, false);

    let cursor = chunkOffset;
    const trackBytes = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const sz = dv.getUint32(stsz.dataStart + 12 + i * 4, false);
      trackBytes.push(Array.from(mp4.subarray(cursor, cursor + sz)));
      cursor += sz;
    }
    extracted.push(trackBytes);
  }

  assert.deepEqual(extracted[0], [Array.from(vSample1), Array.from(vSample2)]);
  assert.deepEqual(extracted[1], [Array.from(aSample1), Array.from(aSample2)]);
});

test('remuxTsToMp4 remuxes H.264 + AAC MPEG-TS packets into a valid standard MP4', () => {
  const makeTsPacket = (pid, pusi, payload) => {
    const pkt = new Uint8Array(188);
    pkt.fill(0xff);
    pkt[0] = 0x47;
    pkt[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    pkt[2] = pid & 0xff;
    pkt[3] = 0x10; // payload only
    pkt.set(payload, 4);
    return pkt;
  };

  // PAT pointing program 1 -> PMT PID 0x100
  const pat = new Uint8Array([
    0x00, // pointer field
    0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe1, 0x00,
    0x00, 0x00, 0x00, 0x00 // crc placeholder
  ]);

  // PMT declaring H.264 (0x1B) on PID 0x101 and AAC (0x0F) on PID 0x102
  const pmt = new Uint8Array([
    0x00, // pointer field
    0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe1, 0x01, 0xf0, 0x00,
    0x1b, 0xe1, 0x01, 0xf0, 0x00,
    0x0f, 0xe1, 0x02, 0xf0, 0x00,
    0x00, 0x00, 0x00, 0x00
  ]);

  // Video PES with SPS (type 7), PPS (type 8), IDR (type 5)
  const videoPes = new Uint8Array([
    0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x80, 0x05,
    0x21, 0x00, 0x01, 0x00, 0x01, // PTS
    0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x28, // SPS
    0x00, 0x00, 0x00, 0x01, 0x68, 0xee, 0x3c, 0x80, // PPS
    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21  // IDR slice
  ]);

  // Audio PES with 1 AAC-LC 48kHz stereo ADTS frame (7-byte header + 4-byte payload = 11 bytes)
  const audioPes = new Uint8Array([
    0x00, 0x00, 0x01, 0xc0, 0x00, 0x00, 0x80, 0x80, 0x05,
    0x21, 0x00, 0x01, 0x00, 0x01,
    0xff, 0xf1, 0x4c, 0x80, 0x01, 0x7f, 0xfc, // ADTS header (len=11, 48kHz, stereo)
    0x21, 0x10, 0x04, 0x60                    // raw AAC frame
  ]);

  const seg = concatBuffers([
    makeTsPacket(0x0000, true, pat),
    makeTsPacket(0x0100, true, pmt),
    makeTsPacket(0x0101, true, videoPes),
    makeTsPacket(0x0102, true, audioPes)
  ]);

  const remuxed = remuxTsToMp4([seg], { width: 1280, height: 720 });
  assert.ok(remuxed, 'Expected TS remuxer to produce MP4');
  const mp4 = concatBuffers(remuxed.parts);
  const topBoxes = iterateBoxes(mp4);
  assert.deepEqual(topBoxes.map((b) => b.type), ['ftyp', 'moov', 'mdat']);
});

test('looksLikeTextPayload catches WebVTT and HTML responses', () => {
  const enc = new TextEncoder();
  assert.equal(looksLikeTextPayload(enc.encode('WEBVTT\n\n00:00.000 --> 00:02.000\nHello')), true);
  assert.equal(looksLikeTextPayload(enc.encode('<!DOCTYPE html><html>')), true);
  assert.equal(looksLikeTextPayload(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])), false);
});
