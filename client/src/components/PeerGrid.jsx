import { useEffect, useRef } from 'react';

export default function PeerGrid({ localStream, remoteStreams, peerNames, visible, onToggle }) {
  const localVideoRef = useRef(null);

  useEffect(() => {
    if (localVideoRef.current) localVideoRef.current.srcObject = localStream;
  }, [localStream]);

  const count = (localStream ? 1 : 0) + remoteStreams.size;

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
                if (el) el.srcObject = stream;
              }}
              autoPlay
              playsInline
            />
            <span className="label">{peerNames.get(id) || '成员'}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
