import { Ac3Decoder, codecToId } from './ac3Decoder.js';

const LEAD = 0.4;
const HOLD_MAX = 1.2;
const TOL = 0.3;
const DECODE_AHEAD = 3;
const TICK = 100;

export function createAudioPlayer({ video }) {
  const stats = { decoded: 0, scheduled: 0, dropped: 0, resync: 0, errors: 0, batches: 0, samples: 0 };
  let ac = null;
  let dest = null;
  let decoder = null;
  let decoderOpening = null;
  let codec = 'ac-3';
  let timescale = 48000;
  let raw = [];
  let ready = [];
  let decodedEnd = 0;
  let t0 = 0;
  let c0 = 0;
  let anchored = false;
  let activeSources = new Set();
  let timer = null;
  let destroyed = false;

  const dbg = () => (window.__p2pDebug = window.__p2pDebug || {});

  function ensureAudio() {
    if (!ac) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) {
        stats.errors++;
        return null;
      }
      ac = new Ctx();
      dest = ac.createGain();
      dest.gain.value = 1;
      dest.connect(ac.destination);
    }
    return ac;
  }

  function ensureDecoder() {
    if (decoder) return Promise.resolve(decoder);
    if (!decoderOpening) {
      decoderOpening = (async () => {
        const d = new Ac3Decoder(codecToId(codec), timescale);
        await d.open();
        decoder = d;
        return d;
      })().catch((e) => {
        decoderOpening = null;
        stats.errors++;
        stats.lastError = String(e?.message || e);
        throw e;
      });
    }
    return decoderOpening;
  }

  function stopActive() {
    for (const s of activeSources) {
      try {
        s.stop();
      } catch {
        // ignore
      }
    }
    activeSources.clear();
  }

  function resync() {
    anchored = false;
    stopActive();
    ready = [];
    stats.resync++;
  }

  function schedule() {
    if (!ac || destroyed) return;
    const now = video.currentTime || 0;
    if (video.paused) return;
    if (ac.state === 'suspended') {
      try {
        ac.resume();
      } catch {
        // ignore
      }
    }
    while (ready.length) {
      const ch = ready[0];
      if (ch.media + ch.dur < now - 0.05) {
        ready.shift();
        stats.dropped++;
        continue;
      }
      if (ch.media - now > HOLD_MAX) return;
      if (!anchored) {
        t0 = ch.media;
        c0 = ac.currentTime + LEAD;
        anchored = true;
      } else if (Math.abs(ch.media - t0) > TOL) {
        t0 = ch.media;
        c0 = ac.currentTime + LEAD;
        anchored = true;
        stats.resync++;
      }
      const src = ac.createBufferSource();
      src.buffer = ch.buffer;
      src.connect(dest);
      const node = src;
      src.onended = () => activeSources.delete(node);
      try {
        src.start(c0);
      } catch {
        ready.shift();
        continue;
      }
      activeSources.add(node);
      t0 += ch.dur;
      c0 += ch.dur;
      ready.shift();
      stats.scheduled++;
    }
  }

  async function pump() {
    if (destroyed) return;
    if (!ensureAudio()) return;
    if (raw.length && !decoder) {
      try {
        await ensureDecoder();
      } catch (e) {
        stats.lastError = String(e?.message || e);
        if (!stats.lastErrorShownAt || Date.now() - stats.lastErrorShownAt > 5000) {
          stats.lastErrorShownAt = Date.now();
          console.warn('[audio] 解码器初始化失败:', e?.message || e);
        }
        return;
      }
    }
    while (decoder && raw.length && decodedEnd - (video.currentTime || 0) < DECODE_AHEAD) {
      const f = raw.shift();
      try {
        const out = decoder.decode(f.bytes, f.pts);
        if (!out.sampleCount) continue;
        const ab = ac.createBuffer(out.channels, out.sampleCount, out.sampleRate);
        for (let c = 0; c < out.channels; c++) {
          ab.getChannelData(c).set(out.pcm.subarray(c * out.sampleCount, (c + 1) * out.sampleCount));
        }
        const dur = out.sampleCount / out.sampleRate;
        ready.push({ media: f.pts, dur, buffer: ab });
        decodedEnd = f.pts + dur;
        stats.decoded++;
      } catch (e) {
        stats.errors++;
        stats.lastError = String(e?.message || e);
        if (!stats.lastErrorShownAt || Date.now() - stats.lastErrorShownAt > 5000) {
          stats.lastErrorShownAt = Date.now();
          console.warn('[audio] 解码失败:', e?.message || e);
        }
      }
    }
    schedule();
  }

  function pushBatch(payload) {
    if (destroyed) return;
    stats.batches++;
    const arr = payload instanceof ArrayBuffer ? new Uint8Array(payload) : payload;
    const dv = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
    if (dv.getUint8(0) !== 0xff || arr.byteLength < 5) return;
    const count = dv.getUint32(1, true);
    const sizes = new Uint32Array(count);
    const pts = new Float64Array(count);
    let off = 5;
    for (let i = 0; i < count; i++) {
      sizes[i] = dv.getUint32(off, true);
      off += 4;
    }
    for (let i = 0; i < count; i++) {
      pts[i] = dv.getFloat64(off, true);
      off += 8;
    }
    for (let i = 0; i < count; i++) {
      raw.push({ bytes: arr.subarray(off, off + sizes[i]), pts: pts[i] });
      off += sizes[i];
      stats.samples++;
    }
    if (raw.length) pump();
  }

  function setInfo(info) {
    if (info?.codec) codec = info.codec;
    if (info?.timescale) timescale = info.timescale;
  }

  function onPlay() {
    ensureAudio()?.resume?.();
    anchored = false;
    schedule();
  }

  function onPause() {
    stopActive();
    anchored = false;
  }

  function onSeeked() {
    resync();
  }

  function onEnded() {
    stopActive();
    anchored = false;
  }

  function onVolumeChange() {
    if (!dest) return;
    try {
      dest.gain.value = video.muted ? 0 : video.volume;
    } catch {
      // ignore
    }
  }

  function start() {
    timer = setInterval(pump, TICK);
  }

  function destroy() {
    destroyed = true;
    clearInterval(timer);
    timer = null;
    stopActive();
    video.removeEventListener('play', onPlay);
    video.removeEventListener('pause', onPause);
    video.removeEventListener('seeked', onSeeked);
    video.removeEventListener('ended', onEnded);
    video.removeEventListener('volumechange', onVolumeChange);
    if (decoder) {
      try {
        decoder.close();
      } catch {
        // ignore
      }
      decoder = null;
    }
    raw = [];
    ready = [];
    if (dest) {
      try {
        dest.disconnect();
      } catch {
        // ignore
      }
    }
    if (ac) {
      ac.close().catch(() => {});
    }
    ac = null;
    dest = null;
  }

  video.addEventListener('play', onPlay);
  video.addEventListener('pause', onPause);
  video.addEventListener('seeked', onSeeked);
  video.addEventListener('ended', onEnded);
  video.addEventListener('volumechange', onVolumeChange);
  start();
  onVolumeChange();

  dbg().audioPlayer = { stats };

  return {
    pushBatch,
    setInfo,
    resume() {
      ensureAudio()?.resume?.();
    },
    getStats: () => stats,
    destroy
  };
}
