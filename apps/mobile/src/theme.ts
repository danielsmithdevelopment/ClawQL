/**
 * PhoneApprove theme — Material Design 3 **light** scheme.
 *
 * Visual reference: Ontologiql console + brand mark
 * (ink chrome, copper mark for actions — not copper everywhere).
 *
 * - Primary / surfaces: brand ink `#131719` and paper. The ink seed is
 *   near-neutral, so chrome uses that swatch directly instead of an MCU hue.
 * - Accent (filled CTAs only): tonal roles from brand copper `#CC8955`
 *
 * Regenerate: `node scripts/generate-m3-theme.mjs`
 * Rules: `DESIGN.md`
 */

/** Brand + console reference swatches. */
export const brandSwatches = {
  /** Managed cloud console `--primary` / sidebar */
  navy: "#131719",
  /** Marketing splash / logo field */
  navyDeep: "#131719",
  /** Copper mark — action accent only */
  orange: "#CC8955",
} as const;

/**
 * M3 light color roles. Pair only as documented:
 * primary↔onPrimary, primaryContainer↔onPrimaryContainer, surface*↔onSurface,
 * accent↔onAccent (product action accent, not MCU primary).
 */
export const color = {
  // Primary — brand ink. Near-neutral seed, so this stays the ink swatch.
  primary: "#131719",
  onPrimary: "#f3f3f1",
  primaryContainer: "#e1e3e4",
  onPrimaryContainer: "#131719",

  secondary: "#4b5560",
  onSecondary: "#ffffff",
  secondaryContainer: "#e8e9e6",
  onSecondaryContainer: "#1a1d1f",

  // Neutral tertiary — rare decorative use
  tertiary: "#5c5b7d",
  onTertiary: "#ffffff",
  tertiaryContainer: "#e2dfff",
  onTertiaryContainer: "#181837",

  error: "#ba1a1a",
  onError: "#ffffff",
  errorContainer: "#ffdad6",
  onErrorContainer: "#410002",

  // Action accent — brand copper (filled CTAs; not chrome)
  accent: "#895122",
  onAccent: "#ffffff",
  accentContainer: "#ffdcc4",
  onAccentContainer: "#2f1400",

  // Surfaces — paper and neutral containers
  surface: "#f3f3f1",
  onSurface: "#191c1e",
  onSurfaceVariant: "#40484c",
  surfaceContainerLowest: "#ffffff",
  surfaceContainerLow: "#f2f4f5",
  surfaceContainer: "#edeef0",
  surfaceContainerHigh: "#e7e8ea",
  surfaceContainerHighest: "#e1e3e4",

  outline: "#70787d",
  outlineVariant: "#c0c8cc",

  inverseSurface: "#2e3132",
  inverseOnSurface: "#eff1f3",
  inversePrimary: "#c3cbcf",

  // Product extensions
  ok: "#146c2e",
  onOk: "#ffffff",
  okContainer: "#a6f2a8",
  onOkContainer: "#002106",
  /** “Needs you” / warn — warm amber, not orange accent */
  warn: "#8b6914",
  onWarn: "#ffffff",
  warnContainer: "#ffefc2",
  onWarnContainer: "#261a00",

  /** Host.seedColor — ink so native chrome matches the console */
  seed: brandSwatches.navy,
  orange: brandSwatches.orange,
  splash: brandSwatches.navyDeep,
} as const;

export const shape = {
  xs: 4,
  sm: 8,
  md: 12,
  /** M3 card / large component */
  lg: 16,
  xl: 28,
  full: 999,
} as const;

export const space = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
} as const;

/** M3 prefers tonal surfaces over heavy shadows — keep elevation subtle. */
export const elevation = {
  level1: {
    shadowColor: "#1B1B1F",
    shadowOpacity: 0.08,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 1,
    boxShadow: "0 2px 8px rgba(27, 27, 31, 0.08)",
  },
} as const;

export const type = {
  display: { fontSize: 32, fontWeight: "700" as const, color: color.onSurface },
  headline: { fontSize: 22, fontWeight: "700" as const, color: color.onSurface },
  title: { fontSize: 28, fontWeight: "700" as const, color: color.onSurface },
  subtitle: { fontSize: 17, fontWeight: "600" as const, color: color.onSurface },
  body: {
    fontSize: 15,
    fontWeight: "400" as const,
    color: color.onSurface,
    lineHeight: 22,
  },
  label: { fontSize: 12, fontWeight: "700" as const, color: color.onSurfaceVariant },
  meta: {
    fontSize: 13,
    fontWeight: "400" as const,
    color: color.onSurfaceVariant,
    lineHeight: 18,
  },
  caption: {
    fontSize: 11,
    fontWeight: "600" as const,
    color: color.onSurfaceVariant,
  },
} as const;

/** @deprecated Prefer `color.*` M3 role names. */
export const brand = {
  seed: color.seed,
  seedSoft: color.primaryContainer,
  seedMuted: color.primary,
  accent: color.accent,
  accentSoft: color.accentContainer,
  ink: color.onSurface,
  inkMuted: color.onSurfaceVariant,
  /** AA-safe on soft cards (surfaceContainer / primaryContainer), not outline. */
  inkFaint: "#5a5b64",
  surface: color.surface,
  surfaceElevated: color.surfaceContainerLow,
  card: color.surfaceContainerLowest,
  border: color.outlineVariant,
  borderSoft: color.outlineVariant,
  neutralSoft: color.surfaceContainerHighest,
  warn: color.warn,
  warnBg: color.warnContainer,
  danger: color.error,
  dangerBg: color.errorContainer,
  ok: color.ok,
  okBg: color.okContainer,
  splash: color.splash,
  shadow: "rgba(27, 27, 31, 0.08)",
} as const;

/** @deprecated Prefer color/brand. */
export const colors = {
  bg: color.surface,
  ink: color.onSurface,
  inkMuted: color.onSurfaceVariant,
  inkFaint: brand.inkFaint,
  card: color.surfaceContainerLowest,
  border: color.outlineVariant,
  accent: color.accent,
  warn: color.warn,
  warnBg: color.warnContainer,
  danger: color.error,
  dangerBg: color.errorContainer,
  ok: color.ok,
  okBg: color.okContainer,
  splash: color.splash,
} as const;
