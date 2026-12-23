// Only the top-level Telegram Web viewer participates. Keep media URLs and
// element references in this document for the lifetime of the popup.
(() => {
  const api = globalThis.browser?.runtime ? globalThis.browser : chrome;
  // Match each client's primary activation event. Sending both risks
  // toggling a transfer back off when the control changes to Cancel.
  const viewers = [
    {
      root: '#MediaViewer',
      event: matchMedia('(pointer: coarse)').matches ? 'click' : 'mousedown',
      video: '.MediaViewerSlide--active:not(.MediaViewerSlide--moving) video',
      // Web A replaces this icon with a cancel spinner during a transfer.
      download: '.MediaViewerActions button:has(.icon-download)'
    },
    {
      root: '.media-viewer-whole.active:not(.backwards, .live)',
      event: 'ontouchstart' in window ? 'mousedown' : 'click',
      video: '.media-viewer-mover.center video',
      download: '.media-viewer-buttons > button.quality-download-options-button-menu'
    }
  ];

  function visible(element) {
    return !element.closest('[hidden], [inert], [aria-hidden="true"], .hide') &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }

  function clickable(button) {
    if (!visible(button) || button.closest(':disabled, [aria-disabled="true"], .disabled')) return false;
    const { left, top, width, height } = button.getBoundingClientRect();
    return width > 0 && height > 0 &&
      button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  }

  function inspectViewer() {
    const candidates = [];
    for (const layout of viewers) {
      for (const viewer of document.querySelectorAll(layout.root)) {
        for (const video of viewer.querySelectorAll(layout.video)) {
          if (visible(video)) candidates.push({ viewer, video, layout });
        }
      }
    }
    if (candidates.length !== 1) return { status: 'open' };
    const { viewer, video, layout } = candidates[0];
    if (viewer.classList.contains('no-forwards')) return { status: 'unavailable' };
    const buttons = [...viewer.querySelectorAll(layout.download)].filter(clickable);
    if (buttons.length !== 1) return { status: 'unavailable' };
    return { status: 'ready', event: layout.event, button: buttons[0], video, src: video.currentSrc || video.src };
  }

  api.runtime.onConnect.addListener((port) => {
    if (port.name !== 'telegram-viewer' || port.sender?.id !== api.runtime.id) return;
    const initial = inspectViewer();
    port.postMessage(initial.status);
    if (initial.status !== 'ready') return;

    function download(action) {
      if (action !== 'download') return;
      port.onMessage.removeListener(download);
      const current = inspectViewer();
      if (current.button !== initial.button || current.video !== initial.video || current.src !== initial.src) {
        port.postMessage('changed');
        return;
      }
      current.button.dispatchEvent(new MouseEvent(current.event, {
        bubbles: true,
        cancelable: true,
        button: 0,
        detail: 1,
        view: window
      }));
      port.postMessage('requested');
    }
    port.onMessage.addListener(download);
  });
})();
