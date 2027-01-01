# PhoneApprove design system

**System:** [Material Design 3](https://m3.material.io/)  
**Visual reference:** Ontologiql console + brand mark (ink field, copper mark)  
**Generator:** [`@material/material-color-utilities`](https://www.npmjs.com/package/@material/material-color-utilities) `themeFromSourceColor` for the copper accent. Ink `#131719` is near-neutral, so chrome uses that swatch directly.  
**Primary seed:** Console ink `#131719` → ink chrome / surfaces / selection  
**Action accent:** Brand copper `#CC8955` → filled CTAs only  
**Default scheme:** **Light**  
**Native:** `@expo/ui` Host → `seedColor={color.seed}` (ink), `colorScheme="light"`

## Palette intent

| Role | Color | Use |
| --- | --- | --- |
| Primary | Ink | Tabs, selection, filter chips, links, default tonal plates |
| Secondary | Neutral gray | Default icon bubbles, soft chips |
| Accent | Copper | **Actions** — Sign in, Approve, Add, primary filled buttons |
| Warn | Amber | “Needs you” / caution (not copper) |
| Error | Red | Decline / blocked / delete |

Do **not** paint surfaces, cards, and icons in copper tints. Copper is the mark — used when the user commits an action.

## What went wrong before (don’t repeat)

- Hand-rolled dark navy + muddy terracotta containers  
- Orange as MCU primary → peach surfaces + coral cards + rust buttons (three shades of orange)  
- Painting every card/icon with `primaryContainer` / accent containers  
- Hard borders instead of **surface container** tones  

## Color roles (pairs only)

| Role | Use on PhoneApprove |
| --- | --- |
| `surface` | Screen background |
| `surfaceContainerLowest` → `Highest` | Cards / nested plates (tonal depth, **no** heavy border) |
| `onSurface` / `onSurfaceVariant` | Body / meta |
| `primary` / `onPrimary` | Active tab, selected chips, ink filled controls |
| `primaryContainer` / `onPrimaryContainer` | Icon bubbles (ink, app-wide) + one standout plate per screen |
| `secondaryContainer` / `onSecondaryContainer` | Rare secondary plates only |
| `accent` / `onAccent` | Filled action CTAs (Approve, Sign in, …) |
| `accentContainer` / `onAccentContainer` | Rare copper tonal highlight (brand mark, not every card) |
| `warn*` | Needs-you / caution |
| `error*` | Decline / blocked / delete |

Regenerate tokens:

```bash
node scripts/generate-m3-theme.mjs
```

## Component mapping (M3 + brand)

- **Filled action button** → `accent` + `onAccent` (copper)  
- **Selected filter chip** → `primary` + `onPrimary` (ink)  
- **Outlined button** → outline + `primary` label  
- **Card** → `surfaceContainer*` / rare `primaryContainer`, corner `shape.lg` (16)  
- **List leading icon** → `IconBubble` ink  
- **Person / single-select list** → `SelectRow` (radio + quiet tint). Never invert the whole row to filled primary — that reads as a different status. Keys/risk → trailing `Badge` only.  
- **Secondary flow (Ask teammate)** → replace the primary action stack; do not stack a second CTA under Submit / Skip.  
- **Navigation bar** → `surfaceContainerLowest`, active icon `primary`  

## References

- https://m3.material.io/styles/color/roles  
- https://m3.material.io/styles/color/system/how-the-system-works  
- https://developer.android.com/design/ui/mobile/guides/styles/color  
- `apps/dashboard/src/styles/tailwind.css` (`.managed` console tokens)  
