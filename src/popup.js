import { canRecordTab } from './shared/capture.js';
import {
  formatBytes,
  formatSpeed,
  isItemDownloadable,
  sanitizeFilename
} from './shared/media-utils.js';

const api = globalThis.browser?.runtime ? globalThis.browser : chrome;

let currentTabId = null;
let isTelegram = false;
let currentItems = [];
let currentJobs = [];
let activeFilter = 'all'; // 'all' | 'video' | 'audio'

// Local UI state per item URL
const customTitles = new Map();       // url -> edited stem
const selectedOptionKey = new Map();  // url -> option key ("v:0" | "audio")
const editingUrls = new Set();        // urls currently showing inline rename input

const elFilterBar = document.getElementById('filter-bar');
const elBtnDownloadAll = document.getElementById('btn-download-all');
const elMediaList = document.getElementById('media-list');
const elJobsList = document.getElementById('jobs-list');
const elHelperCard = document.getElementById('helper-card');
const elToolbarCount = document.getElementById('toolbar-count');
const elBtnForceDetect = document.getElementById('btn-force-detect');
const elBtnDismissHelper = document.getElementById('btn-dismiss-helper');
const elBtnOpenFolder = document.getElementById('btn-open-folder');
const elBtnClearCompleted = document.getElementById('btn-clear-completed');
const elBtnSidebar = document.getElementById('btn-sidebar');
const elToast = document.getElementById('toast');

let toastTimer = null;
function showToast(msg) {
  elToast.textContent = msg;
  elToast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elToast.classList.add('hidden'), 2000);
}

function sendBg(payload) {
  return api.runtime.sendMessage({ target: 'background', ...payload });
}

async function initTheme() {
  try {
    const data = await api.storage.local.get('vidext_theme');
    const theme = data.vidext_theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', theme);
  } catch {
    document.documentElement.setAttribute('data-theme', 'light');
  }
}

function initSidebar(tab) {
  if (!document.body.classList.contains('sidepanel')) {
    if (!api.sidePanel?.open && !api.sidebarAction?.open) {
      elBtnSidebar.classList.add('hidden');
      return;
    }
    elBtnSidebar.addEventListener('click', () => {
      // Firefox sidebarAction.open() must be invoked synchronously inside the click handler.
      const openPromise = api.sidePanel?.open
        ? api.sidePanel.open({ windowId: tab.windowId })
        : api.sidebarAction.open();
      Promise.resolve(openPromise)
        .then(() => window.close())
        .catch((err) => showToast(err?.message || 'Could not open side panel'));
    });
    return;
  }

  // Rebind tab-specific controls, including recording and Telegram, on navigation.
  api.tabs.onActivated.addListener(({ windowId, tabId }) => {
    if (windowId === tab.windowId && tabId !== tab.id) location.reload();
  });
  api.tabs.onUpdated.addListener((id, change) => {
    if (id === tab.id && change.status === 'complete') location.reload();
  });
}

function formatOverlayDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function shortVariantQuality(variant) {
  if (!variant) return 'Best';
  if (variant.height > 0) return `${variant.height}p`;
  if (variant.resolution) return variant.resolution;
  if (variant.bandwidth > 0) {
    const mbps = variant.bandwidth / 1_000_000;
    return mbps >= 1 ? `${mbps.toFixed(1)}M` : `${Math.round(variant.bandwidth / 1000)}k`;
  }
  return 'Best';
}

