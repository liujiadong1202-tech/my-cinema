import { useEffect, useRef, useState } from 'react';
import { getSocket } from '../lib/socket.js';

export default function Home({ onJoined }) {
  const socket = getSocket();
  const [name, setName] = useState('');
  const [roomCodeLen, setRoomCodeLen] = useState(0);
  const [error, setError] = useState('');
  const roomCodeRef = useRef(null);
  const composingRef = useRef(false);

  useEffect(() => {
    const handleJoined = (data) => onJoined(data);
    const handleError = (msg) => setError(msg);
    socket.on('joined', handleJoined);
    socket.on('error', handleError);
    return () => {
      socket.off('joined', handleJoined);
      socket.off('error', handleError);
    };
  }, [socket, onJoined]);

  function create() {
    socket.emit('createRoom', name.trim() || '匿名');
  }

  function join() {
    const code = (roomCodeRef.current?.value || '').trim().toUpperCase().slice(0, 5);
    socket.emit('joinRoom', { roomId: code, name: name.trim() || '匿名' });
  }

  function normalizeRoomCode() {
    const el = roomCodeRef.current;
    if (!el) return;
    const v = el.value.toUpperCase().slice(0, 5);
    if (el.value !== v) el.value = v;
    setRoomCodeLen(v.length);
  }

  return (
    <div className="home">
      <h1>🎬 P2P 影院</h1>
      <p className="sub">房间式观影 · 语音/视频聊天 · 文件点对点传输</p>
      <div className="card">
        <label>
          昵称
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="匿名" maxLength={20} />
        </label>
        <div className="row">
          <input
            id="room-code"
            ref={roomCodeRef}
            onChange={(e) => {
              if (composingRef.current) return;
              normalizeRoomCode();
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              normalizeRoomCode();
            }}
            onBlur={normalizeRoomCode}
            placeholder="输入房间号加入"
            autoComplete="off"
            autoCapitalize="characters"
          />
          <button onClick={join} disabled={roomCodeLen < 5}>
            加入
          </button>
        </div>
        <button className="btn-primary" onClick={create}>
          创建房间
        </button>
        {error && <p className="error">{error}</p>}
      </div>
    </div>
  );
}
