import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const vmDir = path.join(rootDir, 'vendor', 'violentmonkey');
const vmDistDir = path.join(vmDir, 'dist-mv3');
const outDir = path.join(rootDir, 'dist');

const skipVmBuild = process.argv.includes('--no-vm-build');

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
    '// Auto-generated classic service worker bundle for VidExt (combined MV3 build).',
    '(() => {',
    '  "use strict";',
    mediaUtilsSrc,
    bgSrc,
    '})();',
    ''
  ].join('\n');
}

function main() {
  if (!fs.existsSync(vmDir)) {
    throw new Error(`Violentmonkey repo not found at ${vmDir}`);
  }

  if (!skipVmBuild || !fs.existsSync(vmDistDir)) {
    console.log('[build] Building Violentmonkey MV3...');
    execSync('npx --yes pnpm@12.26.0 run build:mv3', {
      cwd: vmDir,
      stdio: 'inherit'
    });
  } else {
    console.log('[build] Reusing existing vendor/violentmonkey/dist-mv3 (--no-vm-build).');
  }

  if (!fs.existsSync(vmDistDir)) {
    throw new Error(`Expected Violentmonkey MV3 build output at ${vmDistDir}`);
  }

  console.log('[build] Preparing dist/...');
  fs.rmSync(outDir, { recursive: true, force: true });
  copyDir(vmDistDir, outDir);

  console.log('[build] Overlaying VidExt sources and icons...');
  copyDir(path.join(rootDir, 'src'), path.join(outDir, 'src'));
  copyDir(path.join(rootDir, 'icons'), path.join(outDir, 'icons'));

  // Also expose tel_download.user.js at a conventional userscript path.
  const userscriptsOut = path.join(outDir, 'userscripts');
  fs.mkdirSync(userscriptsOut, { recursive: true });
  fs.copyFileSync(
    path.join(rootDir, 'src', 'userscripts', 'tel_download.js'),
    path.join(userscriptsOut, 'tel_download.user.js')
  );

  // Build classic background bundle so Violentmonkey's classic sw.js and VidExt share one MV3 worker.
  fs.writeFileSync(path.join(outDir, 'vidext-bg.js'), buildClassicBackground(), 'utf8');
  const combinedSw = [
    "globalThis.__VIDEXT_OFFSCREEN_PATH__ = 'offscreen/index.html';",
    "globalThis.__VIDEXT_OFFSCREEN_REASONS__ = ['BLOBS', 'CLIPBOARD', 'WORKERS'];",
    "importScripts('sw.js', 'vidext-bg.js');",
    ''
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'sw-combined.js'), combinedSw, 'utf8');

  // Share Violentmonkey's single MV3 offscreen document with VidExt.
  const offscreenHtmlPath = path.join(outDir, 'offscreen', 'index.html');
  if (fs.existsSync(offscreenHtmlPath)) {
    let offscreenHtml = fs.readFileSync(offscreenHtmlPath, 'utf8');
    const vidextTag = '<script type="module" src="../src/offscreen.js"></script>';
    if (!offscreenHtml.includes('src/offscreen.js')) {
      offscreenHtml = `${offscreenHtml.trim()}\n${vidextTag}\n`;
      fs.writeFileSync(offscreenHtmlPath, offscreenHtml, 'utf8');
    }
  }

  // Merge manifests.
  const vidextManifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
  const vmManifest = JSON.parse(fs.readFileSync(path.join(vmDistDir, 'manifest.json'), 'utf8'));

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
    name: 'VidExt + Violentmonkey — Media & Userscript Downloader',
    version: vidextManifest.version,
    description: `${vidextManifest.description} Includes integrated Violentmonkey userscripts and native Telegram Media Downloader (v2.0).`,
    default_locale: vmManifest.default_locale || 'en',
    minimum_chrome_version: vmManifest.minimum_chrome_version || '135.0',
    incognito: vmManifest.incognito || 'split',
    icons: vidextManifest.icons,
    action: vidextManifest.action,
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
    path.join(outDir, 'manifest.json'),
    JSON.stringify(mergedManifest, null, 2) + '\n',
    'utf8'
  );

  console.log('[build] Done! Load unpacked extension from:', outDir);
}

main();
