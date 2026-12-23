# VidExt — Media, HLS & DASH Downloader (Chrome MV3 & Firefox MV2)

A lightweight, pure client-side browser extension for **Chrome (MV3)** and **Firefox (MV2)** that detects and downloads standard, **non-DRM** web media directly inside your browser — with **no backend server** required.

## Features
- **Automatic media detection** via `chrome.webRequest` (network traffic) and deep DOM + open Shadow DOM scanning (`<video>`, `<audio>`, `<source>`).
- **Direct media downloads** (`.mp4`, `.webm`, `.mov`, `.mkv`, `.mp3`, `.m4a`, `.ogg`, `.wav`, `.flac`) using Chrome's native `chrome.downloads` API.
- **Unencrypted HLS (`.m3u8`) support**:
  - Auto-inspects master playlists, collapses child video/audio sub-playlists, and filters out subtitle/I-frame playlists.
  - Supports `#EXT-X-BYTERANGE` (`Range` requests) and separate `#EXT-X-MEDIA:TYPE=AUDIO` tracks.
  - Pure-JS ISO-BMFF MP4 muxer merges video + audio fMP4 tracks (and remuxes H.264/AAC MPEG-TS streams) into a single standard, seekable `.mp4` (or `.m4a` audio-only).
- **Unencrypted MPEG-DASH (`.mpd`) support**:
  - Auto-inspects VOD DASH manifests (`SegmentTemplate` + `SegmentTimeline`, fixed-duration templates, `SegmentList`, and single-file `BaseURL`).
  - Downloads selected video resolution + matching audio track concurrently and muxes them into a single standard `.mp4` (or `.m4a` audio-only).
- **Polished Popup UI & Queue**:
  - Video thumbnails with site favicon & duration overlay, inline filename renaming, quality/audio-only dropdown, filter pills (`All` / `Video` / `Audio`), live transfer speed, **Cancel** / **Retry**, **Play** & **Show in Folder**, and **Open in side panel** to keep the media list visible while switching tabs. Close the panel with Chrome’s × button.
- **Strict DRM / Encryption handling**: Automatically flags encrypted HLS (`#EXT-X-KEY`), DRM-protected DASH (`<ContentProtection>`), and live streams as unsupported.

## Install in Chrome (Load Unpacked)

### Combined build (VidExt + Violentmonkey + Telegram Media Downloader)
```powershell
npm run build          # Chrome MV3 -> dist/
npm run build:firefox  # Firefox MV2 -> dist-firefox/
npm run build:all      # Both Chrome & Firefox
```
1. Open `chrome://extensions` and enable **Developer mode**.
2. Disable any old standalone VidExt loaded from `C:\zsolusi\vid-ext`. The root contains only the build template `manifest.base.json`.
3. **Load unpacked** from `C:\zsolusi\vid-ext\dist` only, or click **Reload** on the existing combined extension. Pin it and refresh open pages.

## Install in Firefox

### Temporary install (local testing)
```powershell
npm run build:firefox
```
1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `C:\zsolusi\vid-ext\dist-firefox\manifest.json`.
3. Pin **VidExt** to the toolbar. Use the toolbar button for the popup, the sidebar icon to dock VidExt in Firefox's sidebar, or right-click the toolbar icon → **Settings** to open Violentmonkey.

> **Note:** Tab recording (`tabCapture`) is Chrome-only and is hidden automatically in Firefox. All media/HLS/DASH detection, muxing, sidebar mode, Violentmonkey userscripts, and Telegram Web downloads work in Firefox.

### Self-distributed signed `.xpi` (unlisted on AMO)
To package a signed `.xpi` that any Firefox user can install in one click without Developer Mode or a public store listing:
```powershell
$env:VIDEXT_GECKO_ID = "vidext@yourdomain.com"   # optional; defaults to manifest.base.json
npm run build:firefox
npx web-ext sign --source-dir dist-firefox --channel unlisted --api-key <AMO_JWT_ISSUER> --api-secret <AMO_JWT_SECRET>
```
Set `VIDEXT_FIREFOX_UPDATE_URL` before building if you also want self-hosted automatic updates via `updates.json`.

The toolbar shows a green count for active downloads, otherwise a red dot for unresolved failures, otherwise a blue dot for downloadable media on this tab. Clear or retry failed jobs to dismiss the warning. Media counts appear in the popup.

- The trash button clears completed downloads from the list without deleting files or detected media. Access Violentmonkey through Chrome’s **Extension options** or Firefox's toolbar context menu (**Settings**).
- `src/userscripts/tel_download.js` (from `zsolusi/telegram-media-downloader`, GPLv3) is injected natively on `web.telegram.org`, `webk.telegram.org`, and `webz.telegram.org`, and also exposed at `userscripts/tel_download.user.js`.
- In Chrome MV3, Violentmonkey's `sw.js` and VidExt share one service worker (`sw-combined.js`) and one offscreen document (`offscreen/index.html`). In Firefox MV2, they share one persistent background page (`background-combined.html`) with in-process HLS/DASH muxing.

> To skip rebuilding Violentmonkey after it has already been built into `vendor/violentmonkey/dist-mv3` (Chrome) or `vendor/violentmonkey/dist` (Firefox), run `node scripts/build.mjs --target=all --no-vm-build`.

## Record an authorized tab

Reload the extension and accept the new Chrome `tabCapture` permission if prompted. On a fully loaded HTTP or HTTPS page you have permission to record, open VidExt and select **Record tab**. Check the site shown in the separate recorder window, then select **Start recording**. Chrome captures the visible tab content and its audio, including other sounds in that tab. The microphone and other tabs are excluded.

Use **Pause** and **Resume** as needed. **Stop** ends capture and opens a preview. Select **Save WebM** and confirm the download before closing the window. Recordings are held locally in memory. Changing the page URL, reloading, closing the source tab or reaching about 256 MiB stops recording. Closing the recorder discards unsaved data.

This records playback in real time. Browser-protected content may appear blank. The recorder is unavailable on Telegram, where VidExt uses the viewer controls below.

## Telegram Web video downloads

After installing or reloading VidExt, refresh [Telegram Web](https://web.telegram.org/). Open a video in the full media viewer in Web A or Web K. With Telegram's download control visible, open VidExt and select **Download with Telegram**. Return to Telegram to choose a quality if prompted and check progress.

VidExt activates the viewer's existing download control once. Telegram handles the transfer, filename and any quality choices. The extension's regular URL scanner, batch downloads and queue do not handle Telegram Web videos. VidExt does not read MTProto traffic or fetch local stream URLs.

If the button is missing, show the viewer controls and reopen VidExt. Protected videos, hidden controls and unsupported viewer layouts won't offer the shortcut. If a request has no effect, use Telegram's own Download button directly.

## Run Tests
Requires Node.js 20+:

```powershell
node --test tests/*.test.js
```

For the Telegram viewer checks, serve the repository locally with `python3 -m http.server 8000 --bind 127.0.0.1` and open `/tests/telegram.html` on that server in Chromium. Expect **PASS**. These tests use simulated viewer controls and a mock extension port. They do not contact Telegram.

On the same local server, open `/tests/recorder.html` and click **Start recording**. Repeat at `/tests/recorder.html?navigate` for automatic stop. Each test generates a picture and a quiet tone, checks pause and resume, and should show **PASS** with a playable WebM preview. Chrome's extension and tab capture APIs are simulated in these tests.
