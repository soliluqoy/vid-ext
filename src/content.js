/**
 * Content script:
 * 1. Scans <video>, <audio>, and <source> elements (including open Shadow DOMs) for direct HTTP(S) media URLs.
 * 2. Maintains a cumulative per-video slot cache (poster, duration, per-post author/caption) so
 *    virtualized infinite-scroll feeds (like X/Twitter Home) never lose thumbnails or titles when
 *    off-screen tweets are unmounted from the DOM.
 * 3. Detects SPA pathname changes so stale videos from a previous feed/post are cleared automatically.
 */

(() => {
  const api = globalThis.browser?.runtime ? globalThis.browser : chrome;
  const MAX_CACHED_SLOTS = 80;
  const reportedUrls = new Set();
  const seenSlots = new Map(); // slotKey -> { thumbnail, duration, width, height, src, title, seenAt }
  let lastMetaSignature = '';
  let lastRoutePath = `${window.location.origin}${window.location.pathname}`;

  function getFaviconUrl() {
    const link = document.querySelector(
      'link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]'
    );
    if (link?.href) return link.href;
    try {
      return new URL('/favicon.ico', window.location.origin).href;
    } catch {
      return '';
    }
  }

  function queryAllDeep(selector, root = document, depth = 0, out = []) {
    if (!root || depth > 5) return out;
    try {
      const matched = root.querySelectorAll(selector);
      for (const el of matched) out.push(el);
      const all = root.querySelectorAll('*');
      for (const el of all) {
        if (el.shadowRoot) {
          queryAllDeep(selector, el.shadowRoot, depth + 1, out);
        }
      }
    } catch {
      // Ignore inaccessible roots
    }
    return out;
  }

  function captureVideoFrame(video) {
    try {
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return '';
      const targetW = 192;
      const targetH = Math.max(
        60,
        Math.min(144, Math.round((video.videoHeight / video.videoWidth) * targetW))
      );
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return '';
      ctx.drawImage(video, 0, 0, targetW, targetH);
      return canvas.toDataURL('image/jpeg', 0.72);
    } catch {
      return '';
    }
  }

  function getThumbnailForVideo(video) {
    if (video.poster && /^https?:\/\//i.test(video.poster)) {
      return video.poster;
    }

    const container =
      video.closest('[data-testid="videoComponent"], [data-testid="videoPlayer"], .video-js, .plyr, figure') ||
      video.parentElement?.parentElement;

    if (container) {
      const imgs = container.querySelectorAll('img');
      for (const img of imgs) {
        const src = img.currentSrc || img.src || '';
        if (!src || !/^https?:\/\//i.test(src)) continue;
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        if ((w > 0 && w < 48) || (h > 0 && h < 48)) continue;
        if (/profile_images|avatar|emoji/i.test(src)) continue;
        return src;
      }

      const bgNodes = container.querySelectorAll('[style*="background-image"]');
      for (const node of bgNodes) {
        const match = (node.getAttribute('style') || '').match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
        if (match && !/profile_images|avatar/i.test(match[1])) {
          return match[1];
        }
      }
    }

    return captureVideoFrame(video);
  }

  function getPostTitleForNode(node) {
    const article = node.closest('article, [data-testid="tweet"], [role="article"], shreddit-post, figure');
    if (!article) return '';

    const userNode = article.querySelector('[data-testid="User-Name"]');
    const tweetTextNode = article.querySelector('[data-testid="tweetText"]');
    if (userNode || tweetTextNode) {
      const rawAuthor = (userNode?.textContent || '').split('@')[0].trim();
      const handleMatch = (userNode?.textContent || '').match(/@[a-zA-Z0-9_]+/);
      const author = rawAuthor || (handleMatch ? handleMatch[0] : '');
      const snippet = (tweetTextNode?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 64);
      const combined = [author, snippet].filter(Boolean).join(' - ');
      if (combined.length >= 2) return combined;
    }

    const heading = article.querySelector('h1, h2, h3, figcaption');
    const headingText = (heading?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 72);
    if (headingText.length >= 3) return headingText;

    return '';
  }

  function getFallbackPageThumbnail() {
    const ogImg = document.querySelector('meta[property="og:image"], meta[name="twitter:image"]');
    if (ogImg?.content && /^https?:\/\//i.test(ogImg.content) && !/profile_images/i.test(ogImg.content)) {
      return ogImg.content;
    }
    return '';
  }

  function getCleanTitle() {
    const ogTitle = document.querySelector('meta[property="og:title"]')?.content?.trim();
    const docTitle = (document.title || '').replace(/^\(\d+\)\s*/, '').trim();
    if (docTitle && docTitle.length >= 3) return docTitle;
    if (ogTitle && ogTitle.length >= 3) return ogTitle;
    return docTitle || ogTitle || '';
  }

  function extractSlotKey(thumb, src, duration, idx) {
    const combined = `${thumb || ''} ${src || ''}`;
    const idMatch = combined.match(/(?<![0-9])\d{8,}(?![0-9])/);
    if (idMatch) return `id:${idMatch[0]}`;
    if (thumb && !thumb.startsWith('data:')) return `thumb:${thumb}`;
    if (src) return `src:${src}`;
    return `pos:${idx}:${Math.round(duration * 10)}`;
  }

  function checkSpaNavigation() {
    const currentPath = `${window.location.origin}${window.location.pathname}`;
    if (currentPath !== lastRoutePath) {
      lastRoutePath = currentPath;
      reportedUrls.clear();
      seenSlots.clear();
      lastMetaSignature = '';
      api.runtime.sendMessage({
        target: 'background',
        type: 'SPA_NAVIGATED',
        url: window.location.href
      }).catch(() => {});
      setTimeout(() => collectMediaAndMeta(true), 400);
    }
  }

  function collectMediaAndMeta(force = false) {
    checkSpaNavigation();

    const found = [];
    const title = getCleanTitle();
    const videos = queryAllDeep('video');
    const audios = queryAllDeep('audio');
    const allMedia = [...videos, ...audios];

    let bestDuration = 0;

    for (let idx = 0; idx < videos.length; idx += 1) {
      const v = videos[idx];
      const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      if (duration > bestDuration) bestDuration = duration;
      const thumb = getThumbnailForVideo(v);
      const src = /^https?:\/\//i.test(v.currentSrc || v.src || '') ? (v.currentSrc || v.src) : '';
      const postTitle = getPostTitleForNode(v);

      if (thumb || duration > 0 || src || postTitle) {
        const key = extractSlotKey(thumb, src, duration, idx);
        const prev = seenSlots.get(key) || {};
        seenSlots.set(key, {
          thumbnail: thumb || prev.thumbnail || '',
          duration: duration || prev.duration || 0,
          width: v.videoWidth || prev.width || 0,
          height: v.videoHeight || prev.height || 0,
          src: src || prev.src || '',
          title: postTitle || prev.title || '',
          seenAt: Date.now()
        });
        if (seenSlots.size > MAX_CACHED_SLOTS) {
          const oldestKey = seenSlots.keys().next().value;
          if (oldestKey) seenSlots.delete(oldestKey);
        }
      }
    }

    // Proactively scan video-thumbnail <img> nodes (e.g., X Videos tab before <video> mounts or after poster swaps)
    const posterImgs = document.querySelectorAll(
      'img[src*="video_thumb"], img[src*="poster"], [data-testid="videoComponent"] img, [data-testid="videoPlayer"] img'
    );
    for (const img of posterImgs) {
      const thumb = img.currentSrc || img.src || '';
      if (!thumb || !/^https?:\/\//i.test(thumb) || /profile_images|avatar|emoji/i.test(thumb)) continue;
      const postTitle = getPostTitleForNode(img);
      const key = extractSlotKey(thumb, '', 0, 0);
      const prev = seenSlots.get(key) || {};
      seenSlots.set(key, {
        thumbnail: thumb,
        duration: prev.duration || 0,
        width: prev.width || 0,
        height: prev.height || 0,
        src: prev.src || '',
        title: postTitle || prev.title || '',
        seenAt: Date.now()
      });
      if (seenSlots.size > MAX_CACHED_SLOTS) {
        const oldestKey = seenSlots.keys().next().value;
        if (oldestKey) seenSlots.delete(oldestKey);
      }
    }

    for (const el of allMedia) {
      const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
      const poster = el.tagName === 'VIDEO' ? getThumbnailForVideo(el) : '';
      const postTitle = el.tagName === 'VIDEO' ? getPostTitleForNode(el) : '';
      const candidates = [];

      if (el.currentSrc) candidates.push({ url: el.currentSrc, mime: '' });
      if (el.src) candidates.push({ url: el.src, mime: '' });

      for (const source of el.querySelectorAll('source')) {
        if (source.src) {
          candidates.push({ url: source.src, mime: source.type || '' });
        }
      }

      for (const c of candidates) {
        if (!c.url || !/^https?:\/\//i.test(c.url)) continue;
        if (!force && reportedUrls.has(c.url)) continue;
        reportedUrls.add(c.url);
        found.push({
          url: c.url,
          mime: c.mime,
          duration,
          title: postTitle || title,
          poster
        });
      }
    }

    if (found.length > 0) {
      api.runtime.sendMessage({
        target: 'background',
        type: 'DOM_MEDIA_FOUND',
        items: found
      }).catch(() => {});
    }

    const videoSlots = Array.from(seenSlots.values());
    const fallbackThumb = videoSlots.find((s) => s.thumbnail)?.thumbnail || getFallbackPageThumbnail();
    const favicon = getFaviconUrl();
    const slotsSig = `${videoSlots.length}|${videoSlots
      .slice(-8)
      .map((s) => `${Math.round(s.duration)}:${(s.thumbnail || '').slice(0, 32)}:${(s.title || '').slice(0, 20)}`)
      .join(',')}`;
    const sig = `${title}|${slotsSig}`;

    if (force || sig !== lastMetaSignature) {
      lastMetaSignature = sig;
      api.runtime.sendMessage({
        target: 'background',
        type: 'PAGE_META_UPDATE',
        meta: {
          title,
          thumbnail: fallbackThumb,
          favicon,
          duration: bestDuration,
          videoSlots
        }
      }).catch(() => {});
    }
  }

  collectMediaAndMeta(false);

  document.addEventListener('loadedmetadata', () => collectMediaAndMeta(false), true);
  document.addEventListener('play', () => setTimeout(() => collectMediaAndMeta(false), 300), true);
  window.addEventListener('popstate', () => checkSpaNavigation());

  let scanTimeout = null;
  const observer = new MutationObserver(() => {
    checkSpaNavigation();
    if (scanTimeout) return;
    scanTimeout = setTimeout(() => {
      scanTimeout = null;
      collectMediaAndMeta(false);
    }, 650);
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'poster']
    });
  }

  api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.target !== 'content') return;
    if (message.type === 'SCAN_DOM') {
      reportedUrls.clear();
      collectMediaAndMeta(true);
      if (globalThis.browser?.runtime) return Promise.resolve({ ok: true });
      sendResponse({ ok: true });
    }
  });
})();
