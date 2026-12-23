/**
 * Shared media classification, URL parsing, filename sanitization, and formatting helpers.
 * Pure ES module so it runs in Chrome MV3 service worker, popup, offscreen, and Node tests.
 */

export const DIRECT_VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'avi', 'flv', '3gp'
]);

export const DIRECT_AUDIO_EXTENSIONS = new Set([
  'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'weba'
]);

export const HLS_EXTENSIONS = new Set(['m3u8', 'm3u']);
export const DASH_EXTENSIONS = new Set(['mpd']);

// Individual streaming segments that should not clutter the detected media list
export const IGNORED_SEGMENT_EXTENSIONS = new Set([
  'ts', 'm4s', 'm4f', 'cmfv', 'cmfa', 'vtt', 'srt', 'ttml', 'key', 'webvtt'
]);

const MIME_TO_EXT = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/ogg': 'ogv',
  'video/x-flv': 'flv',
  'video/3gpp': '3gp',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/webm': 'weba',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'application/vnd.apple.mpegurl': 'm3u8',
  'application/x-mpegurl': 'm3u8',
  'audio/mpegurl': 'm3u8',
  'audio/x-mpegurl': 'm3u8',
  'application/dash+xml': 'mpd'
};

/**
 * Extract lowercase file extension from a URL pathname (ignoring query & hash).
 */
export function getUrlExtension(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname || '';
    const lastSegment = pathname.split('/').pop() || '';
    const dotIndex = lastSegment.lastIndexOf('.');
    if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) {
      return '';
    }
    return lastSegment.slice(dotIndex + 1).toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Inspect query parameters for format hints (e.g. ?mime=video/mp4 or ?format=m3u8).
 */
function getQueryMimeHint(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const mimeParam = parsed.searchParams.get('mime') || parsed.searchParams.get('type') || '';
    if (mimeParam && /^(video|audio)\//i.test(mimeParam)) {
      return normalizeMime(mimeParam);
    }
    const fmt = (parsed.searchParams.get('format') || '').toLowerCase();
    if (fmt === 'm3u8' || fmt === 'hls') return 'application/vnd.apple.mpegurl';
    if (fmt === 'mpd' || fmt === 'dash') return 'application/dash+xml';
  } catch {
    // ignore
  }
  return '';
}

/**
 * Normalize Content-Type header (strip parameters like "; codecs=...").
 */
export function normalizeMime(contentType) {
  if (!contentType || typeof contentType !== 'string') return '';
  return contentType.split(';')[0].trim().toLowerCase();
}

/**
 * Parse total byte length from Content-Range ("bytes 0-1023/999999") or Content-Length.
 */
