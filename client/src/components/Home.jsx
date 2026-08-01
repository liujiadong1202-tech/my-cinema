import { useEffect, useState } from 'react';
import { getSocket } from '../lib/socket.js';

export default function Home({ onJoined }) {
  const socket = getSocket();
  const [name, setName] = useState('');
  const [roomCode, setRoomCode] = useState('');
  const [error, setError] = useState('');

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
    socket.emit('joinRoom', { roomId: roomCode.trim().toUpperCase(), name: name.trim() || '匿名' });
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
            value={roomCode}
            onChange={(e) => setRoomCode(e.target.value.toUpperCase())}
            placeholder="输入房间号加入"
            maxLength={5}
          />
          <button onClick={join} disabled={roomCode.length < 5}>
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
