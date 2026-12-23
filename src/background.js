import {
  assignVideoThumbnails,
  classifyMedia,
  deriveTitle,
  extractMediaIds,
  getQueueBadge,
  isItemDownloadable,
  parseTotalSize,
  sanitizeFilename
} from './shared/media-utils.js';

// Keep native replies even after Violentmonkey installs its own message codec.
const api = globalThis.browser?.runtime ? globalThis.browser : chrome;
const isBrowserNamespace = Boolean(globalThis.browser?.runtime);
const toolbarAction = api.action || api.browserAction;
const sendRuntime = api.runtime.sendMessage.bind(api.runtime);
const sendTab = api.tabs.sendMessage.bind(api.tabs);
const MAX_ITEMS_PER_TAB = 60;
const OFFSCREEN_PATH = globalThis.__VIDEXT_OFFSCREEN_PATH__ || 'src/offscreen.html';
const TELEGRAM_ORIGINS = new Set([
  'https://web.telegram.org',
  'https://webk.telegram.org',
  'https://webz.telegram.org'
]);
const STORAGE_KEY_MEDIA = 'vidext_tab_media';
const STORAGE_KEY_PAGE_META = 'vidext_page_meta';
const STORAGE_KEY_THUMBS = 'vidext_tab_thumbs';
const STORAGE_KEY_JOBS = 'vidext_jobs';

let tabMediaMap = new Map();       // tabId -> Map<url, MediaItem>
let tabPageMetaMap = new Map();    // tabId -> { title, thumbnail, favicon, duration, videoSlots }
let tabThumbByIdMap = new Map();   // tabId -> Map<mediaId, imageUrl> (sniffed from network images)
let activeJobs = new Map();        // jobId -> JobState
let trackedDownloads = new Map();  // chromeDownloadId -> { jobId, blobUrl, ruleId }
let jobRuleIds = new Map();        // jobId -> dnrRuleId
let nextDnrRuleId = 10001;
let hydration;
let creatingOffscreenPromise = null;
const inspectingUrls = new Set();

function ensureHydrated() {
  return hydration ??= restoreSession();
}

async function restoreSession() {
  if (api.storage?.session) {
    try {
      const data = await api.storage.session.get([
        STORAGE_KEY_MEDIA,
        STORAGE_KEY_PAGE_META,
        STORAGE_KEY_THUMBS,
        STORAGE_KEY_JOBS
      ]);
      if (data[STORAGE_KEY_MEDIA]) {
        for (const [tabIdStr, list] of Object.entries(data[STORAGE_KEY_MEDIA])) {
          const tabId = Number(tabIdStr);
          const map = new Map();
          for (const item of list) map.set(item.url, item);
          tabMediaMap.set(tabId, map);
        }
      }
      if (data[STORAGE_KEY_PAGE_META]) {
        for (const [tabIdStr, meta] of Object.entries(data[STORAGE_KEY_PAGE_META])) {
          tabPageMetaMap.set(Number(tabIdStr), meta);
        }
      }
      if (data[STORAGE_KEY_THUMBS]) {
        for (const [tabIdStr, entries] of Object.entries(data[STORAGE_KEY_THUMBS])) {
          tabThumbByIdMap.set(Number(tabIdStr), new Map(entries));
        }
      }
      if (data[STORAGE_KEY_JOBS]) {
        for (const [jobId, job] of Object.entries(data[STORAGE_KEY_JOBS])) {
          activeJobs.set(jobId, job);
          if (job.status === 'downloading' && Number.isInteger(job.downloadId)) {
            trackedDownloads.set(job.downloadId, { jobId });
          }
        }
      }
    } catch {
      // storage.session may be unavailable in restricted contexts
    }
  }
  refreshQueueBadge();
}

let persistTimer = null;
function schedulePersist() {
  if (!api.storage?.session || persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    try {
      const serializedMedia = {};
      for (const [tabId, map] of tabMediaMap.entries()) {
        serializedMedia[String(tabId)] = Array.from(map.values());
      }
      const serializedMeta = {};
      for (const [tabId, meta] of tabPageMetaMap.entries()) {
        serializedMeta[String(tabId)] = meta;
      }
      const serializedThumbs = {};
      for (const [tabId, map] of tabThumbByIdMap.entries()) {
        serializedThumbs[String(tabId)] = Array.from(map.entries());
      }
      const serializedJobs = Object.fromEntries(activeJobs.entries());
      await api.storage.session.set({
        [STORAGE_KEY_MEDIA]: serializedMedia,
        [STORAGE_KEY_PAGE_META]: serializedMeta,
        [STORAGE_KEY_THUMBS]: serializedThumbs,
        [STORAGE_KEY_JOBS]: serializedJobs
      });
    } catch {
      // Ignore transient quota/shutdown errors
    }
  }, 150);
}

function notifyPopup(tabId) {
  refreshQueueBadge();
  sendRuntime({
    target: 'popup',
    type: 'STATE_UPDATED',
    tabId
  }).catch(() => {});
}

