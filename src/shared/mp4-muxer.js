/**
 * Pure-JS ISO-BMFF (fMP4) to Standard Non-Fragmented MP4 Muxer.
 *
 * Parses one or more fMP4 streams (e.g., separate video + audio HLS fMP4 tracks,
 * or a single muxed fMP4 stream) and builds a single universal non-fragmented `.mp4`
 * (`ftyp` + `moov` with complete seek tables + `mdat`) playable in Windows Movies & TV,
 * QuickTime, VLC, Chrome, iOS, and Android.
 */

const textDecoder = new TextDecoder('latin1');

function readUint32(bytes, offset) {
  return (
    ((bytes[offset] << 24) >>> 0) +
    ((bytes[offset + 1] << 16) >>> 0) +
    ((bytes[offset + 2] << 8) >>> 0) +
    bytes[offset + 3]
  );
}

function readInt32(bytes, offset) {
  return (
    (bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]
  );
}

function readUint16(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint64(bytes, offset) {
  const hi = readUint32(bytes, offset);
  const lo = readUint32(bytes, offset + 4);
  return hi * 4294967296 + lo;
}

function readType(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function writeUint32(view, offset, value) {
  view.setUint32(offset, value >>> 0, false);
}

function writeInt32(view, offset, value) {
  view.setInt32(offset, value | 0, false);
}

function writeUint16(view, offset, value) {
  view.setUint16(offset, value & 0xffff, false);
}

function writeUint64(view, offset, value) {
  const hi = Math.floor(value / 4294967296);
  const lo = value >>> 0;
  view.setUint32(offset, hi >>> 0, false);
  view.setUint32(offset + 4, lo, false);
}

function writeAscii(bytes, offset, str) {
  for (let i = 0; i < str.length; i += 1) {
    bytes[offset + i] = str.charCodeAt(i) & 0xff;
  }
}

/**
 * Iterate ISO-BMFF boxes within bytes[start..end].
 */
export function iterateBoxes(bytes, start = 0, end = bytes.length) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = readUint32(bytes, pos);
    const type = readType(bytes, pos + 4);
    let headerSize = 8;

    if (size === 1) {
      if (pos + 16 > end) break;
      size = readUint64(bytes, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }

    if (size < headerSize || pos + size > end) {
      break;
    }

    boxes.push({
      type,
      start: pos,
      headerSize,
      dataStart: pos + headerSize,
      end: pos + size,
      size
    });
    pos += size;
  }
  return boxes;
}

function findChildBox(bytes, parent, type) {
  const children = iterateBoxes(bytes, parent.dataStart, parent.end);
  return children.find((b) => b.type === type) || null;
}

function findChildBoxes(bytes, parent, type) {
  const children = iterateBoxes(bytes, parent.dataStart, parent.end);
  return children.filter((b) => b.type === type);
}

/**
 * Check if a Uint8Array looks like valid ISO-BMFF (fMP4 / MP4) data.
 */
export function isIsoBmff(bytes) {
  if (!bytes || bytes.length < 8) return false;
  const type = readType(bytes, 4);
  return type === 'ftyp' || type === 'styp' || type === 'moov' || type === 'moof';
}

/**
 * Concatenate an array of Uint8Arrays into one contiguous buffer.
 */
export function concatBuffers(chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Parse an fMP4 segment stream (array of Uint8Array chunks: [init, seg1, seg2, ...])
 * into normalized track objects ready for buildStandardMp4().
 */
export function parseFmp4Stream(chunks) {
  if (!chunks || chunks.length === 0) return [];

  // Map trackId -> track state
  const tracksById = new Map();
  const trexDefaults = new Map();

  for (const rawChunk of chunks) {
    if (!rawChunk || rawChunk.byteLength < 8) continue;
    const boxes = iterateBoxes(rawChunk, 0, rawChunk.byteLength);

    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i];

      if (box.type === 'moov') {
        // Parse mvex -> trex defaults first
        const mvex = findChildBox(rawChunk, box, 'mvex');
        if (mvex) {
          for (const trex of findChildBoxes(rawChunk, mvex, 'trex')) {
            const p = trex.dataStart;
            if (p + 24 <= trex.end) {
              const trackId = readUint32(rawChunk, p + 4);
              trexDefaults.set(trackId, {
                defaultSampleDescriptionIndex: readUint32(rawChunk, p + 8),
                defaultSampleDuration: readUint32(rawChunk, p + 12),
                defaultSampleSize: readUint32(rawChunk, p + 16),
                defaultSampleFlags: readUint32(rawChunk, p + 20)
              });
            }
          }
        }

        // Parse each trak
        for (const trak of findChildBoxes(rawChunk, box, 'trak')) {
          const parsedTrack = parseTrakBox(rawChunk, trak);
          if (!parsedTrack) continue;
          if (parsedTrack.handlerType !== 'vide' && parsedTrack.handlerType !== 'soun') {
            continue; // skip subtitle/metadata tracks inside fMP4
          }
          if (!tracksById.has(parsedTrack.sourceTrackId)) {
            tracksById.set(parsedTrack.sourceTrackId, parsedTrack);
          }
        }
      } else if (box.type === 'moof') {
        // Find matching mdat box (usually immediately following moof)
        let mdat = null;
        for (let j = i + 1; j < boxes.length; j += 1) {
          if (boxes[j].type === 'mdat') {
            mdat = boxes[j];
            break;
          }
          if (boxes[j].type === 'moof') break;
        }
        if (!mdat) continue;

        parseMoofSamples(rawChunk, box, mdat, tracksById, trexDefaults);
      }
    }
  }

  return Array.from(tracksById.values()).filter((t) => t.samples.length > 0);
}