export function parseTotalSize(contentRange, contentLength) {
  if (contentRange && typeof contentRange === 'string') {
    const match = contentRange.match(/\/(\d+)\s*$/);
    if (match) {
      const total = Number(match[1]);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  if (contentLength !== undefined && contentLength !== null && contentLength !== '') {
    const len = Number(contentLength);
    if (Number.isFinite(len) && len > 0) return len;
  }
  return 0;
}

/**
 * Classify a network response or DOM media URL.
 * Returns null if the resource is not a downloadable/streamable media item.
 */
export function classifyMedia({ url, contentType = '', size = 0, statusCode = 200 }) {
  if (!url || typeof url !== 'string') return null;
  if (!/^https?:\/\//i.test(url)) return null;
  if (statusCode && (statusCode < 200 || statusCode >= 300)) return null;

  const rawMime = normalizeMime(contentType);
  const mime =
    rawMime && rawMime !== 'application/octet-stream' && rawMime !== 'binary/octet-stream'
      ? rawMime
      : (getQueryMimeHint(url) || rawMime);
  const ext = getUrlExtension(url);

  // Skip raw HLS/DASH chunk files so the list stays clean
  if (IGNORED_SEGMENT_EXTENSIONS.has(ext) || mime === 'video/mp2t') {
    return null;
  }

  // Skip tiny DASH/fMP4 byte-range segment URLs that embed "seg-" or "chunk-" in query/path
  if (/[/_-](init|seg|chunk)[_-]?\d+\.mp4(\?|$)/i.test(url)) {
    return null;
  }

  // HLS Playlist
  if (
    HLS_EXTENSIONS.has(ext) ||
    mime === 'application/vnd.apple.mpegurl' ||
    mime === 'application/x-mpegurl' ||
    mime === 'audio/mpegurl' ||
    mime === 'audio/x-mpegurl'
  ) {
    return {
      kind: 'hls',
      ext: 'm3u8',
      mime: mime || 'application/vnd.apple.mpegurl',
      label: 'HLS'
    };
  }

  // DASH Manifest
  if (DASH_EXTENSIONS.has(ext) || mime === 'application/dash+xml') {
    return {
      kind: 'dash',
      ext: 'mpd',
      mime: mime || 'application/dash+xml',
      label: 'DASH'
    };
  }

  // Direct Video
  if (DIRECT_VIDEO_EXTENSIONS.has(ext) || (mime.startsWith('video/') && mime !== 'video/mp2t')) {
    if (size > 0 && size < 50 * 1024) return null;
    const resolvedExt = DIRECT_VIDEO_EXTENSIONS.has(ext) ? ext : (MIME_TO_EXT[mime] || 'mp4');
    return {
      kind: 'video',
      ext: resolvedExt,
      mime: mime || `video/${resolvedExt}`,
      label: resolvedExt.toUpperCase()
    };
  }

  // Direct Audio
  if (DIRECT_AUDIO_EXTENSIONS.has(ext) || mime.startsWith('audio/')) {
    if (size > 0 && size < 10 * 1024) return null;
    const resolvedExt = DIRECT_AUDIO_EXTENSIONS.has(ext) ? ext : (MIME_TO_EXT[mime] || 'mp3');
    return {
      kind: 'audio',
      ext: resolvedExt,
      mime: mime || `audio/${resolvedExt}`,
      label: resolvedExt.toUpperCase()
    };
  }

  return null;
}

/**
 * Sanitize a string for safe cross-platform Chrome download filenames.
 */
export function sanitizeFilename(rawName, ext = 'mp4') {
  const cleanExt = String(ext || 'mp4')
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase() || 'mp4';

  let base = String(rawName || 'video')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  base = base.replace(/[. ]+$/, '');

  const extSuffix = `.${cleanExt}`;
  if (base.toLowerCase().endsWith(extSuffix)) {
    base = base.slice(0, -extSuffix.length).trim();
  }

  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) {
    base = `media-${base}`;
  }

  if (!base) {
    base = 'media';
  }

  if (base.length > 100) {
    base = base.slice(0, 100).trim();
  }

  return `${base}.${cleanExt}`;
}

/**
 * Derive a readable filename stem from a page title or URL pathname.
 */
export function deriveTitle(pageTitle, url) {
  if (pageTitle && typeof pageTitle === 'string' && pageTitle.trim()) {
    return pageTitle.trim();
  }
  try {
    const parsed = new URL(url);
    const segment = decodeURIComponent(parsed.pathname.split('/').pop() || '');
    const stem = segment.replace(/\.[^.]+$/, '').trim();
    if (stem && stem.length > 2) return stem;
    return parsed.hostname;
  } catch {
    return 'media';
  }
}

/**
 * Human-readable byte size formatting.
 */
export function isItemDownloadable(item) {
  if (item.kind === 'hls' && (item.hlsInfo?.encrypted || item.hlsInfo?.isLive)) return false;
  if (item.kind === 'dash' && (!item.dashInfo || item.dashInfo.drmProtected || item.dashInfo.isLive)) return false;
  return true;
}

export function getQueueBadge(jobs) {
  let active = 0;
  let failed = false;
  for (const job of jobs) {
    if (job.status === 'downloading') active++;
    if (job.status === 'error') failed = true;
  }
  if (active) return active > 99 ? '99+' : String(active);
  return failed ? '●' : '';
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const decimals = unitIndex >= 2 ? 1 : 0;
  return `${value.toFixed(decimals)} ${units[unitIndex]}`;
}

/**
 * Human-readable transfer speed formatting (bytes per second).
 */
export function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  return `${formatBytes(bytesPerSec)}/s`;
}

/**
 * Human-readable duration formatting (seconds -> mm:ss or hh:mm:ss).
 */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/**
 * Shorten URL for display without hiding hostname/path context.
 */
export function formatShortUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const path = u.pathname.length > 36 ? `...${u.pathname.slice(-33)}` : u.pathname;
    return `${u.hostname}${path}`;
  } catch {
    return String(rawUrl || '').slice(0, 48);
  }
}

/**
 * Extract candidate media identifiers (long numeric IDs >= 8 digits or UUIDs) from a URL.
 * Used to correlate stream URLs (e.g. amplify_video/<ID>/...) with their matching
 * thumbnail/poster URLs (e.g. amplify_video_thumb/<ID>/...) on multi-video pages.
 */
