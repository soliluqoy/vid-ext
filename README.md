# VidExt — Media, HLS & DASH Downloader (Chrome MV3)

A lightweight, pure client-side Chrome Manifest V3 extension that detects and downloads standard, **non-DRM** web media directly inside Chrome — with **no backend server** and **no build step** required.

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
  - Video thumbnails with site favicon & duration overlay, inline filename renaming, quality/audio-only dropdown, filter pills (`All` / `Video` / `Audio`), live transfer speed, **Cancel** / **Retry**, **Play** & **Show in Folder**, and Light/Dark theme toggle.
- **Strict DRM / Encryption handling**: Automatically flags encrypted HLS (`#EXT-X-KEY`), DRM-protected DASH (`<ContentProtection>`), and live streams as unsupported.

## Install in Chrome (Load Unpacked)

### Standalone VidExt (includes native Telegram Media Downloader)
1. Open Chrome and navigate to `chrome://extensions`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select `c:\zsolusi\vid-ext`.
4. Pin **VidExt** to your Chrome toolbar.

### Combined Build (VidExt + Violentmonkey + Telegram Media Downloader)
```powershell
npm run build
```
Then load `c:\zsolusi\vid-ext\dist` as an unpacked extension in `chrome://extensions`.
- The **Userscripts** button (`</>`) in VidExt's popup toolbar opens the integrated **Violentmonkey** dashboard (`options/index.html`).
- `src/userscripts/tel_download.js` (from `zsolusi/telegram-media-downloader`, GPLv3) is injected natively on `web.telegram.org`, `webk.telegram.org`, and `webz.telegram.org`, and also exposed at `userscripts/tel_download.user.js`.
- Violentmonkey's `sw.js` and VidExt's classic background bundle share one MV3 service worker (`sw-combined.js`) and one offscreen document (`offscreen/index.html`).

> To skip rebuilding Violentmonkey after it has already been built into `vendor/violentmonkey/dist-mv3`, run `node scripts/build.mjs --no-vm-build`.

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
