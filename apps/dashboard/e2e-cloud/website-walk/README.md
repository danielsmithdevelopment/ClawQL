# Website to cited answer (T34)

One browser goes from the website to a cited answer about a PDF, the way a new customer
would. It uses production builds and on-screen controls only.

1. Website: **Get started**, then create an account.
2. Test stand-in for plan choice and payment (see below).
3. Console: sign in and land on the first-run checklist.
4. Checklist: add a model key, choose where documents may go, upload a PDF.
5. Ask a question whose answer is only on page 3 of that PDF.
6. Check that the reply finished, has the answer word and cites page 3.
7. Open the citation and check that page 3 of the PDF shows with the passage marked.

The answer word is new on every run.

## Status: the website part does not pass yet

`run.mjs` starts at the website and fails at step 1. Even with sign-up open and every
setting present, visitors get the request form, because the site's sign-up settings never
reach the browser. Behind that, the site's Content-Security-Policy blocks the form's calls to
sign-in and checkout. Both need changes in `apps/www`.

`run.mjs --console` skips step 1. It makes the account with the same requests the
sign-up form would send, then does steps 2 to 7 in the browser. A pass says nothing about
website sign-up. Pull requests and `main` run this part.

## What is real

- The website is a production export, served with the headers from its own `_headers` file.
- The console and gateway are the production images. No harness or mock flags.
- Sign-in is a local Supabase Auth server. Docling reads the PDF in its own container.
- The model provider is a fake. It answers only from the notes in the request and cites
  the note it used, so a wrong page gives a wrong answer.

## What is not covered

- **Choosing a plan and paying with Stripe.** There are no approved prices (T48).
  `lib/checkout-stand-in.mjs` takes the place of that page. It first sends the request to the real
  checkout, which must refuse to sell a plan. Then the gateway makes the organization on
  the `internal` plan with the code Stripe's webhook runs.
- **Confirming the email address.** The local Auth server confirms new accounts at once.
- Google sign-in, sign-in links and company single sign-on.

## Hosted sign-up stays closed

There is no setting that opens it. The walk builds the website twice: once unchanged,
to check that visitors get the request form, and once from a temporary copy with
`hostedSelfServeCheckoutOpen` changed to `true`. When T48 opens sign-up for real, the
walk stops with a message to switch to the real settings and Stripe test checkout.

## Run it

Needs Docker, `npm ci` in `apps/www` and `apps/dashboard`, and Playwright's Chromium.
It shares containers and ports with the launch journey, so run one at a time.

```bash
bash apps/dashboard/e2e-cloud/website-walk/boot.sh
export CLAWQL_ALLOW_TEST_INTERNAL_ORG=1
node apps/dashboard/e2e-cloud/website-walk/run.mjs             # the whole walk
node apps/dashboard/e2e-cloud/website-walk/run.mjs --console   # without website sign-up
```

Set `CLAWQL_JOURNEY_SKIP_BUILD=1` to reuse images and `CLAWQL_WALK_SKIP_SITE_BUILD=1` to
reuse the websites. Results and the recording are in `results/`.
