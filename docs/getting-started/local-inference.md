# Local inference onboarding

Run a model on your own machine, join a tailnet, and pick the same thread up from a phone. The hosted console stores one HTTPS `clawql-inference` URL. It does not poll a private tailnet name. A browser or phone already on the mesh runs the completion check and reports the result.

**Console:** `/local-inference` on the managed Cloud console.

## What ships

| Step                 | What happens                                                                                                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Detect               | Same-machine console measures the host. A hosted console accepts a browser-reported probe and never invents a GPU model.                                                                                                              |
| Install              | One command: `clawql inference local-setup`. Default model is Qwen4-35B-A3B. Muse Glimmer 1.5 is a step-up when memory meets 24 GB VRAM or 32 GB Mac memory. Mistral 5 Nano stays on the H100-class server path and is not a default. |
| Mesh and certificate | Paste a one-time auth key. The console uses it and does not store it. Certificate tiers: own-domain Let's Encrypt via Headscale DNS-01, internal ACME, or air-gapped internal CA.                                                     |
| Register             | Store the node's HTTPS DNS name. Loopback HTTP stays allowed for a same-machine console. IP literals and non-loopback HTTP are refused.                                                                                               |
| Verify               | This browser calls the registered endpoint. The page advances only after a real completion.                                                                                                                                           |
| PWA                  | Install the console. The endpoint is already registered.                                                                                                                                                                              |

## `clawql-inference` as the single endpoint

Phone and browser traffic goes to one URL. CORS is pinned to the ClawQL origin (`CLAWQL_INFERENCE_CORS_ORIGIN` or `CLAWQL_PUBLIC_APP_ORIGIN`). A wildcard origin is refused. TLS starts when both `CLAWQL_INFERENCE_TLS_CERT` and `CLAWQL_INFERENCE_TLS_KEY` are set.

Local OpenAI-compatible upstreams behind that gateway include Ollama, MLX, llama.cpp, vLLM, muse-inference, Hermes (`/v1` on port 8642), and OpenClaw (`/v1` on port 18789). Hermes and OpenClaw stay loopback agent runtimes. They are not Agent Chat coding-agent providers.

Keep the workstation awake. A machine that sleeps looks reachable on the tailnet and then times out.

## Certificate tiers

Headscale can publish DNS-01 challenges so a node can run `tailscale cert` for its MagicDNS name. `clawql.local` is HTTP-on-mesh only. Let's Encrypt cannot issue node certificates for that private-use name.

| Tier          | Certificate source                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------------- |
| Own domain    | Let's Encrypt via DNS-01. Headscale publishes the challenge.                                        |
| Internal ACME | Self-hosted acme-dns or step-ca. No external CA.                                                    |
| Air-gapped    | Internal CA. Distribute the root by MDM. A self-signed SAN certificate is a no-domain lab fallback. |

WireGuard payload stays point-to-point. DERP is an encrypted NAT fallback. Hosted Tailscale sees coordination metadata, not prompt text.

## Honesty

- Local turns on a registered mesh URL complete in the joined browser. The hosted console journals the reply. It does not claim it probed the node.
- A local-model turn does not survive a console process restart. The work log records that.
- Decision durability is not process survival on `local_fallback`.
- Funnel step names are recorded on the hosted console only. Self-hosted installs emit nothing.
- Agent-native Edit and Bash on coding agents stay Outside gateway. Local turns through `clawql-inference` can be decided at the local gateway.

## Related

- [Inference setup](./inference.md)
- [Headscale tailnet](../deployment/headscale-tailnet.md)
- [Cloud Agent Chat](../dashboard/cloud-agent-chat.md)