function parseTrakBox(bytes, trak) {
  const tkhd = findChildBox(bytes, trak, 'tkhd');
  const mdia = findChildBox(bytes, trak, 'mdia');
  if (!tkhd || !mdia) return null;

  // tkhd
  const tkhdVersion = bytes[tkhd.dataStart];
  let sourceTrackId = 1;
  let widthFixed = 0;
  let heightFixed = 0;
  let volume = 0;

  if (tkhdVersion === 1) {
    sourceTrackId = readUint32(bytes, tkhd.dataStart + 20);
    volume = readUint16(bytes, tkhd.dataStart + 44);
    widthFixed = readUint32(bytes, tkhd.dataStart + 84);
    heightFixed = readUint32(bytes, tkhd.dataStart + 88);
  } else {
    sourceTrackId = readUint32(bytes, tkhd.dataStart + 12);
    volume = readUint16(bytes, tkhd.dataStart + 32);
    widthFixed = readUint32(bytes, tkhd.dataStart + 72);
    heightFixed = readUint32(bytes, tkhd.dataStart + 76);
  }

  // mdhd
  const mdhd = findChildBox(bytes, mdia, 'mdhd');
  if (!mdhd) return null;
  const mdhdVersion = bytes[mdhd.dataStart];
  let timescale = 90000;
  let language = 0x55c4; // 'und'

  if (mdhdVersion === 1) {
    timescale = readUint32(bytes, mdhd.dataStart + 20) || 90000;
    language = readUint16(bytes, mdhd.dataStart + 32);
  } else {
    timescale = readUint32(bytes, mdhd.dataStart + 12) || 90000;
    language = readUint16(bytes, mdhd.dataStart + 20);
  }

  // hdlr
  const hdlr = findChildBox(bytes, mdia, 'hdlr');
  if (!hdlr || hdlr.dataStart + 12 > hdlr.end) return null;
  const handlerType = readType(bytes, hdlr.dataStart + 8);

  // minf -> stbl -> stsd
  const minf = findChildBox(bytes, mdia, 'minf');
  const stbl = minf ? findChildBox(bytes, minf, 'stbl') : null;
  const stsd = stbl ? findChildBox(bytes, stbl, 'stsd') : null;
  if (!stsd) return null;

  // Preserve exact raw stsd bytes (copy slice so source init buffer can be GC'd)
  const stsdBytes = bytes.slice(stsd.start, stsd.end);

  return {
    sourceTrackId,
    handlerType,
    timescale,
    language,
    width: widthFixed >>> 16,
    height: heightFixed >>> 16,
    widthFixed,
    heightFixed,
    volume: handlerType === 'soun' ? (volume || 0x0100) : 0,
    stsdBytes,
    samples: []
  };
}

