import { useState } from 'react';

export default function FileShare({ meshRef, progress, onPick }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  async function onFile(event) {
    const file = event.target.files?.[0];
    if (!file || !meshRef.current) return;
    setSending(true);
    setError('');
    try {
      onPick(file);
      await meshRef.current.sendFile(file);
    } catch (e) {
      setError(String(e?.message || e));
    } finally {
      setSending(false);
      event.target.value = '';
    }
  }

  return (
    <div className="file-share">
      <label className="btn">
        {sending ? '发送中…' : '📤 分享视频文件'}
        <input type="file" accept="video/*" onChange={onFile} disabled={sending} />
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
