// Check both when offering the action and when acquiring the stream.
export function canRecordTab(tab) {
  if (!Number.isInteger(tab?.id) || tab.id < 0 || tab.pendingUrl || tab.status !== 'complete') return false;
  try {
    const { protocol, hostname } = new URL(tab.url);
    return ['http:', 'https:'].includes(protocol) &&
      !/(^|\.)(telegram\.org|t\.me|telegram\.me)\.?$/i.test(hostname);
  } catch {
    return false;
  }
}

export function captureConstraints(streamId) {
  if (!streamId) throw new Error('Chrome did not grant tab capture.');
  const mandatory = { chromeMediaSource: 'tab', chromeMediaSourceId: streamId };
  return { video: { mandatory }, audio: { mandatory } };
}