/**
 * Filter & sort detected items for a tab:
 * - Hide non-video HLS playlists (subtitles/WebVTT, I-frame trick-play, thumbnails)
 * - Hide child HLS sub-playlists that belong to a detected Master Playlist on the same tab
 * - Sort Master Playlists, DASH VOD manifests, and direct videos first
 */
function getVisibleItemsForTab(tabId) {
  const map = tabMediaMap.get(tabId);
  if (!map) return [];

  const all = Array.from(map.values());
  const hiddenChildUris = new Set();

  for (const item of all) {
    if (item.hlsInfo?.type === 'master' && Array.isArray(item.hlsInfo.childUris)) {
      for (const uri of item.hlsInfo.childUris) {
        hiddenChildUris.add(uri);
      }
    }
  }

  const pageMeta = tabPageMetaMap.get(tabId) || {};
  const visible = [];

  for (const item of all) {
    if (item.dismissed) continue;

    const mediaKind = item.hlsInfo?.mediaKind;
    if (mediaKind === 'subtitle' || mediaKind === 'iframe' || mediaKind === 'image') {
      continue;
    }

    if (item.kind === 'hls' && item.hlsInfo?.type !== 'master' && hiddenChildUris.has(item.url)) {
      continue;
    }

    const enriched = {
      ...item,
      thumbnail: item.thumbnail || '',
      favicon: item.favicon || pageMeta.favicon || '',
      duration:
        item.duration ||
        item.hlsInfo?.totalDuration ||
        item.dashInfo?.totalDuration ||
        0
    };
    visible.push(enriched);
  }

  const rankItem = (it) => {
    if (it.kind === 'hls' && it.hlsInfo?.type === 'master') return 0;
    if (it.kind === 'dash' && it.dashInfo && !it.dashInfo.drmProtected) return 1;
    if (it.kind === 'video') return 2;
    if (it.kind === 'hls' && it.hlsInfo?.mediaKind === 'video') return 3;
    if (it.kind === 'hls' && !it.hlsInfo) return 4;
    if (it.kind === 'audio' || it.hlsInfo?.mediaKind === 'audio') return 5;
    return 6;
  };

  visible.sort((a, b) => (rankItem(a) - rankItem(b)) || (b.detectedAt - a.detectedAt));

  // Combine DOM video slots + network-sniffed thumbnail URLs (keyed by media ID)
  const netThumbMap = tabThumbByIdMap.get(tabId);
  const combinedSlots = [...(pageMeta.videoSlots || [])];
  if (netThumbMap && netThumbMap.size > 0) {
    for (const imgUrl of netThumbMap.values()) {
      combinedSlots.push({
        thumbnail: imgUrl,
        duration: 0,
        src: '',
        title: ''
      });
    }
  }

  // Match each detected video to its own thumbnail/poster & post title
  const matched = assignVideoThumbnails(visible, combinedSlots, pageMeta.thumbnail || '');

  // Lock any newly matched thumbnail/title onto the stored item so scrolling never overwrites it
  let lockedAny = false;
  for (const m of matched) {
    const stored = map.get(m.url);
    if (!stored) continue;
    if (!stored.thumbnail && m.thumbnail) {
      stored.thumbnail = m.thumbnail;
      lockedAny = true;
    }
    if (m.customPostTitle && !stored.customPostTitle) {
      stored.title = m.title;
      stored.customPostTitle = true;
      lockedAny = true;
    }
  }
  if (lockedAny) schedulePersist();

  return matched;
}

// The queue is shared across tabs; media availability is local to each tab.
let queueBadge;
function refreshQueueBadge() {
  const next = getQueueBadge(activeJobs.values());
  if (next === queueBadge) return;
  queueBadge = next;
  const count = next === '●' ? '' : next;
  if (toolbarAction) {
    void toolbarAction.setBadgeBackgroundColor({ color: '#15803d' });
    void toolbarAction.setBadgeTextColor?.({ color: '#ffffff' });
    void toolbarAction.setBadgeText({ text: count });
  }
  void updateBadge();
  // Reset per-tab icon overrides too, including tabs whose media was cleared.
  void api.tabs.query({}).then(tabs => {
    for (const tab of tabs) void updateBadge(tab.id);
  });
}

const statusIcons = new Map();
async function makeStatusIcon(color) {
  const imageData = {};
  for (const size of [16, 32, 48]) {
    const response = await fetch(api.runtime.getURL(`icons/icon${size}.png`));
    const bitmap = await createImageBitmap(await response.blob());
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(size, size)
      : Object.assign(document.createElement('canvas'), { width: size, height: size });
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, size, size);
    bitmap.close();
    ctx.scale(size / 16, size / 16);
    ctx.beginPath();
    ctx.arc(12, 12, 3.3, 0, 2 * Math.PI);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = 'white';
    ctx.stroke();
    imageData[size] = ctx.getImageData(0, 0, size, size);
  }
  return { imageData };
}

