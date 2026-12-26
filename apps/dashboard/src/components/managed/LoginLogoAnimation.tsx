"use client";

import { useEffect, useRef, useState } from "react";

const FALLBACK_MS = 6000;

/**
 * Full-screen handoff after a successful Cloud sign-in, before the console opens.
 */
export function LoginLogoAnimation({ onDone }: { onDone: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const doneRef = useRef(false);
  const onDoneRef = useRef(onDone);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    onDoneRef.current = onDone;
  }, [onDone]);

  useEffect(() => {
    const finish = () => {
      if (doneRef.current) return;
      doneRef.current = true;
      onDoneRef.current();
    };

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }

    const video = videoRef.current;
    if (!video) {
      finish();
      return;
    }

    const timer = window.setTimeout(finish, FALLBACK_MS);
    video.addEventListener("ended", finish);
    video.addEventListener("error", finish);
    video.muted = false;
    void video.play().catch(() => {
      video.muted = true;
      void video.play().catch(finish);
    });

    return () => {
      window.clearTimeout(timer);
      video.removeEventListener("ended", finish);
      video.removeEventListener("error", finish);
    };
  }, []);

  return (
    <div
      className="fixed inset-0 z-50 bg-[#03091f]"
      data-testid="login-transition"
      role="status"
      aria-label="Opening Ontologiql Cloud"
    >
      <video
        ref={videoRef}
        className={playing ? "h-full w-full object-cover" : "h-full w-full object-cover opacity-0"}
        playsInline
        preload="auto"
        poster="/brand/clawql-login-start.jpg"
        onPlaying={() => setPlaying(true)}
      >
        <source src="/brand/clawql-login.webm" type="video/webm" />
        <source src="/brand/clawql-login.mp4" type="video/mp4" />
      </video>
    </div>
  );
}
