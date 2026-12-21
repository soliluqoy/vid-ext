/**
 * Pure-JS MPEG-TS (H.264 + AAC ADTS) to Standard MP4 Remuxer.
 *
 * Extracts PAT/PMT, demuxes H.264 video (0x1B) and AAC audio (0x0F) PES streams,
 * constructs valid avc1/avcC and mp4a/esds sample descriptions, and delegates MP4
 * assembly to buildStandardMp4().
 */

import { buildStandardMp4 } from './mp4-muxer.js';

const TS_PACKET_SIZE = 188;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_AAC = 0x0f;

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000,
  24000, 22050, 16000, 12000, 11025, 8000, 7350
];

function writeUint32(view, offset, value) {
  view.setUint32(offset, value >>> 0, false);
}

function writeUint16(view, offset, value) {
  view.setUint16(offset, value & 0xffff, false);
}

function writeAscii(bytes, offset, str) {
  for (let i = 0; i < str.length; i += 1) {
    bytes[offset + i] = str.charCodeAt(i) & 0xff;
  }
}

function makeBox(type, ...payloads) {
  let total = 8;
  for (const p of payloads) total += p.byteLength;
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  writeUint32(v, 0, total);
  writeAscii(out, 4, type);
  let pos = 8;
  for (const p of payloads) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function parsePtsDts(bytes, offset) {
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  const b3 = bytes[offset + 3];
  const b4 = bytes[offset + 4];
  return (
    ((b0 & 0x0e) * 536870912) + // << 29
    ((b1 & 0xff) << 22) +
    ((b2 & 0xfe) << 14) +
    ((b3 & 0xff) << 7) +
    ((b4 & 0xfe) >>> 1)
  );
}

function concatUint8(list) {
  let total = 0;
  for (const a of list) total += a.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const a of list) {
    out.set(a, pos);
    pos += a.byteLength;
  }
  return out;
}

/**
 * Split Annex-B byte stream into individual NAL units (without start codes).
 */
function splitAnnexBNals(data) {
  const nals = [];
  const len = data.byteLength;
  let i = 0;

  const findStartCode = (from) => {
    for (let pos = from; pos + 3 <= len; pos += 1) {
      if (data[pos] === 0 && data[pos + 1] === 0) {
        if (data[pos + 2] === 1) return { pos, size: 3 };
        if (pos + 3 < len && data[pos + 2] === 0 && data[pos + 3] === 1) {
          return { pos, size: 4 };
        }
      }
    }
    return null;
  };

  let cur = findStartCode(i);
  while (cur) {
    const nalStart = cur.pos + cur.size;
    const next = findStartCode(nalStart);
    const nalEnd = next ? next.pos : len;
    if (nalEnd > nalStart) {
      nals.push(data.subarray(nalStart, nalEnd));
    }
    cur = next;
  }
  return nals;
}

function buildAvcStsd(sps, pps, width, height) {
  const profileIdc = sps[1] ?? 0x64;
  const profileCompat = sps[2] ?? 0x00;
  const levelIdc = sps[3] ?? 0x28;

  // avcC payload
  const avcCPayload = new Uint8Array(11 + sps.byteLength + pps.byteLength);
  const v = new DataView(avcCPayload.buffer);
  avcCPayload[0] = 1; // configurationVersion
  avcCPayload[1] = profileIdc;
  avcCPayload[2] = profileCompat;
  avcCPayload[3] = levelIdc;
  avcCPayload[4] = 0xff; // 4-byte NAL length size
  avcCPayload[5] = 0xe1; // 1 SPS
  writeUint16(v, 6, sps.byteLength);
  avcCPayload.set(sps, 8);
  const ppsPos = 8 + sps.byteLength;
  avcCPayload[ppsPos] = 1; // 1 PPS
  writeUint16(v, ppsPos + 1, pps.byteLength);
  avcCPayload.set(pps, ppsPos + 3);

  const avcC = makeBox('avcC', avcCPayload);

  const avc1Header = new Uint8Array(78);
  const av = new DataView(avc1Header.buffer);
  writeUint16(av, 6, 1); // data_reference_index
  writeUint16(av, 24, width || 1280);
  writeUint16(av, 26, height || 720);
  writeUint32(av, 28, 0x00480000); // horizresolution 72 dpi
  writeUint32(av, 32, 0x00480000); // vertresolution 72 dpi
  writeUint16(av, 40, 1);          // frame_count
  writeUint16(av, 74, 0x0018);     // depth
  av.setInt16(76, -1, false);      // pre_defined

  const avc1 = makeBox('avc1', avc1Header, avcC);
  const stsdHeader = new Uint8Array(8);
  writeUint32(new DataView(stsdHeader.buffer), 4, 1);
  return makeBox('stsd', stsdHeader, avc1);
}

