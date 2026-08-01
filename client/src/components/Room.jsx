import { useCallback, useEffect, useRef, useState } from 'react';
import { getSocket } from '../lib/socket.js';
import { MeshManager } from '../lib/rtc.js';
import PeerGrid from './PeerGrid.jsx';
import VideoPlayer from './VideoPlayer.jsx';
import FileShare from './FileShare.jsx';

const SYNC_THRESHOLD = 0.6;

export default function Room({ session, onLeave }) {
  const socket = getSocket();
  const [roomCode] = useState(session.roomId);
  const [isHost, setIsHost] = useState(session.isHost);
  const [peers, setPeers] = useState(() => new Map(session.room.peers.map((p) => [p.id, p.name])));
  const [remoteStreams, setRemoteStreams] = useState(() => new Map());
  const [localStream, setLocalStream] = useState(null);
  const [camOn, setCamOn] = useState(false);
  const [micOn, setMicOn] = useState(true);
  const [videoSrc, setVideoSrc] = useState(null);
  const [needsTap, setNeedsTap] = useState(false);
  const [toast, setToast] = useState('');
  const [progress, setProgress] = useState(() => new Map());

  const videoRef = useRef(null);
  const meshRef = useRef(null);
  const fileBuffersRef = useRef(new Map());
  const isHostRef = useRef(session.isHost);

  useEffect(() => {
    isHostRef.current = isHost;
  }, [isHost]);

  useEffect(() => {
    let cancelled = false;
    let stream = null;
    async function initMedia() {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: { width: 320, height: 240 }
        });
      } catch {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch {
          // camera and microphone denied, watch-only mode
        }
      }
      if (cancelled) {
        stream?.getTracks().forEach((t) => t.stop());
        return;
      }
      if (stream) {
        setLocalStream(stream);
        setCamOn(stream.getVideoTracks().length > 0);
      }
    }
    initMedia();
    return () => {
      cancelled = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  useEffect(() => {
    const mesh = new MeshManager({
      signal: (to, data) => socket.emit('signal', { to, data }),
      onRemoteStream: (id, stream) =>
        setRemoteStreams((prev) => new Map(prev).set(id, stream)),
      onFileMeta: (id, meta) => {
        const buf = fileBuffersRef.current.get(meta.fileId) || { chunks: new Map(), meta: null };
        buf.meta = meta;
        fileBuffersRef.current.set(meta.fileId, buf);
      },
      onFileChunk: (id, fileId, index, chunk) => {
        const buf = fileBuffersRef.current.get(fileId);
        if (!buf) return;
        buf.chunks.set(index, chunk);
      },
      onFileDone: (id, fileId) => {
        const buf = fileBuffersRef.current.get(fileId);
        if (!buf) return;
        const parts = [...buf.chunks.values()];
        const blob = new Blob(parts, { type: buf.meta?.mime || 'video/mp4' });
        const url = URL.createObjectURL(blob);
        setVideoSrc(url);
        setToast(`已接收「${buf.meta?.name || fileId}」`);
        fileBuffersRef.current.delete(fileId);
      },
      onProgress: (fileId, ratio) =>
        setProgress((prev) => new Map(prev).set(fileId, ratio))
    });
    meshRef.current = mesh;

    socket.on('syncRequest', () => {
      const video = videoRef.current;
      if (video && isHostRef.current) {
        sendMedia({ type: 'state', playing: !video.paused, time: video.currentTime });
      }
    });

    return () => {
      socket.off('syncRequest');
      mesh.closeAll();
      meshRef.current = null;
    };
  }, [socket]);

  const sendMedia = useCallback((msg) => socket.emit('media', msg), [socket]);

  useEffect(() => {
    function onSignal({ from, data }) {
      meshRef.current?.handleSignal(from, data);
    }
    function onPeerJoined({ id, name }) {
      setPeers((prev) => new Map(prev).set(id, name));
      meshRef.current?.connect(id, true);
      socket.emit('syncRequest');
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
    }
    function onHostChanged({ hostId }) {
      setIsHost(hostId === socket.id);
      setToast(hostId === socket.id ? '你已成为主持人' : '主持人已更换');
    }
    socket.on('signal', onSignal);
    socket.on('peerJoined', onPeerJoined);
    socket.on('peerLeft', onPeerLeft);
    socket.on('hostChanged', onHostChanged);
    return () => {
      socket.off('signal', onSignal);
      socket.off('peerJoined', onPeerJoined);
      socket.off('peerLeft', onPeerLeft);
      socket.off('hostChanged', onHostChanged);
    };
  }, [socket]);

  useEffect(() => {
    function onMedia(msg) {
      const video = videoRef.current;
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
    if (!isHost) return;
    const timer = setInterval(() => {
      const video = videoRef.current;
      if (video && !video.paused) {
        sendMedia({ type: 'position', playing: true, time: video.currentTime });
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [isHost, sendMedia]);

  function toggleCam() {
    const tracks = localStream?.getVideoTracks();
    if (!tracks?.length) return;
    const next = !tracks[0].enabled;
    tracks.forEach((t) => (t.enabled = next));
    setCamOn(next);
  }

  function toggleMic() {
    const tracks = localStream?.getAudioTracks();
    if (!tracks?.length) return;
    const next = !tracks[0].enabled;
    tracks.forEach((t) => (t.enabled = next));
    setMicOn(next);
  }

  function leave() {
    meshRef.current?.closeAll();
    socket.emit('leaveRoom');
    onLeave();
  }

  return (
    <div className="room">
      <header className="topbar">
        <span>
          房间 <b>{roomCode}</b> · {isHost ? '👑 主持人' : '成员'}
        </span>
        <span className="actions">
          <button onClick={toggleCam}>{camOn ? '关摄像头' : '开摄像头'}</button>
          <button onClick={toggleMic}>{micOn ? '静音' : '开麦'}</button>
          <button className="danger" onClick={leave}>
            退出
          </button>
        </span>
      </header>
      <PeerGrid
        localStream={localStream}
        remoteStreams={remoteStreams}
        peerNames={peers}
      />
      <div className="stage">
        <VideoPlayer
          videoRef={videoRef}
          src={videoSrc}
          isHost={isHost}
          onPlay={() => sendMedia({ type: 'play', time: videoRef.current.currentTime })}
          onPause={() => sendMedia({ type: 'pause', time: videoRef.current.currentTime })}
          onSeek={() => sendMedia({ type: 'seek', time: videoRef.current.currentTime })}
        />
        {isHost && (
          <FileShare
            meshRef={meshRef}
            progress={progress}
            onPick={(file) => setVideoSrc(URL.createObjectURL(file))}
          />
        )}
        {needsTap && (
          <div
            className="tap-overlay"
            onClick={() => {
              setNeedsTap(false);
              videoRef.current?.play()?.catch(() => setNeedsTap(true));
            }}
          >
            点按开始同步播放
          </div>
        )}
      </div>
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