function createThumbElement({ thumbnail, favicon, duration }) {
  const wrap = document.createElement('div');
  wrap.className = 'thumb-wrap';

  if (thumbnail) {
    const img = document.createElement('img');
    img.className = 'thumb-img';
    img.referrerPolicy = 'no-referrer';
    img.src = thumbnail;
    img.alt = '';
    img.addEventListener('error', () => {
      img.remove();
      wrap.prepend(createPlaceholderIcon());
    });
    wrap.appendChild(img);
  } else {
    wrap.appendChild(createPlaceholderIcon());
  }

  const durText = formatOverlayDuration(duration);
  if (favicon || durText) {
    const overlay = document.createElement('div');
    overlay.className = 'thumb-overlay';
    if (favicon) {
      const fav = document.createElement('img');
      fav.className = 'thumb-favicon';
      fav.src = favicon;
      fav.alt = '';
      fav.addEventListener('error', () => fav.remove());
      overlay.appendChild(fav);
    }
    if (durText) {
      const span = document.createElement('span');
      span.textContent = durText;
      overlay.appendChild(span);
    }
    wrap.appendChild(overlay);
  }

  return wrap;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function createSvgNode(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function createPlaceholderIcon() {
  const div = document.createElement('div');
  div.className = 'thumb-placeholder';
  const svg = createSvgNode('svg', {
    viewBox: '0 0 24 24',
    width: 26,
    height: 26,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.6'
  });
  svg.append(
    createSvgNode('rect', { x: 3, y: 5, width: 18, height: 14, rx: '2.5' }),
    createSvgNode('polygon', { points: '10,9 15.5,12 10,15', fill: 'currentColor', stroke: 'none' })
  );
  div.appendChild(svg);
  return div;
}

function createIconElement(kind) {
  switch (kind) {
    case 'edit': {
      const svg = createSvgNode('svg', {
        viewBox: '0 0 20 20', width: 13, height: 13, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7'
      });
      svg.appendChild(createSvgNode('path', {
        d: 'M13.5 3.5a2 2 0 0 1 2.8 2.8L7.2 15.4 3.5 16.5l1.1-3.7 8.9-9.3Z',
        'stroke-linejoin': 'round'
      }));
      return svg;
    }
    case 'copy': {
      const svg = createSvgNode('svg', {
        viewBox: '0 0 20 20', width: 13, height: 13, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7'
      });
      svg.append(
        createSvgNode('rect', { x: 7, y: 7, width: 9, height: 9, rx: '1.5' }),
        createSvgNode('path', { d: 'M4 13V5.5A1.5 1.5 0 0 1 5.5 4H13' })
      );
      return svg;
    }
    case 'download': {
      const svg = createSvgNode('svg', {
        viewBox: '0 0 20 20', width: 13, height: 13, fill: 'none', stroke: 'currentColor', 'stroke-width': '2'
      });
      svg.appendChild(createSvgNode('path', {
        d: 'M10 3.5v9m0 0-3.5-3.5M10 12.5l3.5-3.5M4 16h12',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round'
      }));
      return svg;
    }
    case 'play': {
      const svg = createSvgNode('svg', {
        viewBox: '0 0 20 20', width: 12, height: 12, fill: 'currentColor'
      });
      svg.appendChild(createSvgNode('polygon', { points: '5,3.5 16.5,10 5,16.5' }));
      return svg;
    }
    case 'folder': {
      const svg = createSvgNode('svg', {
        viewBox: '0 0 20 20', width: 13, height: 13, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8'
      });
      svg.appendChild(createSvgNode('path', {
        d: 'M2.5 5.5A1.5 1.5 0 0 1 4 4h3.2l1.6 1.8H16A1.5 1.5 0 0 1 17.5 7.3v7.2A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-9Z'
      }));
      return svg;
    }
    case 'trash': {
      const svg = createSvgNode('svg', {
        viewBox: '0 0 20 20', width: 13, height: 13, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7'
      });
      svg.appendChild(createSvgNode('path', {
        d: 'M4 5.5h12M8 5.5V4h4v1.5m-5.5 0 .6 10h5.8l.6-10',
        'stroke-linecap': 'round'
      }));
      return svg;
    }
    default:
      return document.createDocumentFragment();
  }
}

/**
 * Build selectable quality/format options for an HLS or DASH item.
 */
function buildItemOptions(item) {
  if (item.kind === 'hls' && item.hlsInfo?.type === 'master' && item.hlsInfo.variants?.length > 0) {
    const opts = item.hlsInfo.variants.map((v, idx) => ({
      key: `v:${idx}`,
      label: shortVariantQuality(v),
      ext: 'mp4',
      variant: v,
      audioOnly: false
    }));
    const firstAudio = item.hlsInfo.variants.find((v) => v.audioUri)?.audioUri;
    if (firstAudio) {
      opts.push({
        key: 'audio',
        label: 'Audio only',
        ext: 'm4a',
        audioUri: firstAudio,
        audioOnly: true
      });
    }
    return opts;
  }

  if (item.kind === 'dash' && item.dashInfo && !item.dashInfo.drmProtected && !item.dashInfo.isLive) {
    const opts = (item.dashInfo.videoVariants || []).map((v, idx) => ({
      key: `v:${idx}`,
      label: shortVariantQuality(v),
      ext: v.mime?.includes('webm') ? 'webm' : 'mp4',
      variant: v,
      audioOnly: false
    }));
    if (item.dashInfo.audioTracks?.length > 0) {
      const bestAudio = item.dashInfo.audioTracks[0];
      opts.push({
        key: 'audio',
        label: 'Audio only',
        ext: bestAudio.mime?.includes('webm') ? 'weba' : 'm4a',
        audioTrack: bestAudio,
        audioOnly: true
      });
    }
    return opts;
  }

  return [];
}

function getSelectedOption(item, options) {
  if (!options.length) return null;
  const savedKey = selectedOptionKey.get(item.url);
  return options.find((o) => o.key === savedKey) || options[0];
}

function getItemOutputExt(item, selectedOpt) {
  if (selectedOpt) return selectedOpt.ext;
  if (item.kind === 'hls') {
    return item.hlsInfo?.mediaKind === 'audio' ? 'm4a' : 'mp4';
  }
  if (item.kind === 'dash') return 'mp4';
  return item.ext || 'mp4';
}

function itemMatchesFilter(item) {
  if (activeFilter === 'all') return true;
  return activeFilter === 'audio' ? isAudioItem(item) : !isAudioItem(item);
}

function isAudioItem(item) {
  const isAudio =
    item.kind === 'audio' ||
    item.hlsInfo?.mediaKind === 'audio' ||
    (item.kind === 'dash' &&
      item.dashInfo &&
      (item.dashInfo.videoVariants?.length || 0) === 0 &&
      (item.dashInfo.audioTracks?.length || 0) > 0);
  return isAudio;
}

function initTelegram(tabId) {
  elHelperCard.classList.add('hidden');
  document.getElementById('telegram-card').classList.remove('hidden');
  const status = document.getElementById('telegram-status');
  const button = document.getElementById('telegram-download');
  const messages = {
    open: 'Open a video in the Telegram media viewer, then reopen VidExt.',
    unavailable: 'No available Download button. Show the viewer controls and reopen VidExt. Some videos cannot be saved.',
    ready: 'Telegram will handle the current video. Choose a quality in Telegram if prompted.',
    changed: 'The video or its controls changed. Reopen VidExt to check again.',
    requested: 'Download requested. Check Telegram for quality options or progress.'
  };
  const port = api.tabs.connect(tabId, { name: 'telegram-viewer', frameId: 0 });
  port.onMessage.addListener((state) => {
    status.textContent = messages[state];
    button.classList.toggle('hidden', state !== 'ready');
  });
  port.onDisconnect.addListener(() => {
    button.classList.add('hidden');
    status.textContent = (port.error || api.runtime.lastError)
      ? 'Reload Telegram Web and reopen VidExt to connect.'
      : messages.changed;
  });
  button.addEventListener('click', () => {
    button.disabled = true;
    port.postMessage('download');
  });
}

async function init() {
  await initTheme();

  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab) {
    currentTabId = tab.id;
    initSidebar(tab);
    isTelegram = /^https:\/\/(web|webk|webz)\.telegram\.org\//.test(tab.url || '');
    if (isTelegram) initTelegram(tab.id);
    if (canRecordTab(tab) && api.tabCapture) {
      const record = document.getElementById('record-tab');
      record.classList.remove('hidden');
      record.addEventListener('click', async () => {
        record.disabled = true;
        try {
          await api.windows.create({
            url: api.runtime.getURL(`src/recorder.html#${tab.id}`),
            type: 'popup',
            width: 500,
            height: 510
          });
        } catch (err) {
          record.disabled = false;
          showToast(err.message);
        }
      });
    }
  }

  for (const btn of elFilterBar.querySelectorAll('.filter-pill')) {
    btn.addEventListener('click', () => {
      activeFilter = btn.dataset.filter || 'all';
      for (const b of elFilterBar.querySelectorAll('.filter-pill')) {
        b.classList.toggle('active', b === btn);
      }
      renderMedia();
    });
  }

  elBtnDownloadAll.addEventListener('click', handleDownloadAll);

  elBtnForceDetect.addEventListener('click', async () => {
    if (currentTabId === null) return;
    elBtnForceDetect.disabled = true;
    elBtnForceDetect.textContent = 'Scanning...';
    try {
      await sendBg({ type: 'RESCAN_TAB', tabId: currentTabId });
      await refreshState();
      showToast('Rescanned page');
    } finally {
      elBtnForceDetect.disabled = false;
      elBtnForceDetect.textContent = 'Force detection';
    }
  });

  elBtnDismissHelper.addEventListener('click', () => {
    elHelperCard.classList.add('hidden');
  });

  elBtnOpenFolder.addEventListener('click', () => {
    if (api.downloads?.showDefaultFolder) {
      try {
        api.downloads.showDefaultFolder();
        return;
      } catch {
        // Fall through to background
      }
    }
    sendBg({ type: 'SHOW_DOWNLOADS_FOLDER' });
  });

  elBtnClearCompleted.addEventListener('click', async () => {
    const res = await sendBg({ type: 'CLEAR_COMPLETED_JOBS' });
    if (!res?.ok) return showToast('Could not clear completed downloads');
    await refreshState();
    showToast(res.cleared ? 'Cleared completed downloads' : 'No completed downloads');
  });

  api.runtime.onMessage.addListener((message) => {
    if (!message || message.target !== 'popup') return;
    if (message.type === 'STATE_UPDATED') {
      if (message.tabId === currentTabId || message.tabId === -1) {
        if (editingUrls.size === 0) {
          refreshState();
        }
      }
    }
  });
  await refreshState();
}

async function refreshState() {
  if (currentTabId === null) return;
  const res = await sendBg({ type: 'GET_TAB_STATE', tabId: currentTabId }).catch(() => null);
  if (!res?.ok) {
    elToolbarCount.textContent = 'Unavailable';
    showToast('Could not read detected media. Reload VidExt and refresh the page.');
    return;
  }
  currentItems = isTelegram ? [] : (res.items || []);
  currentJobs = res.jobs || [];
  elToolbarCount.textContent = isTelegram ? 'Telegram viewer' : `${currentItems.length} detected`;
  elFilterBar.classList.toggle('hidden', currentItems.length < 2);
  if (currentItems.length < 2) activeFilter = 'all';
  const audio = currentItems.filter(isAudioItem).length;
  const counts = { all: currentItems.length, video: currentItems.length - audio, audio };
  for (const btn of elFilterBar.querySelectorAll('.filter-pill')) {
    const filter = btn.dataset.filter;
    btn.textContent = `${filter[0].toUpperCase()}${filter.slice(1)} ${counts[filter]}`;
    btn.classList.toggle('active', activeFilter === filter);
  }
  renderMedia();
  renderJobs();
}

function getEffectiveStem(item, indexAmongDuplicates, duplicateTotal) {
  const custom = customTitles.get(item.url);
  if (custom) return custom;
  if (duplicateTotal > 1) {
    return `${item.title} (${indexAmongDuplicates + 1})`;
  }
  return item.title;
}

async function handleDownloadAll() {
  const visibleItems = currentItems.filter(itemMatchesFilter);
  const downloadable = visibleItems.filter(isItemDownloadable);
  if (!downloadable.length) return;

  const titleTotals = new Map();
  for (const it of visibleItems) {
    titleTotals.set(it.title, (titleTotals.get(it.title) || 0) + 1);
  }
  const titleSeen = new Map();

  elBtnDownloadAll.disabled = true;
  let started = 0;
  try {
    for (const item of visibleItems) {
      const idx = titleSeen.get(item.title) || 0;
      titleSeen.set(item.title, idx + 1);
      if (!isItemDownloadable(item)) continue;

      const options = buildItemOptions(item);
      const selectedOpt = getSelectedOption(item, options);
      const stem = getEffectiveStem(item, idx, titleTotals.get(item.title) || 1);
      const ok = await startSingleItemDownload(item, selectedOpt, stem);
      if (ok) started += 1;
    }
    if (started > 0) {
      showToast(`Started ${started} downloads`);
      await refreshState();
    }
  } finally {
    elBtnDownloadAll.disabled = false;
  }
}

function renderMedia() {
  elMediaList.innerHTML = '';
  const visibleItems = currentItems.filter(itemMatchesFilter);

  const downloadableCount = visibleItems.filter(isItemDownloadable).length;
  if (downloadableCount >= 2) {
    elBtnDownloadAll.textContent = `Download all (${downloadableCount})`;
    elBtnDownloadAll.classList.remove('hidden');
  } else {
    elBtnDownloadAll.classList.add('hidden');
  }

  const titleTotals = new Map();
  for (const it of visibleItems) {
    titleTotals.set(it.title, (titleTotals.get(it.title) || 0) + 1);
  }
  const titleSeen = new Map();

  for (const item of visibleItems) {
    const dupIdx = titleSeen.get(item.title) || 0;
    titleSeen.set(item.title, dupIdx + 1);
    const dupTotal = titleTotals.get(item.title) || 1;

    const options = buildItemOptions(item);
    const selectedOpt = getSelectedOption(item, options);
    const effectiveExt = getItemOutputExt(item, selectedOpt);

    const card = document.createElement('article');
    card.className = 'media-card';

    const thumb = createThumbElement({
      thumbnail: item.thumbnail,
      favicon: item.favicon,
      duration: item.duration
    });
    card.appendChild(thumb);

    const body = document.createElement('div');
    body.className = 'card-body';

    // Header row: [HLS/DASH/MP4 badge] [Filename or Rename input] [x]
    const header = document.createElement('div');
    header.className = 'card-header';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'title-group';

    const tag = document.createElement('span');
    tag.className = 'tag-badge';
    tag.textContent =
      item.kind === 'hls' ? 'HLS' : item.kind === 'dash' ? 'DASH' : (item.label || item.kind.toUpperCase());
    titleGroup.appendChild(tag);

    const stem = getEffectiveStem(item, dupIdx, dupTotal);
    const displayFilename = sanitizeFilename(stem, effectiveExt);

    if (editingUrls.has(item.url)) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'title-input';
      input.value = stem;
      const commitEdit = () => {
        const val = input.value.trim();
        if (val) customTitles.set(item.url, val);
        editingUrls.delete(item.url);
        renderMedia();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') commitEdit();
        if (e.key === 'Escape') {
          editingUrls.delete(item.url);
          renderMedia();
        }
      });
      input.addEventListener('blur', commitEdit);
      titleGroup.appendChild(input);
      requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
    } else {
      const titleEl = document.createElement('p');
      titleEl.className = 'card-title';
      titleEl.title = displayFilename;
      titleEl.textContent = displayFilename;
      titleGroup.appendChild(titleEl);
    }

    const closeBtn = document.createElement('button');
    closeBtn.className = 'ghost-x';
    closeBtn.innerHTML = '&times;';
    closeBtn.title = 'Hide item';
    closeBtn.addEventListener('click', async () => {
      await sendBg({ type: 'DISMISS_MEDIA_ITEM', tabId: currentTabId, url: item.url });
      await refreshState();
    });

    header.append(titleGroup, closeBtn);
    body.appendChild(header);

    // Unsupported DRM / Live guards for HLS & DASH
    if (item.kind === 'hls' && item.hlsInfo?.encrypted) {
      const warn = document.createElement('div');
      warn.className = 'warn-pill';
      warn.textContent = `Encrypted / DRM (${item.hlsInfo.encryptionMethod}) — Unsupported`;
      body.appendChild(warn);
      card.appendChild(body);
      elMediaList.appendChild(card);
      continue;
    }

    if (item.kind === 'dash' && item.dashInfo?.drmProtected) {
      const warn = document.createElement('div');
      warn.className = 'warn-pill';
      warn.textContent = 'DRM Protected DASH — Unsupported';
      body.appendChild(warn);
      card.appendChild(body);
      elMediaList.appendChild(card);
      continue;
    }

    if (
      (item.kind === 'hls' && item.hlsInfo?.isLive) ||
      (item.kind === 'dash' && item.dashInfo?.isLive)
    ) {
      const warn = document.createElement('div');
      warn.className = 'warn-pill';
      warn.textContent = 'Live stream — Downloading live streams is unsupported';
      body.appendChild(warn);
      card.appendChild(body);
      elMediaList.appendChild(card);
      continue;
    }

    // Bottom Controls Row
    const controls = document.createElement('div');
    controls.className = 'controls-row';

    const left = document.createElement('div');
    left.className = 'controls-left';

    const editBtn = document.createElement('button');
    editBtn.className = 'mini-icon-btn';
    editBtn.title = 'Rename file';
    editBtn.appendChild(createIconElement('edit'));
    editBtn.addEventListener('click', () => {
      editingUrls.add(item.url);
      renderMedia();
    });
    left.appendChild(editBtn);

    const pill = document.createElement('div');
    pill.className = 'quality-pill';

    const fmtSpan = document.createElement('span');
    fmtSpan.className = 'quality-fmt';
    fmtSpan.textContent = effectiveExt.toUpperCase();
    pill.appendChild(fmtSpan);

    if (options.length > 0) {
      const select = document.createElement('select');
      select.className = 'quality-select';
      select.title = 'Select quality or audio-only';

      for (const opt of options) {
        const el = document.createElement('option');
        el.value = opt.key;
        el.textContent = opt.label;
        if (selectedOpt && opt.key === selectedOpt.key) el.selected = true;
        select.appendChild(el);
      }

      select.addEventListener('change', () => {
        selectedOptionKey.set(item.url, select.value);
        renderMedia();
      });
      pill.appendChild(select);
    } else {
      const stat = document.createElement('span');
      stat.className = 'quality-static';
      if (item.size > 0) {
        stat.textContent = formatBytes(item.size);
      } else if (item.kind === 'hls' && item.hlsInfo?.segmentCount) {
        stat.textContent = item.hlsInfo.mediaKind === 'audio' ? 'Audio' : `${item.hlsInfo.segmentCount} seg`;
      } else if (item.kind === 'dash' && !item.dashInfo) {
        stat.textContent = 'Inspecting...';
      } else {
        stat.textContent = item.kind === 'hls' || item.kind === 'dash' ? 'Stream' : 'Direct';
      }
      pill.appendChild(stat);
    }
    left.appendChild(pill);

    const right = document.createElement('div');
    right.className = 'controls-right';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'mini-icon-btn';
    copyBtn.title = 'Copy stream URL';
    copyBtn.appendChild(createIconElement('copy'));
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(item.url);
        showToast('URL copied');
      } catch {
        showToast('Copy failed');
      }
    });
    right.appendChild(copyBtn);

    const dlBtn = document.createElement('button');
    dlBtn.className = 'btn-download';
    const dlLabel = document.createElement('span');
    dlLabel.textContent = 'Download';
    dlBtn.append(createIconElement('download'), dlLabel);
    dlBtn.disabled = item.kind === 'dash' && !item.dashInfo;
    dlBtn.addEventListener('click', () => handleDownloadItem(item, selectedOpt, stem, dlBtn));
    right.appendChild(dlBtn);

    controls.append(left, right);
    body.appendChild(controls);
    card.appendChild(body);
    elMediaList.appendChild(card);
  }
}

