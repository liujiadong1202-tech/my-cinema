import { useCallback, useEffect, useRef, useState } from 'react';
import { getSocket, getServerUrl } from '../lib/socket.js';
import { MeshManager } from '../lib/rtc.js';
import { createMsePlayer } from '../lib/msePlayer.js';
import { createAudioPlayer } from '../lib/audioPlayer.js';
import { swProxyInit, swProxyChunk, swProxyDone, swProxyReset, swProxyUrl, waitSwProxyReady } from '../lib/swProxy.js';
import PeerGrid from './PeerGrid.jsx';
import VideoPlayer from './VideoPlayer.jsx';
import FileShare from './FileShare.jsx';

const SYNC_THRESHOLD = 0.6;

function fmtSpeed(bps) {
  if (!bps || bps <= 0) return '0';
  if (bps < 1000) return `${bps.toFixed(0)} b/s`;
  if (bps < 1e6) return `${(bps / 1000).toFixed(1)} kb/s`;
  if (bps < 1e9) return `${(bps / 1e6).toFixed(1)} Mb/s`;
  return `${(bps / 1e9).toFixed(2)} Gb/s`;
}

function supportsMseVideo() {
  const Ctor = window.ManagedMediaSource || window.MediaSource;
  if (typeof Ctor === 'undefined') return false;
  try {
    if (typeof Ctor.isTypeSupported === 'function') {
      return Ctor.isTypeSupported('video/mp4; codecs="avc1.42E01E"');
    }
  } catch {
    return false;
  }
  return true;
}