function parseMoofSamples(bytes, moof, mdat, tracksById, trexDefaults) {
  const trafs = findChildBoxes(bytes, moof, 'traf');
  let mdatFallbackCursor = mdat.dataStart;

  for (const traf of trafs) {
    const tfhd = findChildBox(bytes, traf, 'tfhd');
    if (!tfhd) continue;

    const tfhdFlags =
      (bytes[tfhd.dataStart + 1] << 16) |
      (bytes[tfhd.dataStart + 2] << 8) |
      bytes[tfhd.dataStart + 3];
    let p = tfhd.dataStart + 4;
    const trackId = readUint32(bytes, p);
    p += 4;

    let baseDataOffset = null;
    if (tfhdFlags & 0x000001) {
      baseDataOffset = readUint64(bytes, p);
      p += 8;
    }
    if (tfhdFlags & 0x000002) {
      p += 4; // sample_description_index
    }
    let defaultSampleDuration = null;
    if (tfhdFlags & 0x000008) {
      defaultSampleDuration = readUint32(bytes, p);
      p += 4;
    }
    let defaultSampleSize = null;
    if (tfhdFlags & 0x000010) {
      defaultSampleSize = readUint32(bytes, p);
      p += 4;
    }
    let defaultSampleFlags = null;
    if (tfhdFlags & 0x000020) {
      defaultSampleFlags = readUint32(bytes, p);
      p += 4;
    }

    const defaultBaseIsMoof = Boolean(tfhdFlags & 0x020000);
    const track = tracksById.get(trackId);
    if (!track) continue;

    const trex = trexDefaults.get(trackId) || {};
    const fallbackDuration =
      defaultSampleDuration ?? trex.defaultSampleDuration ?? (track.handlerType === 'soun' ? 1024 : 3000);
    const fallbackSize = defaultSampleSize ?? trex.defaultSampleSize ?? 0;
    const fallbackFlags = defaultSampleFlags ?? trex.defaultSampleFlags ?? 0;

    const truns = findChildBoxes(bytes, traf, 'trun');
    for (const trun of truns) {
      const trunVersion = bytes[trun.dataStart];
      const trunFlags =
        (bytes[trun.dataStart + 1] << 16) |
        (bytes[trun.dataStart + 2] << 8) |
        bytes[trun.dataStart + 3];

      let tp = trun.dataStart + 4;
      const sampleCount = readUint32(bytes, tp);
      tp += 4;

      let dataOffset = null;
      if (trunFlags & 0x000001) {
        dataOffset = readInt32(bytes, tp);
        tp += 4;
      }

      let firstSampleFlags = null;
      if (trunFlags & 0x000004) {
        firstSampleFlags = readUint32(bytes, tp);
        tp += 4;
      }

      const hasDuration = Boolean(trunFlags & 0x000100);
      const hasSize = Boolean(trunFlags & 0x000200);
      const hasFlags = Boolean(trunFlags & 0x000400);
      const hasCts = Boolean(trunFlags & 0x000800);

      let cursor;
      if (dataOffset !== null) {
        const base =
          baseDataOffset !== null
            ? baseDataOffset
            : (defaultBaseIsMoof ? moof.start : moof.start);
        cursor = base + dataOffset;
        if (cursor < mdat.dataStart || cursor >= mdat.end) {
          cursor = mdatFallbackCursor;
        }
      } else {
        cursor = mdatFallbackCursor;
      }

      for (let s = 0; s < sampleCount; s += 1) {
        const duration = hasDuration ? readUint32(bytes, tp) : fallbackDuration;
        if (hasDuration) tp += 4;

        const size = hasSize ? readUint32(bytes, tp) : fallbackSize;
        if (hasSize) tp += 4;

        let flags = fallbackFlags;
        if (hasFlags) {
          flags = readUint32(bytes, tp);
          tp += 4;
        } else if (s === 0 && firstSampleFlags !== null) {
          flags = firstSampleFlags;
        }

        let cts = 0;
        if (hasCts) {
          cts = trunVersion === 0 ? readUint32(bytes, tp) : readInt32(bytes, tp);
          tp += 4;
        }

        if (size <= 0 || cursor + size > mdat.end) {
          cursor += Math.max(0, size);
          continue;
        }

        const isNonSync = (flags & 0x00010000) !== 0;
        const sampleDependsOn = (flags >>> 24) & 0x03;
        const isSync = sampleDependsOn === 2 || !isNonSync;

        track.samples.push({
          data: bytes.subarray(cursor, cursor + size),
          duration: duration > 0 ? duration : fallbackDuration,
          size,
          cts,
          isSync
        });

        cursor += size;
      }

      mdatFallbackCursor = Math.max(mdatFallbackCursor, cursor);
    }
  }
}

