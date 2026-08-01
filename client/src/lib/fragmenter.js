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

export async function* fragmentFile(file, { startTime = 0, signal } = {}) {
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
    const supportedAudio = audioTracks.filter((t) => t.codec && t.codec.startsWith('mp4a'));
    const segTracks = [...videoTracks, ...supportedAudio];
    const codec = `video/mp4; codecs="${segTracks.map((t) => t.codec).join(',')}"`;
    const muted = audioTracks.length > 0 && supportedAudio.length === 0;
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
    emit({ kind: 'ready', codec, muted });
    emit({ kind: 'init', buffer: initSeg.buffer });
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

  let offset = 0;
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
