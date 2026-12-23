import { parseDashMpd } from './shared/dash-parser.js';
import { parseM3u8 } from './shared/hls-parser.js';
import { isIsoBmff, looksLikeTextPayload, muxFmp4Streams } from './shared/mp4-muxer.js';
import { remuxTsToMp4 } from './shared/ts-remuxer.js';

const api = globalThis.browser?.runtime ? globalThis.browser : chrome;
const CONCURRENCY = 4;
const MAX_RETRIES = 2;

const activeControllers = new Map(); // jobId -> AbortController

function dispatchOffscreenMessage(message) {
  switch (message.type) {
    case 'OFFSCREEN_INSPECT_HLS':
      return inspectHls(message.url, message.ruleId)
        .then((playlist) => ({ ok: true, playlist }))
        .catch((err) => ({ ok: false, error: err?.message || String(err) }));

    case 'OFFSCREEN_INSPECT_DASH':
      return inspectDash(message.url, message.ruleId)
        .then((info) => ({ ok: true, info }))
        .catch((err) => ({ ok: false, error: err?.message || String(err) }));

    case 'OFFSCREEN_START_HLS':
      runHlsDownload({
        ruleId: message.ruleId,
        jobId: message.jobId,
        playlistUrl: message.url,
        audioUrl: message.audioUrl || null,
        width: message.width || 0,
        height: message.height || 0
      });
      return { ok: true };

    case 'OFFSCREEN_START_DASH':
      runDashDownload({
        ruleId: message.ruleId,
        jobId: message.jobId,
        manifestUrl: message.url,
        videoRepId: message.videoRepId || null,
        audioRepId: message.audioRepId || null,
        audioOnly: Boolean(message.audioOnly)
      });
      return { ok: true };

    case 'OFFSCREEN_CANCEL_JOB':
    case 'OFFSCREEN_CANCEL_HLS': {
      const controller = activeControllers.get(message.jobId);
      if (controller) {
        controller.abort();
        activeControllers.delete(message.jobId);
      }
      return { ok: true };
    }

    case 'OFFSCREEN_REVOKE_BLOB':
      if (message.blobUrl) {
        try {
          URL.revokeObjectURL(message.blobUrl);
        } catch {
          // Ignore invalid URL
        }
      }
      return { ok: true };

    default:
      return undefined;
  }
}

if (globalThis.__VIDEXT_IN_PROCESS_OFFSCREEN__) {
  globalThis.__VIDEXT_OFFSCREEN_DISPATCH__ = dispatchOffscreenMessage;
  globalThis.__VIDEXT_RESOLVE_OFFSCREEN__?.(dispatchOffscreenMessage);
} else {
  api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.target !== 'offscreen') return;
    const result = dispatchOffscreenMessage(message);
    if (result && typeof result.then === 'function') {
      if (globalThis.browser?.runtime) return result;
      result.then(sendResponse);
      return true;
    }
    if (result !== undefined) {
      if (globalThis.browser?.runtime) return Promise.resolve(result);
      sendResponse(result);
    }
    return false;
  });
}

function mediaHeaders(ruleId) {
  return globalThis.__VIDEXT_IN_PROCESS_OFFSCREEN__ && ruleId ? { 'X-VidExt-Rule': ruleId } : {};
}

async function fetchText(url, { signal, ruleId }) {
  const res = await fetch(url, { credentials: 'include', headers: mediaHeaders(ruleId), signal });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} while fetching manifest`);
  }
  const text = await res.text();
  return { text, finalUrl: res.url || url };
}

async function fetchBinaryWithRetry(url, byteRange, { signal, ruleId }) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const headers = mediaHeaders(ruleId);
      if (byteRange && Number.isFinite(byteRange.start) && Number.isFinite(byteRange.end)) {
        headers.Range = `bytes=${byteRange.start}-${byteRange.end}`;
      }
      const res = await fetch(url, { credentials: 'include', headers, signal });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} on segment`);
      }
      const buffer = await res.arrayBuffer();
      const bytes = new Uint8Array(buffer);

      if (
        byteRange &&
        res.status === 200 &&
        bytes.byteLength > byteRange.length &&
        byteRange.end + 1 <= bytes.byteLength
      ) {
        return bytes.slice(byteRange.start, byteRange.end + 1);
      }
      return bytes;
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      lastErr = err;
      if (attempt < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
  }
  throw lastErr || new Error('Segment download failed');
}

