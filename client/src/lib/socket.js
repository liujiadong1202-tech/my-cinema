import { io } from 'socket.io-client';

const SERVER_URL = import.meta.env.VITE_SERVER_URL || 'http://localhost:3001';

let socket;
let deviceId = null;

export function getServerUrl() {
  return SERVER_URL;
}

export function getDeviceId() {
  if (!deviceId) {
    try {
      deviceId = localStorage.getItem('p2p_deviceId');
    } catch {}
    if (!deviceId) {
      deviceId = crypto.randomUUID();
      try {
        localStorage.setItem('p2p_deviceId', deviceId);
      } catch {}
    }
  }
  return deviceId;
}

export function getSocket() {
  if (!socket) {
    socket = io(SERVER_URL, { transports: ['websocket', 'polling'] });
  }
  return socket;
}
