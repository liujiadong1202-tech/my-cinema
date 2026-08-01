export function createMsePlayer(video, codec) {
  const ms = new MediaSource();
  const listeners = {};
  let sb = null;
  let appending = false;
  let appended = 0;
  let retries = 0;
  let readyToPlay = false;
  let pendingEnd = false;
  const queue = [];

  const fireReady = () => {
    if (readyToPlay) return;
    readyToPlay = true;
    listeners.readyToPlay?.();
  };

  const maybeEnd = () => {
    if (!pendingEnd || appending || !sb || sb.updating || queue.length) return;
    pendingEnd = false;
    if (ms.readyState === 'open') {
      try {
        ms.endOfStream();
      } catch {
        // ignore
      }
    }
  };

  const drain = () => {
    if (appending || !sb || sb.updating || !queue.length) return;
    appending = true;
    const next = queue[0];
    try {
      sb.appendBuffer(next);
      queue.shift();
    } catch (e) {
      appending = false;
      if (e?.name === 'QuotaExceededError') {
        retries++;
        dbg().mseQuotaRetries = (dbg().mseQuotaRetries || 0) + 1;
        if (retries === 1 || retries % 10 === 0) {
          console.warn('[mse] 缓冲满，等待播放消耗后重试（第', retries, '次）');
        }
        if (!retryTimer) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            drain();
          }, 1000);
        }
        return;
      }
      dbg().mseQuotaFailures = (dbg().mseQuotaFailures || 0) + 1;
      console.error('[mse] appendBuffer 失败:', e);
      listeners.error?.(e);
    }
  };

  let retryTimer = null;

  const dbg = () => (window.__p2pDebug = window.__p2pDebug || {});

  ms.addEventListener(
    'sourceopen',
    () => {
      try {
        sb = ms.addSourceBuffer(codec);
        sb.addEventListener('updateend', () => {
          appending = false;
          appended++;
          retries = 0;
          maybeEnd();
          trim();
          drain();
          if (appended > 1) fireReady();
          dbg().mseAppends = (dbg().mseAppends || 0) + 1;
        });
        drain();
        maybeEnd();
      } catch (e) {
        console.error('[mse] addSourceBuffer 失败:', e);
        listeners.error?.(e);
      }
    },
    { once: true }
  );

  const trim = () => {
    if (!sb || !sb.buffered || !sb.buffered.length || sb.updating) return;
    try {
      const t = video.currentTime;
      const lastEnd = sb.buffered.end(sb.buffered.length - 1);
      if (lastEnd - t > 60) {
        const limit = Math.max(0, t - 30);
        if (limit > 0.5 && sb.buffered.start(0) < limit) sb.remove(0, limit);
      }
    } catch {
      // ignore
    }
  };
  video.addEventListener('timeupdate', trim);

  video.src = URL.createObjectURL(ms);

  return {
    append(buffer) {
      queue.push(buffer);
      drain();
    },
    getAhead() {
      if (!sb || !sb.buffered || !sb.buffered.length) return -1;
      try {
        return sb.buffered.end(sb.buffered.length - 1) - video.currentTime;
      } catch {
        return -1;
      }
    },
    endOfStream() {
      dbg().mseEnded = true;
      if (ms.readyState === 'open' && !appending && !sb?.updating && !queue.length) {
        try {
          ms.endOfStream();
        } catch {
          // ignore
        }
      } else {
        pendingEnd = true;
      }
      fireReady();
    },
    on(event, cb) {
      listeners[event] = cb;
    },
    destroy() {
      video.removeEventListener('timeupdate', trim);
      try {
        ms.endOfStream();
      } catch {
        // ignore
      }
    }
  };
}
