import { Server } from 'socket.io';

const PORT = process.env.PORT || 3001;
const rooms = new Map();

const io = new Server(PORT, {
  cors: { origin: '*' }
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
  if (!room) return;
  socket.data.room = null;
  room.peers.delete(socket.id);
  if (room.peers.size === 0) {
    rooms.delete(room.roomId);
    return;
  }
  socket.to(room.roomId).emit('peerLeft', { id: socket.id });
  if (room.hostId === socket.id) {
    room.hostId = room.peers.keys().next().value;
    socket.to(room.roomId).emit('hostChanged', { hostId: room.hostId });
  }
  socket.leave(room.roomId);
}

io.on('connection', (socket) => {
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