// ---------------------------------------------------------------------------
// Standard MP4 Box Builders
// ---------------------------------------------------------------------------

function makeBox(type, ...payloads) {
  let total = 8;
  for (const p of payloads) total += p.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  writeUint32(view, 0, total);
  writeAscii(out, 4, type);
  let pos = 8;
  for (const p of payloads) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function makeFullBox(type, version, flags, ...payloads) {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return makeBox(type, header, ...payloads);
}

function buildFtyp(isAudioOnly) {
  const payload = new Uint8Array(24);
  const view = new DataView(payload.buffer);
  writeAscii(payload, 0, isAudioOnly ? 'M4A ' : 'isom');
  writeUint32(view, 4, 512);
  writeAscii(payload, 8, 'isom');
  writeAscii(payload, 12, 'iso2');
  writeAscii(payload, 16, isAudioOnly ? 'M4A ' : 'avc1');
  writeAscii(payload, 20, 'mp41');
  return makeBox('ftyp', payload);
}

function buildMvhd(movieTimescale, movieDuration, nextTrackId) {
  const use64 = movieDuration > 0xffffffff;
  if (use64) {
    const p = new Uint8Array(108);
    const v = new DataView(p.buffer);
    writeUint32(v, 16, movieTimescale);
    writeUint64(v, 20, movieDuration);
    writeUint32(v, 28, 0x00010000); // rate 1.0
    writeUint16(v, 32, 0x0100);     // volume 1.0
    writeUint32(v, 44, 0x00010000); // unity matrix
    writeUint32(v, 60, 0x00010000);
    writeUint32(v, 76, 0x40000000);
    writeUint32(v, 104, nextTrackId);
    return makeFullBox('mvhd', 1, 0, p);
  }
  const p = new Uint8Array(96);
  const v = new DataView(p.buffer);
  writeUint32(v, 8, movieTimescale);
  writeUint32(v, 12, movieDuration);
  writeUint32(v, 16, 0x00010000); // rate 1.0
  writeUint16(v, 20, 0x0100);     // volume 1.0
  writeUint32(v, 32, 0x00010000); // unity matrix
  writeUint32(v, 48, 0x00010000);
  writeUint32(v, 64, 0x40000000);
  writeUint32(v, 92, nextTrackId);
  return makeFullBox('mvhd', 0, 0, p);
}

function buildTkhd(trackId, movieDuration, track) {
  const use64 = movieDuration > 0xffffffff;
  const isAudio = track.handlerType === 'soun';
  const widthFixed = isAudio ? 0 : (track.widthFixed || ((track.width || 0) << 16));
  const heightFixed = isAudio ? 0 : (track.heightFixed || ((track.height || 0) << 16));

  if (use64) {
    const p = new Uint8Array(92);
    const v = new DataView(p.buffer);
    writeUint32(v, 16, trackId);
    writeUint64(v, 24, movieDuration);
    writeUint16(v, 44, isAudio ? 0x0100 : 0);
    writeUint32(v, 48, 0x00010000);
    writeUint32(v, 64, 0x00010000);
    writeUint32(v, 80, 0x40000000);
    writeUint32(v, 84, widthFixed);
    writeUint32(v, 88, heightFixed);
    return makeFullBox('tkhd', 1, 0x000003, p);
  }

  const p = new Uint8Array(80);
  const v = new DataView(p.buffer);
  writeUint32(v, 8, trackId);
  writeUint32(v, 16, movieDuration);
  writeUint16(v, 32, isAudio ? 0x0100 : 0);
  writeUint32(v, 36, 0x00010000);
  writeUint32(v, 52, 0x00010000);
  writeUint32(v, 68, 0x40000000);
  writeUint32(v, 72, widthFixed);
  writeUint32(v, 76, heightFixed);
  return makeFullBox('tkhd', 0, 0x000003, p);
}

function buildMdhd(timescale, duration, language = 0x55c4) {
  const use64 = duration > 0xffffffff;
  if (use64) {
    const p = new Uint8Array(32);
    const v = new DataView(p.buffer);
    writeUint32(v, 16, timescale);
    writeUint64(v, 20, duration);
    writeUint16(v, 28, language);
    return makeFullBox('mdhd', 1, 0, p);
  }
  const p = new Uint8Array(20);
  const v = new DataView(p.buffer);
  writeUint32(v, 8, timescale);
  writeUint32(v, 12, duration);
  writeUint16(v, 16, language);
  return makeFullBox('mdhd', 0, 0, p);
}

function buildHdlr(handlerType) {
  const name = handlerType === 'soun' ? 'SoundHandler\0' : 'VideoHandler\0';
  const p = new Uint8Array(20 + name.length);
  writeAscii(p, 4, handlerType);
  writeAscii(p, 20, name);
  return makeFullBox('hdlr', 0, 0, p);
}

function buildVmhd() {
  return makeFullBox('vmhd', 0, 1, new Uint8Array(8));
}

function buildSmhd() {
  return makeFullBox('smhd', 0, 0, new Uint8Array(4));
}

function buildDinf() {
  const urlBox = makeFullBox('url ', 0, 1);
  const countBuf = new Uint8Array(4);
  writeUint32(new DataView(countBuf.buffer), 0, 1);
  const dref = makeFullBox('dref', 0, 0, countBuf, urlBox);
  return makeBox('dinf', dref);
}

function buildStts(samples) {
  const entries = [];
  for (const s of samples) {
    const dur = Math.max(1, Math.round(s.duration));
    if (entries.length > 0 && entries[entries.length - 1].delta === dur) {
      entries[entries.length - 1].count += 1;
    } else {
      entries.push({ count: 1, delta: dur });
    }
  }
  const p = new Uint8Array(4 + entries.length * 8);
  const v = new DataView(p.buffer);
  writeUint32(v, 0, entries.length);
  let pos = 4;
  for (const e of entries) {
    writeUint32(v, pos, e.count);
    writeUint32(v, pos + 4, e.delta);
    pos += 8;
  }
  return makeFullBox('stts', 0, 0, p);
}

function buildCtts(samples) {
  let hasNonZero = false;
  let hasNegative = false;
  const entries = [];
  for (const s of samples) {
    const cts = Math.round(s.cts || 0);
    if (cts !== 0) hasNonZero = true;
    if (cts < 0) hasNegative = true;
    if (entries.length > 0 && entries[entries.length - 1].offset === cts) {
      entries[entries.length - 1].count += 1;
    } else {
      entries.push({ count: 1, offset: cts });
    }
  }
  if (!hasNonZero) return null;

  const p = new Uint8Array(4 + entries.length * 8);
  const v = new DataView(p.buffer);
  writeUint32(v, 0, entries.length);
  let pos = 4;
  for (const e of entries) {
    writeUint32(v, pos, e.count);
    if (hasNegative) {
      writeInt32(v, pos + 4, e.offset);
    } else {
      writeUint32(v, pos + 4, e.offset);
    }
    pos += 8;
  }
  return makeFullBox('ctts', hasNegative ? 1 : 0, 0, p);
}

function buildStss(samples) {
  const syncIndices = [];
  for (let i = 0; i < samples.length; i += 1) {
    if (samples[i].isSync) syncIndices.push(i + 1); // 1-based
  }
  if (syncIndices.length === 0 || syncIndices.length === samples.length) {
    return null;
  }
  const p = new Uint8Array(4 + syncIndices.length * 4);
  const v = new DataView(p.buffer);
  writeUint32(v, 0, syncIndices.length);
  for (let i = 0; i < syncIndices.length; i += 1) {
    writeUint32(v, 4 + i * 4, syncIndices[i]);
  }
  return makeFullBox('stss', 0, 0, p);
}

function buildStsc(chunks) {
  // Run-length encode consecutive chunks that share the same samplesPerChunk
  const entries = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const spc = chunks[i].sampleCount;
    if (entries.length === 0 || entries[entries.length - 1].samplesPerChunk !== spc) {
      entries.push({ firstChunk: i + 1, samplesPerChunk: spc, descIndex: 1 });
    }
  }
  const p = new Uint8Array(4 + entries.length * 12);
  const v = new DataView(p.buffer);
  writeUint32(v, 0, entries.length);
  let pos = 4;
  for (const e of entries) {
    writeUint32(v, pos, e.firstChunk);
    writeUint32(v, pos + 4, e.samplesPerChunk);
    writeUint32(v, pos + 8, e.descIndex);
    pos += 12;
  }
  return makeFullBox('stsc', 0, 0, p);
}