async function inspectHls(url, ruleId) {
  const { text, finalUrl } = await fetchText(url, { ruleId });
  const parsed = parseM3u8(text, finalUrl);

  if (parsed.type === 'master') {
    let totalDuration = 0;
    let isLive = false;
    let encrypted = parsed.encrypted;
    let encryptionMethod = parsed.encryptionMethod;
    let isFmp4 = false;

    if (!encrypted && parsed.variants.length > 0) {
      try {
        const probe = await fetchText(parsed.variants[0].uri, { ruleId });
        const child = parseM3u8(probe.text, probe.finalUrl);
        if (child.type === 'media') {
          totalDuration = child.totalDuration || 0;
          isLive = child.isLive;
          isFmp4 = child.isFmp4;
          if (child.encrypted) {
            encrypted = true;
            encryptionMethod = child.encryptionMethod;
          }
        }
      } catch {
        // Non-fatal
      }
    }

    return {
      type: 'master',
      mediaKind: 'video',
      encrypted,
      encryptionMethod,
      isLive,
      isFmp4,
      totalDuration,
      variants: parsed.variants,
      childUris: parsed.childUris
    };
  }

  return {
    type: 'media',
    mediaKind: parsed.mediaKind,
    encrypted: parsed.encrypted,
    encryptionMethod: parsed.encryptionMethod,
    isLive: parsed.isLive,
    isFmp4: parsed.isFmp4,
    totalDuration: parsed.totalDuration,
    containerExt: parsed.containerExt,
    segmentCount: parsed.segments.length
  };
}

async function inspectDash(url, ruleId) {
  const { text, finalUrl } = await fetchText(url, { ruleId });
  const parsed = parseDashMpd(text, finalUrl);

  // Return compact metadata (exclude huge segment URL arrays from session storage)
  return {
    type: 'dash',
    drmProtected: parsed.drmProtected,
    isLive: parsed.isLive,
    totalDuration: parsed.totalDuration,
    videoVariants: parsed.videoVariants.map((v) => ({
      id: v.id,
      width: v.width,
      height: v.height,
      bandwidth: v.bandwidth,
      mime: v.mime,
      codecs: v.codecs,
      label: v.label,
      segmentCount: v.segments.length
    })),
    audioTracks: parsed.audioTracks.map((a) => ({
      id: a.id,
      bandwidth: a.bandwidth,
      mime: a.mime,
      codecs: a.codecs,
      lang: a.lang,
      label: a.label,
      segmentCount: a.segments.length
    }))
  };
}

function sendBackground(payload) {
  const msg = { target: 'background', ...payload };
  if (typeof globalThis.__VIDEXT_BACKGROUND_DISPATCH__ === 'function') {
    Promise.resolve(globalThis.__VIDEXT_BACKGROUND_DISPATCH__(msg)).catch(() => {});
    return;
  }
  api.runtime.sendMessage(msg).catch(() => {});
}

