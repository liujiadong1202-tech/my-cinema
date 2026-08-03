export function createMsePlayer(video, codec) {
  const MediaSourceCtor = window.ManagedMediaSource || window.MediaSource;
  const ms = new MediaSourceCtor();
  const listeners = {};
  let sb = null;
  let appending = false;
  let appended = 0;
  let retries = 0;
  let readyToPlay = false;
  let pendingEnd = false;
  const queue = [];
  const D = (() => {
    const d = (window.__p2pDebug = window.__p2pDebug || {});
    d.mse = d.mse || {};
    const s = d.mse;
    s.appendCalls = s.appendCalls || 0;
    s.updateends = s.updateends || 0;
    s.errors = s.errors || 0;
    s.bufferedchanges = s.bufferedchanges || 0;
    s.queueMax = s.queueMax || 0;
    return s;
  })();
  const bufferedSummary = () => {
    try {
      if (!sb || !sb.buffered || !sb.buffered.length) return '无';
      let out = '';
      for (let i = 0; i < sb.buffered.length; i++) {
        out += `[${sb.buffered.start(i).toFixed(1)}-${sb.buffered.end(i).toFixed(1)}]`;
      }
      return out;
    } catch {
      return '?';
    }
  };
  const snapshot = () => {
    D.queueLen = queue.length;
    D.appending = appending;
    D.sbUpdating = !!sb?.updating;
    D.currentTime = video.currentTime;
    D.paused = video.paused;
    D.readyState = video.readyState;
    D.buffered = bufferedSummary();
    D.duration = video.duration;
  };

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
    D.appending = true;
    D.queueLen = queue.length;
    D.queueMax = Math.max(D.queueMax, queue.length);
    const next = queue[0];
    try {
      sb.appendBuffer(next);
      D.appendCalls++;
      queue.shift();
    } catch (e) {
      appending = false;
      D.appending = false;
      D.errors++;
      D.lastError = String(e?.name || e);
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

  let pendingDuration = null;
  const applyDuration = () => {
    if (pendingDuration == null) return;
    if (ms.readyState !== 'open' || sb?.updating) return;
    try {
      ms.duration = pendingDuration;
      pendingDuration = null;
    } catch {
      // ignore
    }
  };

  const dbg = () => (window.__p2pDebug = window.__p2pDebug || {});

  ms.addEventListener(
    'sourceopen',
    () => {
      dbg().mseSourceOpened = (dbg().mseSourceOpened || 0) + 1;
      try {
        sb = ms.addSourceBuffer(codec);
        sb.addEventListener('error', (e) => {
          D.errors++;
          D.lastError = 'SourceBuffer error';
          console.error('[mse] SourceBuffer error', e);
        });
        if (window.ManagedMediaSource) {
          sb.addEventListener('bufferedchange', () => {
            D.bufferedchanges++;
          });
        }
        sb.addEventListener('updateend', () => {
          appending = false;
          D.appending = false;
          D.sbUpdating = false;
          D.updateends++;
          appended++;
          retries = 0;
          applyDuration();
          maybeEnd();
          trim();
          drain();
          snapshot();
          if (appended > 1) fireReady();
          dbg().mseAppends = (dbg().mseAppends || 0) + 1;
        });
        applyDuration();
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
  if (window.ManagedMediaSource) {
    video.disableRemotePlayback = true;
    video.addEventListener('startstreaming', () => {
      const p = video.play();
      p?.catch?.(() => {});
    });
  }

  video.src = URL.createObjectURL(ms);
  const snapTimer = setInterval(snapshot, 1000);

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
    setDuration(duration) {
      if (typeof duration !== 'number' || !isFinite(duration) || duration <= 0) return;
      pendingDuration = duration;
      applyDuration();
    },
    endOfStream() {
      dbg().mseEnded = true;
      D.endCalled = true;
      if (ms.readyState === 'open' && !appending && !sb?.updating && !queue.length) {
        try {
          ms.endOfStream();
          D.endExecuted = true;
        } catch {
          // ignore
        }
      } else {
        pendingEnd = true;
      }
      fireReady();
      snapshot();
    },
    on(event, cb) {
      listeners[event] = cb;
    },
    destroy() {
      clearInterval(snapTimer);
      video.removeEventListener('timeupdate', trim);
      try {
        ms.endOfStream();
      } catch {
        // ignore
      }
    }
  };
}
