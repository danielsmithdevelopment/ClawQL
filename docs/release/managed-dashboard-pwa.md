# Managed dashboard PWA

The managed console is installable as a standalone PWA.

## Scope

`apps/dashboard` serves managed console routes at the origin root. There is no `/app` prefix.

Live pages include `/`, `/agent-chat`, `/sessions`, `/review`, `/memory`, `/connections`, `/audit` (document navigations rewrite to `/console/audit`), `/team`, `/usage`, `/settings`, and `/profile`. Auth pages such as `/login` share the same origin.

The web manifest therefore sets `start_url` and `scope` to `/`. The service worker is served at `/sw.js`, whose default maximum scope is also `/`.

## Caching

The service worker is network-only. It does not open Cache Storage. Thread, approval, journal, and API traffic — including `/api/managed/agent-chat` — always goes to the network. Caching a stale approval screen is forbidden.
