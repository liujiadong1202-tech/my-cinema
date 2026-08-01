const ICE_SERVERS = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
};

const FRAME_SIZE = 64 * 1024;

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
    this.flowRef = { paused: false };
    this.mseSupported = true;
  }

  setFlow(paused) {
    this.flowRef.paused = paused;
  }

  async waitFlow() {
    while (this.flowRef.paused) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  setLocalStream(stream) {
    this.localStream = stream;
    const pending = [];
    for (const [id, peer] of this.peers.entries()) {
      if (peer.pc.getSenders().length === 0 && stream) {
        stream.getTracks().forEach((track) => peer.pc.addTrack(track, stream));
        pending.push([id, peer]);
      }
    }
    for (const [id, peer] of pending) {
      if (peer.initiator) {
        this.sendOffer(id);
      } else {
        this.signal(id, { type: 'renegotiate' });
      }
    }
  }

  async sendOffer(id) {
    const peer = this.peers.get(id);
    if (!peer) return;
    if (peer.negotiating) {
      peer.needRenegotiation = true;
      return;
    }
    peer.negotiating = true;
    try {
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      this.signal(id, { type: 'offer', sdp: offer });
    } catch (e) {
      console.warn('[rtc] createOffer failed:', e?.message);
    } finally {
      peer.negotiating = false;
      if (peer.needRenegotiation) {
        peer.needRenegotiation = false;
        this.sendOffer(id);
      }
    }
  }

  async connect(id, isInitiator) {
    if (this.peers.has(id)) return this.peers.get(id).pc;
    const pc = new RTCPeerConnection(ICE_SERVERS);
    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => pc.addTrack(track, this.localStream));
    }
    const peer = { pc, channels: {}, initiator: isInitiator, negotiating: false, needRenegotiation: false };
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
      await this.sendOffer(id);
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
      if (msg.type === 'capReq') {
        this.sendSync(id, { type: 'cap', mse: !!this.mseSupported });
        return;
      }
      if (msg.type === 'cap') {
        this.peers.get(id)?.capAnswer?.(!!msg.mse);
        return;
      }
      this.onSync?.(id, msg);
    } catch {
      // ignore malformed messages
    }
  }

  async checkPeersMse() {
    const ids = [...this.peers.keys()];
    if (!ids.length) return false;
    const answers = await Promise.all(
      ids.map(
        (id) =>
          new Promise((resolve) => {
            const peer = this.peers.get(id);
            if (!peer) return resolve(false);
            const timer = setTimeout(() => {
              if (peer.capAnswer) peer.capAnswer = null;
              resolve(false);
            }, 3000);
            peer.capAnswer = (mse) => {
              clearTimeout(timer);
              peer.capAnswer = null;
              resolve(mse);
            };
            this.sendSync(id, { type: 'capReq' });
          })
      )
    );
    return answers.every(Boolean);
  }

  handleFile(id, data) {
    const view = new DataView(data);
    const headerLen = view.getUint8(0);
    const header = JSON.parse(new TextDecoder().decode(data.slice(1, 1 + headerLen)));
    const payload = data.slice(1 + headerLen);
    if (header.type === 'meta') this.onFileMeta?.(id, header);
    else if (header.type === 'chunk') this.onFileChunk?.(id, header.fileId, header.index, payload, !!header.last);
    else if (header.type === 'done') this.onFileDone?.(id, header.fileId);
  }

  sendSync(id, msg) {
    const channel = this.peers.get(id)?.channels.sync;
    if (channel?.readyState === 'open') channel.send(JSON.stringify(msg));
  }

  async waitChannels(ids) {
    const waitStart = Date.now();
    while (ids.some((id) => this.peers.get(id)?.channels.file?.readyState !== 'open')) {
      if (Date.now() - waitStart > 20000) {
        throw new Error('等待成员连接超时，无法传输视频');
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async sendStream({ name, mime, size }, readNext, fileId = uuid()) {
    const ids = [...this.peers.keys()];
    await this.waitChannels(ids);
    for (const id of ids) {
      this.sendFramed(id, { type: 'meta', fileId, name, size, mime, mode: 'blob' }, null);
    }
    let index = 0;
    let sent = 0;
    for await (const block of readNext) {
      let offset = 0;
      while (offset < block.byteLength) {
        const end = Math.min(offset + FRAME_SIZE, block.byteLength);
        const frame = block.slice(offset, end);
        for (const id of ids) {
          await this.sendFramed(id, { type: 'chunk', fileId, index }, frame);
        }
        index++;
        offset = end;
      }
      sent += block.byteLength;
      this.onProgress?.(fileId, sent / size);
    }
    for (const id of ids) {
      this.sendFramed(id, { type: 'done', fileId }, null);
    }
    return fileId;
  }

  async sendBuffer(ids, fileId, buffer, markLast) {
    let index = 0;
    let offset = 0;
    while (offset < buffer.byteLength) {
      const end = Math.min(offset + FRAME_SIZE, buffer.byteLength);
      const header = { type: 'chunk', fileId, index, last: false };
      if (markLast && end >= buffer.byteLength) header.last = true;
      const frame = buffer.slice(offset, end);
      for (const id of ids) {
        await this.sendFramed(id, header, frame);
      }
      index++;
      offset = end;
    }
  }

  async sendMse({ name, mime, size }, fragmenter, { fileId = uuid(), signal } = {}) {
    const ids = [...this.peers.keys()];
    await this.waitChannels(ids);
    this.setFlow(false);
    let metaSent = false;
    let sent = 0;
    try {
      for await (const item of fragmenter) {
        if (signal?.aborted) return fileId;
        if (item.kind === 'ready') {
          metaSent = true;
          for (const id of ids) {
            this.sendFramed(id, { type: 'meta', fileId, name, size, mime, mode: 'mse', codec: item.codec, muted: !!item.muted }, null);
          }
        } else if (item.kind === 'init') {
          await this.sendBuffer(ids, fileId, item.buffer, true);
        } else if (item.kind === 'segment') {
          await this.waitFlow();
          sent += item.buffer.byteLength;
          await this.sendBuffer(ids, fileId, item.buffer, true);
          this.onProgress?.(fileId, Math.min(1, sent / size));
        }
      }
    } catch (e) {
      if (!metaSent) throw new Error(`文件分片失败: ${e?.message || e}`);
      throw e;
    }
    if (!metaSent) throw new Error('文件分片失败: 无法解析该 MP4 文件');
    for (const id of ids) {
      this.sendFramed(id, { type: 'done', fileId }, null);
    }
    return fileId;
  }

  async sendFramed(id, header, payload) {
    const channel = this.peers.get(id)?.channels.file;
    if (!channel || channel.readyState !== 'open') {
      throw new Error('数据传输通道未建立');
    }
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
    try {
      const pc = this.peers.has(id) ? this.peers.get(id).pc : await this.connect(id, false);
      if (data.type === 'ice') {
        await pc.addIceCandidate(data.candidate);
      } else if (data.type === 'renegotiate') {
        this.sendOffer(id);
      } else if (data.type === 'offer') {
        await pc.setRemoteDescription(data.sdp);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.signal(id, { type: 'answer', sdp: answer });
      } else if (data.type === 'answer') {
        await pc.setRemoteDescription(data.sdp);
      }
    } catch (e) {
      console.warn('[rtc] signal failed:', e?.message);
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
