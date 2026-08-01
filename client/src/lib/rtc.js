const ICE_SERVERS = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
};

const CHUNK_SIZE = 64 * 1024;

const uuid = () =>
  crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export class MeshManager {
  constructor({ signal, onRemoteStream, onFileMeta, onFileChunk, onFileDone, onProgress, onSync }) {
    this.signal = signal;
    this.onRemoteStream = onRemoteStream;
    this.onFileMeta = onFileMeta;
    this.onFileChunk = onFileChunk;
    this.onFileDone = onFileDone;
    this.onProgress = onProgress;
    this.onSync = onSync;
    this.localStream = null;
    this.peers = new Map();
  }

  setLocalStream(stream) {
    this.localStream = stream;
    for (const { pc } of this.peers.values()) {
      if (pc.getSenders().length === 0 && stream) {
        stream.getTracks().forEach((track) => pc.addTrack(track, stream));
      }
    }
  }

  connect(id, isInitiator) {
    if (this.peers.has(id)) return this.peers.get(id).pc;
    const pc = new RTCPeerConnection(ICE_SERVERS);
    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => pc.addTrack(track, this.localStream));
    }
    const peer = { pc, channels: {} };
    this.peers.set(id, peer);

    pc.onicecandidate = (event) => {
      if (event.candidate) this.signal(id, { type: 'ice', candidate: event.candidate });
    };
    pc.ontrack = (event) => this.onRemoteStream?.(id, event.streams[0]);
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) {
        this.peers.delete(id);
      }
    };

    if (isInitiator) {
      peer.channels.sync = this.createChannel(id, 'sync');
      peer.channels.file = this.createChannel(id, 'file');
    }
    pc.ondatachannel = (event) => this.bindChannel(id, event.channel);
    return pc;
  }

  createChannel(id, label) {
    const channel = this.peers.get(id).pc.createDataChannel(label, { ordered: true });
    this.bindChannel(id, channel);
    return channel;
  }

  bindChannel(id, channel) {
    channel.onopen = () => {
      this.peers.get(id).channels[channel.label] = channel;
    };
    channel.onmessage = (event) => {
      if (channel.label === 'sync') this.handleSync(id, event.data);
      if (channel.label === 'file') this.handleFile(id, event.data);
    };
  }

  handleSync(id, data) {
    try {
      const msg = JSON.parse(data);
      if (msg.type === 'hello') return;
      this.onSync?.(id, msg);
    } catch {
      // ignore malformed messages
    }
  }

  handleFile(id, data) {
    const view = new DataView(data);
    const headerLen = view.getUint8(0);
    const header = JSON.parse(new TextDecoder().decode(data.slice(1, 1 + headerLen)));
    const payload = data.slice(1 + headerLen);
    if (header.type === 'meta') this.onFileMeta?.(id, header);
    else if (header.type === 'chunk') this.onFileChunk?.(id, header.fileId, header.index, payload);
    else if (header.type === 'done') this.onFileDone?.(id, header.fileId);
  }

  sendSync(id, msg) {
    const channel = this.peers.get(id)?.channels.sync;
    if (channel?.readyState === 'open') channel.send(JSON.stringify(msg));
  }

  async sendFile(file) {
    const fileId = uuid();
    const buffer = await file.arrayBuffer();
    const total = buffer.byteLength;
    const ids = [...this.peers.keys()];
    for (const id of ids) {
      this.sendFramed(id, { type: 'meta', fileId, name: file.name, size: total, mime: file.type || 'video/mp4' }, null);
    }
    let offset = 0;
    let index = 0;
    while (offset < total) {
      const end = Math.min(offset + CHUNK_SIZE, total);
      const chunk = buffer.slice(offset, end);
      for (const id of ids) {
        await this.sendFramed(id, { type: 'chunk', fileId, index }, chunk);
      }
      offset = end;
      index++;
      this.onProgress?.(fileId, offset / total);
    }
    for (const id of ids) {
      this.sendFramed(id, { type: 'done', fileId }, null);
    }
    return fileId;
  }

  async sendFramed(id, header, payload) {
    const channel = this.peers.get(id)?.channels.file;
    if (!channel || channel.readyState !== 'open') return;
    const encoded = new TextEncoder().encode(JSON.stringify(header));
    if (encoded.byteLength > 255) throw new Error('header too long');
    const framed = new Uint8Array(1 + encoded.byteLength + (payload ? payload.byteLength : 0));
    framed[0] = encoded.byteLength;
    framed.set(encoded, 1);
    if (payload) framed.set(new Uint8Array(payload), 1 + encoded.byteLength);
    if (channel.bufferedAmount > 4 * 1024 * 1024) {
      await new Promise((resolve) => {
        channel.onbufferedamountlow = resolve;
        channel.onclose = resolve;
      });
    }
    channel.send(framed.buffer);
  }

  async handleSignal(id, data) {
    const pc = this.peers.has(id) ? this.peers.get(id).pc : this.connect(id, false);
    if (data.type === 'ice') {
      await pc.addIceCandidate(data.candidate);
    } else if (data.type === 'offer') {
      await pc.setRemoteDescription(data.sdp);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.signal(id, { type: 'answer', sdp: answer });
    } else if (data.type === 'answer') {
      await pc.setRemoteDescription(data.sdp);
    }
  }

  closeAll() {
    for (const { pc } of this.peers.values()) {
      pc.getSenders().forEach((sender) => sender.track?.stop());
      pc.close();
    }
    this.peers.clear();
  }
}
