# T39 — Managed Dashboard Page Sizes & First-Load Analysis

Measured from a clean production build (`npm run build` in `apps/dashboard`, Next.js `16.4.5` webpack production output) served via `next start` (`NODE_ENV=production`) with cold browser cache (`serviceWorkers: "block"`), recording every `/_next/static/*` JavaScript and CSS asset fetched on initial navigation to each route.

## Summary

- **Budget:** Every managed screen must load in **under 3.0 seconds** on a normal phone connection.
- **Result:** All 18 managed routes ship **184.9 KB – 275.7 KB gzipped** total first-load JS + CSS:
  - **Normal 4G phone (~4 Mbps / 500 KB/s + 150 ms RTT):** **0.52 s – 0.70 s**
  - **Slow 4G / Fast 3G (~1.6 Mbps / 200 KB/s + 350 ms RTT):** **1.27 s – 1.73 s**
- **Heaviest route:** `/agent-chat` at **275.7 KB gz** (252.2 KB JS + 23.6 KB CSS) — well below the 3-second mobile threshold.

## Per-Route First-Load Measurements

| Route               | JS Files | JS Raw (KB) | JS Gzip (KB) | CSS Gzip (KB) | Total Gzip (KB) | Est. Normal 4G | Est. Slow 4G |
| ------------------- | -------: | ----------: | -----------: | ------------: | --------------: | -------------: | -----------: |
| `/`                 |       13 |       699.4 |        209.8 |          23.6 |           233.4 |         0.62 s |       1.52 s |
| `/agent-chat`       |       13 |       826.5 |        252.2 |          23.6 |           275.7 |         0.70 s |       1.73 s |
| `/agent-chat/setup` |       10 |       532.8 |        163.5 |          23.6 |           187.1 |         0.52 s |       1.29 s |
| `/sessions`         |       10 |       526.2 |        162.0 |          23.6 |           185.5 |         0.52 s |       1.28 s |
| `/review`           |       11 |       539.1 |        165.3 |          23.6 |           188.8 |         0.53 s |       1.29 s |
| `/documents`        |       10 |       537.5 |        164.9 |          23.6 |           188.5 |         0.53 s |       1.29 s |
| `/memory`           |       11 |       554.7 |        169.7 |          23.6 |           193.3 |         0.54 s |       1.32 s |
| `/connections`      |       10 |       548.2 |        167.7 |          23.6 |           191.3 |         0.53 s |       1.31 s |
| `/audit`            |       11 |       539.3 |        165.4 |          23.6 |           188.9 |         0.53 s |       1.29 s |
| `/team`             |       10 |       535.4 |        164.4 |          23.6 |           187.9 |         0.53 s |       1.29 s |
| `/usage`            |       10 |       540.6 |        165.7 |          23.6 |           189.2 |         0.53 s |       1.30 s |
| `/devices`          |       10 |       528.0 |        162.4 |          23.6 |           186.0 |         0.52 s |       1.28 s |
| `/local-inference`  |       10 |       539.5 |        165.4 |          23.6 |           188.9 |         0.53 s |       1.29 s |
| `/settings`         |       11 |       547.0 |        167.3 |          23.6 |           190.8 |         0.53 s |       1.30 s |
| `/profile`          |       10 |       535.1 |        164.3 |          23.6 |           187.8 |         0.53 s |       1.29 s |
| `/secrets`          |       10 |       526.6 |        162.0 |          23.6 |           185.6 |         0.52 s |       1.28 s |
| `/login`            |       10 |       525.9 |        161.8 |          23.6 |           185.4 |         0.52 s |       1.28 s |
| `/auth/reset`       |       10 |       524.1 |        161.3 |          23.6 |           184.9 |         0.52 s |       1.27 s |

## Bundle Hygiene & Deferred Chunks

1. **Terminal (`@xterm/xterm`, 80.0 KB gz):** Dynamically imported inside `AgentChatTerminal.tsx` only when a user opens and approves the Terminal pane — excluded from `/agent-chat` initial load.
2. **PDF viewer (`pdfjs-dist`):** Loaded on demand via same-origin `/pdf.min.mjs` + `/pdf.worker.min.mjs` only when opening a PDF note on `/memory` — excluded from initial JS chunks.
3. **Markdown, code blocks, and tables (`MarkdownMessage.tsx`):** Implemented with a lightweight deterministic block/inline parser (~3 KB gz) rather than adding heavy client-side remark/rehype/syntax-highlighter runtime bundles.
4. **Shared framework chunks:** React 19, Next.js App Router runtime, and shared UI primitives (~160 KB gz) are cached across route transitions after the first visit, so subsequent screen navigations transfer only 4–36 KB gz per route chunk.
