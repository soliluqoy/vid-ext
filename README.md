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
1. Open Chrome and navigate to `chrome://extensions`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select `c:\zsolusi\vid-ext`.
4. Pin **VidExt** to your Chrome toolbar.

## Run Tests
Requires Node.js 20+:

```powershell
node --test tests/*.test.js
```
