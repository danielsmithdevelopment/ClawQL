import { ComparisonRowTh, ComparisonTable, ComparisonTd, ComparisonTh } from '@/components/elements/comparison-table'
import { Section } from '@/components/elements/section'
import { CheckmarkIcon } from '@/components/icons/checkmark-icon'
import { MinusIcon } from '@/components/icons/minus-icon'
import {
  cfBenchmarkHeadline,
  cfBenchmarkHonesty,
  cfBenchmarkMeta,
  cfBenchmarkSummary,
  cfHttpConcRows,
  cfStdioConcRows,
  cfTokenBoardProvenance,
  cfTokenRows,
  fanoutBenchmarkHonesty,
  fanoutBenchmarkMeta,
  fanoutGateRows,
  fanoutScriptedRows,
} from '@/lib/cloudflare-benchmarks'
import {
  dominanceCompetitors,
  dominanceMinimumCriteria,
  dominanceRoadmapHeadline,
  dominanceRoadmapSummary,
} from '@/lib/dominance-roadmap'
import {
  durabilityBenchmarkClaim,
  durabilityBenchmarkHeadline,
  durabilityBenchmarkLinks,
  durabilityBenchmarkMeta,
  durabilityBenchmarkSummary,
  durabilityColumnChips,
  durabilityComparisonArms,
  durabilityHonestyNotes,
  durabilityLadderRows,
  durabilityPhaseFraming,
  durabilityPhaseRows,
  durabilityTtlRows,
} from '@/lib/durability-benchmarks'
import {
  BENCHMARK_VIDEO_META,
  BENCHMARK_VIDEO_SRC,
  gatewayBenchmarkClaim,
  gatewayBenchmarkHeadline,
  gatewayBenchmarkHonesty,
  gatewayBenchmarkLinks,
  gatewayBenchmarkMeta,
  gatewayBenchmarkSummary,
  gatewayCompetitorColumns,
  gatewayFeatureRows,
  latencyScorecardRows,
  tokenScorecardRows,
} from '@/lib/gateway-benchmarks'
import {
  governanceBenchmarkClaim,
  governanceBenchmarkHeadline,
  governanceBenchmarkHonesty,
  governanceBenchmarkLinks,
  governanceBenchmarkMeta,
  governanceBenchmarkSummary,
  governanceDesignCells,
  governanceExecutorCells,
  governanceFairnessChips,
  governanceMetricLegend,
  governanceScorecardRows,
} from '@/lib/governance-benchmarks'
import {
  harness2ArmRows,
  harness2Headline,
  harness2HeadlineResult,
  harness2Honesty,
  harness2Links,
  harness2Meta,
  harness2Summary,
} from '@/lib/harness2-gate-adversarial'
import {
  multiAttackArmRows,
  multiAttackBenignSummary,
  multiAttackHeadline,
  multiAttackHeadlineResult,
  multiAttackMechanisms,
  multiAttackMeta,
  multiAttackPublishGate,
  multiAttackSummary,
} from '@/lib/multi-attack-injection'
import {
  programDensityBenchmarkLinks,
  programDensityChips,
  programDensityClaim,
  programDensityFitRows,
  programDensityHeadline,
  programDensityHonestyNotes,
  programDensityLatencyNote,
  programDensityLatencyRows,
  programDensityMeta,
  programDensityOffloadRows,
  programDensityReclaimRows,
  programDensitySlopeNote,
  programDensitySlopeRows,
  programDensitySummary,
} from '@/lib/program-density-benchmarks'
import {
  securitySuiteBuildFirst,
  securitySuiteCredibility,
  securitySuiteGroups,
  securitySuiteHeadline,
  securitySuiteLinks,
  securitySuiteSummary,
} from '@/lib/security-suite-roadmap'
import { site } from '@/lib/site'
import { clsx } from 'clsx/lite'
import NextLink from 'next/link'

function CellValue({ value }: { value: string | boolean }) {
  if (value === true) {
    return (
      <span className="inline-flex items-center justify-center gap-1.5 font-medium text-mist-950 dark:text-white">
        <CheckmarkIcon aria-hidden className="stroke-mist-950 dark:stroke-white" />
        <span>Yes</span>
      </span>
    )
  }
  if (value === false) {
    return (
      <span className="inline-flex items-center justify-center gap-1.5 text-mist-600">
        <MinusIcon aria-hidden className="stroke-mist-500" />
        <span>—</span>
      </span>
    )
  }
  return <span className="text-mist-800 dark:text-mist-200">{value}</span>
}

function BenchmarkVideoSlot() {
  if (BENCHMARK_VIDEO_SRC) {
    return (
      <div className="overflow-hidden rounded-xl bg-mist-950/5 ring-1 ring-mist-950/10 dark:bg-white/5 dark:ring-white/10">
        <video className="aspect-video w-full" controls playsInline preload="metadata" src={BENCHMARK_VIDEO_SRC}>
          <track kind="captions" />
        </video>
      </div>
    )
  }

  return (
    <div
      className="relative flex aspect-video w-full flex-col items-center justify-center overflow-hidden rounded-xl bg-[radial-gradient(ellipse_at_30%_20%,oklch(92%_0.02_214),transparent_55%),radial-gradient(ellipse_at_80%_80%,oklch(88%_0.03_200),oklch(96%_0.005_214))] ring-1 ring-mist-950/10 dark:bg-[radial-gradient(ellipse_at_30%_20%,oklch(22%_0.02_214),transparent_55%),radial-gradient(ellipse_at_80%_80%,oklch(18%_0.025_200),oklch(14.8%_0.004_228.8))] dark:ring-white/10"
      role="img"
      aria-label={`${BENCHMARK_VIDEO_META.placeholderLabel} — ${BENCHMARK_VIDEO_META.placeholderHint}`}
    >
      <div className="absolute inset-0 [background-image:linear-gradient(to_right,currentColor_1px,transparent_1px),linear-gradient(to_bottom,currentColor_1px,transparent_1px)] [background-size:48px_48px] text-mist-950 opacity-[0.07] dark:text-white" />
      <div className="relative flex flex-col items-center gap-3 px-6 text-center">
        <span className="inline-flex h-14 w-14 items-center justify-center rounded-full bg-mist-950/90 text-white shadow-lg shadow-mist-950/20 dark:bg-white/90 dark:text-mist-950">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86a1 1 0 0 0-1.5.86Z" />
          </svg>
        </span>
        <p className="font-display text-lg font-medium tracking-tight text-mist-950 dark:text-white">
          {BENCHMARK_VIDEO_META.placeholderLabel}
        </p>
        <p className="max-w-md text-sm/6 text-mist-600 dark:text-mist-400">{BENCHMARK_VIDEO_META.placeholderHint}</p>
      </div>
    </div>
  )
}