export function extractMediaIds(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return [];
  const ids = new Set();
  const uuidMatches = rawUrl.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
  if (uuidMatches) {
    for (const u of uuidMatches) ids.add(u.toLowerCase());
  }
  // Use digit boundaries rather than \b so IDs next to "_" (e.g. thumb_1234567890.jpg) also match
  const numMatches = rawUrl.match(/(?<![0-9])\d{8,}(?![0-9])/g);
  if (numMatches) {
    for (const n of numMatches) ids.add(n);
  }
  return Array.from(ids);
}

/**
 * Match a list of detected media items against per-<video> DOM slots captured by content.js,
 * assigning each item its own thumbnail, duration, and per-post title instead of reusing one image.
 *
 * Matching priority:
 * 1. Exact URL match (slot.src === item.url)
 * 2. Shared media ID between item.url and slot.thumbnail/slot.src
 * 3. Closest duration match (within 1.5s)
 * 4. 1-to-1 order fallback (only when slot count covers small multi-video posts)
 *
 * Note: `fallbackThumb` is ONLY used when there is a single detected video so scrolling
 * feeds never stamp one unrelated thumbnail onto every video.
 */
export function assignVideoThumbnails(items, videoSlots, fallbackThumb = '') {
  if (!Array.isArray(items) || items.length === 0) return items;
  const slots = Array.isArray(videoSlots) ? videoSlots : [];
  const usedSlots = new Set();
  const result = items.map((item) => ({ ...item }));

  const applySlot = (item, slot) => {
    if (!item.thumbnail && slot.thumbnail) {
      item.thumbnail = slot.thumbnail;
    }
    if (!item.duration && slot.duration > 0) {
      item.duration = slot.duration;
    }
    if (slot.title && (!item.customPostTitle || item.title === 'Home / X' || item.title === 'Home X')) {
      item.title = slot.title;
      item.customPostTitle = true;
    }
  };

  // Pass 1: Exact src or shared media ID (100% deterministic even on huge infinite feeds)
  for (let i = 0; i < result.length; i += 1) {
    const item = result[i];
    const itemIds = extractMediaIds(item.url);

    let bestIdx = -1;
    for (let s = 0; s < slots.length; s += 1) {
      if (usedSlots.has(s)) continue;
      const slot = slots[s];
      if (slot.src && slot.src === item.url) {
        bestIdx = s;
        break;
      }
      if (itemIds.length > 0) {
        const slotIds = [
          ...extractMediaIds(slot.thumbnail),
          ...extractMediaIds(slot.src)
        ];
        if (itemIds.some((id) => slotIds.includes(id))) {
          bestIdx = s;
          break;
        }
      }
    }

    if (bestIdx >= 0) {
      usedSlots.add(bestIdx);
      applySlot(item, slots[bestIdx]);
    }
  }

  // Pass 2: Closest duration match (within 1.5s) for items still missing a thumbnail
  for (let i = 0; i < result.length; i += 1) {
    const item = result[i];
    if (item.thumbnail || !item.duration) continue;

    let bestIdx = -1;
    let bestDiff = 1.5;
    for (let s = 0; s < slots.length; s += 1) {
      if (usedSlots.has(s)) continue;
      const slot = slots[s];
      if (!slot.duration || !slot.thumbnail) continue;
      const diff = Math.abs(slot.duration - item.duration);
      if (diff <= bestDiff) {
        bestDiff = diff;
        bestIdx = s;
      }
    }

    if (bestIdx >= 0) {
      usedSlots.add(bestIdx);
      applySlot(item, slots[bestIdx]);
    }
  }

  // Pass 3: 1-to-1 positional fallback ONLY for small multi-video pages (<= 4 videos)
  const videoItemsCount = result.filter(
    (it) => !(it.kind === 'audio' || it.hlsInfo?.mediaKind === 'audio')
  ).length;

  for (let i = 0; i < result.length; i += 1) {
    const item = result[i];
    if (item.thumbnail) continue;
    const isAudioOnly = item.kind === 'audio' || item.hlsInfo?.mediaKind === 'audio';
    if (isAudioOnly) continue;

    let assigned = false;
    if (videoItemsCount <= 4) {
      for (let s = 0; s < slots.length; s += 1) {
        if (usedSlots.has(s)) continue;
        if (!slots[s].thumbnail) continue;
        usedSlots.add(s);
        applySlot(item, slots[s]);
        assigned = true;
        break;
      }
    }

    // Never stamp a single page-level fallback thumbnail across multiple different videos
    if (!assigned && videoItemsCount === 1 && fallbackThumb) {
      item.thumbnail = fallbackThumb;
    }
  }

  return result;
}
