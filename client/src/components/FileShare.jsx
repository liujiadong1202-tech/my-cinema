import { useEffect, useRef, useState } from 'react';
import { fragmentFile, canFragment } from '../lib/fragmenter.js';

export default function FileShare({ meshRef, onPick, onClear, transferRef, onFileReady }) {
  const [error, setError] = useState('');
  const abortRef = useRef(null);
  const currentRef = useRef(null);
  const restartTimerRef = useRef(null);
  const lastStartRef = useRef(0);
  const pendingIdsRef = useRef([]);

  async function startTransfer(startTime = 0, onlyIds) {
    lastStartRef.current = startTime;
    const { file, meta } = currentRef.current || {};
    if (!file || !meshRef.current) return;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    const ctl = new AbortController();
    abortRef.current = ctl;
    setError('');
    try {
      if (!canFragment(file)) {
        throw new Error('仅支持 MP4/MOV 视频文件（不支持整文件传输）');
      }
      const ids = onlyIds && onlyIds.length ? onlyIds.filter((id) => meshRef.current.peers.has(id)) : [...meshRef.current.peers.keys()];
      if (!ids.length) return;
      await meshRef.current.waitChannels(ids);
      if (!(await meshRef.current.checkPeersMse(ids))) {
        throw new Error('有成员不支持边传边看（MSE），无法传输视频');
      }
      const audioCaps = await meshRef.current.checkPeersAudio(ids);
      await meshRef.current.sendMse(
        meta,
        fragmentFile(file, { startTime, signal: ctl.signal, audioCaps }),
        { fileId: crypto.randomUUID(), signal: ctl.signal, onlyIds: ids }
      );
    } catch (e) {
      if (!ctl.signal.aborted) setError(String(e?.message || e));
    } finally {
      if (abortRef.current === ctl) {
        abortRef.current = null;
      }
    }
  }

  useEffect(() => {
    if (!transferRef) return;
    transferRef.current = {
      restart: (time) => {
        if (Math.abs(time - lastStartRef.current) < 45) return;
        window.__p2pDebug = window.__p2pDebug || {};
        window.__p2pDebug.seekRestart = (window.__p2pDebug.seekRestart || 0) + 1;
        if (!currentRef.current || !canFragment(currentRef.current.file)) return;
        clearTimeout(restartTimerRef.current);
        restartTimerRef.current = setTimeout(() => startTransfer(time), 300);
      },
      retransmit: (newIds, time) => {
        if (!currentRef.current || !newIds.length) return;
        pendingIdsRef.current = [...new Set([...pendingIdsRef.current, ...newIds])];
        clearTimeout(restartTimerRef.current);
        restartTimerRef.current = setTimeout(() => {
          const ids = pendingIdsRef.current;
          pendingIdsRef.current = [];
          startTransfer(time, ids);
        }, 300);
      },
      done: () => {}
    };
    return () => {
      transferRef.current = null;
    };
  }, [transferRef]);

  function onFile(event) {
    const file = event.target.files?.[0];
    if (!file || !meshRef.current) return;
    const meta = { file, name: file.name, mime: file.type || 'video/mp4', size: file.size };
    onPick(meta);
    currentRef.current = { file, meta };
    onFileReady?.(meta);
    const peerIds = [...meshRef.current.peers.keys()];
    if (!peerIds.length) {
      setError('房间暂无其他成员，已选文件等待成员加入后自动传输');
      return;
    }
    startTransfer(0);
  }

  return (
    <div className="file-share">
      <label className="btn">
        📤 分享视频文件
        <input
          type="file"
          accept="video/*"
          onChange={onFile}
          onClick={(e) => {
            onClear();
            e.target.value = '';
          }}
        />
      </label>
      {error && <span className="error">{error}</span>}
    </div>
  );
}
