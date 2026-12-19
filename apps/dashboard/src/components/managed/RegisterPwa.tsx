"use client";

import { useEffect } from "react";

import { MANAGED_PWA_SCOPE, MANAGED_PWA_SW_HREF } from "@/lib/managed/pwa";

/** Registers the managed console service worker. The worker never caches live data. */
export function RegisterPwa() {
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    void navigator.serviceWorker.register(MANAGED_PWA_SW_HREF, { scope: MANAGED_PWA_SCOPE });
  }, []);
  return null;
}