function statusColor(tabId) {
  if (queueBadge) return queueBadge === '●' ? '#dc2626' : null;
  return tabId !== undefined && getVisibleItemsForTab(tabId).some(isItemDownloadable) ? '#2563eb' : null;
}

async function updateBadge(tabId) {
  if (tabId < 0 || !toolbarAction) return;
  const scope = tabId === undefined ? {} : { tabId };
  const color = statusColor(tabId);
  try {
    if (color && !statusIcons.has(color)) statusIcons.set(color, makeStatusIcon(color));
    const manifest = api.runtime.getManifest();
    const defaultIcon = (manifest.action || manifest.browser_action)?.default_icon;
    const icon = color ? await statusIcons.get(color) : { path: defaultIcon };
    if (color === statusColor(tabId)) await toolbarAction.setIcon({ ...scope, ...icon });
  } catch {
    // Tab closed during the update.
  }
}

async function sendOffscreen(payload) {
  if (globalThis.__VIDEXT_IN_PROCESS_OFFSCREEN__) {
    const dispatch = globalThis.__VIDEXT_OFFSCREEN_DISPATCH__
      || await globalThis.__VIDEXT_OFFSCREEN_READY__;
    return dispatch({ target: 'offscreen', ...payload });
  }
  await ensureOffscreenDocument();
  return sendRuntime({ target: 'offscreen', ...payload });
}

async function autoInspectHlsItem(tabId, item) {
  const key = `hls|${tabId}|${item.url}`;
  if (inspectingUrls.has(key) || item.hlsInfo) return;
  inspectingUrls.add(key);

  try {
    const ruleId = await installTempRefererRule(item.referer);
    let response;
    try {
      response = await sendOffscreen({
        type: 'OFFSCREEN_INSPECT_HLS',
        ruleId,
        url: item.url
      });
    } finally {
      await removeTempRefererRule(ruleId);
    }

    const liveItem = tabMediaMap.get(tabId)?.get(item.url);
    if (!liveItem) return;

    if (response?.ok && response.playlist) {
      liveItem.hlsInfo = response.playlist;
      if (response.playlist.totalDuration > 0) {
        liveItem.duration = response.playlist.totalDuration;
      }
      schedulePersist();
      await updateBadge(tabId);
      notifyPopup(tabId);
    }
  } catch {
    // Retryable via Force detection
  } finally {
    inspectingUrls.delete(key);
  }
}

async function autoInspectDashItem(tabId, item) {
  const key = `dash|${tabId}|${item.url}`;
  if (inspectingUrls.has(key) || item.dashInfo) return;
  inspectingUrls.add(key);

  try {
    const ruleId = await installTempRefererRule(item.referer);
    let response;
    try {
      response = await sendOffscreen({
        type: 'OFFSCREEN_INSPECT_DASH',
        ruleId,
        url: item.url
      });
    } finally {
      await removeTempRefererRule(ruleId);
    }

    const liveItem = tabMediaMap.get(tabId)?.get(item.url);
    if (!liveItem) return;

    if (response?.ok && response.info) {
      liveItem.dashInfo = response.info;
      if (response.info.totalDuration > 0) {
        liveItem.duration = response.info.totalDuration;
      }
      schedulePersist();
      await updateBadge(tabId);
      notifyPopup(tabId);
    }
  } catch {
    // Retryable via Force detection
  } finally {
    inspectingUrls.delete(key);
  }
}

async function addMediaItem(tabId, candidate) {
  await ensureHydrated();
  if (tabId < 0 || !candidate?.url) return;

  let map = tabMediaMap.get(tabId);
  if (!map) {
    map = new Map();
    tabMediaMap.set(tabId, map);
  }

  const existing = map.get(candidate.url);
  if (existing) {
    let changed = false;
    if (candidate.size > (existing.size || 0)) {
      existing.size = candidate.size;
      changed = true;
    }
    if (candidate.duration && !existing.duration) {
      existing.duration = candidate.duration;
      changed = true;
    }
    if (candidate.poster && !existing.thumbnail) {
      existing.thumbnail = candidate.poster;
      changed = true;
    }
    if (candidate.title && (!existing.title || existing.title === 'media')) {
      existing.title = candidate.title;
      changed = true;
    }
    if (candidate.referer && !existing.referer) {
      existing.referer = candidate.referer;
      changed = true;
    }
    if (changed) {
      schedulePersist();
      notifyPopup(tabId);
    }
    return;
  }

  if (map.size >= MAX_ITEMS_PER_TAB) {
    const oldestKey = map.keys().next().value;
    if (oldestKey) map.delete(oldestKey);
  }

  const pageMeta = tabPageMetaMap.get(tabId) || {};
  let pageTitle = candidate.title || pageMeta.title || '';
  let pageUrl = candidate.referer || '';
  let favicon = pageMeta.favicon || '';

  if (!pageTitle || !pageUrl) {
    try {
      const tab = await api.tabs.get(tabId);
      if (!pageTitle && tab?.title) pageTitle = tab.title.replace(/^\(\d+\)\s*/, '').trim();
      if (!pageUrl && tab?.url && /^https?:\/\//i.test(tab.url)) pageUrl = tab.url;
      if (!favicon && tab?.favIconUrl) favicon = tab.favIconUrl;
    } catch {
      // Tab inaccessible
    }
  }

  const item = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    url: candidate.url,
    kind: candidate.kind,
    ext: candidate.ext,
    mime: candidate.mime,
    label: candidate.label,
    size: candidate.size || 0,
    duration: candidate.duration || 0,
    title: deriveTitle(pageTitle, candidate.url),
    referer: pageUrl,
    thumbnail: candidate.poster || '',
    favicon,
    source: candidate.source || 'network',
    hlsInfo: null,
    dashInfo: null,
    dismissed: false,
    detectedAt: Date.now()
  };

  map.set(item.url, item);
  schedulePersist();
  await updateBadge(tabId);
  notifyPopup(tabId);

  if (item.kind === 'hls') {
    autoInspectHlsItem(tabId, item);
  } else if (item.kind === 'dash') {
    autoInspectDashItem(tabId, item);
  }
}

