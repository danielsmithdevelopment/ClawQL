import { IndustryPage } from '@/components/sections/industry-page'
import { industriesBySlug } from '@/lib/industries'
import { pageMetadata } from '@/lib/seo'

const industry = industriesBySlug.government

export const metadata = pageMetadata({
  title: industry.name,
  description:
    "Ontologiql's government vertical (clawql-government) provides independently verifiable outcome accountability for bond-funded and public programs — measurable definitions at authorization, write-once baselines, and Merkle-chained WORM audit (Arweave permanence today anchors release artifacts via clawql-release; program-outcome roots are planned).",
  path: '/industries/government',
  absoluteTitle: 'Government · Ontologiql',
})

export default function Page() {
  return <IndustryPage industry={industry} />
}