function buildAacStsd(audioObjectType, freqIndex, channelConfig, sampleRate) {
  const asc0 = ((audioObjectType & 0x1f) << 3) | ((freqIndex & 0x0e) >> 1);
  const asc1 = ((freqIndex & 0x01) << 7) | ((channelConfig & 0x0f) << 3);

  // ESDS box (ISO 14496-14)
  const esdsPayload = new Uint8Array([
    0x00, 0x00, 0x00, 0x00, // version + flags
    0x03, 0x19,             // ES_DescrTag, size 25
    0x00, 0x02, 0x00,       // ES_ID=2, flags=0
    0x04, 0x11,             // DecoderConfigDescrTag, size 17
    0x40,                   // objectTypeIndication = MPEG-4 Audio (AAC)
    0x15,                   // streamType = Audio
    0x00, 0x00, 0x00,       // bufferSizeDB
    0x00, 0x01, 0xf4, 0x00, // maxBitrate (~128kbps)
    0x00, 0x01, 0xf4, 0x00, // avgBitrate
    0x05, 0x02, asc0, asc1, // DecoderSpecificInfoTag (AudioSpecificConfig)
    0x06, 0x01, 0x02        // SLConfigDescrTag
  ]);
  const esds = makeBox('esds', esdsPayload);

  const mp4aHeader = new Uint8Array(28);
  const mv = new DataView(mp4aHeader.buffer);
  writeUint16(mv, 6, 1);                     // data_reference_index
  writeUint16(mv, 16, channelConfig || 2);   // channelcount
  writeUint16(mv, 18, 16);                   // samplesize
  writeUint32(mv, 24, (sampleRate << 16) >>> 0); // samplerate 16.16 fixed

  const mp4a = makeBox('mp4a', mp4aHeader, esds);
  const stsdHeader = new Uint8Array(8);
  writeUint32(new DataView(stsdHeader.buffer), 4, 1);
  return makeBox('stsd', stsdHeader, mp4a);
}

/**
 * Remux an array of MPEG-TS segment Uint8Arrays into a standard MP4.
 * Returns null if the TS stream cannot be cleanly remuxed (caller can fall back to `.ts`).
 */
