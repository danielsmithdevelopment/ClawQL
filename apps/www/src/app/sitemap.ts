import type { MetadataRoute } from 'next'

import { getSiteOriginString } from '@/lib/site-url'

export const dynamic = 'force-static'

const ROUTES: Array<{
  path: '/' | `/${string}`
  changeFrequency: MetadataRoute.Sitemap[number]['changeFrequency']
  priority: number
}> = [
  { path: '/', changeFrequency: 'weekly', priority: 1 },
  { path: '/pricing', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/benchmarks', changeFrequency: 'weekly', priority: 0.92 },
  { path: '/durability', changeFrequency: 'weekly', priority: 0.9 },
  { path: '/governance', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/ontology', changeFrequency: 'monthly', priority: 0.85 },
  { path: '/data-handling', changeFrequency: 'monthly', priority: 0.88 },
  { path: '/cloud', changeFrequency: 'monthly', priority: 0.88 },
  { path: '/integrations', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/inference', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/enterprise', changeFrequency: 'monthly', priority: 0.85 },
  { path: '/signup', changeFrequency: 'monthly', priority: 0.85 },
  { path: '/signup/thanks', changeFrequency: 'yearly', priority: 0.2 },
  { path: '/about', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/contact', changeFrequency: 'monthly', priority: 0.75 },
  { path: '/security', changeFrequency: 'monthly', priority: 0.92 },
  { path: '/status', changeFrequency: 'weekly', priority: 0.7 },
  { path: '/idp', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/agents', changeFrequency: 'weekly', priority: 0.95 },
  { path: '/streams', changeFrequency: 'monthly', priority: 0.95 },
  { path: '/privacy-policy', changeFrequency: 'yearly', priority: 0.3 },
  // Counsel-review legal drafts live under docs/legal/ only — no public /legal routes
  { path: '/auth', changeFrequency: 'monthly', priority: 0.85 },
  { path: '/audit', changeFrequency: 'monthly', priority: 0.85 },
  { path: '/industries', changeFrequency: 'monthly', priority: 0.75 },
  { path: '/industries/lending', changeFrequency: 'monthly', priority: 0.65 },
  { path: '/industries/real-estate', changeFrequency: 'monthly', priority: 0.65 },
  { path: '/industries/surveillance', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/industries/government', changeFrequency: 'monthly', priority: 0.65 },
  { path: '/industries/healthcare', changeFrequency: 'monthly', priority: 0.65 },
  { path: '/demo/cost-plus-drugs', changeFrequency: 'weekly', priority: 0.88 },
  { path: '/industries/legal', changeFrequency: 'monthly', priority: 0.65 },
  { path: '/industries/insurance', changeFrequency: 'monthly', priority: 0.65 },
  { path: '/industries/education', changeFrequency: 'monthly', priority: 0.65 },
]

export default function sitemap(): MetadataRoute.Sitemap {
  const base = getSiteOriginString()

  return ROUTES.map(({ path, changeFrequency, priority }) => ({
    url: path === '/' ? `${base}/` : `${base}${path}/`,
    changeFrequency,
    priority,
  }))
}