function getRequestOrigin(details) {
  if (details.initiator) return details.initiator;
  const raw = details.originUrl || details.documentUrl || '';
  if (!raw) return '';
  if (raw.startsWith('moz-extension://') || raw.startsWith('chrome-extension://')) return raw;
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Network Media Sniffer
// ---------------------------------------------------------------------------
api.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const origin = getRequestOrigin(details);
    // Telegram's native downloader handles its own transfers, including local stream URLs.
    if (TELEGRAM_ORIGINS.has(origin)) return;
    if (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://')) return;

    const headers = details.responseHeaders || [];
    let contentType = '';
    let contentLength = '';
    let contentRange = '';

    for (const h of headers) {
      const name = (h.name || '').toLowerCase();
      if (name === 'content-type') contentType = h.value || '';
      else if (name === 'content-length') contentLength = h.value || '';
      else if (name === 'content-range') contentRange = h.value || '';
    }

    const size = parseTotalSize(contentRange, contentLength);
    const classified = classifyMedia({
      url: details.url,
      contentType,
      size,
      statusCode: details.statusCode
    });

    if (!classified) return;

    addMediaItem(details.tabId, {
      url: details.url,
      ...classified,
      size,
      source: 'network'
    });
  },
  {
    urls: ['http://*/*', 'https://*/*'],
    types: ['media', 'xmlhttprequest', 'other', 'object', 'sub_frame']
  },
  ['responseHeaders']
);

// ---------------------------------------------------------------------------
// Network Thumbnail Sniffer (maps media IDs -> poster/thumbnail image URLs)
// ---------------------------------------------------------------------------
api.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const origin = getRequestOrigin(details);
    if (TELEGRAM_ORIGINS.has(origin)) return;
    if (details.statusCode < 200 || details.statusCode >= 300) return;
    if (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://')) return;

    const url = details.url || '';
    if (/profile_images|profile_banners|avatar|emoji|favicon|sprite/i.test(url)) return;

    const ids = extractMediaIds(url);
    if (ids.length === 0) return;

    let thumbMap = tabThumbByIdMap.get(details.tabId);
    if (!thumbMap) {
      thumbMap = new Map();
      tabThumbByIdMap.set(details.tabId, thumbMap);
    }

    const isVideoThumb = /video_thumb|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb|poster|thumbnail/i.test(url);
    let updated = false;
    for (const id of ids) {
      // Prefer explicit video-thumb URLs over generic images that happen to share a numeric ID
      if (!thumbMap.has(id) || isVideoThumb) {
        if (thumbMap.get(id) !== url) {
          thumbMap.set(id, url);
          updated = true;
        }
      }
    }

    if (thumbMap.size > 200) {
      const oldest = thumbMap.keys().next().value;
      if (oldest) thumbMap.delete(oldest);
    }

    if (updated) {
      schedulePersist();
      if (tabMediaMap.has(details.tabId)) {
        notifyPopup(details.tabId);
      }
    }
  },
  {
    urls: ['http://*/*', 'https://*/*'],
    types: ['image']
  }
);

// ---------------------------------------------------------------------------
// Tab Lifecycle Cleanup
// ---------------------------------------------------------------------------
api.tabs.onRemoved.addListener(async (tabId) => {
  await ensureHydrated();
  const a = tabMediaMap.delete(tabId);
  const b = tabPageMetaMap.delete(tabId);
  tabThumbByIdMap.delete(tabId);
  if (a || b) schedulePersist();
});