async function downloadSegmentList({ initSegment, segments }, request, onChunkDone) {
  const { signal } = request;
  const chunks = [];
  if (initSegment) {
    const initData = await fetchBinaryWithRetry(initSegment.url, initSegment.byteRange, request);
    if (looksLikeTextPayload(initData)) {
      throw new Error('Server returned text/HTML instead of media data.');
    }
    chunks.push(initData);
    onChunkDone(initData.byteLength);
  }

  const total = segments.length;
  const segResults = new Array(total);
  let nextIndex = 0;

  const workers = Array.from({ length: Math.min(CONCURRENCY, total) }, async () => {
    while (true) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const idx = nextIndex++;
      if (idx >= total) break;

      const seg = segments[idx];
      const data = await fetchBinaryWithRetry(seg.url, seg.byteRange, request);
      if (idx === 0 && looksLikeTextPayload(data)) {
        throw new Error('This playlist contains text/subtitles rather than media data.');
      }
      segResults[idx] = data;
      onChunkDone(data.byteLength);
    }
  });

  await Promise.all(workers);
  return [...chunks, ...segResults];
}

function createProgressReporter(jobId, totalChunks, label) {
  let completedChunks = 0;
  let downloadedBytes = 0;
  let lastProgressAt = 0;
  const startedAt = Date.now();

  return {
    getBytes: () => downloadedBytes,
    getCompleted: () => completedChunks,
    onChunkDone: (bytesLen) => {
      completedChunks += 1;
      downloadedBytes += bytesLen;
      const now = Date.now();
      if (now - lastProgressAt < 220 && completedChunks < totalChunks) return;
      lastProgressAt = now;
      const elapsedSec = Math.max(0.25, (now - startedAt) / 1000);
      const bytesPerSec = Math.round(downloadedBytes / elapsedSec);
      const percent = Math.min(92, Math.max(4, Math.round((completedChunks / totalChunks) * 88) + 4));
      sendBackground({
        type: 'HLS_PROGRESS',
        jobId,
        phase: `${label} (${completedChunks}/${totalChunks})`,
        downloadedSegments: completedChunks,
        totalSegments: totalChunks,
        downloadedBytes,
        bytesPerSec,
        percent
      });
    }
  };
}

