/** Hosted plan prices are not announced. Do not publish competitor price comparisons as current ClawQL prices. */

export const competitiveHeadline = 'Hosted pricing is not announced yet.'

export const competitiveSummary =
  'Self-hosting the open source code is free. Hosted pricing is not announced yet. Request access at /signup.'

export const executorBenchmark = {
  name: 'executor.sh',
  href: 'https://executor.sh/',
  positioning:
    'executor.sh is a separate product. Hosted Ontologiql prices are not announced yet, so this page does not compare plan prices.',
  pricing: [{ tier: 'Ontologiql hosted', price: 'Not announced', includes: 'Request access' }],
  clawqlResponse: {
    tiers: 'Hosted pricing is not announced yet',
    advantage: 'Self-hosting the open source code is free.',
    closing: 'Request access if you want hosted Ontologiql.',
  },
} as const

export type ExecutorComparisonRow = {
  dimension: string
  executor: string
  clawql: string
}

export const executorComparisonRows: ExecutorComparisonRow[] = [
  {
    dimension: 'Hosted price',
    executor: 'See executor.sh for their current prices',
    clawql: 'Not announced yet',
  },
]