api.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    await ensureHydrated();
    const a = tabMediaMap.delete(tabId);
    const b = tabPageMetaMap.delete(tabId);
    tabThumbByIdMap.delete(tabId);
    if (a || b) {
      schedulePersist();
      await updateBadge(tabId);
      notifyPopup(tabId);
    }
  }
});

// ---------------------------------------------------------------------------
// Offscreen Document Management (Chrome MV3; Firefox MV2 runs in-process)
// ---------------------------------------------------------------------------
async function ensureOffscreenDocument() {
  if (!api.offscreen?.createDocument) return;
  const offscreenUrl = api.runtime.getURL(OFFSCREEN_PATH);
  if (api.runtime.getContexts) {
    const existing = await api.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existing.length > 0) return;
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = api.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: globalThis.__VIDEXT_OFFSCREEN_REASONS__ || ['BLOBS'],
    justification: 'Inspect HLS/DASH manifests, download segments, and mux standard MP4 downloads in MV3.'
  }).catch((err) => {
    if (!String(err?.message || '').includes('single offscreen document')) {
      throw err;
    }
  }).finally(() => {
    creatingOffscreenPromise = null;
  });

  await creatingOffscreenPromise;
}

// ---------------------------------------------------------------------------
// Temporary Referer Header Rule (for extension-initiated fetches to CDNs)
// ---------------------------------------------------------------------------
const activeRefererRules = new Map(); // ruleId -> { referer, origin } (Firefox MV2 fallback)
let refererListenerRegistered = false;

function ensureFirefoxRefererListener() {
  if (refererListenerRegistered || !api.webRequest?.onBeforeSendHeaders) return;
  refererListenerRegistered = true;
  const extPrefix = api.runtime.getURL('');
  try {
    api.webRequest.onBeforeSendHeaders.addListener(
      (details) => {
        if (details.tabId !== -1) return;
        const origin = details.originUrl || details.documentUrl || '';
        if (!origin.startsWith(extPrefix)) return;
        // Only tagged media fetches participate, even when VM shares this page.
        const headers = details.requestHeaders || [];
        const marker = headers.find(h => h.name.toLowerCase() === 'x-vidext-rule');
        if (!marker) return;
        const rule = activeRefererRules.get(marker.value);
        const requestHeaders = headers.filter(h => {
          const name = h.name.toLowerCase();
          return name !== 'x-vidext-rule' && (!rule || (name !== 'referer' && name !== 'origin'));
        });
        if (rule) {
          requestHeaders.push({ name: 'Referer', value: rule.referer });
          requestHeaders.push({ name: 'Origin', value: rule.origin });
        }
        return { requestHeaders };
      },
      {
        urls: ['http://*/*', 'https://*/*'],
        types: ['xmlhttprequest', 'other', 'media']
      },
      ['blocking', 'requestHeaders']
    );
  } catch {
    refererListenerRegistered = false;
  }
}

async function installTempRefererRule(refererUrl) {
  if (!refererUrl) return null;
  try {
    const parsed = new URL(refererUrl);
    if (!/^https?:$/i.test(parsed.protocol)) return null;
    if (globalThis.__VIDEXT_IN_PROCESS_OFFSCREEN__) {
      ensureFirefoxRefererListener();
      if (!refererListenerRegistered) return null;
      const ruleId = crypto.randomUUID();
      activeRefererRules.set(ruleId, { referer: parsed.href, origin: parsed.origin });
      return ruleId;
    }
    const ruleId = nextDnrRuleId++;
    if (nextDnrRuleId > 19999) nextDnrRuleId = 10001;

    if (api.declarativeNetRequest?.updateSessionRules) {
      await api.declarativeNetRequest.updateSessionRules({
        addRules: [
          {
            id: ruleId,
            priority: 1,
            action: {
              type: 'modifyHeaders',
              requestHeaders: [
                { header: 'Referer', operation: 'set', value: parsed.href },
                { header: 'Origin', operation: 'set', value: parsed.origin }
              ]
            },
            condition: {
              tabIds: [-1],
              resourceTypes: ['xmlhttprequest', 'other']
            }
          }
        ]
      });
      return ruleId;
    }

    return null;
  } catch {
    return null;
  }
}

async function removeTempRefererRule(ruleId) {
  if (!ruleId) return;
  if (activeRefererRules.delete(ruleId)) return;
  if (!api.declarativeNetRequest?.updateSessionRules) return;
  try {
    await api.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId]
    });
  } catch {
    // Ignore
  }
}

