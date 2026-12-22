import { canRecordTab, captureConstraints } from './shared/capture.js';
import { formatBytes } from './shared/media-utils.js';

const tabId = Number(location.hash.slice(1));
const video = document.querySelector('video');
const state = document.getElementById('state');
const note = document.getElementById('note');
const clock = document.getElementById('clock');
const start = document.getElementById('start');
const pause = document.getElementById('pause');
const stop = document.getElementById('stop');
const save = document.getElementById('save');
const chunks = [];
const MAX_BYTES = 256 * 1024 * 1024;
let bytes = 0;
let recorder;
let audio;
let stream;
let timer;
let elapsed = 0;
let since;
let ended = false;
let unsaved = false;

function updateClock() {
  const seconds = Math.floor((elapsed + (since == null ? 0 : performance.now() - since)) / 1000);
  clock.textContent = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}

function release() {
  clearInterval(timer);
  stream?.getTracks().forEach(track => track.stop());
  audio?.close().catch(() => {});
  audio = null;
  video.srcObject = null;
}

function finish(reason) {
  if (ended) return;
  ended = true;
  if (since != null) elapsed += performance.now() - since;
  since = null;
  updateClock();
  pause.hidden = stop.hidden = start.hidden = true;
  state.classList.remove('live');
  state.textContent = recorder ? 'Finalizing…' : 'Capture unavailable';
  note.textContent = reason;
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  release();
}

function preview() {
  finish('Chrome ended the capture.');
  if (!bytes) {
    state.textContent = 'No recording';
    unsaved = false;
    return;
  }
  const blob = new Blob(chunks, { type: 'video/webm' });
  chunks.length = 0;
  save.href = URL.createObjectURL(blob);
  save.download = 'VidExt-' + new Date().toISOString().slice(0, 19).replaceAll(':', '-') + '.webm';
  save.hidden = false;
  video.src = save.href;
  video.controls = true;
  video.muted = false;
  state.textContent = 'Ready · ' + formatBytes(bytes);
  note.textContent += ' Save before closing this window.';
}

async function readTarget() {
  const tab = await chrome.tabs.get(tabId);
  if (!canRecordTab(tab) || !tab.active || ended) throw new Error('Reopen VidExt on a supported, fully loaded tab.');
  return tab;
}

async function begin() {
  start.disabled = true;
  state.textContent = 'Starting…';
  try {
    // Tab capture redirects audio away from the speakers. Monitor it once
    // through Web Audio, leaving the live video preview muted.
    audio = new AudioContext();
    await audio.resume();
    await readTarget();
    const id = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    stream = await navigator.mediaDevices.getUserMedia(captureConstraints(id));
    await readTarget();
    if (!stream.getVideoTracks().length) throw new Error('Chrome returned no picture.');
    if (stream.getAudioTracks().length) audio.createMediaStreamSource(stream).connect(audio.destination);
    stream.getVideoTracks()[0].onended = () => finish('Chrome ended the capture.');
    video.srcObject = stream;
    video.play().catch(() => {});
    recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    recorder.ondataavailable = ({ data }) => {
      if (!data.size) return;
      chunks.push(data);
      bytes += data.size;
      if (bytes >= MAX_BYTES) finish('Reached the 256 MiB recording limit.');
    };
    recorder.onerror = event => finish(event.error?.message || 'Recording interrupted.');
    recorder.onstop = preview;
    recorder.start(1000);
    unsaved = true;
    since = performance.now();
    timer = setInterval(updateClock, 250);
    start.hidden = true;
    pause.hidden = stop.hidden = false;
    state.textContent = 'Recording';
    state.classList.add('live');
    note.textContent = 'Stops on navigation or around 256 MiB. Keep this window open until you save.';
  } catch (err) {
    // Navigation may have cancelled the request while getUserMedia was pending.
    if (ended) release();
    else {
      recorder = null;
      finish(err.message);
    }
  }
}

pause.onclick = () => {
  if (recorder.state === 'recording') {
    recorder.pause();
    elapsed += performance.now() - since;
    since = null;
    state.textContent = 'Paused';
    pause.textContent = 'Resume';
  } else if (recorder.state === 'paused') {
    recorder.resume();
    since = performance.now();
    state.textContent = 'Recording';
    pause.textContent = 'Pause';
  }
  state.classList.toggle('live', recorder.state === 'recording');
  updateClock();
};
stop.onclick = () => finish('Recording stopped.');
save.onclick = () => { unsaved = false; };
start.onclick = begin;
window.addEventListener('beforeunload', event => {
  if (unsaved) {
    event.preventDefault();
    event.returnValue = true;
  }
});
window.addEventListener('pagehide', () => {
  release();
  if (save.href) URL.revokeObjectURL(save.href);
});

chrome.tabs.onUpdated.addListener((id, change) => {
  if (id === tabId && (change.url || change.status === 'loading')) finish('Source tab navigated.');
});
chrome.tabs.onRemoved.addListener(id => {
  if (id === tabId) finish('Source tab closed.');
});
chrome.storage.local.get('vidext_theme').then(data => {
  document.documentElement.dataset.theme = data.vidext_theme === 'dark' ? 'dark' : 'light';
});
readTarget().then(tab => {
  document.getElementById('origin').textContent = new URL(tab.url).origin;
  state.textContent = 'Ready';
  start.disabled = false;
}).catch(err => finish(err.message));
