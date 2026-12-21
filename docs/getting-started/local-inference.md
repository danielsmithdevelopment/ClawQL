# Local inference onboarding

Run a model on your own machine, join a tailnet, and pick the same thread up from a phone. The hosted console stores one HTTPS `clawql-inference` URL. It does not poll a private tailnet name. A browser or phone already on the mesh runs the completion check and reports the result.

**Console:** `/local-inference` on the managed Cloud console. Devices live at `/devices`.

## What ships

| Step                 | What happens                                                                                                                                                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Detect               | Same-machine console measures the host. A hosted console accepts a browser-reported probe and never invents a GPU model.                                                                                                                                                                                                  |
| Install              | One command: `clawql inference local-setup`. Default model is Qwen4-35B-A3B (35B total / 3B active). Muse Glimmer 1.5 is a step-up when memory meets 24 GB VRAM or 32 GB Mac memory, served through llama.cpp or vLLM. Mistral 5 Nano stays on the H100-class server path and is not a default.                           |
| Mesh and certificate | Paste a one-time auth key. The console uses it and does not store it. Launch default is own-domain Let's Encrypt via Headscale DNS-01. Internal ACME and air-gapped internal CA remain available for enterprise paths.                                                                                                    |
| Register             | Store the node's HTTPS DNS name. Loopback HTTP stays allowed for a same-machine console. IP literals and non-loopback HTTP are refused.                                                                                                                                                                                   |
| Verify               | This browser calls the registered endpoint. A desktop result is provisional. Mixed content is named before any request. CORS is separated from DNS/TLS by a no-cors probe.                                                                                                                                                |
| Pair the phone       | After the desktop check passes, the console shows a QR. The signed token is single-use, bound to the organization, expires in two minutes, and rotates while displayed. Can't scan? Show link reveals a second token for the same pairing intent. Redeeming either path consumes the intent, so only one device can pair. |
| Phone verify         | The phone calls the same endpoint and reports. That result is the meaningful green state. The report is a device attestation, not a cloud measurement.                                                                                                                                                                    |
| PWA                  | Install the console. iOS uses Share, then Add to Home Screen. Android can use the install prompt. The endpoint is already registered. The PWA re-runs the check on open.                                                                                                                                                  |

## `clawql-inference` as the single endpoint

Phone and browser traffic goes to one URL. CORS is pinned to the ClawQL origin (`CLAWQL_INFERENCE_CORS_ORIGIN` or `CLAWQL_PUBLIC_APP_ORIGIN`). A wildcard origin is refused. TLS starts when both `CLAWQL_INFERENCE_TLS_CERT` and `CLAWQL_INFERENCE_TLS_KEY` are set.

Local OpenAI-compatible upstreams behind that gateway include Ollama, MLX, llama.cpp, vLLM, Hermes (`/v1` on port 8642), and OpenClaw (`/v1` on port 18789). Hermes and OpenClaw stay loopback agent runtimes. They are not Agent Chat coding-agent providers.

Glimmer ships as a catalog entry over llama.cpp or vLLM. muse-inference is not a catalog runtime until its API is confirmed OpenAI-compatible.

Keep the workstation awake. A machine that sleeps looks reachable on the tailnet and then times out.

## Certificate tiers

Headscale can publish DNS-01 challenges so a node can run `tailscale cert` for its MagicDNS name. `clawql.local` is HTTP-on-mesh only. Let's Encrypt cannot issue node certificates for that private-use name.

| Tier          | Certificate source                                                                                                   |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| Own domain    | Let's Encrypt via DNS-01. Headscale publishes the challenge. Launch default.                                         |
| Internal ACME | Self-hosted acme-dns or step-ca. No external CA. Enterprise path.                                                    |
| Air-gapped    | Internal CA. Distribute the root by MDM. A self-signed SAN certificate is a no-domain lab fallback. Enterprise path. |

WireGuard payload stays point-to-point. DERP is an encrypted NAT fallback. Hosted Tailscale sees coordination metadata, not prompt text.

## Devices

`/devices` lists the workstation and phone after a joined device reports. Node reachable, endpoint answering, and model loaded are separate. The hosted dashboard does not query Headscale and does not hold a Headscale API key. Launch stores the latest check for those two roles. It does not keep operating-system or last-seen fields for a workforce view.

A one-time onboarding result goes stale when the workstation sleeps. Opening Devices, or opening the installed PWA, re-runs the joined-device check.

## Honesty

- Local turns on a registered mesh URL complete in the joined browser. The hosted console journals the reply. It does not claim it probed the node.
- A local-model turn does not survive a console process restart. The work log records that.
- Decision durability is not process survival on `local_fallback`.
- Funnel step names are recorded on the hosted console only. Self-hosted installs emit nothing.
- Agent-native Edit and Bash on coding agents stay Outside gateway. Local turns through `clawql-inference` can be decided at the local gateway.
- Whether the Tailscale mobile app accepts a Headscale control server from a deep link is unconfirmed. If it does not, the Headscale URL is entered in the app settings.
- Pairing tokens and device reports are onboarding attestations. They are not billing, capability, or audit evidence that a node was healthy.

## Related

- [Inference setup](./inference.md)
- [Headscale tailnet](../deployment/headscale-tailnet.md)
- [Cloud Agent Chat](../dashboard/cloud-agent-chat.md)
