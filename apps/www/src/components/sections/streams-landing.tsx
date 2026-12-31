import { ButtonLink, PlainButtonLink } from '@/components/elements/button'
import { Link } from '@/components/elements/link'
import { Section } from '@/components/elements/section'
import { ArrowNarrowRightIcon } from '@/components/icons/arrow-narrow-right-icon'
import { CallToActionSimpleCentered } from '@/components/sections/call-to-action-simple-centered'
import { protocolFabricSurfaces } from '@/lib/marketing'
import { site } from '@/lib/site'

import './streams-landing.css'

const STREAMS_SPEC = `${site.urls.docs}/streams/clawql-streams`
const DO_SPEC = `${site.urls.docs}/streams/clawql-durable-objects`
const CELLD_SPEC = `${site.urls.docs}/streams/clawql-celld`
const ADAPTER_DOCS = protocolFabricSurfaces.adapterHref
const FABRIC_DOCS = protocolFabricSurfaces.docsHref

const modes = [
  {
    name: 'Reactive',
    detail: 'Every event writes to hash-chained WORM immediately — tamper-evident recording whether an agent wakes or not.',
  },
  {
    name: 'Ambient',
    detail: 'Events buffer in NATS and surface on the next MCP tool call — awareness without spawning a subprocess.',
  },
  {
    name: 'Autonomous',
    detail: 'A significance filter escalates only what matters into a full agent session with Ontologiql tools and budget.',
  },
] as const

const compareRows = [
  {
    axis: 'Sovereignty',
    stripe: 'Internal only',
    anthropic: 'Anthropic-hosted',
    openai: 'Managed runtime',
    clawql: 'Self-host or Cloudflare',
  },
  {
    axis: 'Triggers',
    stripe: 'Slack reactions',
    anthropic: 'Cron / API',
    openai: 'Pipeline / API',
    clawql: 'WebSocket · NATS · webhook · cron',
  },
  {
    axis: 'Tools',
    stripe: 'Custom Toolshed',
    anthropic: 'Built-in + custom',
    openai: 'Built-in + custom',
    clawql: 'Any MCP surface via Protocol Fabric',
  },
  {
    axis: 'Audit',
    stripe: 'Internal',
    anthropic: 'Provider logs',
    openai: 'Provider logs',
    clawql: 'Operator-owned WORM Merkle trail',
  },
  {
    axis: 'Scale',
    stripe: 'Custom',
    anthropic: 'Session hours',
    openai: 'Managed',
    clawql: 'celld · Cloudflare DO · K8s HPA',
  },
] as const

function StreamField() {
  return (
    <div className="streams-hero__visual" aria-hidden="true">
      <svg viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice" role="presentation" focusable="false">
        <path
          className="streams-path streams-path--c"
          d="M-40 180 C 220 120, 380 260, 620 210 S 980 80, 1220 160 S 1480 280, 1520 240"
        />
        <path
          className="streams-path streams-path--a"
          d="M-60 320 C 180 280, 340 400, 560 360 S 900 240, 1120 320 S 1400 460, 1520 400"
        />
        <path
          className="streams-path streams-path--b"
          d="M-40 520 C 200 470, 360 610, 600 560 S 940 430, 1160 510 S 1420 650, 1520 590"
        />
        <path
          className="streams-path streams-path--a"
          d="M-80 680 C 160 620, 320 760, 540 710 S 880 580, 1100 660 S 1380 780, 1520 720"
        />
        <circle className="streams-node" cx="560" cy="360" r="5" />
        <circle className="streams-node streams-node--late" cx="1160" cy="510" r="6" />
        <circle className="streams-node" cx="900" cy="240" r="4" />
      </svg>
    </div>
  )
}

