import { useEffect, useRef, useState } from 'react';

export default function PeerGrid({ localStream, remoteStreams, peerNames, visible, onToggle }) {
  const localVideoRef = useRef(null);
  const [remoteMuted, setRemoteMuted] = useState({});

  useEffect(() => {
    const el = localVideoRef.current;
    if (el) {
      el.srcObject = localStream;
      el.muted = true;
      el.playsInline = true;
    }
  }, [localStream]);

  const count = (localStream ? 1 : 0) + remoteStreams.size;

  function toggleRemoteMute(id, el) {
    if (!el) return;
    const next = !el.muted;
    el.muted = next;
    setRemoteMuted((m) => ({ ...m, [id]: next }));
  }

  return (
    <div className={`cams-panel${visible ? '' : ' hidden'}`}>
      <div className="cams-header">
        <span>摄像头 {count}</span>
        <button className="cams-close" onClick={onToggle} title="隐藏视频画面">
          ×
        </button>
      </div>
      <div className="cams">
        <div className="peer-card">
          <video ref={localVideoRef} autoPlay muted playsInline />
          <span className="label">我</span>
        </div>
        {[...remoteStreams.entries()].map(([id, stream]) => (
          <div className="peer-card" key={id}>
            <video
              ref={(el) => {
                if (el && el.srcObject !== stream) {
                  el.srcObject = stream;
                  el.muted = true;
                  el.playsInline = true;
                  el.autoplay = true;
                }
              }}
              autoPlay
              muted
              playsInline
            />
            <button
              className={`peer-sound${remoteMuted[id] === false ? ' on' : ''}`}
              onClick={(e) => toggleRemoteMute(id, e.currentTarget.parentElement?.querySelector('video'))}
              title="声音开关（iOS 需点按才能出声）"
            >
              {remoteMuted[id] === false ? '🔊' : '🔇'}
            </button>
            <span className="label">{peerNames.get(id) || '成员'}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