async function runHlsDownload({ jobId, ruleId, playlistUrl, audioUrl, width, height }) {
  const controller = new AbortController();
  activeControllers.set(jobId, controller);
  const { signal } = controller;
  const request = { signal, ruleId };

  try {
    sendBackground({
      type: 'HLS_PROGRESS',
      jobId,
      phase: 'Fetching playlist...',
      percent: 2
    });

    let { text, finalUrl } = await fetchText(playlistUrl, request);
    let parsed = parseM3u8(text, finalUrl);
    let resolvedAudioUrl = audioUrl;
    let resolvedWidth = width;
    let resolvedHeight = height;

    if (parsed.encrypted) {
      throw Object.assign(
        new Error(`Encrypted HLS stream (${parsed.encryptionMethod}) is not supported.`),
        { encrypted: true }
      );
    }

    if (parsed.type === 'master') {
      if (!parsed.variants.length) {
        throw new Error('No playable variants found in HLS master playlist.');
      }
      const best = parsed.variants[0];
      if (!resolvedAudioUrl && best.audioUri) resolvedAudioUrl = best.audioUri;
      if (!resolvedWidth && best.width) resolvedWidth = best.width;
      if (!resolvedHeight && best.height) resolvedHeight = best.height;

      ({ text, finalUrl } = await fetchText(best.uri, request));
      parsed = parseM3u8(text, finalUrl);
    }

    if (parsed.encrypted) {
      throw Object.assign(
        new Error(`Encrypted HLS stream (${parsed.encryptionMethod}) is not supported.`),
        { encrypted: true }
      );
    }

    if (parsed.mediaKind === 'subtitle' || parsed.mediaKind === 'iframe' || parsed.mediaKind === 'image') {
      throw new Error(`Skipped non-video playlist (${parsed.mediaKind}).`);
    }

    if (parsed.isLive) {
      throw new Error('Live HLS streams without #EXT-X-ENDLIST are not supported.');
    }

    if (parsed.segments.length === 0) {
      throw new Error('No segments found in HLS playlist.');
    }

    let audioPlaylist = null;
    if (resolvedAudioUrl) {
      try {
        const audioRes = await fetchText(resolvedAudioUrl, request);
        const parsedAudio = parseM3u8(audioRes.text, audioRes.finalUrl);
        if (
          parsedAudio.type === 'media' &&
          !parsedAudio.encrypted &&
          !parsedAudio.isLive &&
          parsedAudio.segments.length > 0
        ) {
          audioPlaylist = parsedAudio;
        }
      } catch {
        audioPlaylist = null;
      }
    }

    const totalChunks =
      parsed.segments.length +
      (parsed.initSegment ? 1 : 0) +
      (audioPlaylist ? audioPlaylist.segments.length + (audioPlaylist.initSegment ? 1 : 0) : 0);

    const reporter = createProgressReporter(
      jobId,
      totalChunks,
      audioPlaylist ? 'Downloading video + audio' : 'Downloading'
    );

    const [videoChunks, audioChunks] = await Promise.all([
      downloadSegmentList(parsed, request, reporter.onChunkDone),
      audioPlaylist ? downloadSegmentList(audioPlaylist, request, reporter.onChunkDone) : Promise.resolve(null)
    ]);

    if (signal.aborted) return;

    sendBackground({
      type: 'HLS_PROGRESS',
      jobId,
      phase: 'Muxing into MP4...',
      downloadedSegments: reporter.getCompleted(),
      totalSegments: totalChunks,
      downloadedBytes: reporter.getBytes(),
      percent: 95
    });

    let blobParts = null;
    let containerExt = 'mp4';
    let mimeType = 'video/mp4';

    const looksFmp4 = parsed.isFmp4 || isIsoBmff(videoChunks[0]);

    if (looksFmp4) {
      try {
        const muxed = muxFmp4Streams(videoChunks, audioChunks);
        blobParts = muxed.parts;
        containerExt = muxed.isAudioOnly ? 'm4a' : 'mp4';
        mimeType = muxed.isAudioOnly ? 'audio/mp4' : 'video/mp4';
      } catch {
        blobParts = videoChunks;
        containerExt = parsed.mediaKind === 'audio' ? 'm4a' : 'mp4';
        mimeType = parsed.mediaKind === 'audio' ? 'audio/mp4' : 'video/mp4';
      }
    } else {
      const remuxed = remuxTsToMp4(videoChunks, {
        width: resolvedWidth || 1280,
        height: resolvedHeight || 720
      });
      if (remuxed) {
        blobParts = remuxed.parts;
        containerExt = remuxed.isAudioOnly ? 'm4a' : 'mp4';
        mimeType = remuxed.isAudioOnly ? 'audio/mp4' : 'video/mp4';
      } else {
        blobParts = videoChunks;
        containerExt = parsed.containerExt || 'ts';
        mimeType = 'video/mp2t';
      }
    }

    const blob = new Blob(blobParts, { type: mimeType });
    if (blob.size < 1024) {
      throw new Error('Downloaded stream is too small or empty.');
    }

    const blobUrl = URL.createObjectURL(blob);
    sendBackground({
      type: 'HLS_READY',
      jobId,
      blobUrl,
      containerExt,
      totalBytes: blob.size
    });
  } catch (err) {
    if (err?.name === 'AbortError' || signal.aborted) return;
    sendBackground({
      type: 'HLS_ERROR',
      jobId,
      error: err?.message || String(err),
      encrypted: Boolean(err?.encrypted)
    });
  } finally {
    activeControllers.delete(jobId);
  }
}

