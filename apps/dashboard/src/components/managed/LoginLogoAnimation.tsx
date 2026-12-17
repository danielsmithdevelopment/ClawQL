"use client";

import { useEffect, useRef, useState } from "react";

const POSTER = "/brand/clawql-login-poster.jpg";

export function LoginLogoAnimation() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduceMotion(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || reduceMotion) return;
    video.muted = true;
    void video.play().catch(() => undefined);
  }, [reduceMotion]);

  async function playWithSound() {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = 0;
    video.muted = false;
    try {
      await video.play();
    } catch {
      video.muted = true;
    }
  }

  return (
    <div className="mb-4">
      <div className="overflow-hidden rounded-lg bg-[#071433]">
        {reduceMotion ? (
          <img
            src={POSTER}
            alt="ClawQL"
            width={1280}
            height={720}
            className="block h-auto w-full"
          />
        ) : (
          <video
            ref={videoRef}
            className="block h-auto w-full"
            poster={POSTER}
            playsInline
            muted
            preload="auto"
            aria-label="ClawQL"
            data-testid="login-logo-animation"
          >
            <source src="/brand/clawql-login.webm" type="video/webm" />
            <source src="/brand/clawql-login.mp4" type="video/mp4" />
          </video>
        )}
      </div>
      <div className="mt-2 flex items-center justify-between gap-3">
        <span className="text-sm text-slate-500">Cloud</span>
        {reduceMotion ? null : (
          <button
            type="button"
            className="text-xs text-slate-500 hover:text-slate-800 hover:underline"
            onClick={() => void playWithSound()}
          >
            Play with sound
          </button>
        )}
      </div>
    </div>
  );
}