async function startSingleItemDownload(item, selectedOpt, title) {
  if (item.kind === 'video' || item.kind === 'audio') {
    const res = await sendBg({
      type: 'DOWNLOAD_DIRECT',
      url: item.url,
      title,
      ext: item.ext,
      referer: item.referer,
      tabId: currentTabId,
      thumbnail: item.thumbnail,
      favicon: item.favicon,
      duration: item.duration,
      size: item.size
    });
    return Boolean(res?.ok);
  }

  if (item.kind === 'hls') {
    let targetUrl = item.url;
    let audioUrl = null;
    let variantLabel = '';
    let width = 0;
    let height = 0;

    if (selectedOpt?.audioOnly && selectedOpt.audioUri) {
      targetUrl = selectedOpt.audioUri;
      variantLabel = 'Audio';
    } else if (selectedOpt?.variant) {
      targetUrl = selectedOpt.variant.uri;
      audioUrl = selectedOpt.variant.audioUri || null;
      variantLabel = selectedOpt.label;
      width = selectedOpt.variant.width || 0;
      height = selectedOpt.variant.height || 0;
    }

    const res = await sendBg({
      type: 'DOWNLOAD_HLS',
      url: targetUrl,
      audioUrl,
      width,
      height,
      title,
      variantLabel,
      referer: item.referer,
      tabId: currentTabId,
      thumbnail: item.thumbnail,
      favicon: item.favicon,
      duration: item.duration
    });
    return Boolean(res?.ok);
  }

  if (item.kind === 'dash') {
    const audioOnly = Boolean(selectedOpt?.audioOnly);
    const videoRepId = !audioOnly ? (selectedOpt?.variant?.id || null) : null;
    const audioRepId = selectedOpt?.audioTrack?.id || item.dashInfo?.audioTracks?.[0]?.id || null;

    const res = await sendBg({
      type: 'DOWNLOAD_DASH',
      url: item.url,
      videoRepId,
      audioRepId,
      audioOnly,
      title,
      variantLabel: selectedOpt?.label || '',
      referer: item.referer,
      tabId: currentTabId,
      thumbnail: item.thumbnail,
      favicon: item.favicon,
      duration: item.duration
    });
    return Boolean(res?.ok);
  }

  return false;
}

