import { createFile } from 'mp4box';

const READ_SIZE = 8 * 1024 * 1024;

function readSlice(file, start, end) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsArrayBuffer(file.slice(start, end));
  });
}

export function canFragment(file) {
  return /\.(mp4|m4v|m4a|mov)$/i.test(file.name) || (file.type || '').startsWith('video/mp4');
}

async function findMoov(file) {
  const tailLen = Math.min(8 * 1024 * 1024, file.size);
  const tail = await readSlice(file, file.size - tailLen, file.size);
  const view = new DataView(tail);
  const bytes = new Uint8Array(tail);
  const tailStart = file.size - tailLen;
  let best = null;
  for (let i = 4; i + 4 <= bytes.length; i++) {
    if (!(bytes[i] === 0x6d && bytes[i + 1] === 0x6f && bytes[i + 2] === 0x6f && bytes[i + 3] === 0x76)) continue;
    let boxSize = view.getUint32(i - 4, false);
    const boxStart = tailStart + i - 4;
    if (boxSize === 1 && i + 8 <= bytes.length) {
      boxSize = Number(view.getBigUint64(i, false));
    }
    if (boxSize < 8 || boxStart < 0 || boxStart + boxSize > file.size) continue;
    if (boxStart <= READ_SIZE) continue;
    if (!best || boxStart > best.start) best = { start: boxStart, size: boxSize };
  }
  return best;
}

export async function* fragmentFile(file, { startTime = 0, signal, audioCaps = {} } = {}) {
  const mp4box = createFile();
  const queue = [];
  let waiter = null;
  let parseError = null;
  let started = false;

  const emit = (item) => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(item);
    } else {
      queue.push(item);
    }
  };

  const pull = () =>
    queue.length
      ? Promise.resolve(queue.shift())
      : new Promise((resolve) => {
          waiter = resolve;
        });

  mp4box.onError = (e) => {
    parseError = new Error(typeof e === 'string' ? e : 'MP4 解析失败');
  };

  mp4box.onReady = (info) => {
    const videoTracks = info.tracks.filter((t) => t.video);
    const audioTracks = info.tracks.filter((t) => t.audio);
    if (!videoTracks.length) {
      parseError = new Error('MP4 中没有视频轨道');
      return;
    }
    const supportedAudio = audioTracks.filter((t) => {
      if (!t.codec) return false;
      if (t.codec.startsWith('mp4a')) return true;
      if (t.codec.startsWith('ac-3') && audioCaps.ac3) return true;
      if (t.codec.startsWith('ec-3') && audioCaps.eac3) return true;
      return false;
    });
    const segTracks = [...videoTracks, ...supportedAudio];
    const codec = `video/mp4; codecs="${segTracks.map((t) => t.codec).join(',')}"`;
    const muted = audioTracks.length > 0 && supportedAudio.length === 0;
    const unsupportedAudio = audioTracks.filter((t) => !supportedAudio.includes(t));
    if (muted && unsupportedAudio.length) {
      const at = unsupportedAudio[0];
      mp4box.onSamples = (id, user, s) => {
        const ts = at.timescale || 1;
        for (const sm of s) {
          emit({ kind: 'audioSample', data: new Uint8Array(sm.data), pts: sm.cts / ts });
        }
      };
      mp4box.setExtractionOptions(at.id, undefined, { nbSamples: 1 });
    }
    mp4box.onSegment = (id, user, buffer, sampleNumber) => {
      emit({ kind: 'segment', buffer });
      try {
        mp4box.releaseUsedSamples(id, sampleNumber);
      } catch {
        // ignore
      }
    };
    for (const t of segTracks) {
      mp4box.setSegmentOptions(t.id, undefined, { nbSamples: 60, rapAlignement: true });
    }
    let initSeg = null;
    try {
      initSeg = mp4box.initializeSegmentation();
    } catch (e) {
      parseError = e instanceof Error ? e : new Error('生成初始化分片失败');
      return;
    }
    if (!initSeg || !initSeg.buffer || !initSeg.buffer.byteLength) {
      parseError = new Error('生成初始化分片失败');
      return;
    }
    started = true;
    emit({ kind: 'ready', codec, muted, duration: typeof info.duration === 'number' && isFinite(info.duration) ? info.duration : 0 });
    emit({ kind: 'init', buffer: initSeg.buffer });
    if (muted && unsupportedAudio.length) {
      const at = unsupportedAudio[0];
      emit({ kind: 'audioInit', codec: at.codec, timescale: at.timescale || 48000 });
    }
    if (startTime > 0) {
      window.__p2pDebug = window.__p2pDebug || {};
      window.__p2pDebug.fragSeek = (window.__p2pDebug.fragSeek || 0) + 1;
      try {
        mp4box.seek(startTime, true);
      } catch {
        // seek 失败（如 moov 未就绪）则从头开始
      }
    }
    mp4box.start();
  };

  const moov = await findMoov(file);
  window.__p2pDebug = window.__p2pDebug || {};
  window.__p2pDebug.moovFirst = !!moov;
  let offset = 0;
  if (moov) {
    const m = await readSlice(file, moov.start, moov.start + moov.size);
    if (signal?.aborted) return;
    m.fileStart = moov.start;
    try {
      mp4box.appendBuffer(m);
    } catch (e) {
      throw parseError || e;
    }
    if (parseError) throw parseError;
    while (queue.length) yield queue.shift();
    while (offset < moov.start) {
      if (signal?.aborted) return;
      const end = Math.min(offset + READ_SIZE, moov.start);
      const block = await readSlice(file, offset, end);
      if (parseError) throw parseError;
      block.fileStart = offset;
      try {
        mp4box.appendBuffer(block);
      } catch (e) {
        throw parseError || e;
      }
      offset = end;
      while (queue.length) yield queue.shift();
    }
    offset = moov.start + moov.size;
  }
  while (offset < file.size) {
    if (signal?.aborted) return;
    const end = Math.min(offset + READ_SIZE, file.size);
    const block = await readSlice(file, offset, end);
    if (parseError) throw parseError;
    block.fileStart = offset;
    try {
      mp4box.appendBuffer(block);
    } catch (e) {
      throw parseError || e;
    }
    offset = end;
    while (queue.length) yield queue.shift();
  }
  if (started) {
    try {
      mp4box.flush();
    } catch {
      // ignore
    }
  }
  if (parseError) throw parseError;
  while (queue.length) yield queue.shift();
  if (!started) throw parseError || new Error('无法解析该 MP4 文件');
  yield { kind: 'done' };
}
