const ICE_SERVERS = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
};

const mediaSourceCodec = (codec) => {
  const Ctor = window.ManagedMediaSource || window.MediaSource;
  try {
    return !!Ctor?.isTypeSupported?.(`video/mp4; codecs="${codec}"`);
  } catch {
    return false;
  }
};

const FRAME_SIZE = 64 * 1024;

const uuid = () =>
  crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export class MeshManager {
  constructor({ signal, onRemoteStream, onFileMeta, onFileChunk, onFileDone, onProgress, onSync, onAudioInit, onAudioChunk, onStats }) {
    this.signal = signal;
    this.onRemoteStream = onRemoteStream;
    this.onFileMeta = onFileMeta;
    this.onFileChunk = onFileChunk;
    this.onFileDone = onFileDone;
    this.onProgress = onProgress;
    this.onSync = onSync;
    this.onAudioInit = onAudioInit;
    this.onAudioChunk = onAudioChunk;
    this.onStats = onStats;
    this.localStream = null;
    this.peers = new Map();
    this.flowRef = { paused: false };
    this.mseSupported = true;
    this.signalQueue = new Map();
    this.statsTimer = null;
  }

  setFlow(paused) {
    this.flowRef.paused = paused;
  }

  async waitFlow() {
    while (this.flowRef.paused) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  addLocalTracks(id) {
    const peer = this.peers.get(id);
    if (!peer || !this.localStream) return false;
    const existing = new Set(peer.pc.getSenders().map((s) => s.track?.kind).filter(Boolean));
    const added = [];
    for (const track of this.localStream.getTracks()) {
      if (existing.has(track.kind)) continue;
      peer.pc.addTrack(track, this.localStream);
      added.push(track);
    }
    return added.length > 0;
  }

  setLocalStream(stream) {
    this.localStream = stream;
    const pending = [];
    for (const [id, peer] of this.peers.entries()) {
      if (this.addLocalTracks(id)) pending.push([id, peer]);
    }
    for (const [id, peer] of pending) {
      this.sendOffer(id);
    }
  }

  async sendOffer(id) {
    const peer = this.peers.get(id);
    if (!peer) return;
    if (peer.negotiating) {
      peer.needRenegotiation = true;
      return;
    }
    if (peer.pc.signalingState !== 'stable') {
      peer.needRenegotiation = true;
      return;
    }
    peer.negotiating = true;
    peer.makingOffer = true;
    peer.needRenegotiation = false;
    try {
      const offer = await peer.pc.createOffer();
      if (peer.pc.signalingState !== 'stable') {
        peer.needRenegotiation = true;
        return;
      }
      await peer.pc.setLocalDescription(offer);
      this.signal(id, { type: 'offer', sdp: offer });
    } catch (e) {
      console.warn('[rtc] createOffer failed:', e?.message);
      peer.needRenegotiation = true;
    } finally {
      peer.negotiating = false;
      peer.makingOffer = false;
      this.scheduleRenegotiation(id);
    }
  }

  scheduleRenegotiation(id) {
    const peer = this.peers.get(id);
    if (!peer || !peer.needRenegotiation) return;
    clearTimeout(peer.renegTimer);
    peer.renegTimer = setTimeout(() => {
      const cur = this.peers.get(id);
      if (!cur || cur !== peer) return;
      if (peer.needRenegotiation && peer.pc.signalingState === 'stable' && !peer.negotiating) {
        peer.needRenegotiation = false;
        this.sendOffer(id);
      }
    }, 300);
  }

  async connect(id, isInitiator) {
    if (this.peers.has(id)) return this.peers.get(id).pc;
    const pc = new RTCPeerConnection(ICE_SERVERS);
    if (this.localStream && isInitiator) {
      this.localStream.getTracks().forEach((track) => pc.addTrack(track, this.localStream));
    }
    const peer = { pc, channels: {}, initiator: isInitiator, polite: !isInitiator, negotiating: false, needRenegotiation: false, makingOffer: false, ignoreOffer: false, retryTimer: null, renegTimer: null, pendingIce: [] };    this.peers.set(id, peer);

    pc.onicecandidate = (event) => {
      if (event.candidate) this.signal(id, { type: 'ice', candidate: event.candidate });
    };
    pc.ontrack = (event) => this.onRemoteStream?.(id, event.streams[0]);
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) {
        this.peers.delete(id);
        this.signalQueue.delete(id);
      }
    };

    if (isInitiator) {
      peer.channels.sync = this.createChannel(id, 'sync');
      peer.channels.file = this.createChannel(id, 'file');
      await this.sendOffer(id);
      this.scheduleOfferRetry(id);
    }
    pc.ondatachannel = (event) => this.bindChannel(id, event.channel);
    this.startStats();
    return pc;
  }

  startStats() {
    if (this.statsTimer || !this.onStats) return;
    this.statsPrev = new Map();
    this.statsTimer = setInterval(() => {
      const tasks = [];
      for (const [id, peer] of this.peers.entries()) {
        if (!peer.pc || peer.pc.connectionState === 'closed') continue;
        tasks.push(
          peer.pc
            .getStats()
            .then((stats) => {
              const s = this.parseStats(id, stats);
              if (s) return { id, ...s };
              return null;
            })
            .catch(() => null)
        );
      }
      Promise.all(tasks).then((results) => {
        const list = results.filter(Boolean);
        if (list.length) this.onStats?.(list);
      });
    }, 1000);
  }

  parseStats(id, stats) {
    let transport = null;
    let candidatePair = null;
    let remoteCandidate = null;
    let bytesSent = 0;
    let bytesReceived = 0;
    stats.forEach((s) => {
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && (!candidatePair || s.nominated)) {
        candidatePair = s;
      }
      if (s.type === 'transport') {
        transport = s;
        bytesSent = s.bytesSent || 0;
        bytesReceived = s.bytesReceived || 0;
      }
    });
    if (!candidatePair) return null;
    if (candidatePair.remoteCandidateId) {
      const rc = stats.get(candidatePair.remoteCandidateId);
      if (rc) remoteCandidate = rc;
    }
    const prev = this.statsPrev.get(id);
    this.statsPrev.set(id, { bytesSent, bytesReceived, t: Date.now() });
    let up = 0;
    let down = 0;
    if (prev && Date.now() > prev.t) {
      const dt = (Date.now() - prev.t) / 1000;
      up = Math.max(0, ((bytesSent - prev.bytesSent) / dt) * 8);
      down = Math.max(0, ((bytesReceived - prev.bytesReceived) / dt) * 8);
    }
    const kind = remoteCandidate?.candidateType || 'unknown';
    const pc = this.peers.get(id)?.pc;
    return {
      state: pc?.connectionState || 'closed',
      type: kind,
      protocol: remoteCandidate?.protocol || '',
      ip: remoteCandidate?.ip || remoteCandidate?.address || '',
      up,
      down
    };
  }

  scheduleOfferRetry(id) {
    const peer = this.peers.get(id);
    if (!peer || peer.retryTimer) return;
    peer.retryTimer = setTimeout(async () => {
      peer.retryTimer = null;
      const cur = this.peers.get(id);
      if (!cur || cur !== peer) return;
      if (['connected', 'failed', 'closed'].includes(peer.pc.connectionState)) return;
      if (peer.pc.signalingState !== 'have-local-offer') return;
      try {
        await peer.pc.setLocalDescription({ type: 'rollback' });
      } catch {
        // ignore
      }
      await this.sendOffer(id);
      const pending = peer.pendingIce.splice(0);
      for (const c of pending) peer.pc.addIceCandidate(c).catch(() => {});
      this.scheduleOfferRetry(id);
    }, 4000);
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
        this.sendSync(id, {
          type: 'cap',
          mse: !!this.mseSupported,
          ac3: mediaSourceCodec('ac-3'),
          eac3: mediaSourceCodec('ec-3')
        });
        return;
      }
      if (msg.type === 'cap') {
        this.peers.get(id)?.capAnswer?.(msg);
        return;
      }
      this.onSync?.(id, msg);
    } catch {
      // ignore malformed messages
    }
  }

  async requestCaps(onlyIds) {
    const ids = onlyIds && onlyIds.length ? onlyIds : [...this.peers.keys()];
    if (!ids.length) return [];
    return Promise.all(
      ids.map(
        (id) =>
          new Promise((resolve) => {
            const peer = this.peers.get(id);
            if (!peer) return resolve({});
            const timer = setTimeout(() => {
              if (peer.capAnswer) peer.capAnswer = null;
              resolve({});
            }, 3000);
            peer.capAnswer = (caps) => {
              clearTimeout(timer);
              peer.capAnswer = null;
              resolve(caps || {});
            };
            this.sendSync(id, { type: 'capReq' });
          })
      )
    );
  }

  async checkPeersMse(onlyIds) {
    const caps = await this.requestCaps(onlyIds);
    return caps.length > 0 && caps.every((c) => c && c.mse);
  }

  async checkPeersAudio(onlyIds) {
    const caps = await this.requestCaps(onlyIds);
    const all = (k) => caps.length > 0 && caps.every((c) => c && c[k]);
    const res = { ac3: all('ac3'), eac3: all('eac3') };
    const dbg = (window.__p2pDebug = window.__p2pDebug || {});
    dbg.peerAudioCaps = res;
    return res;
  }

  handleFile(id, data) {
    const view = new DataView(data);
    const headerLen = view.getUint8(0);
    const header = JSON.parse(new TextDecoder().decode(data.slice(1, 1 + headerLen)));
    const payload = data.slice(1 + headerLen);
    if (header.type === 'meta') this.onFileMeta?.(id, header);
    else if (header.type === 'chunk' && header.sub === 'audio') this.onAudioChunk?.(id, header.fileId, payload, !!header.last);
    else if (header.type === 'chunk') this.onFileChunk?.(id, header.fileId, header.index, payload, !!header.last);
    else if (header.type === 'audioInit') this.onAudioInit?.(id, header);
    else if (header.type === 'done') this.onFileDone?.(id, header.fileId);
  }

  sendSync(id, msg) {
    const channel = this.peers.get(id)?.channels.sync;
    if (channel?.readyState === 'open') channel.send(JSON.stringify(msg));
  }

  async waitChannels(ids) {
    const waitStart = Date.now();
    const open = (id, name) => this.peers.get(id)?.channels[name]?.readyState === 'open';
    while (ids.some((id) => !open(id, 'sync') || !open(id, 'file'))) {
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

  async sendBuffer(ids, fileId, buffer, markLast, sub) {
    let index = 0;
    let offset = 0;
    while (offset < buffer.byteLength) {
      const end = Math.min(offset + FRAME_SIZE, buffer.byteLength);
      const header = { type: 'chunk', fileId, index, last: false };
      if (sub) header.sub = sub;
      if (markLast && end >= buffer.byteLength) header.last = true;
      const frame = buffer.slice(offset, end);
      for (const id of ids) {
        await this.sendFramed(id, header, frame);
      }
      index++;
      offset = end;
    }
  }

  async sendMse({ name, mime, size }, fragmenter, { fileId = uuid(), signal, onlyIds } = {}) {
    const ids = onlyIds && onlyIds.length ? onlyIds.filter((id) => this.peers.has(id)) : [...this.peers.keys()];
    if (!ids.length) return fileId;
    await this.waitChannels(ids);
    this.setFlow(false, onlyIds);
    let metaSent = false;
    let sent = 0;
    let aBatch = { bytes: [], pts: [], sizes: [], count: 0, byteLen: 0 };
    const flushAudio = async () => {
      if (!aBatch.count) return;
      const total = aBatch.byteLen;
      const payload = new Uint8Array(1 + 4 + aBatch.count * 4 + aBatch.count * 8 + total);
      const dv = new DataView(payload.buffer);
      dv.setUint8(0, 0xff);
      dv.setUint32(1, aBatch.count, true);
      let off = 5;
      for (const s of aBatch.sizes) {
        dv.setUint32(off, s, true);
        off += 4;
      }
      for (const p of aBatch.pts) {
        dv.setFloat64(off, p, true);
        off += 8;
      }
      for (const b of aBatch.bytes) {
        payload.set(b, off);
        off += b.byteLength;
      }
      await this.sendBuffer(ids, fileId, payload.buffer, true, 'audio');
      aBatch = { bytes: [], pts: [], sizes: [], count: 0, byteLen: 0 };
    };
    try {
      for await (const item of fragmenter) {
        if (signal?.aborted) {
          await flushAudio();
          return fileId;
        }
        if (item.kind === 'ready') {
          metaSent = true;
          for (const id of ids) {
            this.sendFramed(id, { type: 'meta', fileId, name, size, mime, mode: 'mse', codec: item.codec, muted: !!item.muted, duration: item.duration || 0 }, null);
          }
        } else if (item.kind === 'audioInit') {
          await flushAudio();
          for (const id of ids) {
            this.sendFramed(id, { type: 'audioInit', fileId, codec: item.codec, timescale: item.timescale }, null);
          }
        } else if (item.kind === 'audioSample') {
          aBatch.bytes.push(item.data);
          aBatch.pts.push(item.pts);
          aBatch.sizes.push(item.data.byteLength);
          aBatch.byteLen += item.data.byteLength;
          aBatch.count++;
          if (aBatch.count >= 128 || aBatch.byteLen >= 48 * 1024) await flushAudio();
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
      await flushAudio().catch(() => {});
      if (!metaSent) throw new Error(`文件分片失败: ${e?.message || e}`);
      throw e;
    }
    await flushAudio();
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

  handleSignal(id, data) {
    const prev = this.signalQueue.get(id) || Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => this.processSignal(id, data))
      .catch((e) => console.warn('[rtc] signal failed:', e?.message));
    this.signalQueue.set(id, run);
  }

  async processSignal(id, data) {
    try {
      const pc = this.peers.has(id) ? this.peers.get(id).pc : await this.connect(id, false);
      const peer = this.peers.get(id);
      if (data.type === 'ice') {
        if (!pc.remoteDescription) {
          peer?.pendingIce.push(data.candidate);
        } else {
          await pc.addIceCandidate(data.candidate);
        }
      } else if (data.type === 'renegotiate') {
        this.sendOffer(id);
      } else if (data.type === 'offer') {
        const hadLocalOffer = pc.signalingState === 'have-local-offer';
        if (pc.signalingState !== 'stable') {
          if (!peer.polite && hadLocalOffer) {
            return;
          }
          try {
            await pc.setLocalDescription({ type: 'rollback' });
          } catch {
            // ignore
          }
        }
        await pc.setRemoteDescription(data.sdp);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.signal(id, { type: 'answer', sdp: answer });
        const added = this.addLocalTracks(id);
        if (peer) {
          const pending = peer.pendingIce.splice(0);
          for (const c of pending) pc.addIceCandidate(c).catch(() => {});
        }
        if (peer && (added || hadLocalOffer || peer.needRenegotiation)) {
          peer.needRenegotiation = false;
          this.sendOffer(id);
        }
      } else if (data.type === 'answer') {
        if (pc.signalingState !== 'have-local-offer') {
          return;
        }
        await pc.setRemoteDescription(data.sdp);
        if (peer) {
          const pending = peer.pendingIce.splice(0);
          for (const c of pending) pc.addIceCandidate(c).catch(() => {});
        }
        if (peer?.needRenegotiation) {
          peer.needRenegotiation = false;
          this.sendOffer(id);
        }
      }
    } catch (e) {
      console.warn('[rtc] signal failed:', e?.message);
    }
  }

  closeAll() {
    clearInterval(this.statsTimer);
    this.statsTimer = null;
    for (const { pc, renegTimer, retryTimer } of this.peers.values()) {
      clearTimeout(renegTimer);
      clearTimeout(retryTimer);
      pc.getSenders().forEach((sender) => sender.track?.stop());
      pc.close();
    }
    this.peers.clear();
  }
}
