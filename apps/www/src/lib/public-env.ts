/** Settings by name. `process.env` and plain test objects both fit. */
export type PublicEnv = { readonly [name: string]: string | undefined }

/**
 * Next.js puts a `NEXT_PUBLIC_` setting into browser code only where the full
 * `process.env.NEXT_PUBLIC_…` name is written out. Reading it any other way, such as
 * `env.NEXT_PUBLIC_…` when the default is a copy of `process.env`, works on the server
 * and in tests but is always undefined in a visitor's browser.
 */
export const publicEnv: PublicEnv = {
  NEXT_PUBLIC_BASE_PATH: process.env.NEXT_PUBLIC_BASE_PATH,
  NEXT_PUBLIC_CLAWQL_CHECKOUT_API: process.env.NEXT_PUBLIC_CLAWQL_CHECKOUT_API,
  NEXT_PUBLIC_CLAWQL_CONSOLE_URL: process.env.NEXT_PUBLIC_CLAWQL_CONSOLE_URL,
  NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP: process.env.NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP,
  NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT: process.env.NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT,
  NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
}
