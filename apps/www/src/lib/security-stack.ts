/**
 * Defense-in-depth stack for clawql.com/security.
 * Source visual: public/security/clawql-security-stack.jpg
 */

export type SecurityStackLayer = {
  n: number
  title: string
  body: string
  tags: readonly string[]
}

export type SecurityStackPhase = {
  id: string
  label: string
  layers: readonly SecurityStackLayer[]
}

export const securityStackHeadline = 'Defense in depth — every layer assumes the one before it can fail.'

export const securityStackSummary =
  'ClawQL’s security stack runs from supply chain through tool-call gates, containment, redaction, detection, and tamper-evident audit. This page maps the full design: some layers are off by default, some depend on how you deploy, and hardware attestation is planned.'

export const securityStackPhases: readonly SecurityStackPhase[] = [
  {
    id: 'before',
    label: 'Before it runs',
    layers: [
      {
        n: 1,
        title: 'Supply chain',
        body: 'Code, containers and node images: verify, sign, admit.',
        tags: ['Trivy', 'Syft', 'Cosign', 'Kyverno', 'Packer', 'gdp-ts compile-time proofs'],
      },
      {
        n: 2,
        title: 'Model weights',
        body: 'Designed to check weights against a signed manifest at start. Not on by default.',
        tags: ['SHA-256 manifest', 'Cosign signature', 'Init-container check'],
      },
      {
        n: 3,
        title: 'Identity & scope',
        body: 'Short-lived or single-use credentials, scoped identity.',
        tags: [
          'HashiCorp Vault',
          'Single-use tokens',

          'AWS secrets engine',

          'IRSA',

          'identity provider-signed scope tokens',
          'Kubernetes RBAC',
          'Istio mTLS (SPIFFE)',
          'Istio AuthorizationPolicy',
        ],
      },
    ],
  },
  {
    id: 'tool-call',
    label: 'Every tool call',
    layers: [
      {
        n: 4,
        title: 'Tool-call gate',
        body: 'Blocks known attacks before the call runs, when Panguard enforcement is turned on.',
        tags: ['Panguard', 'Agent Threat Rules (ATR)'],
      },
      {
        n: 5,
        title: 'Information-flow policy',
        body: 'Session labels can stop untrusted content from driving sensitive actions.',
        tags: ['Session labels', 'Untrusted-content checks'],
      },
    ],
  },
  {
    id: 'runtime',
    label: 'While it runs',
    layers: [
      {
        n: 6,
        title: 'Containment',
        body: 'Isolated compute and declared network paths, depending on how you deploy.',
        tags: [
          'Kata Containers',
          'Agent Substrate microVMs',
          'gVisor',

          'Security groups',
          'NetworkPolicy via CNI',
          'Calico or Cilium',
          'Egress gateway',
        ],
      },
      {
        n: 7,
        title: 'Data redaction',
        body: 'Can remove personal data before logs or events leave, when redaction is turned on.',
        tags: ['Microsoft Presidio', 'Event payload redaction'],
      },
      {
        n: 8,
        title: 'Detect & respond',
        body: 'Can watch what code does while it runs, when you deploy Falco. Automatic quarantine is not shipped.',
        tags: ['Falco'],
      },
    ],
  },
  {
    id: 'always',
    label: 'Always',
    layers: [
      {
        n: 9,
        title: 'Tamper-evident audit',
        body: 'Any edit breaks the chain. Write-once where remote Object Lock is configured.',
        tags: ['WORM log', 'Hash chain', 'Merkle roots'],
      },
    ],
  },
] as const

export const securityStackAgentsNote = {
  title: 'Your agents',
  body: 'hold capabilities, never credentials',
} as const

export const securityStackHardware = {
  title: 'Hardware foundation (optional)',
  body: 'Planned. clawql-tee is software-simulated today, and no hardware adapter ships yet.',
  tags: ['clawql-tee (software-simulated)'] as const,
} as const