export function StreamsLanding() {
  return (
    <div className="streams-page">
      <section id="hero" className="streams-hero" aria-labelledby="streams-brand">
        <StreamField />
        <div className="streams-hero__content mx-auto w-full max-w-7xl px-6 sm:px-8">
          <div className="max-w-3xl">
            <h1 id="streams-brand" className="streams-brand">
              <span>Ontologiql</span>
              Streams
            </h1>
            <p className="streams-hero__headline">
              Event-driven autonomous agents you own — not a metered lab runtime.
            </p>
            <p className="streams-hero__lede">
              World events enter. WORM records everything. Significance filters decide when agents wake — with full MCP
              tools, virtual-key budgets, and Durable Object scale.
            </p>
            <div className="mt-10 flex flex-col gap-4 sm:flex-row sm:items-center">
              <ButtonLink href={STREAMS_SPEC} size="lg" color="light">
                Read the Streams spec
              </ButtonLink>
              <PlainButtonLink href={site.urls.signup} size="lg" color="light">
                Request access <ArrowNarrowRightIcon />
              </PlainButtonLink>
            </div>
          </div>
        </div>
      </section>

      <Section
        id="modes"
        className="streams-section-band"
        eyebrow="Three delivery modes"
        headline="One event loop. Three ways to respond."
        subheadline={
          <p>
            The same subscription can audit continuously, keep agents ambiently aware, and escalate only when the world
            crosses a threshold — without a human opening a chat.
          </p>
        }
      >
        <div className="grid gap-10 md:grid-cols-3 md:gap-8">
          {modes.map((mode) => (
            <div key={mode.name} className="streams-mode">
              <h3 className="streams-mode__label">{mode.name}</h3>
              <p className="streams-mode__detail">{mode.detail}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section
        id="fabric"
        className="streams-surface"
        eyebrow="Protocol Fabric"
        headline="Anything in. Anything out. Events on the bus."
        subheadline={
          <p>
            Protocol Fabric is the event-driven integration layer Streams builds on. Ontologiql Core turns any API — or a
            page&apos;s own WebMCP tools — into MCP. <Link href={ADAPTER_DOCS}>mcp-api-adapter</Link> turns MCP back
            into OpenAPI, GraphQL, gRPC, CLI, WebSocket, or <code className="font-mono text-[0.9em]">/mcp-ui</code> (
            {protocolFabricSurfaces.shippedCount} surfaces shipped). NATS JetStream wraps the fabric so the bus can act
            without a human at the console — Event Stream in, WORM and RTP out.
          </p>
        }
      >
        <div className="mb-10 grid gap-8 md:grid-cols-2">
          <div>
            <h3 className="streams-mode__label">In — Core → MCP</h3>
            <p className="streams-mode__detail mt-3">{protocolFabricSurfaces.inbound}</p>
          </div>
          <div>
            <h3 className="streams-mode__label">Out — adapter → surfaces</h3>
            <p className="streams-mode__detail mt-3">{protocolFabricSurfaces.outbound}</p>
          </div>
        </div>
        <p className="streams-mode__detail mb-10 max-w-2xl">{protocolFabricSurfaces.plannedNote}</p>
        <figure className="streams-diagram">
          <picture>
            <source type="image/webp" srcSet="/streams/clawql-streams-architecture.webp" />
            <img
              src="/streams/clawql-streams-architecture.png"
              alt="Ontologiql Streams architecture — Event Stream into Ontologiql Core + mcp-api-adapter + NATS JetStream; API sources including WebMCP on the left, transport layers including HTMX / MCP-UI on the right, WORM audit and RTP finetune exports below"
              width={1400}
              height={933}
              loading="lazy"
              decoding="async"
            />
          </picture>
          <figcaption>Ontologiql Streams — Protocol Fabric plus the event loop</figcaption>
        </figure>
        <p className="streams-mode__detail mt-10 max-w-2xl">
          ESB lesson, agent era: N×M protocol integrations collapse to N+M. Streams is how the fabric reacts to
          webhooks, NATS topics, cron, and live sockets — not only interactive MCP clients.{' '}
          <Link href={FABRIC_DOCS}>Protocol Fabric docs</Link>.
        </p>
      </Section>

      <Section
        id="scale"
        className="streams-section-band"
        eyebrow="Builds on celld · Cloudflare · Kubernetes"
        headline="Infinite session scale without losing the audit trail"
        subheadline={
          <p>
            Streams is built on <Link href={CELLD_SPEC}>celld</Link> — Deno&apos;s self-hosted Durable Objects runtime
            with LTX replication to your own bucket — or Cloudflare&apos;s hosted DOs. Regulated tenants keep{' '}
            <Link href={DO_SPEC}>Kubernetes HPA</Link> until celld is production-stable. Slim Core search/execute runs
            in-isolate via CoreToolsDO by default; Bun host MCP remains the escape for full catalog and vault.
          </p>
        }
      >
        <ul className="grid max-w-4xl gap-8 sm:grid-cols-3">
          <li>
            <h3 className="streams-scale-title">Virtual-key budgets</h3>
            <p className="streams-mode__detail">
              Lab sessions bind a virtual key at create and send it on every model turn; production spend ceilings land
              through <code className="font-mono text-[0.9em]">clawql-inference</code> model escalation.
            </p>
          </li>
          <li>
            <h3 className="streams-scale-title">WORM on every action</h3>
            <p className="streams-mode__detail">
              Reactive ingest never waits on the model. Forensic reconstruction is a hash chain you own, not a vendor
              console export.
            </p>
          </li>
          <li>
            <h3 className="streams-scale-title">Training emission</h3>
            <p className="streams-mode__detail">
              Optional RTP + OpenBenchTrace export with consent scopes — the Intelligence Flywheel without surrendering
              sovereignty.
            </p>
          </li>
        </ul>
      </Section>

      <Section
        id="compare"
        className="streams-surface"
        eyebrow="Positioning"
        headline="The pattern labs built for themselves — as a platform"
        subheadline={
          <p>
            Stripe Minions, Anthropic Managed Agents, and OpenAI Agents SDK all implement event → context → reason →
            tools → audit. Ontologiql Streams is that pattern with operator-owned infrastructure.
          </p>
        }
      >
        <div className="-mx-6 overflow-x-auto px-6 sm:mx-0 sm:px-0">
          <table className="streams-compare min-w-[44rem]">
            <caption>Ontologiql Streams compared to managed agent runtimes</caption>
            <thead>
              <tr>
                <th scope="col">Capability</th>
                <th scope="col">Stripe Minions</th>
                <th scope="col">Managed Agents</th>
                <th scope="col">Agents SDK</th>
                <th scope="col">Ontologiql Streams</th>
              </tr>
            </thead>
            <tbody>
              {compareRows.map((row) => (
                <tr key={row.axis}>
                  <th scope="row">{row.axis}</th>
                  <td>{row.stripe}</td>
                  <td>{row.anthropic}</td>
                  <td>{row.openai}</td>
                  <td>{row.clawql}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section
        id="specs"
        className="streams-section-band"
        eyebrow="Specifications"
        headline="Specs and Lab 5b evidence on docs.ontologiql.com"
        subheadline={
          <p>
            Lab 5b (celld + CoreToolsDO path) ships today as an opt-in coordination layer over packages you already
            deploy — inference, payments, NATS, and WORM memory. Agent-facing <code>stream_*</code> MCP tools remain
            planned.
          </p>
        }
      >
        <ul className="streams-spec-list">
          <li>
            <Link href={STREAMS_SPEC}>Ontologiql Streams specification</Link> — event loop, delivery modes, significance
            filters, training emission
          </li>
          <li>
            <Link href={DO_SPEC}>Ontologiql Durable Objects</Link> — SubscriptionDO, AgentSessionDO, sidecars, K8s parity
          </li>
          <li>
            <Link href={CELLD_SPEC}>Ontologiql celld integration</Link> — self-hosted DO runtime, LTX WORM trail, fleet
            deploy
          </li>
          <li>
            <Link href={ADAPTER_DOCS}>mcp-api-adapter</Link> — five (plus WebSocket) surfaces that complete the Protocol
            Fabric
          </li>
        </ul>
      </Section>

      <CallToActionSimpleCentered
        id="cta"
        className="streams-surface"
        headline="Put an event loop under your agents"
        subheadline={
          <p>
            Request early access on the Agentic Gateway today. Lab 5b already runs on the same MCP endpoint, vault, and
            WORM trail — Streams coordination is not a second product.
          </p>
        }
        cta={
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-center">
            <ButtonLink href={site.urls.signup} size="lg">
              Request access
            </ButtonLink>
            <PlainButtonLink href={STREAMS_SPEC} size="lg">
              Read the Streams spec <ArrowNarrowRightIcon />
            </PlainButtonLink>
          </div>
        }
      />
    </div>
  )
}