export function remuxTsToMp4(tsSegments, { width = 1280, height = 720 } = {}) {
  let pmtPid = -1;
  let videoPid = -1;
  let audioPid = -1;

  const videoPesList = [];
  const audioPesList = [];
  let curVideoChunks = [];
  let curAudioChunks = [];

  const flushPes = (chunks, targetList) => {
    if (chunks.length === 0) return;
    const raw = chunks.length === 1 ? chunks[0] : concatUint8(chunks);
    chunks.length = 0;
    if (raw.byteLength < 9) return;
    if (raw[0] !== 0x00 || raw[1] !== 0x00 || raw[2] !== 0x01) return;

    const flags = raw[7];
    const headerLen = raw[8];
    const payloadStart = 9 + headerLen;
    if (payloadStart >= raw.byteLength) return;

    let pts = null;
    let dts = null;
    if ((flags & 0xc0) === 0x80 && headerLen >= 5) {
      pts = parsePtsDts(raw, 9);
      dts = pts;
    } else if ((flags & 0xc0) === 0xc0 && headerLen >= 10) {
      pts = parsePtsDts(raw, 9);
      dts = parsePtsDts(raw, 14);
    }

    targetList.push({
      pts,
      dts,
      payload: raw.subarray(payloadStart)
    });
  };

  for (const seg of tsSegments) {
    if (!seg || seg.byteLength < TS_PACKET_SIZE) continue;
    // Find initial 0x47 sync byte
    let pos = 0;
    while (pos < seg.byteLength && seg[pos] !== 0x47) pos += 1;

    while (pos + TS_PACKET_SIZE <= seg.byteLength) {
      if (seg[pos] !== 0x47) {
        pos += 1;
        continue;
      }

      const pusi = Boolean(seg[pos + 1] & 0x40);
      const pid = ((seg[pos + 1] & 0x1f) << 8) | seg[pos + 2];
      const afc = (seg[pos + 3] & 0x30) >>> 4;

      let payloadOffset = pos + 4;
      if (afc === 2) {
        pos += TS_PACKET_SIZE;
        continue; // adaptation only
      }
      if (afc === 3) {
        const adaptLen = seg[payloadOffset];
        payloadOffset += 1 + adaptLen;
      }

      const packetEnd = pos + TS_PACKET_SIZE;
      if (payloadOffset < packetEnd) {
        if (pid === 0x0000) {
          // PAT
          let p = payloadOffset;
          if (pusi) p += 1 + seg[p];
          if (p + 12 <= packetEnd && seg[p] === 0x00) {
            const sectionLen = ((seg[p + 1] & 0x0f) << 8) | seg[p + 2];
            const sectionEnd = Math.min(packetEnd, p + 3 + sectionLen - 4);
            for (let off = p + 8; off + 4 <= sectionEnd; off += 4) {
              const progNum = (seg[off] << 8) | seg[off + 1];
              if (progNum !== 0) {
                pmtPid = ((seg[off + 2] & 0x1f) << 8) | seg[off + 3];
                break;
              }
            }
          }
        } else if (pid === pmtPid && pmtPid > 0) {
          // PMT
          let p = payloadOffset;
          if (pusi) p += 1 + seg[p];
          if (p + 12 <= packetEnd && seg[p] === 0x02) {
            const sectionLen = ((seg[p + 1] & 0x0f) << 8) | seg[p + 2];
            const sectionEnd = Math.min(packetEnd, p + 3 + sectionLen - 4);
            const progInfoLen = ((seg[p + 10] & 0x0f) << 8) | seg[p + 11];
            let off = p + 12 + progInfoLen;
            while (off + 5 <= sectionEnd) {
              const streamType = seg[off];
              const elemPid = ((seg[off + 1] & 0x1f) << 8) | seg[off + 2];
              const esInfoLen = ((seg[off + 3] & 0x0f) << 8) | seg[off + 4];
              if (streamType === STREAM_TYPE_H264 && videoPid < 0) videoPid = elemPid;
              if (streamType === STREAM_TYPE_AAC && audioPid < 0) audioPid = elemPid;
              off += 5 + esInfoLen;
            }
          }
        } else if (pid === videoPid && videoPid > 0) {
          if (pusi) flushPes(curVideoChunks, videoPesList);
          curVideoChunks.push(seg.subarray(payloadOffset, packetEnd));
        } else if (pid === audioPid && audioPid > 0) {
          if (pusi) flushPes(curAudioChunks, audioPesList);
          curAudioChunks.push(seg.subarray(payloadOffset, packetEnd));
        }
      }

      pos += TS_PACKET_SIZE;
    }
  }

  flushPes(curVideoChunks, videoPesList);
  flushPes(curAudioChunks, audioPesList);

  const tracks = [];

  // Process H.264 video PES list
  let sps = null;
  let pps = null;
  const videoSamples = [];

  for (const pes of videoPesList) {
    const nals = splitAnnexBNals(pes.payload);
    const frameNals = [];
    let isSync = false;

    for (const nal of nals) {
      const nalType = nal[0] & 0x1f;
      if (nalType === 7 && !sps) {
        sps = nal.slice();
      } else if (nalType === 8 && !pps) {
        pps = nal.slice();
      } else if (nalType === 9 || nalType === 7 || nalType === 8) {
        // skip AUD and inline SPS/PPS (stored in avcC)
      } else {
        if (nalType === 5) isSync = true;
        frameNals.push(nal);
      }
    }

    if (frameNals.length === 0) continue;

    // Pack NALs with 4-byte length prefixes (AVCC)
    let totalLen = 0;
    for (const n of frameNals) totalLen += 4 + n.byteLength;
    const sampleBuf = new Uint8Array(totalLen);
    const sv = new DataView(sampleBuf.buffer);
    let offset = 0;
    for (const n of frameNals) {
      writeUint32(sv, offset, n.byteLength);
      sampleBuf.set(n, offset + 4);
      offset += 4 + n.byteLength;
    }

    videoSamples.push({
      data: sampleBuf,
      size: totalLen,
      pts: pes.pts ?? 0,
      dts: pes.dts ?? pes.pts ?? 0,
      duration: 3000,
      cts: 0,
      isSync
    });
  }

  if (sps && pps && videoSamples.length > 0) {
    // Compute sample durations & composition offsets in 90kHz timescale
    let defaultDur = 3000;
    for (let i = 0; i < videoSamples.length - 1; i += 1) {
      const diff = videoSamples[i + 1].dts - videoSamples[i].dts;
      if (diff > 0 && diff < 90000) {
        videoSamples[i].duration = diff;
        defaultDur = diff;
      } else {
        videoSamples[i].duration = defaultDur;
      }
      videoSamples[i].cts = videoSamples[i].pts - videoSamples[i].dts;
    }
    const last = videoSamples[videoSamples.length - 1];
    last.duration = defaultDur;
    last.cts = last.pts - last.dts;

    tracks.push({
      handlerType: 'vide',
      timescale: 90000,
      language: 0x55c4,
      width,
      height,
      widthFixed: (width << 16) >>> 0,
      heightFixed: (height << 16) >>> 0,
      volume: 0,
      stsdBytes: buildAvcStsd(sps, pps, width, height),
      samples: videoSamples
    });
  }

  // Process AAC ADTS audio PES list
  let aacConfig = null;
  const audioSamples = [];

  for (const pes of audioPesList) {
    const data = pes.payload;
    let p = 0;
    while (p + 7 <= data.byteLength) {
      if (data[p] !== 0xff || (data[p + 1] & 0xf0) !== 0xf0) {
        p += 1;
        continue;
      }
      const hasCrc = (data[p + 1] & 0x01) === 0;
      const headerLen = hasCrc ? 9 : 7;
      const profile = ((data[p + 2] & 0xc0) >>> 6) + 1; // AAC-LC = 2
      const freqIndex = (data[p + 2] & 0x3c) >>> 2;
      const channelConfig = ((data[p + 2] & 0x01) << 2) | ((data[p + 3] & 0xc0) >>> 6);
      const frameLen =
        ((data[p + 3] & 0x03) << 11) |
        (data[p + 4] << 3) |
        ((data[p + 5] & 0xe0) >>> 5);

      if (frameLen <= headerLen || p + frameLen > data.byteLength) break;

      if (!aacConfig) {
        aacConfig = {
          profile,
          freqIndex,
          channelConfig: channelConfig || 2,
          sampleRate: AAC_SAMPLE_RATES[freqIndex] || 44100
        };
      }

      const rawFrame = data.subarray(p + headerLen, p + frameLen);
      audioSamples.push({
        data: rawFrame,
        size: rawFrame.byteLength,
        duration: 1024,
        cts: 0,
        isSync: true
      });
      p += frameLen;
    }
  }

  if (aacConfig && audioSamples.length > 0) {
    tracks.push({
      handlerType: 'soun',
      timescale: aacConfig.sampleRate,
      language: 0x55c4,
      width: 0,
      height: 0,
      widthFixed: 0,
      heightFixed: 0,
      volume: 0x0100,
      stsdBytes: buildAacStsd(
        aacConfig.profile,
        aacConfig.freqIndex,
        aacConfig.channelConfig,
        aacConfig.sampleRate
      ),
      samples: audioSamples
    });
  }

  if (tracks.length === 0) {
    return null;
  }

  return buildStandardMp4(tracks);
}