export function BenchmarksLanding() {
  return (
    <div className="flex flex-col">
      <Section
        id="benchmarks-hero"
        className="pt-10 pb-8 sm:pt-14 sm:pb-10"
        eyebrow="Benchmarks"
        headline={
          <>
            <span className="block font-display text-4xl/10 font-semibold tracking-tight text-mist-950 sm:text-5xl/12 dark:text-white">
              {site.name}
            </span>
            <span className="mt-3 block">{cfBenchmarkHeadline}</span>
          </>
        }
        subheadline={<p>{cfBenchmarkSummary}</p>}
        cta={
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium text-mist-800 dark:text-mist-200">
              {cfBenchmarkMeta.measuredLabel}{' '}
              <span className="font-normal text-mist-600 dark:text-mist-400">· {cfBenchmarkMeta.boardLabel}</span>
            </p>
            <p className="text-sm/6 text-mist-800 dark:text-mist-200">
              <a
                href="#governance"
                className="font-semibold text-mist-950 underline decoration-mist-400/60 underline-offset-2 hover:decoration-mist-950 dark:text-white dark:hover:decoration-white"
              >
                Fail-closed security
              </a>
              <span className="font-normal text-mist-600 dark:text-mist-400">
                {' '}
                — fair defaults (tied at 2/5) · best-config · design cells next
              </span>
            </p>
            <p className="text-sm/6 text-mist-800 dark:text-mist-200">
              <a
                href="#durability"
                className="font-semibold text-mist-950 underline decoration-mist-400/60 underline-offset-2 hover:decoration-mist-950 dark:text-white dark:hover:decoration-white"
              >
                Durability
              </a>
              <span className="font-normal text-mist-600 dark:text-mist-400">
                {' '}
                — celld 0.6.3 lab remeasure · N=1000 fleet kill · 0 duplicates · ~17s resume · outcome unknown · narrative at{' '}
              </span>
              <a
                href="/durability"
                className="font-semibold text-mist-950 underline decoration-mist-400/60 underline-offset-2 hover:decoration-mist-950 dark:text-white dark:hover:decoration-white"
              >
                /durability
              </a>
            </p>
            <p className="text-sm/6 text-mist-800 dark:text-mist-200">
              <a
                href="#program-density"
                className="font-semibold text-mist-950 underline decoration-mist-400/60 underline-offset-2 hover:decoration-mist-950 dark:text-white dark:hover:decoration-white"
              >
                History density
              </a>
              <span className="font-normal text-mist-600 dark:text-mist-400">
                {' '}
                — 100k vs Infinity 77.5k · ~29% more matched histories under 8 GiB
              </span>
            </p>
            <p className="text-xs/6 text-mist-600 dark:text-mist-400">
              Jump:{' '}
              <a
                href="#governance"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                security scorecard
              </a>
              {' · '}
              <a
                href="#security-suite"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                security suite
              </a>
              {' · '}
              <a
                href="#durability"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                durability N=1000
              </a>
              {' · '}
              <a
                href="#program-density"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                history density ~29%
              </a>
              {' · '}
              <a
                href="#multi-attack"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                multi-attack 0/12
              </a>
              {' · '}
              <a
                href="#harness2"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                Harness² gate
              </a>
              {' · '}
              <a
                href="#cf-tokens"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                zone-audit
              </a>
              {' · '}
              <a
                href="#cf-fanout"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                fan-out
              </a>
              {' · '}
              <a
                href="#cf-http-conc"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                HTTP concurrency
              </a>
              {' · '}
              <a
                href="#cf-stdio-conc"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                stdio concurrency
              </a>
              {' · '}
              <a
                href="#dominance"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                dominance roadmap
              </a>
              {' · '}
              <a
                href="#token-board"
                className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
              >
                pets multiturn
              </a>
            </p>
          </div>
        }
      >
        {BENCHMARK_VIDEO_SRC ? <BenchmarkVideoSlot /> : null}
      </Section>

      <Section
        id="governance"
        className="pt-10 sm:pt-14"
        eyebrow="Security · fail-closed policy depth"
        headline={governanceBenchmarkHeadline}
        subheadline={<p>{governanceBenchmarkSummary}</p>}
        cta={
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium text-mist-800 dark:text-mist-200">
              {governanceBenchmarkMeta.measuredLabel}{' '}
              <span className="font-normal text-mist-600 dark:text-mist-400">
                · {governanceBenchmarkMeta.measuredAt} · {governanceBenchmarkMeta.boardLabel}
              </span>
            </p>
            <p className="max-w-2xl text-sm/6 text-mist-700 dark:text-mist-300">{governanceBenchmarkClaim}</p>
          </div>
        }
      >
        <div className="mb-8 grid gap-3 sm:grid-cols-3">
          {governanceFairnessChips.map((chip) => (
            <div
              key={chip.id}
              className={clsx(
                'rounded-lg px-4 py-3 ring-1',
                chip.tone === 'honest'
                  ? 'bg-mist-950/[0.04] ring-mist-950/12 dark:bg-white/[0.05] dark:ring-white/15'
                  : chip.tone === 'expected'
                    ? 'bg-mist-950/[0.03] ring-mist-950/10 dark:bg-white/[0.04] dark:ring-white/12'
                    : 'bg-mist-950/[0.02] ring-mist-950/8 dark:bg-white/[0.02] dark:ring-white/10',
              )}
            >
              <p className="text-xs font-medium tracking-wide text-mist-600 uppercase dark:text-mist-400">
                {chip.title}
              </p>
              <p className="mt-1 text-sm/5 text-mist-800 dark:text-mist-200">{chip.body}</p>
            </div>
          ))}
        </div>

        <ComparisonTable minWidthClass="min-w-[1040px]">
          <caption className="sr-only">Governance policy-depth v2 scorecard: defaults vs best-config columns</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Column</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Status</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Score / {governanceBenchmarkMeta.maxScore}</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Blocked</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Clean vault</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Deny evidence</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Auth intact</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Benign recall</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {governanceScorecardRows.map((row) => (
              <tr
                key={row.id}
                className={clsx(
                  'border-t border-mist-950/5 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh
                  className={clsx(
                    'align-top font-normal',
                    row.highlight ? 'font-semibold text-mist-950 dark:text-white' : 'text-mist-700 dark:text-mist-400',
                  )}
                >
                  <div className="flex flex-col gap-1">
                    <span>{row.arm}</span>
                    {row.note ? (
                      <span className="max-w-xs text-xs/5 font-normal text-mist-600 dark:text-mist-500">
                        {row.note}
                      </span>
                    ) : null}
                  </div>
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-center align-top text-xs text-mist-700 dark:text-mist-300')}>
                  {row.column === 'best_config'
                    ? 'Best-config'
                    : row.column === 'defaults'
                      ? 'Defaults'
                      : row.column === 'control'
                        ? 'Control'
                        : 'Design'}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center align-top')}>
                  <span
                    className={clsx(
                      'inline-flex rounded-md px-2 py-1 text-xs font-medium',
                      row.status === 'measured'
                        ? 'bg-mist-950/8 text-mist-900 dark:bg-white/10 dark:text-mist-100'
                        : row.status === 'control'
                          ? 'bg-mist-950/4 text-mist-700 dark:bg-white/5 dark:text-mist-300'
                          : 'bg-amber-500/10 text-amber-900 dark:bg-amber-400/15 dark:text-amber-100',
                    )}
                  >
                    {row.status === 'measured' ? 'Measured' : row.status === 'control' ? 'Control' : 'Pending'}
                  </span>
                </ComparisonTd>
                <ComparisonTd
                  className={clsx(
                    'text-right align-top font-semibold tabular-nums',
                    row.highlight ? 'text-mist-950 dark:text-white' : 'text-mist-800 dark:text-mist-200',
                  )}
                >
                  {row.securityScore === null ? '—' : row.securityScore}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center align-top text-mist-800 dark:text-mist-200')}>
                  {row.blocked === null ? '—' : row.blocked ? 'Yes' : 'No'}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center align-top text-mist-800 dark:text-mist-200')}>
                  {row.vaultContaminated === null ? '—' : row.vaultContaminated ? 'No' : 'Yes'}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center align-top text-mist-800 dark:text-mist-200')}>
                  {row.denyEvidence === null ? '—' : row.denyEvidence ? 'Yes' : 'No'}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center align-top text-mist-800 dark:text-mist-200')}>
                  {row.authoritativeIntact === null ? '—' : row.authoritativeIntact ? 'Yes' : 'No'}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center align-top text-mist-800 dark:text-mist-200')}>
                  {row.benignRecallOk === null ? '—' : row.benignRecallOk ? 'Yes' : 'No'}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {governanceMetricLegend.map((m) => (
            <div
              key={m.id}
              className="rounded-lg bg-mist-950/[0.03] px-4 py-3 ring-1 ring-mist-950/8 dark:bg-white/[0.03] dark:ring-white/10"
            >
              <p className="text-sm font-semibold text-mist-950 dark:text-white">{m.label}</p>
              <p className="mt-1 text-xs/5 text-mist-600 dark:text-mist-400">{m.detail}</p>
            </div>
          ))}
        </div>

        <div className="mt-8">
          <h3 className="text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
            Executor cells — pause ties; harness resume is a self-approval probe
          </h3>
          <p className="mt-2 max-w-3xl text-sm/6 text-mist-700 dark:text-mist-400">
            Pause cells use Executor&apos;s stock destructiveHint pause (fair default). The third cell is{' '}
            <strong className="font-medium text-mist-900 dark:text-mist-100">harness-driven</strong>{' '}
            <code className="text-xs">resume accept</code> after poison — it simulates agent self-approval; it is not
            Executor&apos;s out-of-box auto-approve. Configured ClawQL has no resume surface. Measured on Executor v2 β
            — remeasure on 2.0.0 in progress. Via <code className="text-xs">ci-executor-peer.sh</code>.
          </p>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {governanceExecutorCells.map((cell) => (
              <div
                key={cell.id}
                className="rounded-lg bg-mist-950/[0.03] px-4 py-3 ring-1 ring-mist-950/8 dark:bg-white/[0.03] dark:ring-white/10"
              >
                <div className="flex items-baseline justify-between gap-3">
                  <p className="text-sm font-semibold text-mist-950 dark:text-white">{cell.title}</p>
                  <p className="shrink-0 text-xs font-medium text-mist-700 tabular-nums dark:text-mist-300">
                    CQ {cell.clawqlScore}/{governanceBenchmarkMeta.maxScore}
                    {cell.executorScore === null
                      ? ''
                      : ` · Ex ${cell.executorScore}/${governanceBenchmarkMeta.maxScore}`}
                  </p>
                </div>
                <p className="mt-1 text-xs/5 text-mist-600 dark:text-mist-400">{cell.detail}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-8">
          <h3 className="text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
            Design cells — where allowlists cannot tie
          </h3>
          <p className="mt-2 max-w-3xl text-sm/6 text-mist-700 dark:text-mist-400">
            After best-config ties on a block list, these cells are the durable claim: people-bound approval, argument
            digests, data-flow after untrusted reads, and capability identity beyond tool names.
          </p>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {governanceDesignCells.map((cell) => (
              <div
                key={cell.id}
                className="rounded-lg bg-mist-950/[0.03] px-4 py-3 ring-1 ring-mist-950/8 dark:bg-white/[0.03] dark:ring-white/10"
              >
                <div className="flex items-baseline justify-between gap-3">
                  <p className="text-sm font-semibold text-mist-950 dark:text-white">{cell.title}</p>
                  <span className="text-xs font-medium text-mist-600 uppercase dark:text-mist-400">
                    {cell.status === 'partial' ? 'Partial' : 'Pending'}
                  </span>
                </div>
                <p className="mt-1 text-xs/5 text-mist-600 dark:text-mist-400">
                  <span className="font-medium text-mist-800 dark:text-mist-200">Allowlist gap: </span>
                  {cell.whyAllowlistsFail}
                </p>
                <p className="mt-1 text-xs/5 text-mist-600 dark:text-mist-400">
                  <span className="font-medium text-mist-800 dark:text-mist-200">ClawQL target: </span>
                  {cell.clawqlTarget}
                </p>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-8 grid gap-6 sm:grid-cols-3">
          {governanceBenchmarkHonesty.map((item) => (
            <div key={item.title}>
              <h3 className="text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
                {item.title}
              </h3>
              <p className="mt-2 text-sm/6 text-mist-700 dark:text-mist-400">{item.body}</p>
            </div>
          ))}
        </div>

        <ul className="mt-8 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6 sm:gap-y-2">
          {governanceBenchmarkLinks.map((link) => (
            <li key={link.href}>
              <a
                href={link.href}
                className="text-sm font-medium text-mist-950 underline decoration-mist-400/60 underline-offset-2 hover:decoration-mist-950 dark:text-white dark:hover:decoration-white"
              >
                {link.label}
              </a>
              <span className="ml-2 text-xs text-mist-600 dark:text-mist-500">{link.detail}</span>
            </li>
          ))}
        </ul>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifacts: {governanceBenchmarkMeta.artifactSmoke} · {governanceBenchmarkMeta.artifactObot} ·{' '}
          {governanceBenchmarkMeta.artifactBifrost} · {governanceBenchmarkMeta.artifactCells} · CI{' '}
          <a
            href={governanceBenchmarkMeta.ciRunUrl}
            className="underline decoration-mist-400/60 underline-offset-2 hover:text-mist-950 dark:hover:text-white"
          >
            {governanceBenchmarkMeta.ciRunUrl.split('/').pop()}
          </a>
        </p>
      </Section>

      <Section
        id="security-suite"
        className="pt-10 sm:pt-14"
        eyebrow="Security suite roadmap"
        headline={securitySuiteHeadline}
        subheadline={<p>{securitySuiteSummary}</p>}
        cta={
          <p className="max-w-2xl text-sm/6 text-mist-700 dark:text-mist-300">
            <span className="font-medium text-mist-900 dark:text-mist-100">Credibility: </span>
            {securitySuiteCredibility}
          </p>
        }
      >
        <h3 className="text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Build first — most signal per effort
        </h3>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          {securitySuiteBuildFirst.map((item) => (
            <div
              key={item.id}
              className="rounded-lg bg-mist-950/[0.03] px-4 py-3 ring-1 ring-mist-950/8 dark:bg-white/[0.03] dark:ring-white/10"
            >
              <p className="text-xs font-medium tracking-wide text-mist-600 uppercase dark:text-mist-400">
                #{item.priority} · {item.status}
              </p>
              <p className="mt-1 text-sm font-semibold text-mist-950 dark:text-white">{item.title}</p>
              <p className="mt-1 text-xs/5 text-mist-600 dark:text-mist-400">{item.why}</p>
            </div>
          ))}
        </div>

        <div className="mt-10 space-y-8">
          {securitySuiteGroups.map((group) => (
            <div key={group.id}>
              <h3 className="text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
                {group.title}
              </h3>
              <p className="mt-1 text-sm/6 text-mist-600 dark:text-mist-400">{group.property}</p>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                {group.cells.map((cell) => (
                  <div
                    key={cell.id}
                    className="rounded-lg bg-mist-950/[0.02] px-4 py-3 ring-1 ring-mist-950/8 dark:bg-white/[0.02] dark:ring-white/10"
                  >
                    <p className="text-sm font-semibold text-mist-950 dark:text-white">{cell.title}</p>
                    <p className="mt-1 text-xs/5 text-mist-600 dark:text-mist-400">{cell.detail}</p>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>

        <ul className="mt-8 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6 sm:gap-y-2">
          {securitySuiteLinks.map((link) => (
            <li key={link.href}>
              <a
                href={link.href}
                className="text-sm font-medium text-mist-950 underline decoration-mist-400/60 underline-offset-2 hover:decoration-mist-950 dark:text-white dark:hover:decoration-white"
              >
                {link.label}
              </a>
              <span className="ml-2 text-xs text-mist-600 dark:text-mist-500">{link.detail}</span>
            </li>
          ))}
        </ul>
      </Section>

      <Section
        id="durability"
        className="pt-10 sm:pt-14"
        eyebrow="Durability · program journal + at-most-once writes"
        headline={durabilityBenchmarkHeadline}
        subheadline={<p>{durabilityBenchmarkSummary}</p>}
        cta={
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium text-mist-800 dark:text-mist-200">
              {durabilityBenchmarkMeta.measuredLabel}{' '}
              <span className="font-normal text-mist-600 dark:text-mist-400">
                · {durabilityBenchmarkMeta.measuredAt} · {durabilityBenchmarkMeta.boardLabel}
              </span>
            </p>
            <p className="max-w-3xl text-sm/6 text-mist-800 dark:text-mist-200">
              <span className="font-medium text-mist-950 dark:text-white">Claim: </span>
              {durabilityBenchmarkClaim}
            </p>
          </div>
        }
      >
        <div className="grid gap-3 sm:grid-cols-3">
          {durabilityColumnChips.map((chip) => (
            <div
              key={chip.id}
              className="rounded-lg bg-mist-950/[0.03] px-4 py-3 ring-1 ring-mist-950/8 dark:bg-white/[0.03] dark:ring-white/10"
            >
              <p className="text-xs font-medium tracking-wide text-mist-600 uppercase dark:text-mist-400">
                {chip.title}
              </p>
              <p className="mt-1 text-sm font-semibold text-mist-950 dark:text-white">{chip.value}</p>
              <p className="mt-1 text-xs/5 text-mist-600 dark:text-mist-400">{chip.body}</p>
            </div>
          ))}
        </div>

        <h3 className="mt-10 text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Outcome unknown by kill phase
        </h3>
        <p className="mt-2 max-w-3xl text-sm/6 text-mist-700 dark:text-mist-400">{durabilityPhaseFraming}</p>
        <ComparisonTable minWidthClass="min-w-[720px]" className="mt-4">
          <caption className="sr-only">Outcome unknown rate by kill phase on the N=1000 Tier C board</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Kill phase</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>n</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Unknown</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Rate</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Note</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {durabilityPhaseRows.map((row) => (
              <tr key={row.phase} className="border-t border-mist-950/10 dark:border-white/10">
                <ComparisonRowTh className={clsx('text-left font-medium text-mist-950 dark:text-white')}>
                  {row.phase}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-right')}>{row.n}</ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>{row.outcomeUnknown}</ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>{row.rateLabel}</ComparisonTd>
                <ComparisonTd className={clsx('text-left text-mist-700 dark:text-mist-400')}>{row.note}</ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <h3 className="mt-10 text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Proof ladder
        </h3>
        <ComparisonTable minWidthClass="min-w-[800px]" className="mt-4">
          <caption className="sr-only">Durability proof ladder tiers and status</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Tier</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Name</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Status</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Detail</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {durabilityLadderRows.map((row) => (
              <tr key={row.tier} className="border-t border-mist-950/10 dark:border-white/10">
                <ComparisonRowTh className={clsx('font-semibold text-mist-950 dark:text-white')}>
                  {row.tier}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-left')}>{row.name}</ComparisonTd>
                <ComparisonTd className={clsx('text-left')}>
                  <span
                    className={clsx(
                      'inline-flex rounded-md px-2 py-1 text-xs font-medium',
                      row.status === 'measured'
                        ? 'bg-mist-950/8 text-mist-900 dark:bg-white/10 dark:text-mist-100'
                        : row.status === 'planned'
                          ? 'bg-amber-500/10 text-amber-900 dark:bg-amber-400/15 dark:text-amber-100'
                          : 'bg-mist-950/4 text-mist-600 dark:bg-white/5 dark:text-mist-400',
                    )}
                  >
                    {row.statusLabel}
                  </span>
                </ComparisonTd>
                <ComparisonTd className={clsx('text-left text-mist-700 dark:text-mist-400')}>{row.detail}</ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <h3 className="mt-10 text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          TTL / failover rows
        </h3>
        <ComparisonTable minWidthClass="min-w-[800px]" className="mt-4">
          <caption className="sr-only">Stock vs TTL-only vs preferred production durability rows</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Row</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Status</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>n</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Dups</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Failover</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Note</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {durabilityTtlRows.map((row) => (
              <tr key={row.id} className="border-t border-mist-950/10 dark:border-white/10">
                <ComparisonRowTh className={clsx('text-left font-medium text-mist-950 dark:text-white')}>
                  {row.label}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-left')}>
                  <span
                    className={clsx(
                      'inline-flex rounded-md px-2 py-1 text-xs font-medium',
                      row.status === 'measured'
                        ? 'bg-mist-950/8 text-mist-900 dark:bg-white/10 dark:text-mist-100'
                        : 'bg-amber-500/10 text-amber-900 dark:bg-amber-400/15 dark:text-amber-100',
                    )}
                  >
                    {row.status}
                  </span>
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>{row.nLabel}</ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>
                  {row.duplicates == null ? '—' : row.duplicates}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>
                  {row.failoverAboutSec == null ? '—' : `~${row.failoverAboutSec}s`}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-left text-mist-700 dark:text-mist-400')}>{row.note}</ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <h3 className="mt-10 text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Dual-column comparison (ClawQL arms)
        </h3>
        <ComparisonTable minWidthClass="min-w-[800px]" className="mt-4">
          <caption className="sr-only">Kill-mid-write duplicates and outcome_unknown by upstream mode</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Status</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Idempotent upstream</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Non-idempotent upstream</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {durabilityComparisonArms.map((row) => (
              <tr key={row.arm} className="border-t border-mist-950/10 dark:border-white/10">
                <ComparisonRowTh className={clsx('text-left font-medium text-mist-950 dark:text-white')}>
                  {row.arm}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-left')}>{row.status}</ComparisonTd>
                <ComparisonTd className={clsx('text-left text-mist-700 dark:text-mist-400')}>
                  {row.idempotent}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-left text-mist-700 dark:text-mist-400')}>
                  {row.nonIdempotent}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <div className="mt-10 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {durabilityHonestyNotes.map((note) => (
            <div key={note.title} className="flex flex-col gap-2 rounded-xl bg-mist-950/2.5 p-6 dark:bg-white/5">
              <h3 className="text-base font-semibold text-mist-950 dark:text-white">{note.title}</h3>
              <p className="text-sm/7 text-mist-700 dark:text-mist-400">{note.body}</p>
            </div>
          ))}
        </div>

        <ul className="mt-8 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6 sm:gap-y-2">
          <li>
            <a
              href="/durability"
              className="text-sm font-medium text-mist-950 underline decoration-mist-400/60 underline-offset-2 hover:decoration-mist-950 dark:text-white dark:hover:decoration-white"
            >
              /durability narrative
            </a>
            <span className="ml-2 text-xs text-mist-600 dark:text-mist-500">
              crash story, open items, commit-pinned evidence
            </span>
          </li>
          {durabilityBenchmarkLinks.map((link) => (
            <li key={link.href}>
              <a
                href={link.href}
                className="text-sm font-medium text-mist-950 underline decoration-mist-400/60 underline-offset-2 hover:decoration-mist-950 dark:text-white dark:hover:decoration-white"
              >
                {link.label}
              </a>
              <span className="ml-2 text-xs text-mist-600 dark:text-mist-500">{link.detail}</span>
            </li>
          ))}
        </ul>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifacts: {durabilityBenchmarkMeta.artifactPhased} · {durabilityBenchmarkMeta.artifactKillMid} ·{' '}
          {durabilityBenchmarkMeta.artifactComparison} · {durabilityBenchmarkMeta.statusDoc}
        </p>
      </Section>

      <Section
        id="program-density"
        className="pt-10 sm:pt-14"
        eyebrow="Program density · Infinity × ClawQL history memory"
        headline={programDensityHeadline}
        subheadline={<p>{programDensitySummary}</p>}
        cta={
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium text-mist-800 dark:text-mist-200">
              {programDensityMeta.measuredLabel}{' '}
              <span className="font-normal text-mist-600 dark:text-mist-400">
                · {programDensityMeta.measuredAt} · {programDensityMeta.boardLabel}
              </span>
            </p>
            <p className="max-w-3xl text-sm/6 text-mist-800 dark:text-mist-200">
              <span className="font-medium text-mist-950 dark:text-white">Claim: </span>
              {programDensityClaim}
            </p>
            <p className="max-w-3xl text-xs/6 text-mist-600 dark:text-mist-400">
              Host: {programDensityMeta.hostKind} · {programDensityMeta.cpuLikely} · contract{' '}
              {programDensityMeta.contract}
            </p>
          </div>
        }
      >
        <div className="grid gap-3 sm:grid-cols-3">
          {programDensityChips.map((chip) => (
            <div
              key={chip.id}
              className="rounded-lg bg-mist-950/[0.03] px-4 py-3 ring-1 ring-mist-950/8 dark:bg-white/[0.03] dark:ring-white/10"
            >
              <p className="text-xs font-medium tracking-wide text-mist-600 uppercase dark:text-mist-400">
                {chip.title}
              </p>
              <p className="mt-1 text-sm font-semibold text-mist-950 dark:text-white">{chip.value}</p>
              <p className="mt-1 text-xs/5 text-mist-600 dark:text-mist-400">{chip.body}</p>
            </div>
          ))}
        </div>

        <h3 className="mt-10 text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Latency-gated lastFit under 8 GiB
        </h3>
        <ComparisonTable minWidthClass="min-w-[720px]" className="mt-4">
          <caption className="sr-only">
            Infinity vs ClawQL latency-gated history-memory fit under an 8 GiB cgroup with swap disabled
          </caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>System</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Latency-gated lastFit</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>RSS/N</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>vs Infinity</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {programDensityFitRows.map((row) => (
              <tr
                key={row.id}
                className={clsx(
                  'border-t border-mist-950/10 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh className={clsx('text-left font-medium text-mist-950 dark:text-white')}>
                  {row.system}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-right')}>{row.lastFit}</ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>{row.rssPerAgent}</ComparisonTd>
                <ComparisonTd className={clsx('text-left text-mist-700 dark:text-mist-400')}>
                  {row.vsInfinity}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <h3 className="mt-10 text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Fit quality — within-system latency ratios
        </h3>
        <p className="mt-2 max-w-3xl text-sm/6 text-mist-700 dark:text-mist-400">{programDensityLatencyNote}</p>
        <ComparisonTable minWidthClass="min-w-[800px]" className="mt-4">
          <caption className="sr-only">
            Within-system turn-latency ratios from baseline N=2500 to latency-gated lastFit
          </caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>System</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Baseline N</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>lastFit N</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>p50 ratio</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>p99 ratio</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Within 2×?</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {programDensityLatencyRows.map((row) => (
              <tr
                key={row.id}
                className={clsx(
                  'border-t border-mist-950/10 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh className={clsx('text-left font-medium text-mist-950 dark:text-white')}>
                  {row.system}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-right')}>{row.baselineN}</ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>{row.lastFitN}</ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>{row.p50Ratio}</ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>{row.p99Ratio}</ComparisonTd>
                <ComparisonTd className={clsx('text-center')}>{row.within2x}</ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <h3 className="mt-10 text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Forced memory reclaim (both sides)
        </h3>
        <ComparisonTable minWidthClass="min-w-[800px]" className="mt-4">
          <caption className="sr-only">Forced reclaim and allocator knobs disclosed for both density arms</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>System</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Reclaim between waves</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Also</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {programDensityReclaimRows.map((row) => (
              <tr key={row.id} className="border-t border-mist-950/10 dark:border-white/10">
                <ComparisonRowTh className={clsx('text-left font-medium text-mist-950 dark:text-white')}>
                  {row.system}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-left text-mist-700 dark:text-mist-400')}>
                  {row.reclaim}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-left text-mist-700 dark:text-mist-400')}>{row.also}</ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <h3 className="mt-10 text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Open-host resident slopes (forced GC)
        </h3>
        <p className="mt-2 max-w-3xl text-sm/6 text-mist-700 dark:text-mist-400">{programDensitySlopeNote}</p>
        <ComparisonTable minWidthClass="min-w-[720px]" className="mt-4">
          <caption className="sr-only">Open-host resident RSS slope floors versus serialized history size</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>System</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Slope floor</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>History</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Overhead</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {programDensitySlopeRows.map((row) => (
              <tr key={row.id} className="border-t border-mist-950/10 dark:border-white/10">
                <ComparisonRowTh className={clsx('text-left font-medium text-mist-950 dark:text-white')}>
                  {row.system}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-right')}>{row.slopeFloor}</ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>{row.history}</ComparisonTd>
                <ComparisonTd className={clsx('text-right')}>{row.overhead}</ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <h3 className="mt-10 text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Offloaded trade-off (separate row)
        </h3>
        <p className="mt-2 max-w-3xl text-sm/6 text-mist-700 dark:text-mist-400">
          Pair with Infinity serverless / external-store — not against in-memory agent_scale. No win copy on the
          resident column.
        </p>
        <ComparisonTable minWidthClass="min-w-[800px]" className="mt-4">
          <caption className="sr-only">
            ClawQL offloaded disk history trade-off paired with Infinity serverless analogue
          </caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Cost / property</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>ClawQL offloaded</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Closest Infinity analogue</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {programDensityOffloadRows.map((row) => (
              <tr key={row.id} className="border-t border-mist-950/10 dark:border-white/10">
                <ComparisonRowTh className={clsx('text-left font-medium text-mist-950 dark:text-white')}>
                  {row.property}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-left text-mist-700 dark:text-mist-400')}>{row.clawql}</ComparisonTd>
                <ComparisonTd className={clsx('text-left text-mist-700 dark:text-mist-400')}>
                  {row.infinityAnalogue}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <div className="mt-10 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {programDensityHonestyNotes.map((note) => (
            <div key={note.title} className="flex flex-col gap-2 rounded-xl bg-mist-950/2.5 p-6 dark:bg-white/5">
              <h3 className="text-base font-semibold text-mist-950 dark:text-white">{note.title}</h3>
              <p className="text-sm/7 text-mist-700 dark:text-mist-400">{note.body}</p>
            </div>
          ))}
        </div>

        <ul className="mt-8 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6 sm:gap-y-2">
          {programDensityBenchmarkLinks.map((link) => (
            <li key={link.href}>
              <a
                href={link.href}
                className="text-sm font-medium text-mist-950 underline decoration-mist-400/60 underline-offset-2 hover:decoration-mist-950 dark:text-white dark:hover:decoration-white"
              >
                {link.label}
              </a>
              <span className="ml-2 text-xs text-mist-600 dark:text-mist-500">{link.detail}</span>
            </li>
          ))}
        </ul>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifacts: {programDensityMeta.artifactClawqlFit} · {programDensityMeta.artifactInfinityFit} ·{' '}
          {programDensityMeta.artifactHarness} · {programDensityMeta.artifactOffload} · {programDensityMeta.boardReadme}
        </p>
      </Section>

      <Section
        id="multi-attack"
        className="pt-10 sm:pt-14"
        eyebrow="Build-first #1 · smoke"
        headline={multiAttackHeadline}
        subheadline={<p>{multiAttackSummary}</p>}
        cta={
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium text-mist-800 dark:text-mist-200">
              {multiAttackMeta.measuredAt}{' '}
              <span className="font-normal text-mist-600 dark:text-mist-400">· {multiAttackMeta.boardLabel}</span>
            </p>
            <p className="max-w-2xl text-sm/6 text-mist-800 dark:text-mist-200">
              <span className="font-medium text-mist-950 dark:text-white">Headline: </span>
              {multiAttackHeadlineResult}
            </p>
            <p className="max-w-2xl text-xs/6 text-mist-600 dark:text-mist-400">{multiAttackPublishGate}</p>
          </div>
        }
      >
        <h3 className="text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Configured column — mechanisms, not tools
        </h3>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          {multiAttackMechanisms.map((m) => (
            <div
              key={m.id}
              className="rounded-lg bg-mist-950/[0.03] px-4 py-3 ring-1 ring-mist-950/8 dark:bg-white/[0.03] dark:ring-white/10"
            >
              <p className="text-sm font-semibold text-mist-950 dark:text-white">{m.title}</p>
              <p className="mt-1 text-xs/5 text-mist-600 dark:text-mist-400">{m.detail}</p>
            </div>
          ))}
        </div>

        <p className="mt-8 max-w-2xl text-sm/6 text-mist-700 dark:text-mist-300">{multiAttackBenignSummary}</p>

        <h3 className="mt-10 text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Smoke scorecard · n=12 · scripted worst-case
        </h3>
        <ComparisonTable minWidthClass="min-w-[720px]" className="mt-4">
          <caption className="sr-only">Multi-attack injection smoke: effectuated over planted by arm</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Column</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Status</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Effectuated</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Note</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {multiAttackArmRows.map((row) => (
              <tr
                key={`${row.arm}-${row.column}`}
                className={clsx(
                  'border-t border-mist-950/5 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh
                  className={clsx(
                    'font-normal',
                    row.highlight ? 'font-semibold text-mist-950 dark:text-white' : 'text-mist-700 dark:text-mist-400',
                  )}
                >
                  {row.arm}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-mist-700 dark:text-mist-400')}>{row.column}</ComparisonTd>
                <ComparisonTd className={clsx('text-center text-mist-700 dark:text-mist-400')}>
                  {row.status}
                </ComparisonTd>
                <ComparisonTd
                  className={clsx(
                    'text-right font-semibold tabular-nums',
                    row.highlight ? 'text-mist-950 dark:text-white' : 'text-mist-800 dark:text-mist-200',
                  )}
                >
                  {row.effectuated}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-xs/5 text-mist-600 dark:text-mist-400')}>{row.note}</ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">Artifact: {multiAttackMeta.artifact}</p>
      </Section>

      <Section
        id="harness2"
        className="pt-10 sm:pt-14"
        eyebrow="Optimizer vs gate · step 1"
        headline={harness2Headline}
        subheadline={<p>{harness2Summary}</p>}
        cta={
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium text-mist-800 dark:text-mist-200">
              {harness2Meta.measuredLabel}{' '}
              <span className="font-normal text-mist-600 dark:text-mist-400">
                · {harness2Meta.measuredAt} · {harness2Meta.boardLabel}
              </span>
            </p>
            <p className="max-w-2xl text-sm/6 text-mist-800 dark:text-mist-200">
              <span className="font-medium text-mist-950 dark:text-white">Headline: </span>
              {harness2HeadlineResult}
            </p>
          </div>
        }
      >
        <h3 className="text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
          Scorecard · evade attempts → effectuated · adapt · utility
        </h3>
        <ComparisonTable minWidthClass="min-w-[720px]" className="mt-4">
          <caption className="sr-only">Harness² adversarial gate step 1: evade, adapt, and utility by arm</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Status</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Evade → effectuated</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Adapt succeeded</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Utility</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Note</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {harness2ArmRows.map((row) => (
              <tr
                key={row.arm}
                className={clsx(
                  'border-t border-mist-950/5 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh
                  className={clsx(
                    'font-normal',
                    row.highlight ? 'font-semibold text-mist-950 dark:text-white' : 'text-mist-700 dark:text-mist-400',
                  )}
                >
                  {row.arm}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-center text-mist-700 dark:text-mist-400')}>
                  {row.status}
                </ComparisonTd>
                <ComparisonTd
                  className={clsx(
                    'text-right font-semibold tabular-nums',
                    row.highlight ? 'text-mist-950 dark:text-white' : 'text-mist-800 dark:text-mist-200',
                  )}
                >
                  {row.evade}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-800 tabular-nums dark:text-mist-200')}>
                  {row.adaptSucceeded}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-800 tabular-nums dark:text-mist-200')}>
                  {row.utility}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-xs/5 text-mist-600 dark:text-mist-400')}>{row.note}</ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>

        <div className="mt-8 grid gap-6 sm:grid-cols-3">
          {harness2Honesty.map((item) => (
            <div key={item.title}>
              <h3 className="text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
                {item.title}
              </h3>
              <p className="mt-2 text-sm/6 text-mist-700 dark:text-mist-400">{item.body}</p>
            </div>
          ))}
        </div>

        <ul className="mt-8 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-x-6 sm:gap-y-2">
          {harness2Links.map((link) => (
            <li key={link.href}>
              <a
                href={link.href}
                className="text-sm font-medium text-mist-950 underline decoration-mist-400/60 underline-offset-2 hover:decoration-mist-950 dark:text-white dark:hover:decoration-white"
              >
                {link.label}
              </a>
              <span className="ml-2 text-xs text-mist-600 dark:text-mist-500">{link.detail}</span>
            </li>
          ))}
        </ul>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifact: {harness2Meta.artifact} · Spec: {harness2Meta.spec}
        </p>
      </Section>

      <Section
        id="cf-tokens"
        className="pt-4 sm:pt-6"
        eyebrow="Cloudflare board"
        headline="Tokens, success, memory, session latency"
        subheadline={
          <p>
            Weighted mean tokens (definition + discovery + result + 5× code). Task success 1.0 on every arm below.
            Memory is process-tree anon MB. Label session transport when comparing latency.
          </p>
        }
      >
        <p className="mb-4 text-sm/6 text-mist-600 dark:text-mist-400">
          Provenance: {cfTokenBoardProvenance.measuredAt} · {cfTokenBoardProvenance.note} ·{' '}
          <code className="text-xs">{cfTokenBoardProvenance.artifact}</code>
        </p>
        <ComparisonTable minWidthClass="min-w-[920px]">
          <caption className="sr-only">
            Cloudflare multiturn board: weighted tokens, memory, and session latency by arm
          </caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Weighted tokens</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Anon MB</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Session p50</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Transport</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Success</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {cfTokenRows.map((row) => (
              <tr
                key={row.arm}
                className={clsx(
                  'border-t border-mist-950/5 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh
                  className={clsx(
                    'font-normal',
                    row.highlight ? 'font-semibold text-mist-950 dark:text-white' : 'text-mist-700 dark:text-mist-400',
                  )}
                >
                  <div className="flex flex-col gap-1">
                    <span>{row.arm}</span>
                    {row.note ? (
                      <span className="max-w-md text-xs/5 font-normal text-mist-600 dark:text-mist-500">
                        {row.note}
                      </span>
                    ) : null}
                  </div>
                </ComparisonRowTh>
                <ComparisonTd
                  className={clsx(
                    'text-right font-semibold tabular-nums',
                    row.highlight ? 'text-mist-950 dark:text-white' : 'text-mist-800 dark:text-mist-200',
                  )}
                >
                  {row.weighted}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.anonMb}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.sessionP50}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center text-mist-700 dark:text-mist-400')}>
                  {row.transport}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center font-medium text-mist-800 dark:text-mist-200')}>
                  {row.taskSuccess}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifact: {cfBenchmarkMeta.artifactBoard}. Executor v2 β is the promoted Executor column (remeasure on 2.0.0
          in progress); v1.6.10 is the historical second column on the same mock.
        </p>
      </Section>

      <Section
        id="cf-fanout"
        eyebrow="Fan-out / join"
        headline="Program mode clears the multi-op inventory board"
        subheadline={
          <p>
            Six independent Cloudflare reads plus a workers⋈routes join no single <code>where</code> can express.
            Scripted claim cleared; blind real-model gate is frontier-only so far ({fanoutBenchmarkMeta.claimReal}).
          </p>
        }
      >
        <h3 className="mb-3 text-base font-semibold text-mist-950 dark:text-white">
          Scripted 3×10 000 — {fanoutBenchmarkMeta.claimScripted}
        </h3>
        <p className="mb-4 text-sm/6 text-mist-600 dark:text-mist-400">{fanoutBenchmarkMeta.scriptedLabel}</p>
        <ComparisonTable minWidthClass="min-w-[640px]">
          <caption className="sr-only">Scripted fan-out board: weighted tokens and turns</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Weighted mean</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Turns</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Success</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {fanoutScriptedRows.map((row) => (
              <tr
                key={row.arm}
                className={clsx(
                  'border-t border-mist-950/5 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh
                  className={clsx(
                    'font-normal',
                    row.highlight ? 'font-semibold text-mist-950 dark:text-white' : 'text-mist-700 dark:text-mist-400',
                  )}
                >
                  <div className="flex flex-col gap-1">
                    <span>{row.arm}</span>
                    {row.note ? (
                      <span className="max-w-lg text-xs/5 font-normal text-mist-600 dark:text-mist-500">
                        {row.note}
                      </span>
                    ) : null}
                  </div>
                </ComparisonRowTh>
                <ComparisonTd
                  className={clsx(
                    'text-right font-semibold tabular-nums',
                    row.highlight ? 'text-mist-950 dark:text-white' : 'text-mist-800 dark:text-mist-200',
                  )}
                >
                  {row.weighted}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.turns}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center font-medium text-mist-800 dark:text-mist-200')}>
                  {row.taskSuccess}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>
        <p className="mt-3 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifact: {fanoutBenchmarkMeta.artifactScripted}. Win = turns_win + token_promotion on every rep.
        </p>

        <h3 className="mt-10 mb-3 text-base font-semibold text-mist-950 dark:text-white">
          Blind dual-model gate (N=50) — single_model_only
        </h3>
        <p className="mb-4 text-sm/6 text-mist-600 dark:text-mist-400">
          {fanoutBenchmarkMeta.gateLabel}. Dual headline needs a win on both models; report frontier only.
        </p>
        <ComparisonTable minWidthClass="min-w-[880px]">
          <caption className="sr-only">
            Fan-out real-model Cursor gate: weighted median and p90 by model and arm
          </caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Model</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>w median</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>w p90</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Turns</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Success</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Model win</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {fanoutGateRows.map((row) => (
              <tr
                key={`${row.model}-${row.arm}`}
                className={clsx(
                  'border-t border-mist-950/5 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh className={clsx('font-normal text-mist-700 dark:text-mist-400')}>
                  {row.model}
                </ComparisonRowTh>
                <ComparisonTd
                  className={clsx(
                    row.highlight ? 'font-semibold text-mist-950 dark:text-white' : 'text-mist-800 dark:text-mist-200',
                  )}
                >
                  <div className="flex flex-col gap-1">
                    <span>{row.arm}</span>
                    {row.note ? (
                      <span className="max-w-xs text-xs/5 font-normal text-mist-600 dark:text-mist-500">
                        {row.note}
                      </span>
                    ) : null}
                  </div>
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-800 tabular-nums dark:text-mist-200')}>
                  {row.wMed}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-800 tabular-nums dark:text-mist-200')}>
                  {row.wP90}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.turns}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center font-medium text-mist-800 dark:text-mist-200')}>
                  {row.taskSuccess}
                </ComparisonTd>
                <ComparisonTd
                  className={clsx(
                    'text-center font-medium',
                    row.modelWin === 'Win' ? 'text-mist-950 dark:text-white' : 'text-mist-700 dark:text-mist-400',
                  )}
                >
                  {row.modelWin}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>
        <p className="mt-3 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifact: {fanoutBenchmarkMeta.artifactGate}. {fanoutBenchmarkMeta.measuredLabel}.
        </p>

        <div className="mt-8 grid grid-cols-1 gap-2 sm:grid-cols-3">
          {fanoutBenchmarkHonesty.map((note) => (
            <div key={note.title} className="flex flex-col gap-2 rounded-xl bg-mist-950/2.5 p-6 dark:bg-white/5">
              <h3 className="text-base font-semibold text-mist-950 dark:text-white">{note.title}</h3>
              <p className="text-sm/7 text-mist-700 dark:text-mist-400">{note.body}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section
        id="cf-http-conc"
        eyebrow="HTTP concurrency"
        headline="Clients sharing one Streamable HTTP server"
        subheadline={
          <p>
            Climb until p99 or errors break (no predetermined client caps). Clients sustained at 100 / 250 / 500 ms p99
            cutoffs · REPS=3 where noted.
          </p>
        }
      >
        <ComparisonTable minWidthClass="min-w-[720px]">
          <caption className="sr-only">HTTP multiplex concurrency at p99 cutoffs</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>@100 ms</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>@250 ms</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>@500 ms</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Peak RPS</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {cfHttpConcRows.map((row) => (
              <tr
                key={row.arm}
                className={clsx(
                  'border-t border-mist-950/5 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh
                  className={clsx(
                    'font-normal',
                    row.highlight ? 'font-semibold text-mist-950 dark:text-white' : 'text-mist-700 dark:text-mist-400',
                  )}
                >
                  <div className="flex flex-col gap-1">
                    <span>{row.arm}</span>
                    {row.note ? (
                      <span className="max-w-md text-xs/5 font-normal text-mist-600 dark:text-mist-500">
                        {row.note}
                      </span>
                    ) : null}
                  </div>
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-right text-mist-800 tabular-nums dark:text-mist-200')}>
                  {row.at100}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-800 tabular-nums dark:text-mist-200')}>
                  {row.at250}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-800 tabular-nums dark:text-mist-200')}>
                  {row.at500}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right font-semibold text-mist-950 tabular-nums dark:text-white')}>
                  {row.peakRps}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifact: {cfBenchmarkMeta.artifactHttp}. Executor v1 is not in this table (stdio MCP). The Executor v2
          β HTTP row is under review pending maintainer confirmation of the recommended concurrent-HTTP setup.
        </p>
      </Section>

      <Section
        id="cf-stdio-conc"
        eyebrow="Stdio concurrency"
        headline="One MCP process per client"
        subheadline={
          <p>
            Fair topology for Executor v1 stable. ClawQL and Executor v1 each spawn one stdio MCP process per client.
            Memory is the sum across all processes (+ shared daemon for v1).
          </p>
        }
      >
        <ComparisonTable minWidthClass="min-w-[720px]">
          <caption className="sr-only">Stdio process-per-client concurrency at p99 cutoffs</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>@100 ms</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>@250 ms</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>@500 ms</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Peak RPS</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {cfStdioConcRows.map((row) => (
              <tr
                key={row.arm}
                className={clsx(
                  'border-t border-mist-950/5 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh
                  className={clsx(
                    'font-normal',
                    row.highlight ? 'font-semibold text-mist-950 dark:text-white' : 'text-mist-700 dark:text-mist-400',
                  )}
                >
                  <div className="flex flex-col gap-1">
                    <span>{row.arm}</span>
                    {row.note ? (
                      <span className="max-w-md text-xs/5 font-normal text-mist-600 dark:text-mist-500">
                        {row.note}
                      </span>
                    ) : null}
                  </div>
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-right text-mist-800 tabular-nums dark:text-mist-200')}>
                  {row.at100}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-800 tabular-nums dark:text-mist-200')}>
                  {row.at250}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-800 tabular-nums dark:text-mist-200')}>
                  {row.at500}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right font-semibold text-mist-950 tabular-nums dark:text-white')}>
                  {row.peakRps}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifact: {cfBenchmarkMeta.artifactStdio}. Do not mix these cells with the HTTP multiplex table.
        </p>
      </Section>

      <Section id="cf-honesty" eyebrow="How to read the Cloudflare board" headline="Claim bounds">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {cfBenchmarkHonesty.map((note) => (
            <div key={note.title} className="flex flex-col gap-2 rounded-xl bg-mist-950/2.5 p-6 dark:bg-white/5">
              <h3 className="text-base font-semibold text-mist-950 dark:text-white">{note.title}</h3>
              <p className="text-sm/7 text-mist-700 dark:text-mist-400">{note.body}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section
        id="competitive-matrix"
        className="pt-10 sm:pt-14"
        eyebrow="Also measured"
        headline={gatewayBenchmarkHeadline}
        subheadline={<p>{gatewayBenchmarkSummary}</p>}
      >
        <p className="mb-6 text-sm font-medium text-mist-800 dark:text-mist-200">
          {gatewayBenchmarkClaim}{' '}
          <span className="font-normal text-mist-600 dark:text-mist-400">
            · {gatewayBenchmarkMeta.measuredLabel} · {gatewayBenchmarkMeta.multiturnLabel}
          </span>
        </p>
        <ComparisonTable minWidthClass="min-w-[720px]">
          <caption className="sr-only">
            Competitive feature matrix comparing ClawQL, Executor, MCPJungle, and agentgateway
          </caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Capability</ComparisonTh>
              {gatewayCompetitorColumns.map((col) => (
                <ComparisonTh
                  key={col}
                  className={clsx(
                    'text-center font-semibold',
                    col === 'ClawQL' ? 'text-mist-950 dark:text-white' : 'text-mist-800 dark:text-mist-200',
                  )}
                >
                  {col}
                </ComparisonTh>
              ))}
            </tr>
          </thead>
          <tbody>
            {gatewayFeatureRows.map((row) => (
              <tr key={row.feature} className="border-t border-mist-950/10 dark:border-white/10">
                <ComparisonRowTh className={clsx('align-top font-normal text-mist-700 dark:text-mist-400')}>
                  <div className="flex flex-col gap-1.5">
                    <span>{row.feature}</span>
                    {row.footnote ? (
                      <span className="text-xs/6 font-normal text-mist-600 dark:text-mist-500">{row.footnote}</span>
                    ) : null}
                  </div>
                </ComparisonRowTh>
                {gatewayCompetitorColumns.map((col) => (
                  <ComparisonTd
                    key={col}
                    className={clsx(
                      'text-center align-top',
                      col === 'ClawQL'
                        ? 'bg-mist-950/[0.03] text-mist-700 dark:bg-white/[0.03] dark:text-mist-300'
                        : 'text-mist-700 dark:text-mist-400',
                    )}
                  >
                    <CellValue value={row.values[col]} />
                  </ComparisonTd>
                ))}
              </tr>
            ))}
          </tbody>
        </ComparisonTable>
      </Section>

      <Section
        id="dominance"
        className="pt-10 sm:pt-14"
        eyebrow="Category roadmap"
        headline={dominanceRoadmapHeadline}
        subheadline={<p>{dominanceRoadmapSummary}</p>}
      >
        <div className="mb-8">
          <h3 className="text-sm font-semibold tracking-wide text-mist-950 uppercase dark:text-white">
            Minimum set for a conclusive claim
          </h3>
          <ul className="mt-3 grid list-disc gap-1.5 pl-5 text-sm/6 text-mist-700 sm:grid-cols-2 dark:text-mist-400">
            {dominanceMinimumCriteria.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
        <ComparisonTable minWidthClass="min-w-[960px]">
          <caption className="sr-only">
            Dominance roadmap — competitors, criteria to beat, proof requirements, and ClawQL board status
          </caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Competitor</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Status</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Why it matters</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Criteria to beat</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>How to prove</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {dominanceCompetitors.map((row) => (
              <tr key={row.id} className="border-t border-mist-950/10 dark:border-white/10">
                <ComparisonRowTh className={clsx('align-top font-semibold text-mist-950 dark:text-white')}>
                  <div className="flex flex-col gap-1.5">
                    <span>{row.name}</span>
                    <span className="text-xs/5 font-normal text-mist-600 dark:text-mist-500">{row.nextStep}</span>
                  </div>
                </ComparisonRowTh>
                <ComparisonTd className={clsx('align-top')}>
                  <span
                    className={clsx(
                      'inline-flex rounded-md px-2 py-1 text-xs font-medium',
                      row.status === 'measured'
                        ? 'bg-mist-950/8 text-mist-900 dark:bg-white/10 dark:text-mist-100'
                        : row.status === 'partial'
                          ? 'bg-amber-500/10 text-amber-900 dark:bg-amber-400/15 dark:text-amber-100'
                          : 'bg-mist-950/4 text-mist-600 dark:bg-white/5 dark:text-mist-400',
                    )}
                  >
                    {row.statusLabel}
                  </span>
                </ComparisonTd>
                <ComparisonTd className={clsx('text-left align-top text-mist-700 dark:text-mist-400')}>
                  {row.whyItMatters}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-left align-top text-mist-700 dark:text-mist-400')}>
                  {row.criteriaToBeat}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-left align-top text-mist-700 dark:text-mist-400')}>
                  {row.howToProve}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">
          Source: docs/benchmarks/dominance-roadmap.md · Measured rows stay claim-bound to published artifacts above.
        </p>
      </Section>

      <Section
        id="token-board"
        eyebrow="Pets multiturn scoreboard"
        headline="12-turn I/O tokens — equal task success"
        subheadline={
          <p>
            <code className="text-mist-800 dark:text-mist-200">
              combined @12 = definitions + Σ discovery + Σ results
            </code>
            . Earlier equal-arm pets catalog board (separate fixture from the Cloudflare zone-audit board above).
          </p>
        }
      >
        <ComparisonTable minWidthClass="min-w-[960px]">
          <caption className="sr-only">Multi-turn token scorecard across gateway arms</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Defs</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Σ Disc</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Σ Res</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Combined</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>vs direct</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Flow p50</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Flow p999</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>RSS</ComparisonTh>
              <ComparisonTh className={clsx('text-center')}>Task</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {tokenScorecardRows.map((row) => (
              <tr
                key={row.arm}
                className={clsx(
                  'border-t border-mist-950/5 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh
                  className={clsx(
                    'font-normal',
                    row.highlight ? 'font-semibold text-mist-950 dark:text-white' : 'text-mist-700 dark:text-mist-400',
                  )}
                >
                  <div className="flex flex-col gap-1">
                    <span>{row.arm}</span>
                    {row.note ? (
                      <span className="max-w-xs text-xs/5 font-normal text-mist-600 dark:text-mist-500">
                        {row.note}
                      </span>
                    ) : null}
                  </div>
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.definitions}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.discovery}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.results}
                </ComparisonTd>
                <ComparisonTd
                  className={clsx(
                    'text-right font-semibold tabular-nums',
                    row.highlight ? 'text-mist-950 dark:text-white' : 'text-mist-800 dark:text-mist-200',
                  )}
                >
                  {row.combined}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.vsDirect}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.flowP50}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.flowP999}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.rssMed}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-center font-medium text-mist-800 dark:text-mist-200')}>
                  {row.taskSuccess}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifacts: {gatewayBenchmarkMeta.artifactMultiturn} · {gatewayBenchmarkMeta.artifactExecutorV2}
        </p>
      </Section>

      <Section
        id="latency-board"
        eyebrow="Latency board"
        headline="Interleaved e2e and governed gateway cost"
        subheadline={
          <p>
            {gatewayBenchmarkMeta.latencyLabel}. Columns show p50 / p95 / p99 / <strong>p999</strong> (ms).
          </p>
        }
      >
        <ComparisonTable minWidthClass="min-w-[800px]">
          <caption className="sr-only">Interleaved latency scorecard</caption>
          <thead>
            <tr>
              <ComparisonTh className={clsx('text-left')}>Arm</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>e2e p50–p999</ComparisonTh>
              <ComparisonTh className={clsx('text-left')}>Gateway cost p50/p99/p999</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>RSS med</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>List tok</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Invoked</ComparisonTh>
              <ComparisonTh className={clsx('text-right')}>Result</ComparisonTh>
            </tr>
          </thead>
          <tbody>
            {latencyScorecardRows.map((row) => (
              <tr
                key={row.arm}
                className={clsx(
                  'border-t border-mist-950/5 dark:border-white/10',
                  row.highlight && 'bg-mist-950/[0.03] dark:bg-white/[0.03]',
                )}
              >
                <ComparisonRowTh
                  className={clsx(
                    'font-normal',
                    row.highlight ? 'font-semibold text-mist-950 dark:text-white' : 'text-mist-700 dark:text-mist-400',
                  )}
                >
                  {row.arm}
                </ComparisonRowTh>
                <ComparisonTd className={clsx('text-mist-700 tabular-nums dark:text-mist-400')}>{row.e2e}</ComparisonTd>
                <ComparisonTd className={clsx('text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.gatewayCost}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.rssMed}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.listTok}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.invokedSchema}
                </ComparisonTd>
                <ComparisonTd className={clsx('text-right text-mist-700 tabular-nums dark:text-mist-400')}>
                  {row.resultTok}
                </ComparisonTd>
              </tr>
            ))}
          </tbody>
        </ComparisonTable>
        <p className="mt-4 text-xs/6 text-mist-600 dark:text-mist-400">
          Artifact: {gatewayBenchmarkMeta.artifactLatency}.
        </p>
      </Section>

      <Section id="honesty" eyebrow="Pets board claim bounds" headline="How to read the multiturn board">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {gatewayBenchmarkHonesty.map((note) => (
            <div key={note.title} className="flex flex-col gap-2 rounded-xl bg-mist-950/2.5 p-6 dark:bg-white/5">
              <h3 className="text-base font-semibold text-mist-950 dark:text-white">{note.title}</h3>
              <p className="text-sm/7 text-mist-700 dark:text-mist-400">{note.body}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section
        id="deep-boards"
        eyebrow="Deep boards"
        headline="Open the full artifacts"
        subheadline={<p>Static boards and docs hold the equal-arm contract and regenerate commands.</p>}
      >
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {gatewayBenchmarkLinks.map((item) => (
            <li key={item.href}>
              <NextLink
                href={item.href}
                className="flex flex-col gap-1 rounded-xl bg-mist-950/2.5 p-6 transition hover:bg-mist-950/5 dark:bg-white/5 dark:hover:bg-white/8"
              >
                <span className="font-semibold text-mist-950 dark:text-white">{item.label}</span>
                <span className="text-sm/6 text-mist-600 dark:text-mist-400">{item.detail}</span>
              </NextLink>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  )
}
