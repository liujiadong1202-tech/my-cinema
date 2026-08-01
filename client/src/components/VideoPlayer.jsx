export default function VideoPlayer({ videoRef, src, mseReady, mseError, isHost, receiving, onPlay, onPause, onSeek }) {
  const hasMedia = !!src || mseReady;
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
      {!hasMedia && (
        <div className="placeholder">
          {mseError
            ? mseError
            : receiving
              ? `正在接收「${receiving.name}」 ${Math.round(
                  (receiving.received / receiving.total) * 100
                )}%`
              : '等待主持人分享视频…'}
        </div>
      )}
      {!isHost && hasMedia && (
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
