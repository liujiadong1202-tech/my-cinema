import { useState } from 'react';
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

export default function FileShare({ meshRef, progress, onPick, onClear }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  async function onFile(event) {
    const file = event.target.files?.[0];
    if (!file || !meshRef.current) return;
    setSending(true);
    setError('');
    const meta = { file, name: file.name, mime: file.type || 'video/mp4', size: file.size };
    try {
      onPick(meta);
      let sent = false;
      if (canFragment(file)) {
        try {
          await meshRef.current.sendMse(meta, fragmentFile(file));
          sent = true;
        } catch (e) {
          if (String(e?.message || e).startsWith('文件分片失败')) {
            console.warn('[share] 分片失败，回退为整文件传输:', e?.message || e);
          } else {
            throw e;
          }
        }
      }
      if (!sent) await meshRef.current.sendStream(meta, readStream(file));
    } catch (e) {
      setError(String(e?.message || e));
    } finally {
      setSending(false);
    }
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
      {[...progress.entries()].map(([id, ratio]) => (
        <div className="progress" key={id}>
          <span>{Math.round(ratio * 100)}%</span>
          <div className="bar">
            <div style={{ width: `${ratio * 100}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}
