/**
 * Two production builds of apps/www, made in a temporary copy so the checkout stays clean:
 *
 *   shipped  the source as it is, with the settings the public site is built with
 *   open     the same source with one constant changed, so the sign-up form shows
 *
 * There is no setting that opens hosted sign-up, on purpose. The open build edits its
 * own copy of `pricing.ts`, so nothing in the repository or a deploy can turn it on.
 */
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const site = join(repo, "apps/www");
const CLOSED = "export const hostedSelfServeCheckoutOpen = false";

export function openSignup(pricingSource) {
  if (pricingSource.split(CLOSED).length !== 2) {
    throw new Error(
      "Hosted sign-up is no longer closed by `hostedSelfServeCheckoutOpen = false` in apps/www/src/lib/pricing.ts. Review this walk: it should use the real sign-up settings now."
    );
  }
  return pricingSource.replace(CLOSED, CLOSED.replace("false", "true"));
}

/** The settings real hosted sign-up needs, pointed at this machine. */
export function openSignupEnv({ supabaseUrl, anonKey, consoleUrl, checkoutUrl }) {
  return {
    NEXT_PUBLIC_CLAWQL_PRODUCTION_SIGNUP: "1",
    NEXT_PUBLIC_SUPABASE_URL: supabaseUrl,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey,
    NEXT_PUBLIC_CLAWQL_CONSOLE_URL: consoleUrl,
    NEXT_PUBLIC_CLAWQL_SELF_SERVE_CHECKOUT: "1",
    NEXT_PUBLIC_CLAWQL_CHECKOUT_API: `${checkoutUrl}/payments/checkout/session`,
  };
}

function cleanEnv(extra) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("NEXT_PUBLIC_"))
  );
  return { ...env, NEXT_TELEMETRY_DISABLED: "1", ...extra };
}

/** The real build guard must refuse the walk's settings on the unchanged source. */
export function shippedSourceRefusesSignup(env) {
  const run = spawnSync(process.execPath, [join(site, "scripts/assert-signup-build-env.mjs")], {
    env: cleanEnv(env),
    encoding: "utf8",
  });
  return run.status === 1 && /T48/.test(run.stderr);
}

export async function buildWebsites({ workDir, env }) {
  // Outside the repository, or Next.js takes the dashboard's folder as the project root.
  const scratch = await mkdtemp(join(tmpdir(), "ontologiql-website-"));
  const www = join(scratch, "apps/www");
  await cp(site, www, {
    recursive: true,
    filter: (path) => !/\/apps\/www\/(node_modules|\.next|out)(\/|$)/.test(path),
  });
  // The site's build reads files from the repository root, and finds that root by its lockfile.
  for (const path of [
    "package.json",
    "package-lock.json",
    "scripts/install.sh",
    ".cursor/skills",
    "docs/benchmarks",
  ]) {
    await cp(join(repo, path), join(scratch, path), { recursive: true });
  }
  const modules = [join(site, "node_modules"), join(www, "node_modules")];
  const copied = ["-al", "-a"].some((how) => spawnSync("cp", [how, ...modules]).status === 0);
  if (!copied) throw new Error("Run `npm ci` in apps/www first.");

  const build = async (name, extraEnv) => {
    const out = join(workDir, name);
    await rm(join(www, ".next"), { recursive: true, force: true });
    const run = spawnSync("npm", ["run", "build"], {
      cwd: www,
      env: cleanEnv(extraEnv),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (run.status !== 0) throw new Error(`${name} build failed:\n${run.stdout}\n${run.stderr}`);
    await rm(out, { recursive: true, force: true });
    await cp(join(www, "out"), out, { recursive: true });
    return out;
  };

  const shipped = await build("site-shipped", { NEXT_PUBLIC_SITE_URL: "https://clawql.com" });
  const pricing = join(www, "src/lib/pricing.ts");
  await writeFile(pricing, openSignup(await readFile(pricing, "utf8")));
  const open = await build("site-open", env);
  await rm(scratch, { recursive: true, force: true });
  return { shipped, open };
}