// ---------------------------------------------------------------------------
// Track Browser Downloads (Direct, HLS, DASH) for Play / Show-in-Folder actions
// ---------------------------------------------------------------------------
api.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state) return;
  await ensureHydrated();
  const entry = trackedDownloads.get(delta.id);
  if (!entry) return;

  if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
    trackedDownloads.delete(delta.id);
    const job = activeJobs.get(entry.jobId);
    if (job) {
      if (delta.state.current === 'complete') {
        job.status = 'complete';
        job.percent = 100;
        job.phase = 'Saved';
        job.bytesPerSec = 0;
        job.downloadId = delta.id;
      } else if (job.status !== 'cancelled') {
        job.status = 'error';
        job.bytesPerSec = 0;
        job.error = delta.error?.current || 'Download interrupted';
      }
      schedulePersist();
      notifyPopup(job.tabId);
    }

    await removeTempRefererRule(entry.ruleId);
    if (entry.blobUrl) {
      sendOffscreen({
        type: 'OFFSCREEN_REVOKE_BLOB',
        blobUrl: entry.blobUrl
      }).catch(() => {});
    }
  }
});

// ---------------------------------------------------------------------------
// Download Job Starters (shared by initial trigger and Retry)
// ---------------------------------------------------------------------------
async function startHlsJob(message) {
  const jobId = `hls-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const ruleId = await installTempRefererRule(message.referer);
  if (ruleId) jobRuleIds.set(jobId, ruleId);

  const job = {
    jobId,
    tabId: message.tabId ?? -1,
    downloadId: null,
    title: message.title || 'video',
    variantLabel: message.variantLabel || '',
    thumbnail: message.thumbnail || '',
    favicon: message.favicon || '',
    duration: message.duration || 0,
    status: 'downloading',
    phase: 'Fetching playlist...',
    downloadedSegments: 0,
    totalSegments: 0,
    downloadedBytes: 0,
    bytesPerSec: 0,
    percent: 2,
    error: null,
    retryPayload: { type: 'DOWNLOAD_HLS', ...message },
    startedAt: Date.now()
  };
  activeJobs.set(jobId, job);
  schedulePersist();
  notifyPopup(job.tabId);

  sendOffscreen({
    type: 'OFFSCREEN_START_HLS',
    ruleId,
    jobId,
    url: message.url,
    audioUrl: message.audioUrl || null,
    width: message.width || 0,
    height: message.height || 0
  }).catch(async (err) => {
    job.status = 'error';
    job.error = err?.message || 'Failed to start offscreen downloader';
    await removeTempRefererRule(jobRuleIds.get(jobId));
    jobRuleIds.delete(jobId);
    schedulePersist();
    notifyPopup(job.tabId);
  });

  return { ok: true, jobId };
}

async function startDashJob(message) {
  const jobId = `dash-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const ruleId = await installTempRefererRule(message.referer);
  if (ruleId) jobRuleIds.set(jobId, ruleId);

  const job = {
    jobId,
    tabId: message.tabId ?? -1,
    downloadId: null,
    title: message.title || 'video',
    variantLabel: message.variantLabel || '',
    thumbnail: message.thumbnail || '',
    favicon: message.favicon || '',
    duration: message.duration || 0,
    status: 'downloading',
    phase: 'Fetching DASH manifest...',
    downloadedSegments: 0,
    totalSegments: 0,
    downloadedBytes: 0,
    bytesPerSec: 0,
    percent: 2,
    error: null,
    retryPayload: { type: 'DOWNLOAD_DASH', ...message },
    startedAt: Date.now()
  };
  activeJobs.set(jobId, job);
  schedulePersist();
  notifyPopup(job.tabId);

  sendOffscreen({
    type: 'OFFSCREEN_START_DASH',
    ruleId,
    jobId,
    url: message.url,
    videoRepId: message.videoRepId || null,
    audioRepId: message.audioRepId || null,
    audioOnly: Boolean(message.audioOnly)
  }).catch(async (err) => {
    job.status = 'error';
    job.error = err?.message || 'Failed to start DASH downloader';
    await removeTempRefererRule(jobRuleIds.get(jobId));
    jobRuleIds.delete(jobId);
    schedulePersist();
    notifyPopup(job.tabId);
  });

  return { ok: true, jobId };
}