function buildStsz(samples) {
  const p = new Uint8Array(8 + samples.length * 4);
  const v = new DataView(p.buffer);
  writeUint32(v, 0, 0); // variable sample sizes
  writeUint32(v, 4, samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    writeUint32(v, 8 + i * 4, samples[i].size);
  }
  return makeFullBox('stsz', 0, 0, p);
}

function buildChunkOffsetBox(chunks, mdatPayloadOffset, use64) {
  if (use64) {
    const p = new Uint8Array(4 + chunks.length * 8);
    const v = new DataView(p.buffer);
    writeUint32(v, 0, chunks.length);
    for (let i = 0; i < chunks.length; i += 1) {
      writeUint64(v, 4 + i * 8, mdatPayloadOffset + chunks[i].relativeOffset);
    }
    return makeFullBox('co64', 0, 0, p);
  }
  const p = new Uint8Array(4 + chunks.length * 4);
  const v = new DataView(p.buffer);
  writeUint32(v, 0, chunks.length);
  for (let i = 0; i < chunks.length; i += 1) {
    writeUint32(v, 4 + i * 4, mdatPayloadOffset + chunks[i].relativeOffset);
  }
  return makeFullBox('stco', 0, 0, p);
}

/**
 * Build a complete, standard non-fragmented MP4 file from normalized tracks.
 * Returns { parts: Uint8Array[], totalBytes: number, isAudioOnly: boolean }.
 * `parts` can be passed straight to `new Blob(parts, { type: 'video/mp4' })` with zero extra copying.
 */
