export default function VideoPlayer({ videoRef, src, mseReady, mseError, isHost, receiving, onPlay, onPause, onSeek }) {
  const hasMedia = !!src || mseReady;
  return (
    <div className="player-wrap">
      <video
        ref={videoRef}
        className="player"
        src={src}
        controls
        autoPlay
        playsInline
        onPlay={isHost ? onPlay : undefined}
        onPause={isHost ? onPause : undefined}
        onSeeked={isHost ? onSeek : undefined}
        onDoubleClick={(e) => {
          if (isHost) return;
          e.preventDefault();
          const v = videoRef.current;
          if (!v) return;
          if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
          } else {
            v.requestFullscreen?.().catch(() => {});
          }
        }}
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
    </div>
  );
}
