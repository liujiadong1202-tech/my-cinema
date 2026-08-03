import { useEffect, useState } from 'react';

export default function VideoPlayer({ videoRef, src, mseReady, mseError, isHost, receiving, onPlay, onPause, onSeek }) {
  const hasMedia = !!src || mseReady;
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !hasMedia) return;
    const update = () => {
      setProgress(v.currentTime || 0);
      if (v.duration && isFinite(v.duration)) setDuration(v.duration);
    };
    v.addEventListener('timeupdate', update);
    v.addEventListener('loadedmetadata', update);
    update();
    return () => {
      v.removeEventListener('timeupdate', update);
      v.removeEventListener('loadedmetadata', update);
    };
  }, [hasMedia]);

  const progressPct = duration > 0 ? Math.min(100, (progress / duration) * 100) : 0;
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
      {!isHost && hasMedia && (
        <div className="player-controls">
          <div className="progress-readonly">
            <div className="progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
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
          <button
            className="fullscreen-btn"
            onClick={() => videoRef.current?.requestFullscreen?.()}
          >
            ⛶
          </button>
        </div>
      )}
    </div>
  );
}