async function startDirectJob(message) {
  const filename = sanitizeFilename(message.title || 'video', message.ext || 'mp4');
  const jobId = `dir-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  let downloadId;
  let error = null;
  try {
    downloadId = await api.downloads.download({
      url: message.url,
      filename,
      conflictAction: 'uniquify'
    });
  } catch (err) {
    error = err.message || 'Download failed';
  }

  const job = {
    jobId,
    tabId: message.tabId ?? -1,
    downloadId,
    title: filename,
    thumbnail: message.thumbnail || '',
    favicon: message.favicon || '',
    duration: message.duration || 0,
    status: error ? 'error' : 'downloading',
    phase: error ? 'Failed' : 'Downloading...',
    downloadedBytes: message.size || 0,
    bytesPerSec: 0,
    percent: error ? 0 : 50,
    error,
    retryPayload: { type: 'DOWNLOAD_DIRECT', ...message },
    startedAt: Date.now()
  };
  activeJobs.set(jobId, job);
  if (!error) trackedDownloads.set(downloadId, { jobId, blobUrl: null, ruleId: null });
  schedulePersist();
  notifyPopup(job.tabId);
  return error ? { ok: false, error, jobId } : { ok: true, downloadId, filename, jobId };
}

// ---------------------------------------------------------------------------
// Message Router
// ---------------------------------------------------------------------------
if (globalThis.__VIDEXT_IN_PROCESS_OFFSCREEN__) {
  globalThis.__VIDEXT_BACKGROUND_DISPATCH__ = (message) =>
    handleBackgroundMessage(message, {}).catch((err) => ({ ok: false, error: err?.message || String(err) }));
}

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'background') return;

  const promise = handleBackgroundMessage(message, sender)
    .catch((err) => ({ ok: false, error: err?.message || String(err) }));

  if (isBrowserNamespace) {
    return promise;
  }

  promise.then((result) => sendResponse(result));
  return true;
});

async function handleBackgroundMessage(message, sender) {
  await ensureHydrated();

  switch (message.type) {
    case 'SPA_NAVIGATED': {
      const tabId = sender.tab?.id;
      if (typeof tabId === 'number' && tabId >= 0) {
        tabMediaMap.delete(tabId);
        tabPageMetaMap.delete(tabId);
        tabThumbByIdMap.delete(tabId);
        schedulePersist();
        await updateBadge(tabId);
        notifyPopup(tabId);
      }
      return { ok: true };
    }

    case 'PAGE_META_UPDATE': {
      const tabId = sender.tab?.id;
      if (typeof tabId === 'number' && tabId >= 0 && message.meta) {
        const prev = tabPageMetaMap.get(tabId) || {};
        const incomingSlots = Array.isArray(message.meta.videoSlots) ? message.meta.videoSlots : [];
        tabPageMetaMap.set(tabId, {
          title: message.meta.title || prev.title || '',
          thumbnail: message.meta.thumbnail || prev.thumbnail || '',
          favicon: message.meta.favicon || prev.favicon || sender.tab?.favIconUrl || '',
          duration: message.meta.duration || prev.duration || 0,
          videoSlots: incomingSlots.length > 0 ? incomingSlots : (prev.videoSlots || [])
        });
        schedulePersist();
        notifyPopup(tabId);
      }
      return { ok: true };
    }

    case 'DOM_MEDIA_FOUND': {
      const tabId = sender.tab?.id;
      if (typeof tabId === 'number' && tabId >= 0 && Array.isArray(message.items)) {
        for (const raw of message.items) {
          const classified = classifyMedia({
            url: raw.url,
            contentType: raw.mime || '',
            size: 0,
            statusCode: 200
          });
          if (classified) {
            await addMediaItem(tabId, {
              url: raw.url,
              ...classified,
              duration: raw.duration || 0,
              poster: raw.poster || '',
              title: raw.title || sender.tab?.title || '',
              referer: sender.tab?.url || '',
              source: 'dom'
            });
          }
        }
      }
      return { ok: true };
    }

    case 'GET_TAB_STATE': {
      const tabId = message.tabId;
      const items = getVisibleItemsForTab(tabId);
      const jobs = Array.from(activeJobs.values())
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, 12);
      return { ok: true, items, jobs };
    }

    case 'DISMISS_MEDIA_ITEM': {
      const map = tabMediaMap.get(message.tabId);
      const item = map?.get(message.url);
      if (item) {
        item.dismissed = true;
        schedulePersist();
        await updateBadge(message.tabId);
        notifyPopup(message.tabId);
      }
      return { ok: true };
    }

    case 'CLEAR_TAB_MEDIA': {
      tabMediaMap.delete(message.tabId);
      schedulePersist();
      await updateBadge(message.tabId);
      notifyPopup(message.tabId);
      return { ok: true };
    }

    case 'CLEAR_COMPLETED_JOBS': {
      let cleared = 0;
      for (const [id, job] of activeJobs) {
        if (job.status !== 'complete') continue;
        activeJobs.delete(id);
        cleared++;
      }
      if (cleared) {
        schedulePersist();
        notifyPopup(-1);
      }
      return { ok: true, cleared };
    }

    case 'RESCAN_TAB': {
      const tabId = message.tabId;
      try {
        await sendTab(tabId, { target: 'content', type: 'SCAN_DOM' });
      } catch {
        // Content script unavailable on restricted pages
      }
      const map = tabMediaMap.get(tabId);
      if (map) {
        for (const item of map.values()) {
          if (item.kind === 'hls' && !item.hlsInfo) autoInspectHlsItem(tabId, item);
          if (item.kind === 'dash' && !item.dashInfo) autoInspectDashItem(tabId, item);
        }
      }
      return { ok: true, items: getVisibleItemsForTab(tabId) };
    }

    case 'DOWNLOAD_DIRECT':
      return startDirectJob(message);

    case 'DOWNLOAD_HLS':
      return startHlsJob(message);

    case 'DOWNLOAD_DASH':
      return startDashJob(message);

    case 'RETRY_JOB': {
      const oldJob = activeJobs.get(message.jobId);
      if (!oldJob?.retryPayload) return { ok: false, error: 'Cannot retry this job' };
      const payload = oldJob.retryPayload;
      activeJobs.delete(message.jobId);
      if (payload.type === 'DOWNLOAD_HLS') return startHlsJob(payload);
      if (payload.type === 'DOWNLOAD_DASH') return startDashJob(payload);
      if (payload.type === 'DOWNLOAD_DIRECT') return startDirectJob(payload);
      return { ok: false, error: 'Unsupported retry job type' };
    }

    case 'CANCEL_JOB': {
      const job = activeJobs.get(message.jobId);
      if (job) {
        job.status = 'cancelled';
        job.phase = 'Cancelled';
        job.bytesPerSec = 0;
        if (job.downloadId) {
          Promise.resolve(api.downloads.cancel(job.downloadId)).catch(() => {});
        }
        schedulePersist();
        notifyPopup(job.tabId);
      }
      const ruleId = jobRuleIds.get(message.jobId);
      if (ruleId) {
        jobRuleIds.delete(message.jobId);
        await removeTempRefererRule(ruleId);
      }
      sendOffscreen({
        type: 'OFFSCREEN_CANCEL_JOB',
        jobId: message.jobId
      }).catch(() => {});
      return { ok: true };
    }

    case 'DISMISS_JOB': {
      const job = activeJobs.get(message.jobId);
      const tabId = job?.tabId ?? -1;
      activeJobs.delete(message.jobId);
      schedulePersist();
      notifyPopup(tabId);
      return { ok: true };
    }

    case 'OPEN_DOWNLOAD': {
      if (typeof message.downloadId === 'number') {
        await api.downloads.open(message.downloadId);
      }
      return { ok: true };
    }

    case 'SHOW_DOWNLOAD': {
      if (typeof message.downloadId === 'number') {
        api.downloads.show(message.downloadId);
      }
      return { ok: true };
    }

    case 'SHOW_DOWNLOADS_FOLDER': {
      api.downloads.showDefaultFolder();
      return { ok: true };
    }

    // ---- Messages from Offscreen Document ----
    case 'HLS_PROGRESS': {
      const job = activeJobs.get(message.jobId);
      if (job && job.status === 'downloading') {
        job.phase = message.phase || job.phase;
        job.downloadedSegments = message.downloadedSegments ?? job.downloadedSegments;
        job.totalSegments = message.totalSegments ?? job.totalSegments;
        job.downloadedBytes = message.downloadedBytes ?? job.downloadedBytes;
        job.bytesPerSec = message.bytesPerSec ?? job.bytesPerSec;
        job.percent = message.percent ?? job.percent;
        schedulePersist();
        notifyPopup(job.tabId);
      }
      return { ok: true };
    }

    case 'HLS_READY': {
      const job = activeJobs.get(message.jobId);
      const ruleId = jobRuleIds.get(message.jobId);
      jobRuleIds.delete(message.jobId);
      await removeTempRefererRule(ruleId);

      if (!job || job.status === 'cancelled') {
        sendOffscreen({
          type: 'OFFSCREEN_REVOKE_BLOB',
          blobUrl: message.blobUrl
        }).catch(() => {});
        return { ok: true };
      }

      const filename = sanitizeFilename(job.title, message.containerExt || 'mp4');
      job.phase = 'Saving file...';
      job.percent = 99;
      job.bytesPerSec = 0;
      job.filename = filename;
      job.title = filename;
      job.downloadedBytes = message.totalBytes || job.downloadedBytes;
      schedulePersist();
      notifyPopup(job.tabId);

      try {
        const downloadId = await api.downloads.download({
          url: message.blobUrl,
          filename,
          conflictAction: 'uniquify'
        });
        job.downloadId = downloadId;
        trackedDownloads.set(downloadId, {
          jobId: job.jobId,
          blobUrl: message.blobUrl,
          ruleId: null
        });
      } catch (err) {
        job.status = 'error';
        job.error = err?.message || 'Browser could not save the file';
        sendOffscreen({
          type: 'OFFSCREEN_REVOKE_BLOB',
          blobUrl: message.blobUrl
        }).catch(() => {});
        schedulePersist();
        notifyPopup(job.tabId);
      }
      return { ok: true };
    }

    case 'HLS_ERROR': {
      const job = activeJobs.get(message.jobId);
      const ruleId = jobRuleIds.get(message.jobId);
      jobRuleIds.delete(message.jobId);
      await removeTempRefererRule(ruleId);

      if (job && job.status !== 'cancelled') {
        job.status = 'error';
        job.bytesPerSec = 0;
        job.error = message.error || 'Download failed';
        job.encrypted = Boolean(message.encrypted);
        schedulePersist();
        notifyPopup(job.tabId);
      }
      return { ok: true };
    }

    default:
      return { ok: false, error: `Unknown message type: ${message.type}` };
  }
}
