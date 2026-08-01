export default function PeerGrid({ localStream, remoteStreams, peerNames }) {
  return (
    <div className="peers">
      <div className="peer-card">
        <video
          ref={(el) => {
            if (el && localStream) el.srcObject = localStream;
          }}
          autoPlay
          muted
          playsInline
        />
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
  );
}