export function buildStandardMp4(tracks) {
  const validTracks = tracks.filter((t) => t && t.samples && t.samples.length > 0 && t.stsdBytes);
  if (validTracks.length === 0) {
    throw new Error('No media samples available to mux into MP4.');
  }

  // Sort video tracks first, audio tracks second
  validTracks.sort((a, b) => {
    const rank = (t) => (t.handlerType === 'vide' ? 0 : 1);
    return rank(a) - rank(b);
  });

  const isAudioOnly = validTracks.every((t) => t.handlerType === 'soun');
  const movieTimescale = 1000;

  // Group each track's samples into ~1-second chunks and interleave in mdat
  const perTrackChunks = validTracks.map((track) => {
    const targetChunkDur = track.timescale || 1000;
    const chunks = [];
    let currentSamples = [];
    let currentDur = 0;
    let currentTimeSec = 0;
    let totalDuration = 0;

    for (const s of track.samples) {
      if (currentSamples.length === 0) {
        currentTimeSec = totalDuration / (track.timescale || 1);
      }
      currentSamples.push(s);
      currentDur += s.duration;
      totalDuration += s.duration;
      if (currentDur >= targetChunkDur) {
        chunks.push({ samples: currentSamples, timeSec: currentTimeSec, sampleCount: currentSamples.length, relativeOffset: 0 });
        currentSamples = [];
        currentDur = 0;
      }
    }
    if (currentSamples.length > 0) {
      chunks.push({ samples: currentSamples, timeSec: currentTimeSec, sampleCount: currentSamples.length, relativeOffset: 0 });
    }

    return { track, chunks, totalDuration };
  });

  // Interleave all chunks by timestamp so players read audio+video smoothly without seeking
  const allChunks = [];
  for (let ti = 0; ti < perTrackChunks.length; ti += 1) {
    for (const c of perTrackChunks[ti].chunks) {
      allChunks.push({ trackIndex: ti, chunk: c });
    }
  }
  allChunks.sort((a, b) => (a.chunk.timeSec - b.chunk.timeSec) || (a.trackIndex - b.trackIndex));

  const mdatParts = [];
  let mdatPayloadBytes = 0;
  for (const entry of allChunks) {
    entry.chunk.relativeOffset = mdatPayloadBytes;
    for (const s of entry.chunk.samples) {
      mdatParts.push(s.data);
      mdatPayloadBytes += s.data.byteLength;
    }
  }

  let movieDuration = 0;
  for (const item of perTrackChunks) {
    const durMs = Math.round((item.totalDuration / (item.track.timescale || 1)) * movieTimescale);
    if (durMs > movieDuration) movieDuration = durMs;
  }

  const ftyp = buildFtyp(isAudioOnly);

  // Use 64-bit offsets if total file might exceed ~4 GB
  const use64 = mdatPayloadBytes > 0xe0000000;
  const mdatHeaderSize = use64 ? 16 : 8;

  const assembleMoov = (mdatPayloadOffset) => {
    const mvhd = buildMvhd(movieTimescale, movieDuration, validTracks.length + 1);
    const trakBoxes = perTrackChunks.map((item, idx) => {
      const trackId = idx + 1;
      const trackDurMs = Math.round((item.totalDuration / (item.track.timescale || 1)) * movieTimescale);
      const tkhd = buildTkhd(trackId, trackDurMs, item.track);
      const mdhd = buildMdhd(item.track.timescale, item.totalDuration, item.track.language);
      const hdlr = buildHdlr(item.track.handlerType);
      const mediaHeader = item.track.handlerType === 'soun' ? buildSmhd() : buildVmhd();
      const dinf = buildDinf();

      const stblChildren = [
        item.track.stsdBytes,
        buildStts(item.track.samples)
      ];
      const ctts = buildCtts(item.track.samples);
      if (ctts) stblChildren.push(ctts);
      if (item.track.handlerType === 'vide') {
        const stss = buildStss(item.track.samples);
        if (stss) stblChildren.push(stss);
      }
      stblChildren.push(buildStsc(item.chunks));
      stblChildren.push(buildStsz(item.track.samples));
      stblChildren.push(buildChunkOffsetBox(item.chunks, mdatPayloadOffset, use64));

      const stbl = makeBox('stbl', ...stblChildren);
      const minf = makeBox('minf', mediaHeader, dinf, stbl);
      const mdia = makeBox('mdia', mdhd, hdlr, minf);
      return makeBox('trak', tkhd, mdia);
    });

    return makeBox('moov', mvhd, ...trakBoxes);
  };

  // Pass 1: measure exact moov size
  const probeMoov = assembleMoov(0);
  const mdatPayloadOffset = ftyp.byteLength + probeMoov.byteLength + mdatHeaderSize;

  // Pass 2: write exact absolute file byte offsets into stco/co64
  const moov = assembleMoov(mdatPayloadOffset);

  const mdatHeader = new Uint8Array(mdatHeaderSize);
  const mdatView = new DataView(mdatHeader.buffer);
  if (use64) {
    writeUint32(mdatView, 0, 1);
    writeAscii(mdatHeader, 4, 'mdat');
    writeUint64(mdatView, 8, mdatPayloadBytes + 16);
  } else {
    writeUint32(mdatView, 0, mdatPayloadBytes + 8);
    writeAscii(mdatHeader, 4, 'mdat');
  }

  return {
    parts: [ftyp, moov, mdatHeader, ...mdatParts],
    totalBytes: ftyp.byteLength + moov.byteLength + mdatHeader.byteLength + mdatPayloadBytes,
    isAudioOnly
  };
}

/**
 * Convenience: mux one or two fMP4 streams (e.g. videoChunks + optional audioChunks)
 * into a single standard MP4.
 */
export function muxFmp4Streams(videoChunks, audioChunks = null) {
  const tracks = [];
  if (videoChunks && videoChunks.length > 0) {
    tracks.push(...parseFmp4Stream(videoChunks));
  }
  if (audioChunks && audioChunks.length > 0) {
    tracks.push(...parseFmp4Stream(audioChunks));
  }
  return buildStandardMp4(tracks);
}

/**
 * Quick guard to detect accidental HTML/WebVTT/M3U8 text responses masquerading as media.
 */
export function looksLikeTextPayload(bytes) {
  if (!bytes || bytes.byteLength < 6) return false;
  const head = textDecoder.decode(bytes.subarray(0, Math.min(64, bytes.byteLength))).trimStart();
  return (
    head.startsWith('WEBVTT') ||
    head.startsWith('#EXTM3U') ||
    head.startsWith('<!DOCTYPE') ||
    head.startsWith('<html') ||
    head.startsWith('<HTML') ||
    head.startsWith('<?xml')
  );
}