export default function Room({ session, onLeave }) {
  const socket = getSocket();
  const [roomCode] = useState(session.roomId);
  const [isHost, setIsHost] = useState(session.isHost);
  const [peers, setPeers] = useState(() => new Map(session.room.peers.map((p) => [p.id, p.name])));
  const [remoteStreams, setRemoteStreams] = useState(() => new Map());
  const [localStream, setLocalStream] = useState(null);
  const [camOn, setCamOn] = useState(false);
  const [micOn, setMicOn] = useState(false);
  const [videoSrc, setVideoSrc] = useState(null);
  const [mseReady, setMseReady] = useState(false);
  const [mseError, setMseError] = useState('');
  const [needsTap, setNeedsTap] = useState(false);
  const [toast, setToast] = useState('');
  const [receiving, setReceiving] = useState(null);
  const [camsVisible, setCamsVisible] = useState(true);
  const [showDbg, setShowDbg] = useState(false);
  const [netVisible, setNetVisible] = useState(false);
  const [onlineUrl, setOnlineUrl] = useState('');
  const [resolving, setResolving] = useState(false);
  const [netStats, setNetStats] = useState([]);
  const [shareOpen, setShareOpen] = useState(true);
  const [moreOpen, setMoreOpen] = useState(false);

  const videoRef = useRef(null);
  const meshRef = useRef(null);
  const localStreamRef = useRef(null);
  const fileBuffersRef = useRef(new Map());
  const isHostRef = useRef(session.isHost);
  const mediaStateRef = useRef({ playing: false, time: 0 });
  const transferRef = useRef(null);
  const currentFileRef = useRef(null);
  const onlineUrlRef = useRef(null);
  const proxyFileIdRef = useRef(null);
  const audioPlayerRef = useRef(null);

  const startSwProxy = useCallback((buf, meta) => {
    buf.mode = 'sw-proxy';
    buf.parts = [];
    buf.pending = [];
    proxyFileIdRef.current = meta.fileId;
    waitSwProxyReady().then((ready) => {
      if (!ready) {
        setToast('Service Worker 不可用，无法流式播放');
        return;
      }
      swProxyInit(meta.fileId, meta.size, meta.mime || 'video/mp4');
      for (const p of buf.pending) swProxyChunk(meta.fileId, p);
      buf.pending = null;
      const proxyUrl = swProxyUrl(meta.fileId);
      console.log('[room] setting video src to proxy:', proxyUrl);
      setVideoSrc(proxyUrl);
      setReceiving(null);
    });
  }, []);

  useEffect(() => {
    isHostRef.current = isHost;
  }, [isHost]);

  const applyStoredState = useCallback((video) => {
    if (!video || video.readyState < 1) return;
    const state = mediaStateRef.current;
    const target = Math.min(state.time || 0, video.duration || state.time || 0);
    video.currentTime = target;
    if (state.playing) {
      const p = video.play();
      p?.catch?.(() => setNeedsTap(true));
    }
  }, []);

  useEffect(() => {
    const mesh = new MeshManager({
      signal: (to, data) => socket.emit('signal', { to, data }),onRemoteStream: (id, stream) =>
        setRemoteStreams((prev) => {
          const existing = prev.get(id);
          if (existing) {
            stream.getTracks().forEach((track) => {
              if (!existing.getTracks().includes(track)) existing.addTrack(track);
            });
            return prev;
          }
          return new Map(prev).set(id, stream);
        }),
      onFileMeta: (id, meta) => {
        const buf = fileBuffersRef.current.get(meta.fileId) || {};
        buf.meta = meta;
        buf.received = 0;
        buf.lastUpdate = 0;
        setMseReady(false);
        setMseError('');
        window.__p2pDebug = window.__p2pDebug || {};
        window.__p2pDebug.lastMetaMode = meta.mode;
        window.__p2pDebug.lastMetaMuted = !!meta.muted;
        window.__p2pDebug.lastMetaCodec = meta.codec || '';
        if (meta.mode === 'mse' && !supportsMseVideo()) {
          startSwProxy(buf, meta);
          return;
        }
        if (meta.mode === 'mse') {
          for (const [fid, oldBuf] of fileBuffersRef.current) {
            if (oldBuf.mode === 'mse') {
              oldBuf.player?.destroy?.();
              oldBuf.audio?.destroy?.();
              fileBuffersRef.current.delete(fid);
            }
          }
          audioPlayerRef.current?.destroy?.();
          audioPlayerRef.current = null;
          buf.mode = 'mse';
          buf.parts = [];
          mseFlowRef.current = { fileId: meta.fileId };
          flowSentRef.current = null;
          buf.player = createMsePlayer(videoRef.current, meta.codec);
          if (meta.duration) buf.player.setDuration(meta.duration);
          if (meta.muted) {
            buf.audio = createAudioPlayer({ video: videoRef.current });
            audioPlayerRef.current = buf.audio;
          }
          buf.player.on('error', (e) => {
            const message = `MSE 播放错误: ${e?.message || '未知'}（该视频的编码可能不被浏览器支持）`;
            console.error('[mse]', message);
            setMseError(message);
            setToast(message);
            socket.emit('fileFlow', { fileId: meta.fileId, running: true });
          });
          buf.player.on('readyToPlay', () => {
            setReceiving(null);
            setMseReady(true);
            applyStoredState(videoRef.current);
          });
          if (meta.muted) setToast('该音频编码将通过 WASM 解码播放');
        } else {
          if (!supportsMseVideo()) {
            startSwProxy(buf, meta);
            return;
          }
          buf.mode = 'blob';
          buf.chunks = new Map();
        }
        fileBuffersRef.current.set(meta.fileId, buf);
        setReceiving({ fileId: meta.fileId, name: meta.name, total: meta.size, received: 0, mode: buf.mode });
      },
      onFileChunk: (id, fileId, index, chunk, last) => {
        const buf = fileBuffersRef.current.get(fileId);
        if (!buf) return;
        buf.received += chunk.byteLength;
        if (buf.mode === 'mse') {
          buf.parts.push(chunk);
          if (last) {
            const seg = buf.parts;
            buf.parts = [];
            const total = seg.reduce((n, b) => n + b.byteLength, 0);
            const merged = new Uint8Array(total);
            let off = 0;
            for (const b of seg) {
              merged.set(new Uint8Array(b), off);
              off += b.byteLength;
            }
            buf.player.append(merged.buffer);
          }
        } else if (buf.mode === 'sw-proxy') {
          if (buf.pending) {
            buf.pending.push(chunk);
          } else {
            swProxyChunk(fileId, chunk);
          }
        } else if (buf.mode === 'blob') {
          buf.chunks.set(index, chunk);
        }
        const now = Date.now();
        if (buf.lastUpdate && now - buf.lastUpdate < 100) return;
        buf.lastUpdate = now;
        setReceiving((prev) =>
          prev && prev.fileId === fileId ? { ...prev, received: buf.received } : prev
        );
      },
      onFileDone: (id, fileId) => {
        const buf = fileBuffersRef.current.get(fileId);
        if (!buf) return;
        if (buf.mode === 'mse') {
          buf.player.endOfStream();
          if (mseFlowRef.current.fileId === fileId) mseFlowRef.current.fileId = null;
          buf.audio?.done?.();
          fileBuffersRef.current.delete(fileId);
          setReceiving(null);
          transferRef.current?.done?.();
          setToast(`已开始播放「${buf.meta?.name || fileId}」`);
          return;
        }
        if (buf.mode === 'sw-proxy') {
          swProxyDone(fileId);
          fileBuffersRef.current.delete(fileId);
          setReceiving(null);
          transferRef.current?.done?.();
          setToast(`已开始播放「${buf.meta?.name || fileId}」`);
          return;
        }
        const parts = [...buf.chunks.values()];
        const blob = new Blob(parts, { type: buf.meta?.mime || 'video/mp4' });
        const url = URL.createObjectURL(blob);
        setVideoSrc(url);
        setReceiving(null);
        setToast(`已接收「${buf.meta?.name || fileId}」`);
        fileBuffersRef.current.delete(fileId);
      },
      onAudioInit: (id, info) => {
        const buf = fileBuffersRef.current.get(info.fileId);
        if (buf?.audio) buf.audio.setInfo({ codec: info.codec, timescale: info.timescale });
      },
      onAudioChunk: (id, fileId, payload) => {
        const buf = fileBuffersRef.current.get(fileId);
        if (buf?.audio) buf.audio.pushBatch(payload);
      },
      onStats: (results) => {
        setNetStats((prev) => {
          const map = new Map(prev.map((r) => [r.id, r]));
          for (const r of results) map.set(r.id, { ...map.get(r.id), ...r, ts: Date.now() });
          return [...map.values()];
        });
      }
    });
    meshRef.current = mesh;
    meshRef.current.mseSupported = supportsMseVideo();
    if (localStreamRef.current) {
      mesh.setLocalStream(localStreamRef.current);
    }

    socket.on('syncRequest', () => {
      const video = videoRef.current;
      if (video && isHostRef.current) {
        sendMedia({ type: 'state', playing: !video.paused, time: video.currentTime });
        if (onlineUrlRef.current) {
          sendMedia({ type: 'videoUrl', url: onlineUrlRef.current });
        }
      }
    });
    socket.on('fileFlow', ({ running }) => {
      meshRef.current?.setFlow(!running);
      if (!running) console.log('[flow] 成员缓冲已满，暂停发送等待播放消耗');
    });

    return () => {
      socket.off('syncRequest');
      socket.off('fileFlow');
      mesh.closeAll();
      meshRef.current = null;
    };
  }, [socket]);

  const flowSentRef = useRef(null);
  const mseFlowRef = useRef({ fileId: null });
  useEffect(() => {
    const timer = setInterval(() => {
      const f = mseFlowRef.current;
      if (!f.fileId) return;
      const buf = fileBuffersRef.current.get(f.fileId);
      const ahead = buf?.player?.getAhead?.() ?? -1;
      let want = null;
      if (ahead > 45) want = 'pause';
      else want = 'resume';
      if (want && want !== flowSentRef.current) {
        flowSentRef.current = want;
        socket.emit('fileFlow', { fileId: f.fileId, running: want !== 'pause' });
      }
    }, 250);
    return () => clearInterval(timer);
  }, [socket]);

  const sendMedia = useCallback((msg) => socket.emit('media', msg), [socket]);

  const playOnlineVideo = useCallback(
    async (inputUrl) => {
      const url = String(inputUrl || '').trim();
      if (!url) {
        setToast('请输入 B 站视频链接');
        return;
      }
      setResolving(true);
      try {
        const res = await fetch(`${getServerUrl()}/api/resolve/bilibili?url=${encodeURIComponent(url)}`);
        const json = await res.json();
        if (!json.ok) {
          setToast(json.message || '解析失败');
          return;
        }
        for (const [fid, oldBuf] of fileBuffersRef.current) {
          oldBuf.player?.destroy?.();
          oldBuf.audio?.destroy?.();
          fileBuffersRef.current.delete(fid);
        }
        audioPlayerRef.current?.destroy?.();
        audioPlayerRef.current = null;
        mseFlowRef.current = { fileId: null };
        flowSentRef.current = null;
        currentFileRef.current = null;
        setVideoSrc((old) => {
          if (old && old.startsWith('blob:')) URL.revokeObjectURL(old);
          return json.url;
        });
        onlineUrlRef.current = json.url;
        setToast(`已播放「${json.title}」`);
        socket.emit('media', { type: 'videoUrl', url: json.url, title: json.title });
      } catch (e) {
        setToast(`解析失败: ${String(e?.message || e)}`);
      } finally {
        setResolving(false);
      }
    },
    [socket]
  );

  useEffect(() => {
    function onSignal({ from, data }) {
      meshRef.current?.handleSignal(from, data);
    }
    function onPeerJoined({ id, name }) {
      setPeers((prev) => new Map(prev).set(id, name));
      meshRef.current?.connect(id, true).catch(() => {});
      socket.emit('syncRequest');
      if (isHostRef.current && currentFileRef.current && transferRef.current) {
        const time = videoRef.current?.currentTime || 0;
        transferRef.current.retransmit([id], time);
      }
    }
    function onPeerLeft({ id }) {
      setPeers((prev) => {
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      setRemoteStreams((prev) => {
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      meshRef.current?.setFlow(false);
    }
    function onHostChanged({ hostId }) {
      setIsHost(hostId === socket.id);
      setToast(hostId === socket.id ? '你已成为主持人，可分享视频文件' : '主持人已更换');
    }
    socket.on('signal', onSignal);
    socket.on('peerJoined', onPeerJoined);
    socket.on('peerLeft', onPeerLeft);
    socket.on('hostChanged', onHostChanged);

    if (session.isHost) {
      for (const p of session.room.peers) {
        if (p.id !== socket.id) {
          meshRef.current?.connect(p.id, true).catch(() => {});
        }
      }
    }

    return () => {
      socket.off('signal', onSignal);
      socket.off('peerJoined', onPeerJoined);
      socket.off('peerLeft', onPeerLeft);
      socket.off('hostChanged', onHostChanged);
    };
  }, [socket]);

  useEffect(() => {
    function onMedia(msg) {
      window.__p2pDebug = window.__p2pDebug || {};
      window.__p2pDebug.mediaMsgs = (window.__p2pDebug.mediaMsgs || 0) + 1;
      const video = videoRef.current;
      if (msg.type === 'videoUrl') {
        for (const [fid, oldBuf] of fileBuffersRef.current) {
          oldBuf.player?.destroy?.();
          oldBuf.audio?.destroy?.();
          fileBuffersRef.current.delete(fid);
        }
        audioPlayerRef.current?.destroy?.();
        audioPlayerRef.current = null;
        mseFlowRef.current = { fileId: null };
        flowSentRef.current = null;
        setVideoSrc((old) => {
          if (old && old.startsWith('blob:')) URL.revokeObjectURL(old);
          return msg.url;
        });
        mediaStateRef.current = { playing: false, time: 0 };
        setToast(`主持人播放「${msg.title || '在线视频'}」`);
        return;
      }
      if (msg.type === 'play') {
        mediaStateRef.current = { playing: true, time: msg.time };
      } else if (msg.type === 'pause') {
        mediaStateRef.current = { playing: false, time: msg.time };
      } else if (msg.type === 'seek') {
        mediaStateRef.current = { ...mediaStateRef.current, time: msg.time };
      } else if (msg.type === 'position') {
        mediaStateRef.current = { playing: msg.playing, time: msg.time };
      } else if (msg.type === 'state') {
        mediaStateRef.current = { playing: msg.playing, time: msg.time };
      }
      if (!video) return;
      if (msg.type === 'play') {
        video.currentTime = msg.time;
        const p = video.play();
        p?.catch?.(() => setNeedsTap(true));
      } else if (msg.type === 'pause') {
        if (Math.abs(video.currentTime - msg.time) < 3) video.currentTime = msg.time;
        video.pause();
      } else if (msg.type === 'seek') {
        video.currentTime = msg.time;
        if (proxyFileIdRef.current) swProxyReset(proxyFileIdRef.current);
      } else if (msg.type === 'position') {
        const diff = msg.time - video.currentTime;
        if (video.paused !== msg.playing) {
          if (msg.playing) {
            const p = video.play();
            p?.catch?.(() => setNeedsTap(true));
          } else {
            video.pause();
          }
        }
        if (Math.abs(diff) > SYNC_THRESHOLD && !video.paused) {
          video.currentTime = msg.time;
        }
      } else if (msg.type === 'state') {
        if (msg.playing) {
          video.currentTime = msg.time;
          const p = video.play();
          p?.catch?.(() => setNeedsTap(true));
        } else {
          video.pause();
          video.currentTime = msg.time;
        }
      }
    }
    socket.on('media', onMedia);
    return () => socket.off('media', onMedia);
  }, []);

  useEffect(() => {
    if (isHost) return;
    const video = videoRef.current;
    if (!video) return;
    const onSeeking = () => {
      const target = mediaStateRef.current.time || 0;
      if (Math.abs(video.currentTime - target) > 3) {
        video.currentTime = target;
      }
    };
    video.addEventListener('seeking', onSeeking);
    return () => video.removeEventListener('seeking', onSeeking);
  }, [isHost]);

  useEffect(() => {
    if (!isHost) return;
    const timer = setInterval(() => {
      const video = videoRef.current;
      if (video && !video.paused) {
        sendMedia({ type: 'position', playing: true, time: video.currentTime });
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [isHost, sendMedia]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onErr = () => {
      const v = videoRef.current;
      window.__p2pDebug = window.__p2pDebug || {};
      window.__p2pDebug.videoError = {
        code: v?.error?.code,
        msg: v?.error?.message,
        time: Date.now()
      };
    };
    video.addEventListener('error', onErr);
    return () => video.removeEventListener('error', onErr);
  }, [videoSrc]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !videoSrc) return;
    if (video.readyState >= 1) {
      applyStoredState(video);
    } else {
      const apply = () => applyStoredState(video);
      video.addEventListener('loadedmetadata', apply, { once: true });
      return () => video.removeEventListener('loadedmetadata', apply);
    }
  }, [videoSrc, applyStoredState]);

  function stopLocalTracks() {
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;
    setLocalStream(null);
    meshRef.current?.setLocalStream(null);
  }

  function ensureLocalStream() {
    if (localStreamRef.current) return localStreamRef.current;
    const stream = new MediaStream();
    localStreamRef.current = stream;
    return stream;
  }

  async function toggleCam() {
    if (camOn) {
      const tracks = localStream?.getVideoTracks();
      tracks?.forEach((t) => (t.enabled = false));
      setCamOn(false);
      return;
    }
    const stream = ensureLocalStream();
    const live = stream.getVideoTracks().find((t) => t.readyState === 'live');
    if (live) {
      live.enabled = true;
      setLocalStream(stream);
      setCamOn(true);
      return;
    }
    try {
      const m = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }
      });
      m.getVideoTracks().forEach((t) => stream.addTrack(t));
      setLocalStream(stream);
      setCamOn(true);
      meshRef.current?.setLocalStream(stream);
    } catch {
      setToast('摄像头不可用：需通过 HTTPS 访问且允许相机权限');
    }
  }

  async function toggleMic() {
    if (micOn) {
      const tracks = localStream?.getAudioTracks();
      tracks?.forEach((t) => (t.enabled = false));
      setMicOn(false);
      return;
    }
    const stream = ensureLocalStream();
    const live = stream.getAudioTracks().find((t) => t.readyState === 'live');
    if (live) {
      live.enabled = true;
      setLocalStream(stream);
      setMicOn(true);
      return;
    }
    try {
      const m = await navigator.mediaDevices.getUserMedia({ audio: true });
      m.getAudioTracks().forEach((t) => stream.addTrack(t));
      setLocalStream(stream);
      setMicOn(true);
      meshRef.current?.setLocalStream(stream);
    } catch {
      setToast('麦克风不可用，请检查权限');
    }
  }

  function leave() {
    meshRef.current?.closeAll();
    stopLocalTracks();
    socket.emit('leaveRoom');
    onLeave();
  }

  function transferHost(peerId) {
    socket.emit('transferHost', { toId: peerId });
  }

  const otherPeers = [...peers.entries()].filter(([id]) => id !== socket.id);

  return (
    <div className="room">
      <header className="topbar">
        <span className="desktop-only">
          房间 <b>{roomCode}</b>
          {isHost && <span className="role-host">👑 主持人</span>}
        </span>
        <span className="actions desktop-only">
          {isHost && otherPeers.length > 0 && (
            <select
              className="transfer-host"
              defaultValue=""
              onChange={(e) => {
                if (e.target.value) {
                  transferHost(e.target.value);
                  e.target.value = '';
                }
              }}
            >
              <option value="" disabled>
                移交主持人…
              </option>
              {otherPeers.map(([id, name]) => (
                <option key={id} value={id}>
                  {name || id.slice(0, 8)}
                </option>
              ))}
            </select>
          )}
          <button onClick={toggleCam}>{camOn ? '关摄像头' : '开摄像头'}</button>
          <button onClick={toggleMic}>{micOn ? '关麦克风' : '开麦克风'}</button>
          <button onClick={() => setCamsVisible((v) => !v)}>
            {camsVisible ? '隐藏画面' : '显示画面'}
          </button>
          <button onClick={() => setShowDbg((v) => !v)}>调试</button>
          <button onClick={() => setNetVisible((v) => !v)}>网络</button>
          <button className="danger" onClick={leave}>
            退出
          </button>
        </span>

        {/* mobile topbar: just room + peer status */}
        <span className="mobile-only top-title">
          <span>
            房间 <b>{roomCode}</b>
          </span>
          {isHost && <span className="role-host">👑</span>}
        </span>
      </header>
      <div className="stage">
        <PeerGrid
          localStream={localStream}
          remoteStreams={remoteStreams}
          peerNames={peers}
          visible={camsVisible}
          onToggle={() => setCamsVisible((v) => !v)}
        />
        <VideoPlayer
          videoRef={videoRef}
          src={videoSrc}
          mseReady={mseReady}
          mseError={mseError}
          isHost={isHost}
          receiving={receiving}
          onPlay={() => sendMedia({ type: 'play', time: videoRef.current.currentTime })}
          onPause={() => sendMedia({ type: 'pause', time: videoRef.current.currentTime })}
          onSeek={() => {
            const time = videoRef.current.currentTime;
            sendMedia({ type: 'seek', time });
            transferRef.current?.restart?.(time);
          }}
        />
        {isHost && (
          <div className={`controls${shareOpen ? '' : ' closed'}`}>
            <div className="online-box">
              <input
                className="online-input"
                placeholder="粘贴 B 站视频链接（如 https://www.bilibili.com/video/BVxxxx）"
                value={onlineUrl}
                onChange={(e) => setOnlineUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') playOnlineVideo(onlineUrl);
                }}
              />
              <button className="btn" onClick={() => playOnlineVideo(onlineUrl)} disabled={resolving}>
                {resolving ? '解析中…' : '在线播放'}
              </button>
            </div>
            <FileShare
              meshRef={meshRef}
              transferRef={transferRef}
              onPick={(meta) => {
                onlineUrlRef.current = null;
                setVideoSrc((old) => {
                  if (old) URL.revokeObjectURL(old);
                  return URL.createObjectURL(meta.file);
                });
              }}
              onFileReady={(meta) => {
                currentFileRef.current = meta;
              }}
              onClear={() => {
                currentFileRef.current = null;
                onlineUrlRef.current = null;
                setVideoSrc((old) => {
                  if (old) URL.revokeObjectURL(old);
                  return null;
                });
              }}
            />
          </div>
        )}
        {needsTap && (
          <div
            className="tap-overlay"
            onClick={() => {
              setNeedsTap(false);
              audioPlayerRef.current?.resume?.();
              videoRef.current?.play()?.catch(() => setNeedsTap(true));
            }}
          >
            点按开始同步播放
          </div>
        )}
      </div>
      {toast && <div className="toast">{toast}</div>}
      {/* mobile bottom nav */}
      <nav className="bottom-nav">
        <button className={camOn ? 'on' : ''} onClick={toggleCam}>
          <span className="ico">{camOn ? '🎥' : '📷'}</span>
          <span>{camOn ? '摄像头' : '摄像头'}</span>
        </button>
        <button className={micOn ? 'on' : ''} onClick={toggleMic}>
          <span className="ico">{micOn ? '🎤' : '🎙️'}</span>
          <span>{micOn ? '麦克风' : '麦克风'}</span>
        </button>
        <button className={camsVisible ? 'on' : ''} onClick={() => setCamsVisible((v) => !v)}>
          <span className="ico">🖥️</span>
          <span>{camsVisible ? '画面' : '画面'}</span>
        </button>
        {isHost && (
          <button className={shareOpen ? 'on' : ''} onClick={() => setShareOpen((v) => !v)}>
            <span className="ico">📤</span>
            <span>分享</span>
          </button>
        )}
        <button className={moreOpen ? 'more-on on' : ''} onClick={() => setMoreOpen((v) => !v)}>
          <span className="ico">☰</span>
          <span>更多</span>
        </button>
        <button className="danger" onClick={leave}>
          <span className="ico">⏻</span>
          <span>退出</span>
        </button>
      </nav>

      {/* mobile more sheet */}
      {moreOpen && (
        <div className="more-sheet">
          <div className="more-head">
            <span>更多</span>
            <button className="cams-close" onClick={() => setMoreOpen(false)}>×</button>
          </div>
          <button
            className={`more-item${netVisible ? ' on' : ''}`}
            onClick={() => {
              setNetVisible((v) => !v);
              setMoreOpen(false);
            }}
          >
            网络状态 {netVisible ? '●' : ''}
          </button>
          <button
            className={`more-item${showDbg ? ' on' : ''}`}
            onClick={() => {
              setShowDbg((v) => !v);
              setMoreOpen(false);
            }}
          >
            调试面板 {showDbg ? '●' : ''}
          </button>
          {isHost && otherPeers.length > 0 && (
            <select
              className="transfer-host-m"
              defaultValue=""
              onChange={(e) => {
                if (e.target.value) {
                  transferHost(e.target.value);
                  e.target.value = '';
                  setMoreOpen(false);
                }
              }}
            >
              <option value="" disabled>
                移交主持人…
              </option>
              {otherPeers.map(([id, name]) => (
                <option key={id} value={id}>
                  {name || id.slice(0, 8)}
                </option>
              ))}
            </select>
          )}
          <button className="danger more-item" onClick={leave}>
            退出房间
          </button>
        </div>
      )}
      {netVisible && (
        <div className="net-panel">
          <div className="net-header">
            <span>网络状态</span>
            <button className="cams-close" onClick={() => setNetVisible(false)}>×</button>
          </div>
          {netStats.length === 0 ? (
            <div className="muted">等待对端连接…</div>
          ) : (
            netStats.map((s) => (
              <div className="net-row" key={s.id}>
                <span className="net-name">{peers.get(s.id) || s.id.slice(0, 8)}</span>
                <span className={`net-dot ${s.state}`} />
                <span className={`net-type net-${s.type}`}>
                  {s.type === 'host' ? '局域网直连' : s.type === 'srflx' ? '公网穿透' : s.type === 'relay' ? '中继' : s.type}
                </span>
                <span className="net-ip">{s.ip || ''}</span>
                <span className="net-speed">↓ {fmtSpeed(s.down)} ↑ {fmtSpeed(s.up)}</span>
              </div>
            ))
          )}
        </div>
      )}
      {showDbg && (
        <div className="dbg-panel">
          {[
            ['iOS/MMS 支持', supportsMseVideo() ? '✓ 是' : '✗ 否'],
            ['ManagedMediaSource', typeof window.ManagedMediaSource !== 'undefined' ? '✓ 存在' : '✗ 无'],
            ['MediaSource', typeof window.MediaSource !== 'undefined' ? '✓ 存在' : '✗ 无'],
            ['ServiceWorker 控制器', navigator.serviceWorker?.controller ? '✓ 激活' : '✗ 未激活'],
            ['UA', (navigator.userAgent.match(/OS (\d+[._]\d+)/)?.[1] || navigator.platform || '?')],
            [
              'video 错误',
              (() => {
                const e = window.__p2pDebug?.videoError;
                return e ? `code=${e.code} ${e.msg || ''}` : '无';
              })()
            ],
            ['video readyState', videoRef.current ? videoRef.current.readyState : '无'],
            ['发送模式', window.__p2pDebug?.lastMetaMode || '未开始'],
            ['音轨 codec', window.__p2pDebug?.lastMetaCodec || '无'],
            ['音频被静音', window.__p2pDebug?.lastMetaMuted ? '✓ 是(走 WebAudio)' : '✗ 否'],
            [
              'WebAudio 解码',
              (() => {
                const a = window.__p2pDebug?.audioPlayer?.stats;
                return a ? `已解 ${a.decoded} 帧 / 排程 ${a.scheduled} / 丢弃 ${a.dropped} / 重同步 ${a.resync} / 错误 ${a.errors}` : '未启用';
              })()
            ],
            [
              '成员 AC-3 支持',
              (() => {
                const c = window.__p2pDebug?.peerAudioCaps;
                return c ? `${c.ac3 ? '✓' : '✗'} ac-3 · ${c.eac3 ? '✓' : '✗'} ec-3` : '未协商';
              })()
            ],
            [
              'MMS AC-3 支持',
              (() => {
                try {
                  return window.ManagedMediaSource?.isTypeSupported?.('video/mp4; codecs="ac-3"') ? '✓ 支持' : '✗ 不支持';
                } catch {
                  return '✗ 不支持';
                }
              })()
            ],
            ['接收进度', receiving ? `${receiving.mode} ${Math.round((receiving.received / receiving.total) * 100)}%` : '无'],
            ['MSE appends', window.__p2pDebug?.mseAppends ?? 0],
            ['MSE sourceopen', window.__p2pDebug?.mseSourceOpened ?? 0],
            ...(() => {
              const m = window.__p2pDebug?.mse || {};
              return [
                ['append 调用', m.appendCalls ?? 0],
                ['updateend 数', m.updateends ?? 0],
                ['队列长度', m.queueLen ?? 0],
                ['队列峰值', m.queueMax ?? 0],
                ['appending', m.appending ? '✓ 卡住?' : '✗'],
                ['sb.updating', m.sbUpdating ? '✓ 卡住?' : '✗'],
                ['缓冲区间', m.buffered || '无'],
                ['当前时间', m.currentTime ?? 0],
                ['duration', m.duration ?? 0],
                ['暂停', m.paused === false ? '✗(播放中)' : '✓(暂停)'],
                ['sb 错误数', m.errors ?? 0],
                ['最后错误', m.lastError || '无'],
                ['bufferedchange', m.bufferedchanges ?? 0],
                ['endStream', m.endExecuted ? '✓ 已执行' : m.endCalled ? '等待队列清空' : '未调用']
              ];
            })(),
            ['MSE ended', window.__p2pDebug?.mseEnded ? '✓' : '✗'],
            ['MSE 重试', window.__p2pDebug?.mseQuotaRetries ?? 0],
            ['SW 消息', JSON.stringify(window.__p2pDebug?.sw || {})],
            ['media 同步消息', window.__p2pDebug?.mediaMsgs ?? 0]
          ].map(([k, v]) => (
            <div key={k}>
              <b>{k}:</b> {String(v)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
