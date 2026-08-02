import { useEffect, useRef, useState } from 'react';
import { fragmentFile, canFragment } from '../lib/fragmenter.js';

const READ_SIZE = 8 * 1024 * 1024;

function readSlice(file, start, end) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsArrayBuffer(file.slice(start, end));
  });
}

async function* readStream(file) {
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(offset + READ_SIZE, file.size);
    yield await readSlice(file, offset, end);
    offset = end;
  }
}

export default function FileShare({ meshRef, progress, onPick, onClear, transferRef }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const abortRef = useRef(null);
  const currentRef = useRef(null);
  const restartTimerRef = useRef(null);
  const lastStartRef = useRef(0);
  const activeIdRef = useRef(null);

  async function startTransfer(startTime = 0) {
    lastStartRef.current = startTime;
    const { file, meta } = currentRef.current || {};
    if (!file || !meshRef.current) return;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    const ctl = new AbortController();
    abortRef.current = ctl;
    setSending(true);
    setError('');
    const fileId = crypto.randomUUID();
    activeIdRef.current = fileId;
    try {
      let sent = false;
      if (canFragment(file) && (await meshRef.current.checkPeersMse())) {
        try {
          const audioCaps = await meshRef.current.checkPeersAudio();
          await meshRef.current.sendMse(
            meta,
            fragmentFile(file, { startTime, signal: ctl.signal, audioCaps }),
            { fileId, signal: ctl.signal }
          );
          sent = true;
        } catch (e) {
          if (String(e?.message || e).startsWith('文件分片失败')) {
            console.warn('[share] 分片失败，回退为整文件传输:', e?.message || e);
          } else {
            throw e;
          }
        }
      }
      if (!sent) await meshRef.current.sendStream(meta, readStream(file), fileId);
    } catch (e) {
      if (!ctl.signal.aborted) setError(String(e?.message || e));
    } finally {
      if (abortRef.current === ctl) {
        abortRef.current = null;
        setSending(false);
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
      done: () => {
        activeIdRef.current = null;
      }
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
    startTransfer(0);
  }

  return (
    <div className="file-share">
      <label className="btn">
        {sending ? '发送中…' : '📤 分享视频文件'}
        <input
          type="file"
          accept="video/*"
          onChange={onFile}
          disabled={sending}
          onClick={(e) => {
            onClear();
            e.target.value = '';
          }}
        />
      </label>
      {error && <span className="error">{error}</span>}
      {activeIdRef.current &&
        progress.get(activeIdRef.current) !== undefined && (
          <div className="progress">
            <span>{Math.round(progress.get(activeIdRef.current) * 100)}%</span>
            <div className="bar">
              <div style={{ width: `${progress.get(activeIdRef.current) * 100}%` }} />
            </div>
          </div>
        )}
    </div>
  );
}
