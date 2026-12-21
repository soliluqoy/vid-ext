/**
 * Pure-JS HLS (.m3u8) Master & Media Playlist Parser (RFC 8216).
 * Supports:
 * - Master playlists with #EXT-X-STREAM-INF and #EXT-X-MEDIA (AUDIO / SUBTITLES)
 * - Media playlists with #EXT-X-MAP (fMP4 init) and #EXT-X-BYTERANGE
 * - Automatic detection of subtitle, I-frame-only, and audio-only playlists
 * - Explicit flagging of encrypted / DRM playlists (#EXT-X-KEY / #EXT-X-SESSION-KEY)
 */

/**
 * Parse comma-separated HLS attribute lists (e.g., BANDWIDTH=2500000,RESOLUTION=1920x1080,NAME="1080p").
 */
export function parseAttributes(attrString) {
  const attrs = {};
  if (!attrString) return attrs;

  const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let match;
  while ((match = regex.exec(attrString)) !== null) {
    const key = match[1];
    const value = match[3] !== undefined ? match[3] : match[4];
    attrs[key] = value;
  }
  return attrs;
}

/**
 * Resolve a relative segment or playlist URI against its parent playlist URL.
 */
export function resolveUri(uri, baseUrl) {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return uri;
  }
}

/**
 * Parse an HLS BYTERANGE value ("length@offset" or "length").
 * Returns { start, end, length } where start/end are inclusive byte indices.
 */
export function parseByteRange(rawRange, previousEnd = -1) {
  if (!rawRange || typeof rawRange !== 'string') return null;
  const trimmed = rawRange.trim().replace(/^"|"$/g, '');
  const [lenStr, offStr] = trimmed.split('@');
  const length = Number(lenStr);
  if (!Number.isFinite(length) || length <= 0) return null;

  const start = offStr !== undefined && offStr !== ''
    ? Number(offStr)
    : (previousEnd >= 0 ? previousEnd + 1 : 0);
  if (!Number.isFinite(start) || start < 0) return null;

  return {
    start,
    end: start + length - 1,
    length
  };
}

/**
 * Parse an HLS (.m3u8) playlist text into either a master playlist or a media playlist.
 */
export function parseM3u8(text, baseUrl) {
  if (!text || typeof text !== 'string') {
    throw new Error('Empty playlist');
  }

  const lines = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (!lines.some((line) => line.startsWith('#EXTM3U'))) {
    throw new Error('Not a valid HLS (#EXTM3U) playlist');
  }

  const isMaster = lines.some((line) => line.startsWith('#EXT-X-STREAM-INF'));

  if (isMaster) {
    return parseMasterPlaylist(lines, baseUrl);
  }
  return parseMediaPlaylist(lines, baseUrl);
}

function parseMasterPlaylist(lines, baseUrl) {
  const variants = [];
  const audioGroups = new Map();
  const childUris = new Set();
  let encrypted = false;
  let encryptionMethod = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-SESSION-KEY:'.length));
      if (attrs.METHOD && attrs.METHOD !== 'NONE') {
        encrypted = true;
        encryptionMethod = attrs.METHOD;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const resolved = attrs.URI ? resolveUri(attrs.URI, baseUrl) : null;
      if (resolved) childUris.add(resolved);

      if (attrs.TYPE === 'AUDIO' && attrs['GROUP-ID'] && resolved) {
        const groupId = attrs['GROUP-ID'];
        if (!audioGroups.has(groupId)) {
          audioGroups.set(groupId, []);
        }
        audioGroups.get(groupId).push({
          name: attrs.NAME || attrs.LANGUAGE || 'Audio',
          language: attrs.LANGUAGE || '',
          isDefault: attrs.DEFAULT === 'YES' || attrs.AUTOSELECT === 'YES',
          uri: resolved
        });
      }
      continue;
    }

    if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-I-FRAME-STREAM-INF:'.length));
      if (attrs.URI) {
        childUris.add(resolveUri(attrs.URI, baseUrl));
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx].startsWith('#')) {
        nextIdx += 1;
      }
      if (nextIdx < lines.length) {
        const uri = resolveUri(lines[nextIdx], baseUrl);
        childUris.add(uri);
        const bandwidth = Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0);
        const resolution = attrs.RESOLUTION || '';
        let width = 0;
        let height = 0;
        if (resolution.includes('x')) {
          const [w, h] = resolution.split('x').map(Number);
          if (Number.isFinite(w) && Number.isFinite(h)) {
            width = w;
            height = h;
          }
        }
        const audioGroup = attrs.AUDIO || null;
        variants.push({
          uri,
          bandwidth,
          resolution,
          width,
          height,
          codecs: attrs.CODECS || '',
          frameRate: attrs['FRAME-RATE'] ? Number(attrs['FRAME-RATE']) : null,
          audioGroup,
          audioUri: null,
          audioName: '',
          hasSeparateAudio: false,
          label: buildVariantLabel({ width, height, resolution, bandwidth })
        });
        i = nextIdx;
      }
    }
  }

  // Resolve audio renditions AFTER full pass (EXT-X-MEDIA may appear before or after STREAM-INF)
  for (const v of variants) {
    if (v.audioGroup && audioGroups.has(v.audioGroup)) {
      const renditions = audioGroups.get(v.audioGroup);
      const chosen = renditions.find((r) => r.isDefault) || renditions[0];
      if (chosen) {
        v.hasSeparateAudio = true;
        v.audioUri = chosen.uri;
        v.audioName = chosen.name;
      }
    }
  }

  // Sort highest resolution / bandwidth first (use max pixel dimension for portrait videos like 1080x1440)
  variants.sort((a, b) => {
    const areaDiff = (b.width * b.height) - (a.width * a.height);
    if (areaDiff !== 0) return areaDiff;
    return b.bandwidth - a.bandwidth;
  });

  return {
    type: 'master',
    mediaKind: 'video',
    encrypted,
    encryptionMethod,
    variants,
    audioGroups: Object.fromEntries(audioGroups),
    childUris: Array.from(childUris)
  };
}

