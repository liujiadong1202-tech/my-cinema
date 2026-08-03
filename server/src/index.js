import http from 'node:http';
import { Server } from 'socket.io';

const PORT = process.env.PORT || 3001;
const rooms = new Map();
const users = new Map(); // deviceId -> { deviceId, nickname, sockets: Set<socketId> }
const invites = new Map(); // token -> { from, to }

const BILI_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  Referer: 'https://www.bilibili.com',
  Origin: 'https://www.bilibili.com'
};

function bvidFromUrl(input) {
  const m = String(input || '').match(/BV[0-9A-Za-z]+/);
  if (m) return m[0];
  const av = String(input || '').match(/(?:av|AV)(\d+)/);
  if (av) return av[0];
  return null;
}

async function resolveBilibili(url) {
  const bvid = bvidFromUrl(url);
  if (!bvid) throw new Error('无法识别 B 站链接（需要包含 BV 号或 av 号）');
  const viewRes = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, { headers: BILI_HEADERS });
  const view = await viewRes.json();
  if (view.code !== 0 || !view.data) {
    throw new Error(`获取视频信息失败: ${view.message || view.code}`);
  }
  const data = view.data;
  const pages = data.pages || [];
  if (!pages.length) throw new Error('该视频没有可播放的分 P');
  const cid = pages[0].cid;
  const playRes = await fetch(
    `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=80&fnval=1&platform=html5&fourk=1&otype=json`,
    { headers: BILI_HEADERS }
  );
  const play = await playRes.json();
  if (play.code !== 0 || !play.data) {
    throw new Error(`获取播放地址失败: ${play.message || play.code}`);
  }
  const durl = play.data.durl || [];
  if (!durl.length) throw new Error('未获取到可播放地址（该视频可能需要登录或大会员）');
  return {
    title: data.title || '未知标题',
    duration: durl[0].length || 0,
    url: durl[0].url
  };
}

const httpServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, time: Date.now() }));
    return;
  }
  if (url.pathname === '/api/resolve/bilibili') {
    resolveBilibili(url.searchParams.get('url') || '')
      .then((result) => {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ ok: true, ...result }));
      })
      .catch((e) => {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ ok: false, message: String(e?.message || e) }));
      });
    return;
  }
  res.writeHead(404);
  res.end();
});

const io = new Server(httpServer, {
  cors: { origin: '*' },
  pingInterval: 25000,
  pingTimeout: 20000
});

const ID_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function randomId(len = 5) {
  let id = '';
  for (let i = 0; i < len; i++) {
    id += ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)];
  }
  return id;
}

function roomInfo(room) {
  return {
    hostId: room.hostId,
    peers: [...room.peers.entries()].map(([id, name]) => ({ id, name }))
  };
}

function leave(socket) {
  const room = socket.data.room;
  if (room) {
    socket.data.room = null;
    room.peers.delete(socket.id);
    if (room.peers.size === 0) {
      rooms.delete(room.roomId);
    } else {
      socket.to(room.roomId).emit('peerLeft', { id: socket.id });
      if (room.hostId === socket.id) {
        room.hostId = room.peers.keys().next().value;
        socket.to(room.roomId).emit('hostChanged', { hostId: room.hostId });
      }
    }
    socket.leave(room.roomId);
  }
  const deviceId = socket.data.deviceId;
  if (deviceId && users.has(deviceId)) {
    const user = users.get(deviceId);
    user.sockets.delete(socket.id);
    if (user.sockets.size === 0) users.delete(deviceId);
  }
  socket.data.deviceId = null;
}

function userList() {
  return [...users.values()].map(({ deviceId, nickname }) => ({ deviceId, nickname }));
}