async function handleDownloadItem(item, selectedOpt, stem, btn) {
  btn.disabled = true;
  const ok = await startSingleItemDownload(item, selectedOpt, stem);
  btn.disabled = false;

  if (ok) {
    if (item.kind === 'video' || item.kind === 'audio') {
      showToast('Download started');
    } else {
      showToast(selectedOpt?.audioOnly ? 'Downloading audio...' : 'Downloading & muxing MP4...');
    }
    await refreshState();
  } else {
    showToast('Could not start download');
  }
}

function renderJobs() {
  elJobsList.innerHTML = '';

  for (const job of currentJobs) {
    const card = document.createElement('article');
    card.className = 'media-card';

    const thumb = createThumbElement({
      thumbnail: job.thumbnail,
      favicon: job.favicon,
      duration: job.duration
    });
    card.appendChild(thumb);

    const body = document.createElement('div');
    body.className = 'card-body';

    const header = document.createElement('div');
    header.className = 'card-header';

    const titleEl = document.createElement('p');
    titleEl.className = 'card-title';
    titleEl.title = job.title;
    titleEl.textContent = job.title;

    const dismissBtn = document.createElement('button');
    dismissBtn.className = 'ghost-x';
    dismissBtn.innerHTML = '&times;';
    dismissBtn.title = 'Remove';
    dismissBtn.addEventListener('click', async () => {
      if (job.status === 'downloading') {
        await sendBg({ type: 'CANCEL_JOB', jobId: job.jobId });
      }
      await sendBg({ type: 'DISMISS_JOB', jobId: job.jobId });
      await refreshState();
    });

    header.append(titleEl, dismissBtn);
    body.appendChild(header);

    if (job.status === 'complete') {
      const controls = document.createElement('div');
      controls.className = 'controls-row';

      const meta = document.createElement('span');
      meta.className = 'toolbar-meta';
      meta.textContent = [formatBytes(job.downloadedBytes), 'Saved'].filter(Boolean).join(' · ');

      const right = document.createElement('div');
      right.className = 'controls-right';

      const delBtn = document.createElement('button');
      delBtn.className = 'mini-icon-btn';
      delBtn.title = 'Dismiss from list';
      delBtn.appendChild(createIconElement('trash'));
      delBtn.addEventListener('click', async () => {
        await sendBg({ type: 'DISMISS_JOB', jobId: job.jobId });
        await refreshState();
      });
      right.appendChild(delBtn);

      if (typeof job.downloadId === 'number') {
        const playGroup = document.createElement('div');
        playGroup.className = 'btn-play-group';

        const playBtn = document.createElement('button');
        playBtn.className = 'btn-play';
        const playLabel = document.createElement('span');
        playLabel.textContent = 'Play';
        playBtn.append(createIconElement('play'), playLabel);
        playBtn.title = 'Open downloaded file';
        playBtn.addEventListener('click', () => {
          // Firefox requires downloads.open() to run directly inside a user input handler.
          if (api.downloads?.open) {
            Promise.resolve(api.downloads.open(job.downloadId)).catch(() => {
              sendBg({ type: 'OPEN_DOWNLOAD', downloadId: job.downloadId });
            });
          } else {
            sendBg({ type: 'OPEN_DOWNLOAD', downloadId: job.downloadId });
          }
        });

        const folderBtn = document.createElement('button');
        folderBtn.className = 'btn-play-folder';
        folderBtn.appendChild(createIconElement('folder'));
        folderBtn.title = 'Show in folder';
        folderBtn.addEventListener('click', () => {
          if (api.downloads?.show) {
            Promise.resolve(api.downloads.show(job.downloadId)).catch(() => {
              sendBg({ type: 'SHOW_DOWNLOAD', downloadId: job.downloadId });
            });
          } else {
            sendBg({ type: 'SHOW_DOWNLOAD', downloadId: job.downloadId });
          }
        });

        playGroup.append(playBtn, folderBtn);
        right.appendChild(playGroup);
      }

      controls.append(meta, right);
      body.appendChild(controls);
    } else if (job.status === 'downloading') {
      const progWrap = document.createElement('div');
      progWrap.className = 'job-progress-wrap';

      const progRow = document.createElement('div');
      progRow.className = 'job-progress-row';

      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      fill.className = 'progress-fill';
      fill.style.width = `${Math.max(4, Math.min(100, job.percent || 0))}%`;
      track.appendChild(fill);

      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'btn-cancel';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', async () => {
        await sendBg({ type: 'CANCEL_JOB', jobId: job.jobId });
        await refreshState();
      });

      progRow.append(track, cancelBtn);

      const line = document.createElement('div');
      line.className = 'job-meta-line';

      const phaseSpan = document.createElement('span');
      phaseSpan.className = 'job-phase';
      phaseSpan.textContent = job.phase || 'Downloading...';

      const rightControls = document.createElement('span');
      const sizeStr = formatBytes(job.downloadedBytes);
      const speedStr = formatSpeed(job.bytesPerSec);
      rightControls.textContent = [sizeStr, speedStr, `${job.percent || 0}%`].filter(Boolean).join(' · ');

      line.append(phaseSpan, rightControls);
      progWrap.append(progRow, line);
      body.appendChild(progWrap);
    } else {
      const errRow = document.createElement('div');
      errRow.className = 'error-row';

      const warn = document.createElement('div');
      warn.className = 'warn-pill';
      const errText = job.error || (job.status === 'cancelled' ? 'Cancelled' : 'Failed');
      warn.title = errText;
      warn.textContent = errText;
      errRow.appendChild(warn);

      if (job.retryPayload && !job.encrypted) {
        const retryBtn = document.createElement('button');
        retryBtn.className = 'btn-retry';
        retryBtn.textContent = 'Retry';
        retryBtn.addEventListener('click', async () => {
          await sendBg({ type: 'RETRY_JOB', jobId: job.jobId });
          await refreshState();
        });
        errRow.appendChild(retryBtn);
      }

      body.appendChild(errRow);
    }

    card.appendChild(body);
    elJobsList.appendChild(card);
  }
}

init();
