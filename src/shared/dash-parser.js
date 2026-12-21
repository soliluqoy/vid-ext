/**
 * Pure-JS MPEG-DASH (.mpd) VOD Manifest Parser (ISO/IEC 23009-1).
 *
 * Supports:
 * - Explicit DRM detection (<ContentProtection> -> drmProtected: true)
 * - Live detection (type="dynamic" -> isLive: true)
 * - <BaseURL> inheritance across MPD -> Period -> AdaptationSet -> Representation
 * - <SegmentTemplate> with <SegmentTimeline> ($Number$, $Time$, $RepresentationID$, $Bandwidth$, repeat r)
 * - <SegmentTemplate> with fixed duration + timescale + startNumber
 * - <SegmentList> with <Initialization> + <SegmentURL>
 * - Single-file <SegmentBase> / direct <BaseURL> representations
 *
 * Works in Chrome MV3 (offscreen/worker) AND Node.js unit tests without DOMParser dependency.
 */

import { resolveUri } from './hls-parser.js';

/**
 * Parse ISO 8601 duration strings (e.g. "PT1M23.5S", "PT0H0M15.04S") into seconds.
 */
export function parseIsoDuration(str) {
  if (!str || typeof str !== 'string') return 0;
  const match = str.trim().match(
    /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i
  );
  if (!match) return 0;
  const days = Number(match[3] || 0);
  const hours = Number(match[4] || 0);
  const minutes = Number(match[5] || 0);
  const seconds = Number(match[6] || 0);
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

/**
 * Parse XML attributes from an opening tag string.
 */
function parseXmlAttrs(attrStr) {
  const attrs = {};
  if (!attrStr) return attrs;
  const regex = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = regex.exec(attrStr)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return attrs;
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Minimal zero-dependency XML tree parser sufficient for MPD manifests.
 */
export function parseXml(xml) {
  const cleaned = String(xml || '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();

  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const tokenRegex = /<(\/?)([a-zA-Z0-9_:-]+)([^>]*?)(\/?)>|([^<]+)/g;

  let match;
  while ((match = tokenRegex.exec(cleaned)) !== null) {
    if (match[5] !== undefined) {
      const txt = match[5].trim();
      if (txt) {
        const top = stack[stack.length - 1];
        top.text = top.text ? `${top.text} ${decodeXmlEntities(txt)}` : decodeXmlEntities(txt);
      }
      continue;
    }

    const isClose = match[1] === '/';
    const tag = match[2];
    const attrStr = match[3];
    const isSelfClosing = match[4] === '/';

    if (isClose) {
      // Pop matching tag
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
    } else {
      const node = {
        tag,
        attrs: parseXmlAttrs(attrStr),
        children: [],
        text: ''
      };
      stack[stack.length - 1].children.push(node);
      if (!isSelfClosing) {
        stack.push(node);
      }
    }
  }

  return root;
}

function findChild(node, tag) {
  return node?.children?.find((c) => c.tag === tag) || null;
}

function findChildren(node, tag) {
  return node?.children?.filter((c) => c.tag === tag) || [];
}

function hasAnyDescendant(node, tag) {
  if (!node?.children) return false;
  for (const c of node.children) {
    if (c.tag === tag || hasAnyDescendant(c, tag)) return true;
  }
  return false;
}

function getBaseUrl(node, parentBaseUrl) {
  const baseEl = findChild(node, 'BaseURL');
  if (baseEl && baseEl.text) {
    return resolveUri(baseEl.text.trim(), parentBaseUrl);
  }
  return parentBaseUrl;
}

/**
 * Expand DASH template placeholders ($RepresentationID$, $Bandwidth$, $Number$, $Time$, including %0Nd formatting).
 */
export function expandDashTemplate(template, vars) {
  if (!template) return '';
  return template.replace(/\$\$|\$(RepresentationID|Bandwidth|Number|Time)([^$]*)\$/g, (full, name, fmt) => {
    if (full === '$$') return '$';
    const val = vars[name];
    if (val === undefined || val === null) return '';

    // Optional printf-style zero-padding e.g. %05d
    if (fmt && fmt.startsWith('%')) {
      const padMatch = fmt.match(/^%0(\d+)d$/);
      if (padMatch) {
        const width = Number(padMatch[1]);
        return String(Math.round(Number(val))).padStart(width, '0');
      }
    }
    return String(val);
  });
}

function resolveByteRangeAttr(rangeAttr) {
  if (!rangeAttr) return null;
  const [s, e] = String(rangeAttr).split('-').map(Number);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
  return { start: s, end: e, length: e - s + 1 };
}

function mergeSegmentTemplates(parentTpl, childTpl) {
  if (!parentTpl && !childTpl) return null;
  return {
    attrs: { ...(parentTpl?.attrs || {}), ...(childTpl?.attrs || {}) },
    timeline: findChild(childTpl, 'SegmentTimeline') || findChild(parentTpl, 'SegmentTimeline')
  };
}

function buildRepresentationSegments({
  repNode,
  adaptNode,
  baseUrl,
  periodDuration
}) {
  const repId = repNode.attrs.id || '';
  const bandwidth = Number(repNode.attrs.bandwidth || 0);
  const tpl = mergeSegmentTemplates(
    findChild(adaptNode, 'SegmentTemplate'),
    findChild(repNode, 'SegmentTemplate')
  );

  // Case 1: SegmentTemplate
  if (tpl) {
    const attrs = tpl.attrs;
    const timescale = Number(attrs.timescale || 1);
    const startNumber = Number(attrs.startNumber ?? 1);
    const varsBase = { RepresentationID: repId, Bandwidth: bandwidth };

    let initSegment = null;
    if (attrs.initialization) {
      const initPath = expandDashTemplate(attrs.initialization, varsBase);
      initSegment = { url: resolveUri(initPath, baseUrl), byteRange: null };
    }

    const segments = [];
    const mediaTpl = attrs.media || '';

    if (tpl.timeline && mediaTpl) {
      const sNodes = findChildren(tpl.timeline, 'S');
      let currentTime = 0;
      let currentNumber = startNumber;

      for (let i = 0; i < sNodes.length; i += 1) {
        const s = sNodes[i];
        if (s.attrs.t !== undefined) {
          currentTime = Number(s.attrs.t);
        }
        const dur = Number(s.attrs.d || 0);
        if (dur <= 0) continue;

        let repeat = Number(s.attrs.r || 0);
        if (repeat < 0) {
          // r="-1" repeats until next S@t or end of period
          const nextT = sNodes[i + 1]?.attrs?.t !== undefined
            ? Number(sNodes[i + 1].attrs.t)
            : Math.round(periodDuration * timescale);
          const remaining = Math.max(0, nextT - currentTime);
          repeat = Math.max(0, Math.ceil(remaining / dur) - 1);
        }

        const count = Math.min(repeat + 1, 5000); // safety cap
        for (let k = 0; k < count; k += 1) {
          const segPath = expandDashTemplate(mediaTpl, {
            ...varsBase,
            Number: currentNumber,
            Time: currentTime
          });
          segments.push({
            url: resolveUri(segPath, baseUrl),
            duration: dur / timescale,
            byteRange: null
          });
          currentTime += dur;
          currentNumber += 1;
        }
      }
      return { initSegment, segments, singleFileUrl: null };
    }

    // Fixed duration SegmentTemplate
    const segDur = Number(attrs.duration || 0);
    if (mediaTpl && segDur > 0 && periodDuration > 0) {
      const segDurSec = segDur / timescale;
      const totalCount = Math.min(Math.ceil(periodDuration / segDurSec), 5000);
      for (let i = 0; i < totalCount; i += 1) {
        const num = startNumber + i;
        const segPath = expandDashTemplate(mediaTpl, {
          ...varsBase,
          Number: num,
          Time: i * segDur
        });
        segments.push({
          url: resolveUri(segPath, baseUrl),
          duration: segDurSec,
          byteRange: null
        });
      }
      return { initSegment, segments, singleFileUrl: null };
    }
  }

  // Case 2: SegmentList
  const segList = findChild(repNode, 'SegmentList') || findChild(adaptNode, 'SegmentList');
  if (segList) {
    const timescale = Number(segList.attrs.timescale || 1);
    const durSec = Number(segList.attrs.duration || 0) / timescale;
    let initSegment = null;
    const initNode = findChild(segList, 'Initialization');
    if (initNode?.attrs?.sourceURL) {
      initSegment = {
        url: resolveUri(initNode.attrs.sourceURL, baseUrl),
        byteRange: resolveByteRangeAttr(initNode.attrs.range)
      };
    }
    const segments = findChildren(segList, 'SegmentURL')
      .filter((n) => n.attrs.media)
      .map((n) => ({
        url: resolveUri(n.attrs.media, baseUrl),
        duration: durSec,
        byteRange: resolveByteRangeAttr(n.attrs.mediaRange)
      }));
    return { initSegment, segments, singleFileUrl: null };
  }

  // Case 3: Single-file representation (<BaseURL> with optional <SegmentBase>)
  const repBaseEl = findChild(repNode, 'BaseURL');
  const adaptBaseEl = findChild(adaptNode, 'BaseURL');
  if (repBaseEl?.text || adaptBaseEl?.text) {
    return {
      initSegment: null,
      segments: [{ url: baseUrl, duration: periodDuration, byteRange: null }],
      singleFileUrl: baseUrl
    };
  }

  return { initSegment: null, segments: [], singleFileUrl: null };
}

function buildDashVariantLabel({ width, height, bandwidth }) {
  const parts = [];
  if (width > 0 && height > 0) {
    parts.push(height > width ? `${width}x${height}` : `${height}p`);
  }
  if (bandwidth > 0) {
    const mbps = bandwidth / 1_000_000;
    parts.push(mbps >= 1 ? `${mbps.toFixed(1)} Mbps` : `${Math.round(bandwidth / 1000)} kbps`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Stream';
}

/**
 * Parse an MPEG-DASH (.mpd) XML manifest into structured video/audio variants.
 */
export function parseDashMpd(xmlText, manifestUrl) {
  if (!xmlText || typeof xmlText !== 'string') {
    throw new Error('Empty DASH manifest');
  }

  const tree = parseXml(xmlText);
  const mpd = findChild(tree, 'MPD');
  if (!mpd) {
    throw new Error('Not a valid MPEG-DASH (<MPD>) manifest');
  }

  const drmProtected = hasAnyDescendant(mpd, 'ContentProtection');
  const isLive = String(mpd.attrs.type || 'static').toLowerCase() === 'dynamic';
  const totalDuration = parseIsoDuration(mpd.attrs.mediaPresentationDuration);
  const mpdBaseUrl = getBaseUrl(mpd, manifestUrl);

  const periods = findChildren(mpd, 'Period');
  const videoVariants = [];
  const audioTracks = [];

  for (const period of periods) {
    const periodBaseUrl = getBaseUrl(period, mpdBaseUrl);
    const periodDuration = parseIsoDuration(period.attrs.duration) || totalDuration;
    const adaptationSets = findChildren(period, 'AdaptationSet');

    for (const adapt of adaptationSets) {
      const adaptBaseUrl = getBaseUrl(adapt, periodBaseUrl);
      const adaptMime = (adapt.attrs.mimeType || '').toLowerCase();
      const adaptContentType = (adapt.attrs.contentType || '').toLowerCase();
      const representations = findChildren(adapt, 'Representation');

      for (const rep of representations) {
        const repBaseUrl = getBaseUrl(rep, adaptBaseUrl);
        const mime = (rep.attrs.mimeType || adaptMime).toLowerCase();
        const codecs = rep.attrs.codecs || adapt.attrs.codecs || '';
        const width = Number(rep.attrs.width || adapt.attrs.width || 0);
        const height = Number(rep.attrs.height || adapt.attrs.height || 0);
        const bandwidth = Number(rep.attrs.bandwidth || 0);

        const isVideo =
          adaptContentType === 'video' ||
          mime.startsWith('video/') ||
          (width > 0 && height > 0);
        const isAudio =
          !isVideo &&
          (adaptContentType === 'audio' ||
            mime.startsWith('audio/') ||
            /^mp4a/i.test(codecs));

        if (!isVideo && !isAudio) continue;

        const segInfo = buildRepresentationSegments({
          repNode: rep,
          adaptNode: adapt,
          baseUrl: repBaseUrl,
          periodDuration
        });

        if (segInfo.segments.length === 0) continue;

        const entry = {
          id: rep.attrs.id || `${isVideo ? 'v' : 'a'}-${bandwidth}`,
          mime: mime || (isVideo ? 'video/mp4' : 'audio/mp4'),
          codecs,
          width,
          height,
          bandwidth,
          lang: adapt.attrs.lang || '',
          label: isVideo
            ? buildDashVariantLabel({ width, height, bandwidth })
            : `${Math.round(bandwidth / 1000) || 128} kbps${adapt.attrs.lang ? ` (${adapt.attrs.lang})` : ''}`,
          initSegment: segInfo.initSegment,
          segments: segInfo.segments,
          singleFileUrl: segInfo.singleFileUrl
        };

        if (isVideo) {
          videoVariants.push(entry);
        } else {
          audioTracks.push(entry);
        }
      }
    }
    // Use first VOD period to avoid duplicating multi-period ad stitched feeds
    if (videoVariants.length > 0 || audioTracks.length > 0) break;
  }

  // Prefer MP4/H.264/AAC compatible streams first, then highest resolution/bandwidth
  const mp4Score = (mime) => (mime.includes('mp4') ? 1 : 0);

  videoVariants.sort((a, b) => {
    const areaDiff = (b.width * b.height) - (a.width * a.height);
    if (areaDiff !== 0) return areaDiff;
    const mp4Diff = mp4Score(b.mime) - mp4Score(a.mime);
    if (mp4Diff !== 0) return mp4Diff;
    return b.bandwidth - a.bandwidth;
  });

  audioTracks.sort((a, b) => {
    const mp4Diff = mp4Score(b.mime) - mp4Score(a.mime);
    if (mp4Diff !== 0) return mp4Diff;
    return b.bandwidth - a.bandwidth;
  });

  return {
    type: 'dash',
    drmProtected,
    isLive,
    totalDuration,
    videoVariants,
    audioTracks
  };
}
