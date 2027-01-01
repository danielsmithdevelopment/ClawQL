# T39 screenshot pass (first local capture)

This note records the first T39 step 8 capture on `main` at `5085f0d01`. It does not change product behavior. Refresh these screens after #1991 and #1994 merge.

Screenshots are PR artifacts under `t39-screenshots/`, not committed binaries. The repo does not store console screenshots in git.

## How the console was run

- Production `next start` of the managed Ontologiql console from this commit.
- Sign-in used a local Supabase `/auth/v1/user` stub and the `clawql-supabase-access-token` cookie. Mock auth was off.
- **New org:** `CLAWQL_MANAGED_DATA_SOURCE=live` and an empty home directory.
- **Busy org:** `CLAWQL_MANAGED_DATA_SOURCE=fixture` (Acme Robotics sample data). Live busy-org stores were not seeded.
- **Admin / member:** stub claims `Org admin` or `Member`. Hosted org records were not created.

Each signed-in page was captured at 380 px, 768 px, and 1440 px, in light and dark, for:

- new org as admin
- new org as member
- busy org as admin
- busy org as member

Public pages (`/login`, `/auth/reset`, `/auth/confirm`, `/agent-chat/guest`) were captured at the same sizes and themes, with no org or role.

## Pages captured

Signed-in routes:

`/`, `/agent-chat`, `/agent-chat/setup`, `/sessions`, `/review`, `/documents`, `/memory`, `/connections`, `/audit`, `/team`, `/usage`, `/devices`, `/local-inference`, `/local-inference/pair`, `/settings`, `/profile`, `/secrets`, `/skills`, `/gateway`, `/automations`, `/console/audit`, `/invite`

That is 552 screenshots: 528 signed-in and 24 public. Every capture returned HTTP 200. None redirected to sign-in.

## What this pass could not show

- Screens after #1991 and #1994 land.
- A live busy org with real team, usage, billing, Vault, or Stripe data.
- Hosted membership. On the live new org, Team, Usage, and Settings often show the load error because the stub org has no org record. Busy-org member Team also failed to load the roster (403) while busy-org admin Team showed sample data.
- Loading, offline, and a 500-message Agent Chat thread. Those states were outside this first matrix. Some error states appeared on their own when a live API failed.
- Real sign-in, a real phone keyboard, and a deployed Cloud org.

## Review notes from the captured screens

These are observations for the later reviewer list. They were not fixed in this pass.

- The desktop sidebar wordmark and the sign-in card still say ClawQL. The phone header says Ontologiql Cloud.
- New-org Home greets the owner as “Welcome back, Empty”.
- Busy-org Team at 768 px clips the last table columns.
- Busy-org fixture pages still show the first-run checklist at 0 of 5.
