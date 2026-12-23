import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const vmDir = path.join(rootDir, 'vendor', 'violentmonkey');
const vmMv3DistDir = path.join(vmDir, 'dist-mv3');
const vmMv2DistDir = path.join(vmDir, 'dist');
const chromeOutDir = path.join(rootDir, 'dist');
const firefoxOutDir = path.join(rootDir, 'dist-firefox');

const skipVmBuild = process.argv.includes('--no-vm-build');

function parseTarget() {
  const arg = process.argv.find((a) => a.startsWith('--target='));
  const target = arg ? arg.slice('--target='.length).toLowerCase() : 'chrome';
  if (!['chrome', 'firefox', 'all'].includes(target)) {
    throw new Error(`Unsupported --target value "${target}". Use chrome, firefox, or all.`);
  }
  return target;
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function buildClassicBackground() {
  const mediaUtilsSrc = fs
    .readFileSync(path.join(rootDir, 'src', 'shared', 'media-utils.js'), 'utf8')
    .replace(/^export\s+(?=(const|let|var|function|async function|class)\b)/gm, '');

  const bgSrc = fs
    .readFileSync(path.join(rootDir, 'src', 'background.js'), 'utf8')
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+['"]\.\/shared\/media-utils\.js['"];?\s*/m, '');

  return [
    '// Auto-generated classic background bundle for VidExt (combined build).',
    '(() => {',
    '  "use strict";',
    mediaUtilsSrc,
    bgSrc,
    '})();',
    ''
  ].join('\n');
}

function suppressVmToolbarWrites(workerPath) {
  // Suppress toolbar writes only in the bundled VM background script. Keep its
  // internal script accounting and promise-based call sites intact.
  const setters = new Set(['setBadgeText', 'setBadgeBackgroundColor', 'setIcon', 'setTitle']);
  const worker = fs.readFileSync(workerPath, 'utf8').replace(
    /[\w$]+\.(setBadgeText|setBadgeBackgroundColor|setIcon|setTitle)\(/g,
    (_, method) => {
      setters.delete(method);
      return '(async () => {})(';
    }
  );
  if (setters.size) {
    throw new Error(`Review VM toolbar integration in ${path.basename(workerPath)}: missing ${[...setters]}`);
  }
  fs.writeFileSync(workerPath, worker);
}

function overlayVidExtAssets(outDir) {
  copyDir(path.join(rootDir, 'src'), path.join(outDir, 'src'));
  copyDir(path.join(rootDir, 'icons'), path.join(outDir, 'icons'));

  // Share markup and controls, but give the side panel / sidebar a distinct page.
  const popup = fs.readFileSync(path.join(outDir, 'src', 'popup.html'), 'utf8');
  fs.writeFileSync(
    path.join(outDir, 'src', 'sidepanel.html'),
    popup.replace('<body>', '<body class="sidepanel">')
  );

  // Also expose tel_download.user.js at a conventional userscript path.
  const userscriptsOut = path.join(outDir, 'userscripts');
  fs.mkdirSync(userscriptsOut, { recursive: true });
  fs.copyFileSync(
    path.join(rootDir, 'src', 'userscripts', 'tel_download.js'),
    path.join(userscriptsOut, 'tel_download.user.js')
  );

  // Build classic background bundle so Violentmonkey and VidExt share one background context.
  fs.writeFileSync(path.join(outDir, 'vidext-bg.js'), buildClassicBackground(), 'utf8');
}

function buildChrome(vidextManifest) {
  if (!skipVmBuild || !fs.existsSync(vmMv3DistDir)) {
    console.log('[build:chrome] Building Violentmonkey MV3...');
    execSync('npx --yes pnpm@12.26.0 run build:mv3', {
      cwd: vmDir,
      stdio: 'inherit'
    });
  } else {
    console.log('[build:chrome] Reusing existing vendor/violentmonkey/dist-mv3 (--no-vm-build).');
  }

  if (!fs.existsSync(vmMv3DistDir)) {
    throw new Error(`Expected Violentmonkey MV3 build output at ${vmMv3DistDir}`);
  }

  console.log('[build:chrome] Preparing dist/...');
  fs.rmSync(chromeOutDir, { recursive: true, force: true });
  copyDir(vmMv3DistDir, chromeOutDir);
  suppressVmToolbarWrites(path.join(chromeOutDir, 'sw.js'));

  console.log('[build:chrome] Overlaying VidExt sources and icons...');
  overlayVidExtAssets(chromeOutDir);

  const combinedSw = [
    "globalThis.__VIDEXT_OFFSCREEN_PATH__ = 'offscreen/index.html';",
    "globalThis.__VIDEXT_OFFSCREEN_REASONS__ = ['BLOBS', 'CLIPBOARD', 'WORKERS'];",
    // Register VidExt with Chrome's native callback API before VM wraps it.
    "importScripts('vidext-bg.js');",
    // VM may otherwise reply to unrelated messages while its startup is pending.
    '(() => {',
    '  const event = chrome.runtime.onMessage;',
    '  const add = event.addListener.bind(event);',
    '  event.addListener = listener => add((message, sender, reply) => {',
    "    if (['background', 'offscreen', 'popup', 'content'].includes(message?.target)) return;",
    '    return listener(message, sender, reply);',
    '  });',
    '})();',
    "importScripts('sw.js');",
    ''
  ].join('\n');
  fs.writeFileSync(path.join(chromeOutDir, 'sw-combined.js'), combinedSw, 'utf8');

  // Share Violentmonkey's single MV3 offscreen document with VidExt.
  const offscreenHtmlPath = path.join(chromeOutDir, 'offscreen', 'index.html');
  if (fs.existsSync(offscreenHtmlPath)) {
    let offscreenHtml = fs.readFileSync(offscreenHtmlPath, 'utf8');
    const vidextTag = '<script type="module" src="../src/offscreen.js"></script>';
    if (!offscreenHtml.includes('src/offscreen.js')) {
      offscreenHtml = `${offscreenHtml.trim()}\n${vidextTag}\n`;
      fs.writeFileSync(offscreenHtmlPath, offscreenHtml, 'utf8');
    }
  }

  const vmManifest = JSON.parse(fs.readFileSync(path.join(vmMv3DistDir, 'manifest.json'), 'utf8'));

  const permissions = Array.from(new Set([
    ...(vidextManifest.permissions || []),
    ...(vmManifest.permissions || [])
  ]));
  const optionalPermissions = (vmManifest.optional_permissions || []).filter(
    (p) => !permissions.includes(p)
  );
  const hostPermissions = Array.from(new Set([
    ...(vidextManifest.host_permissions || []),
    ...(vmManifest.host_permissions || [])
  ]));

  const mergedManifest = {
    manifest_version: 3,
    name: vidextManifest.name,
    version: vidextManifest.version,
    description: vidextManifest.description,
    default_locale: vmManifest.default_locale || 'en',
    minimum_chrome_version: vmManifest.minimum_chrome_version || '135.0',
    incognito: vmManifest.incognito || 'split',
    icons: vidextManifest.icons,
    action: vidextManifest.action,
    side_panel: vidextManifest.side_panel,
    background: {
      service_worker: 'sw-combined.js'
    },
    options_ui: vmManifest.options_ui,
    commands: vmManifest.commands,
    content_scripts: vidextManifest.content_scripts,
    permissions,
    ...(optionalPermissions.length > 0 ? { optional_permissions: optionalPermissions } : {}),
    host_permissions: hostPermissions
  };

  fs.writeFileSync(
    path.join(chromeOutDir, 'manifest.json'),
    JSON.stringify(mergedManifest, null, 2) + '\n',
    'utf8'
  );

  console.log('[build:chrome] Done! Load unpacked extension from:', chromeOutDir);
}

function buildFirefox(vidextManifest) {
  if (!skipVmBuild || !fs.existsSync(vmMv2DistDir)) {
    console.log('[build:firefox] Building Violentmonkey MV2 (Firefox)...');
    execSync('npx --yes pnpm@12.26.0 run build', {
      cwd: vmDir,
      stdio: 'inherit'
    });
  } else {
    console.log('[build:firefox] Reusing existing vendor/violentmonkey/dist (--no-vm-build).');
  }

  if (!fs.existsSync(vmMv2DistDir)) {
    throw new Error(`Expected Violentmonkey MV2 build output at ${vmMv2DistDir}`);
  }

  console.log('[build:firefox] Preparing dist-firefox/...');
  fs.rmSync(firefoxOutDir, { recursive: true, force: true });
  copyDir(vmMv2DistDir, firefoxOutDir);

  const vmManifest = JSON.parse(fs.readFileSync(path.join(vmMv2DistDir, 'manifest.json'), 'utf8'));
  const vmBgScripts = vmManifest.background?.scripts || ['background/index.js'];
  const vmWorkerFile = vmBgScripts.find((s) => s.includes('background/index.js')) || vmBgScripts[0];
  suppressVmToolbarWrites(path.join(firefoxOutDir, vmWorkerFile));

  console.log('[build:firefox] Overlaying VidExt sources and icons...');
  overlayVidExtAssets(firefoxOutDir);

  // Firefox does not support tabCapture or offscreen documents; omit Chrome-only pages.
  for (const rel of ['src/recorder.html', 'src/recorder.js', 'src/recorder.css', 'src/offscreen.html']) {
    fs.rmSync(path.join(firefoxOutDir, rel), { force: true });
  }

  // Firefox MV2 runs HLS/DASH inspection & muxing directly in the persistent background page.
  const ffEnvScript = [
    '// Configure VidExt for Firefox MV2 in-process background execution.',
    'globalThis.__VIDEXT_IN_PROCESS_OFFSCREEN__ = true;',
    'globalThis.__VIDEXT_OFFSCREEN_READY__ = new Promise((resolve) => {',
    '  globalThis.__VIDEXT_RESOLVE_OFFSCREEN__ = resolve;',
    '});',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(firefoxOutDir, 'vidext-ff-env.js'), ffEnvScript, 'utf8');

  // Guard VM's runtime.onMessage listener so it ignores VidExt messages during startup/runtime.
  const vmGuardScript = [
    '(() => {',
    "  const vidextTargets = new Set(['background', 'offscreen', 'popup', 'content']);",
    '  for (const ns of [globalThis.browser, globalThis.chrome]) {',
    '    const event = ns?.runtime?.onMessage;',
    '    if (!event?.addListener || event.__vidextGuarded) continue;',
    '    const add = event.addListener.bind(event);',
    '    const wrapped = (listener) => add((message, sender, reply) => {',
    '      if (vidextTargets.has(message?.target)) return;',
    '      return listener(message, sender, reply);',
    '    });',
    '    try {',
    '      event.addListener = wrapped;',
    '    } catch {',
    "      Object.defineProperty(event, 'addListener', { value: wrapped, configurable: true, writable: true });",
    '    }',
    '    event.__vidextGuarded = true;',
    '  }',
    '})();',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(firefoxOutDir, 'vidext-vm-guard.js'), vmGuardScript, 'utf8');

  const vmScriptTags = vmBgScripts
    .map((script) => `    <script src="${script}"></script>`)
    .join('\n');
  const bgHtml = [
    '<!doctype html>',
    '<html lang="en">',
    '  <head>',
    '    <meta charset="utf-8" />',
    '    <title>VidExt Background</title>',
    '  </head>',
    '  <body>',
    '    <script src="vidext-ff-env.js"></script>',
    '    <script src="vidext-bg.js"></script>',
    '    <script src="vidext-vm-guard.js"></script>',
    vmScriptTags,
    '    <script type="module" src="src/offscreen.js"></script>',
    '  </body>',
    '</html>',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(firefoxOutDir, 'background-combined.html'), bgHtml, 'utf8');

  // Filter out Chrome-only permissions that Firefox MV2 rejects or warns on.
  const firefoxExcludedPermissions = new Set([
    'chrome://favicon/',
    'sidePanel',
    'tabCapture',
    'offscreen',
    'declarativeNetRequest'
  ]);
  const rawPermissions = [
    ...(vidextManifest.permissions || []),
    ...(vmManifest.permissions || []),
    'downloads.open'
  ];
  const hasAllUrls = rawPermissions.includes('<all_urls>');
  if (!hasAllUrls) {
    rawPermissions.push(...(vidextManifest.host_permissions || []));
  }
  const permissions = Array.from(new Set(rawPermissions)).filter(
    (p) => !firefoxExcludedPermissions.has(p)
  );
  const optionalPermissions = (vmManifest.optional_permissions || []).filter(
    (p) => !permissions.includes(p) && !firefoxExcludedPermissions.has(p)
  );

  const geckoBase = vidextManifest.browser_specific_settings?.gecko || {};
  const gecko = {
    id: process.env.VIDEXT_GECKO_ID || geckoBase.id || 'vidext@zsolusi.dev',
    strict_min_version: geckoBase.strict_min_version || '142.0',
    data_collection_permissions: geckoBase.data_collection_permissions || {
      required: ['none']
    }
  };
  if (process.env.VIDEXT_FIREFOX_UPDATE_URL) {
    gecko.update_url = process.env.VIDEXT_FIREFOX_UPDATE_URL;
  }

  const mergedManifest = {
    manifest_version: 2,
    name: vidextManifest.name,
    version: vidextManifest.version,
    description: 'Download videos and audio, and manage userscripts.',
    default_locale: vmManifest.default_locale || 'en',
    icons: vidextManifest.icons,
    browser_action: {
      default_popup: vidextManifest.action.default_popup,
      default_title: vidextManifest.action.default_title,
      default_icon: vidextManifest.action.default_icon
    },
    sidebar_action: {
      default_title: vidextManifest.name,
      default_panel: vidextManifest.side_panel?.default_path || 'src/sidepanel.html',
      default_icon: vidextManifest.icons,
      open_at_install: false
    },
    background: {
      page: 'background-combined.html'
    },
    options_ui: vmManifest.options_ui,
    commands: vmManifest.commands,
    content_scripts: [
      ...(vmManifest.content_scripts || []),
      ...(vidextManifest.content_scripts || [])
    ],
    permissions,
    ...(optionalPermissions.length > 0 ? { optional_permissions: optionalPermissions } : {}),
    browser_specific_settings: { gecko }
  };

  fs.writeFileSync(
    path.join(firefoxOutDir, 'manifest.json'),
    JSON.stringify(mergedManifest, null, 2) + '\n',
    'utf8'
  );

  console.log('[build:firefox] Done! Load temporary add-on from:', path.join(firefoxOutDir, 'manifest.json'));
}

function main() {
  if (!fs.existsSync(vmDir)) {
    throw new Error(`Violentmonkey repo not found at ${vmDir}`);
  }

  const target = parseTarget();
  const vidextManifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.base.json'), 'utf8'));

  if (target === 'chrome' || target === 'all') {
    buildChrome(vidextManifest);
  }
  if (target === 'firefox' || target === 'all') {
    buildFirefox(vidextManifest);
  }
}

main();
