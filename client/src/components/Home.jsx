import { useEffect, useRef, useState } from 'react';
import { getSocket, getDeviceId } from '../lib/socket.js';

const NAME_KEY = 'p2p_nickname';

function loadName() {
  try {
    return localStorage.getItem(NAME_KEY) || '';
  } catch {
    return '';
  }
}

function saveName(name) {
  try {
    if (name) localStorage.setItem(NAME_KEY, name);
    else localStorage.removeItem(NAME_KEY);
  } catch {}
}

export default function Home({ onJoined }) {
  const socket = getSocket();
  const [name, setName] = useState(loadName);
  const [roomCodeLen, setRoomCodeLen] = useState(0);
  const [error, setError] = useState('');
  const [onlineUsers, setOnlineUsers] = useState([]);
  const [invite, setInvite] = useState(null);
  const [sentTo, setSentTo] = useState('');
  const roomCodeRef = useRef(null);
  const composingRef = useRef(false);
  const sentToTimerRef = useRef(null);

  useEffect(() => {
    const handleJoined = (data) => onJoined(data);
    const handleError = (msg) => setError(msg);
    const handleOnlineUsers = (list) => setOnlineUsers(list);
    const handleInvite = ({ from, fromId, token }) => setInvite({ from, fromId, token });
    socket.on('joined', handleJoined);
    socket.on('error', handleError);
    socket.on('onlineUsers', handleOnlineUsers);
    socket.on('invite', handleInvite);
    socket.emit('identify', { deviceId: getDeviceId(), name: name.trim() || '匿名' });
    return () => {
      socket.off('joined', handleJoined);
      socket.off('error', handleError);
      socket.off('onlineUsers', handleOnlineUsers);
      socket.off('invite', handleInvite);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socket, onJoined]);

  useEffect(() => {
    socket.emit('identify', { deviceId: getDeviceId(), name: name.trim() || '匿名' });
  }, [name, socket]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (socket.connected) socket.emit('getOnlineUsers');
    }, 5000);
    return () => clearInterval(timer);
  }, [socket]);

  function create() {
    socket.emit('createRoom', name.trim() || '匿名');
  }

  function join() {
    const code = (roomCodeRef.current?.value || '').trim().toUpperCase().slice(0, 5);
    socket.emit('joinRoom', { roomId: code, name: name.trim() || '匿名' });
  }

  function inviteUser(user) {
    socket.emit('invite', { to: user.deviceId, token: crypto.randomUUID() });
    setSentTo(user.nickname);
    if (sentToTimerRef.current) clearTimeout(sentToTimerRef.current);
    sentToTimerRef.current = setTimeout(() => setSentTo(''), 3000);
  }

  function acceptInvite() {
    if (!invite) return;
    socket.emit('acceptInvite', { token: invite.token });
    setInvite(null);
  }

  function declineInvite() {
    if (!invite) return;
    socket.emit('declineInvite', { token: invite.token });
    setInvite(null);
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
          <input value={name} onChange={(e) => { setName(e.target.value); saveName(e.target.value); }} placeholder="匿名" maxLength={20} />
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
      <div className="card">
        <div className="card-title">在线用户</div>
        {onlineUsers.length === 0 ? (
          <p className="muted">暂无其他在线用户，邀请好友打开本应用后即可看到</p>
        ) : (
          <ul className="user-list">
            {onlineUsers.map((u) => (
              <li key={u.deviceId}>
                <span className="user-name">{u.nickname}</span>
                <button onClick={() => inviteUser(u)} disabled={!!sentTo}>
                  {sentTo === u.nickname ? '已邀请' : '邀请'}
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="muted tip">你的设备 ID：{getDeviceId().slice(0, 8)}…</p>
      </div>
      {invite && (
        <div className="invite-bar">
          <span>
            <b>{invite.from}</b> 邀请你一起观影
          </span>
          <button onClick={acceptInvite}>接受</button>
          <button onClick={declineInvite}>忽略</button>
        </div>
      )}
    </div>
  );
}