io.on('connection', (socket) => {
  socket.on('identify', ({ deviceId, name = '匿名' } = {}) => {
    if (typeof deviceId !== 'string' || !deviceId) return;
    if (socket.data.deviceId) {
      const old = users.get(socket.data.deviceId);
      if (old) old.sockets.delete(socket.id);
    }
    socket.data.deviceId = deviceId;
    const cleanName = String(name).slice(0, 20) || '匿名';
    let user = users.get(deviceId);
    if (!user) {
      user = { deviceId, nickname: cleanName, sockets: new Set() };
      users.set(deviceId, user);
    } else {
      user.nickname = cleanName;
    }
    user.sockets.add(socket.id);
    socket.emit('onlineUsers', userList().filter((u) => u.deviceId !== deviceId));
  });

  socket.on('getOnlineUsers', () => {
    const deviceId = socket.data.deviceId;
    if (!deviceId) return;
    socket.emit('onlineUsers', userList().filter((u) => u.deviceId !== deviceId));
  });

  socket.on('invite', ({ to, token } = {}) => {
    const fromId = socket.data.deviceId;
    if (!fromId || typeof to !== 'string' || typeof token !== 'string') return;
    const toUser = users.get(to);
    const fromUser = users.get(fromId);
    if (!toUser || !fromUser) return;
    invites.set(token, { from: fromId, to });
    for (const sid of toUser.sockets) {
      io.to(sid).emit('invite', { from: fromUser.nickname, fromId, token });
    }
  });

  socket.on('acceptInvite', ({ token } = {}) => {
    const invite = invites.get(token);
    if (!invite) {
      socket.emit('error', '邀请已失效');
      return;
    }
    const deviceId = socket.data.deviceId;
    if (deviceId !== invite.to) {
      socket.emit('error', '邀请无效');
      return;
    }
    invites.delete(token);
    const fromUser = users.get(invite.from);
    const toUser = users.get(invite.to);
    if (!fromUser || !toUser || fromUser.sockets.size === 0) {
      for (const sid of toUser.sockets) io.to(sid).emit('error', '邀请人已离线');
      return;
    }
    let roomId;
    do {
      roomId = randomId();
    } while (rooms.has(roomId));
    const room = { roomId, hostId: null, peers: new Map() };
    rooms.set(roomId, room);
    const joinUser = (user) => {
      for (const sid of user.sockets) {
        const s = io.sockets.sockets.get(sid);
        if (!s) continue;
        s.join(roomId);
        s.data.room = room;
        room.peers.set(sid, user.nickname);
      }
    };
    joinUser(fromUser);
    joinUser(toUser);
    room.hostId = [...room.peers.keys()][0];
    for (const sid of room.peers.keys()) {
      io.to(sid).emit('joined', { roomId, isHost: sid === room.hostId, room: roomInfo(room) });
    }
  });

  socket.on('declineInvite', ({ token } = {}) => {
    invites.delete(token);
  });

  socket.on('createRoom', (name = '匿名') => {
    let roomId;
    do {
      roomId = randomId();
    } while (rooms.has(roomId));
    const room = { roomId, hostId: socket.id, peers: new Map() };
    rooms.set(roomId, room);
    socket.join(roomId);
    room.peers.set(socket.id, name);
    socket.data.room = room;
    socket.emit('joined', { roomId, isHost: true, room: roomInfo(room) });
  });

  socket.on('joinRoom', ({ roomId, name = '匿名' } = {}) => {
    const room = rooms.get(String(roomId).trim().toUpperCase());
    if (!room) {
      socket.emit('error', '房间不存在，请检查房间号');
      return;
    }
    socket.join(room.roomId);
    room.peers.set(socket.id, name);
    socket.data.room = room;
    socket.to(room.roomId).emit('peerJoined', { id: socket.id, name });
    socket.emit('joined', { roomId: room.roomId, isHost: false, room: roomInfo(room) });
  });

  socket.on('signal', ({ to, data }) => {
    socket.to(to).emit('signal', { from: socket.id, data });
  });

  socket.on('media', (payload) => {
    const room = socket.data.room;
    if (!room || room.hostId !== socket.id) return;
    socket.to(room.roomId).emit('media', { from: socket.id, ...payload });
  });

  socket.on('syncRequest', () => {
    const room = socket.data.room;
    if (!room) return;
    socket.to(room.hostId).emit('syncRequest', { from: socket.id });
  });

  socket.on('transferHost', ({ toId } = {}) => {
    const room = socket.data.room;
    if (!room || room.hostId !== socket.id) return;
    if (!room.peers.has(toId)) return;
    room.hostId = toId;
    socket.to(room.roomId).emit('hostChanged', { hostId: room.hostId });
  });

  socket.on('fileFlow', (payload) => {
    const room = socket.data.room;
    if (!room) return;
    socket.to(room.hostId).emit('fileFlow', { from: socket.id, ...payload });
  });

  socket.on('clientCap', (payload) => {
    const room = socket.data.room;
    if (!room) return;
    socket.to(room.roomId).emit('clientCap', { from: socket.id, ...payload });
  });

  socket.on('leaveRoom', () => leave(socket));
  socket.on('disconnect', () => leave(socket));
});

console.log(`[p2p-cinema] signaling server listening on :${PORT}`);

httpServer.listen(PORT);