function parseMediaPlaylist(lines, baseUrl) {
  const segments = [];
  let initSegment = null;
  let totalDuration = 0;
  let pendingDuration = 0;
  let pendingByteRange = null;
  let lastByteRangeEnd = -1;
  let encrypted = false;
  let encryptionMethod = null;
  let isLive = true;
  let isIFramesOnly = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-ENDLIST')) {
      isLive = false;
      continue;
    }

    if (line.startsWith('#EXT-X-I-FRAMES-ONLY')) {
      isIFramesOnly = true;
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      if (attrs.METHOD && attrs.METHOD !== 'NONE') {
        encrypted = true;
        encryptionMethod = attrs.METHOD;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        const range = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, -1) : null;
        initSegment = {
          url: resolveUri(attrs.URI, baseUrl),
          byteRange: range
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const rangeStr = line.slice('#EXT-X-BYTERANGE:'.length);
      pendingByteRange = parseByteRange(rangeStr, lastByteRangeEnd);
      if (pendingByteRange) {
        lastByteRangeEnd = pendingByteRange.end;
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const durationStr = line.slice('#EXTINF:'.length).split(',')[0];
      const dur = parseFloat(durationStr);
      pendingDuration = Number.isFinite(dur) ? dur : 0;
      continue;
    }

    if (!line.startsWith('#')) {
      segments.push({
        url: resolveUri(line, baseUrl),
        duration: pendingDuration,
        byteRange: pendingByteRange
      });
      totalDuration += pendingDuration;
      pendingDuration = 0;
      pendingByteRange = null;
    }
  }

  const firstSegUrl = segments[0]?.url || '';
  const mediaKind = classifyMediaPlaylistKind({
    baseUrl,
    firstSegUrl,
    initUrl: initSegment?.url || '',
    isIFramesOnly
  });

  const isFmp4 =
    Boolean(initSegment) ||
    /\.(m4s|mp4|m4a|m4v|m4f|cmfv|cmfa)(\?|$)/i.test(firstSegUrl);

  let containerExt = isFmp4 ? 'mp4' : 'ts';
  if (mediaKind === 'audio' && isFmp4) containerExt = 'm4a';
  else if (mediaKind === 'audio' && /\.aac(\?|$)/i.test(firstSegUrl)) containerExt = 'aac';
  else if (mediaKind === 'subtitle') containerExt = 'vtt';

  return {
    type: 'media',
    mediaKind,
    encrypted,
    encryptionMethod,
    isLive,
    isIFramesOnly,
    isFmp4,
    totalDuration,
    initSegment,
    initSegmentUrl: initSegment?.url || null,
    containerExt,
    segments
  };
}

function classifyMediaPlaylistKind({ baseUrl, firstSegUrl, initUrl, isIFramesOnly }) {
  if (isIFramesOnly) return 'iframe';
  if (/\.(vtt|webvtt|srt|ttml|xml)(\?|$)/i.test(firstSegUrl)) return 'subtitle';
  if (/\.(jpg|jpeg|png|webp)(\?|$)/i.test(firstSegUrl)) return 'image';

  // Common CDN conventions for subtitle / audio-only playlists (e.g. twimg /pl/s0/ or /mp4a/)
  const combined = `${baseUrl || ''} ${initUrl || ''} ${firstSegUrl || ''}`;
  if (/\/(mp4a|audio|aac)\//i.test(combined) || /\.(m4a|aac|mp3|opus|cmfa)(\?|$)/i.test(firstSegUrl)) {
    return 'audio';
  }
  return 'video';
}

function buildVariantLabel({ width, height, resolution, bandwidth }) {
  const parts = [];
  if (width > 0 && height > 0) {
    // Show "1080x1440" for vertical videos or "1080p" for standard landscape
    parts.push(height > width ? `${width}x${height}` : `${height}p`);
  } else if (resolution) {
    parts.push(resolution);
  }
  if (bandwidth > 0) {
    const mbps = bandwidth / 1_000_000;
    parts.push(mbps >= 1 ? `${mbps.toFixed(1)} Mbps` : `${Math.round(bandwidth / 1000)} kbps`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Stream';
}

/**
 * Inspect a DASH (.mpd) XML string for DRM ContentProtection markers.
 */
export function inspectDashManifest(xmlText) {
  if (!xmlText || typeof xmlText !== 'string') {
    return { drmProtected: false };
  }
  const drmProtected = /<ContentProtection\b/i.test(xmlText);
  return { drmProtected };
}
