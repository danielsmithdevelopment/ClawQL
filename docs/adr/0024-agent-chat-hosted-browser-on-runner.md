# ADR 0024: The hosted Agent Chat browser runs on the runner

- Status: Accepted
- Date: 2026-12-19
- Related: [ADR 0020](./0020-cloud-agent-chat-harvest.md), [ADR 0023](./0023-agent-chat-repository-registry.md), [runner protocol](../dashboard/cloud-agent-chat-runner-protocol.md)

## Context

Orca and T3 Code embed Chromium because they are desktop apps. ClawQL Cloud is a hosted web console. A browser cannot be embedded inside the person's browser tab. An iframe of a typed URL is not a browser: `X-Frame-Options` and cross-origin rules break real apps, and nothing discovers a server the thread started.

## Decision

The hosted console browser is a runner capability.

- Headless Chromium runs on the console runner, which already owns processes and can outlive the Next.js server.
- The console shows the page by streaming the runner browser and forwarding input back.
- Dev-server URLs are discovered from processes the thread or its terminal started. A person does not have to type the address.
- A managed dev server starts only from the org-stored start command on the repository record (ADR 0023). The checkout does not supply that command. Starting is an explicit journaled action, and the console runner owns the process. A typed URL does not start a server.
- Navigation is confined to those discovered loopback ports. A URL is a discovered port plus a path. The runner refuses any other host, including cloud metadata addresses, non-loopback hosts, and `file:` URLs. Chromium is launched with a fresh profile, no proxy, no host credential environment, and a resolver that only resolves `127.0.0.1`. Page requests to any other host are aborted, including IP literals such as cloud metadata addresses. A window, frame, or worker the page starts is paused until that same interception is attached, so a second target cannot fetch a host the first page cannot fetch. A free-form address bar needs its own ADR, because the browser's network position is the runner's.
- Element capture — HTML, computed CSS, and a cropped image — happens on the runner so the next turn can journal and label what was sent.
- When a thread settles, the runner stops dev servers that thread started.

Electron `BrowserView` may later offer the same browser on desktop. A desktop-only browser must be labeled desktop. It is not a Cloud console capability.

An iframe of a typed URL is refused as the parity browser.

## Consequences

Preview code is written against the runner browser. The console stays a view. A deployment without a reachable runner does not claim a live browser.
