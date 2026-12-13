import Link from 'next/link'

const GH_LEGAL = 'https://github.com/danielsmithdevelopment/ClawQL/tree/main/docs/legal'

/** Shared DRAFT banner for lawyer-review legal pages — not binding. */
export function LegalDraftBanner({ docPath }: { docPath?: string }) {
  return (
    <aside className="rounded-lg border border-amber-700/40 bg-amber-50 px-4 py-3 text-sm text-amber-950 dark:border-amber-400/30 dark:bg-amber-950/40 dark:text-amber-100">
      <p className="font-medium">DRAFT — pending lawyer review</p>
      <p className="mt-1">
        Not legal advice. Not published as binding Terms, DPA, or SLA. For Human / lawyer review only.
        {docPath ? (
          <>
            {' '}
            Full Markdown source:{' '}
            <a href={`${GH_LEGAL}/${docPath}`} className="underline underline-offset-2">
              docs/legal/{docPath}
            </a>
            .
          </>
        ) : (
          <>
            {' '}
            Index:{' '}
            <a href={GH_LEGAL} className="underline underline-offset-2">
              docs/legal/
            </a>
            .
          </>
        )}{' '}
        Related:{' '}
        <Link href="/privacy-policy" className="underline underline-offset-2">
          privacy
        </Link>
        {' · '}
        <Link href="/data-handling" className="underline underline-offset-2">
          data handling
        </Link>
      </p>
    </aside>
  )
}