async function runDashDownload({ jobId, ruleId, manifestUrl, videoRepId, audioRepId, audioOnly }) {
  const controller = new AbortController();
  activeControllers.set(jobId, controller);
  const { signal } = controller;
  const request = { signal, ruleId };

  try {
    sendBackground({
      type: 'HLS_PROGRESS',
      jobId,
      phase: 'Fetching DASH manifest...',
      percent: 2
    });

    const { text, finalUrl } = await fetchText(manifestUrl, request);
    const parsed = parseDashMpd(text, finalUrl);

    if (parsed.drmProtected) {
      throw Object.assign(
        new Error('DRM-protected DASH stream (<ContentProtection>) is not supported.'),
        { encrypted: true }
      );
    }

    if (parsed.isLive) {
      throw new Error('Live DASH streams (type="dynamic") are not supported.');
    }

    const videoTrack = audioOnly
      ? null
      : (parsed.videoVariants.find((v) => v.id === videoRepId) || parsed.videoVariants[0] || null);
    const audioTrack =
      parsed.audioTracks.find((a) => a.id === audioRepId) || parsed.audioTracks[0] || null;

    if (!videoTrack && !audioTrack) {
      throw new Error('No downloadable DASH representations found.');
    }

    // Only mux MP4 audio with MP4 video (don't try to mux WebM opus into MP4 box structure)
    const videoIsMp4 = videoTrack ? videoTrack.mime.includes('mp4') : false;
    const compatibleAudio =
      audioTrack && (!videoTrack || (videoIsMp4 && audioTrack.mime.includes('mp4')))
        ? audioTrack
        : null;

    const totalChunks =
      (videoTrack ? videoTrack.segments.length + (videoTrack.initSegment ? 1 : 0) : 0) +
      (compatibleAudio ? compatibleAudio.segments.length + (compatibleAudio.initSegment ? 1 : 0) : 0);

    const reporter = createProgressReporter(
      jobId,
      totalChunks,
      videoTrack && compatibleAudio ? 'Downloading video + audio' : 'Downloading DASH'
    );

    const [videoChunks, audioChunks] = await Promise.all([
      videoTrack ? downloadSegmentList(videoTrack, request, reporter.onChunkDone) : Promise.resolve(null),
      compatibleAudio ? downloadSegmentList(compatibleAudio, request, reporter.onChunkDone) : Promise.resolve(null)
    ]);

    if (signal.aborted) return;

    sendBackground({
      type: 'HLS_PROGRESS',
      jobId,
      phase: 'Muxing into MP4...',
      downloadedSegments: reporter.getCompleted(),
      totalSegments: totalChunks,
      downloadedBytes: reporter.getBytes(),
      percent: 95
    });

    let blobParts;
    let containerExt;
    let mimeType;

    const firstChunk = videoChunks?.[0] || audioChunks?.[0];
    if (isIsoBmff(firstChunk)) {
      const muxed = muxFmp4Streams(videoChunks, audioChunks);
      blobParts = muxed.parts;
      containerExt = muxed.isAudioOnly ? 'm4a' : 'mp4';
      mimeType = muxed.isAudioOnly ? 'audio/mp4' : 'video/mp4';
    } else if (videoTrack?.mime?.includes('webm')) {
      blobParts = videoChunks;
      containerExt = 'webm';
      mimeType = 'video/webm';
    } else if (audioOnly && audioTrack?.mime?.includes('webm')) {
      blobParts = audioChunks;
      containerExt = 'weba';
      mimeType = 'audio/webm';
    } else {
      blobParts = videoChunks || audioChunks;
      containerExt = audioOnly ? 'm4a' : 'mp4';
      mimeType = audioOnly ? 'audio/mp4' : 'video/mp4';
    }

    const blob = new Blob(blobParts, { type: mimeType });
    if (blob.size < 1024) {
      throw new Error('Downloaded DASH stream is too small or empty.');
    }

    const blobUrl = URL.createObjectURL(blob);
    sendBackground({
      type: 'HLS_READY',
      jobId,
      blobUrl,
      containerExt,
      totalBytes: blob.size
    });
  } catch (err) {
    if (err?.name === 'AbortError' || signal.aborted) return;
    sendBackground({
      type: 'HLS_ERROR',
      jobId,
      error: err?.message || String(err),
      encrypted: Boolean(err?.encrypted)
    });
  } finally {
    activeControllers.delete(jobId);
  }
}
