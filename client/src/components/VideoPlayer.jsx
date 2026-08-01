export default function VideoPlayer({ videoRef, src, isHost, onPlay, onPause, onSeek }) {
  return (
    <div className="player-wrap">
      <video
        ref={videoRef}
        className="player"
        src={src}
        controls={isHost}
        autoPlay
        playsInline
        onPlay={isHost ? onPlay : undefined}
        onPause={isHost ? onPause : undefined}
        onSeeked={isHost ? onSeek : undefined}
      />
      {!src && <div className="placeholder">等待主持人分享视频…</div>}
      {!isHost && src && (
        <input
          className="volume"
          type="range"
          min="0"
          max="1"
          step="0.05"
          defaultValue="1"
          onChange={(e) => {
            if (videoRef.current) videoRef.current.volume = Number(e.target.value);
          }}
        />
      )}
    </div>
  );
}
