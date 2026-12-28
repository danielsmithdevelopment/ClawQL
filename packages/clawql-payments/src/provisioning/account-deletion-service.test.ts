import type { Dirent } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IdentityStoreService,
  IssuedApiKeyStoreService,
  identityStoreLiveLayer,
} from "clawql-auth";
import { AuditLive, resetDefaultAuditRingBufferForTests } from "clawql-core";
import { SupabaseAuthError, SupabaseAuthService } from "clawql-supabase";
import { listPaymentAuditEntries, resetPaymentAuditStoreForTests } from "../audit/worm.js";
import { lokiPushLiveLayer } from "../audit/loki.js";
import { paymentsConfigLiveLayer } from "../config/payments-config-service.js";
import { resolveClawqlHome, resolveOrgCreditsPath } from "../config/paths.js";
import {
  getOrg,
  getOrgEffect,
  orgCreditsLiveLayer,
  resetOrgCreditsForTests,
  OrgCreditsService,
} from "../credits/org.js";
import { CreditsLedgerService } from "../credits/ledger.js";
import { paymentAuditLiveLayer } from "../plugin/payment-audit-service.js";
import {
  resetPaymentsEffectRuntimeForTests,
  runPaymentsEffect,
} from "../runtime/payments-effect-runtime.js";
import { stripeBillingLiveLayer, StripeBillingService } from "../stripe/stripe-billing-service.js";
import { stripeClientLiveLayer } from "../stripe/stripe-client-service.js";
import { StripeApiError } from "../stripe/stripe-errors.js";
import {
  AccountDeletionError,
  AccountDeletionIncompleteError,
  AccountDeletionService,
  accountDeletionLiveLayer,
  PENDING_ORG_WIPE_TTL_MS,
  purgeNatsOrgEventsBestEffortEffect,
  resolveOrgDataRootEffect,
  sweepExpiredPendingOrgWipesEffect,
} from "./index.js";
import {
  AccountDeletionJobStoreError,
  AccountDeletionJobStoreService,
  accountDeletionJobStoreLiveLayer,
  emptyAccountDeletionStepsEffect,
} from "./account-deletion-job-store.js";
import { issuedApiKeyStoreLiveLayer, ProvisionOrgService } from "./provision-org-service.js";

async function collectPathsWithNeedle(
  root: string,
  needle: string,
  skipRelPrefixes: readonly string[]
): Promise<string[]> {
  const hits: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    if (skipRelPrefixes.some((p) => rel === p || rel.startsWith(`${p}/`))) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (skipRelPrefixes.some((p) => nextRel === p || nextRel.startsWith(`${p}/`))) continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.includes(needle)) hits.push(nextRel);
        await walk(abs, nextRel);
        continue;
      }
      if (ent.name.includes(needle)) hits.push(nextRel);
      try {
        const body = await readFile(abs, "utf8");
        if (body.includes(needle)) hits.push(nextRel);
      } catch {
        /* binary / unreadable */
      }
    }
  };
  await walk(root, "");
  return hits;
}

const supabaseDeleteStubLayer = (): Layer.Layer<SupabaseAuthService> =>
  Layer.succeed(
    SupabaseAuthService,
    SupabaseAuthService.of({
      verifyAccessToken: () => Effect.fail(new SupabaseAuthError({ reason: "unused" })),
      signUpWithPassword: () => Effect.fail(new SupabaseAuthError({ reason: "unused" })),
      signInWithPassword: () => Effect.fail(new SupabaseAuthError({ reason: "unused" })),
      deleteAuthUser: () => Effect.void,
      sessionAuthenticatedAtSeconds: () => Effect.succeed(undefined),
      assertRecentAuthentication: () => Effect.void,
    })
  );

const stripeDeleteLayer = (
  deleteCustomer: (customerId: string) => Effect.Effect<void, StripeApiError>
): Layer.Layer<StripeBillingService> =>
  Layer.succeed(
    StripeBillingService,
    StripeBillingService.of({
      setup: () => Effect.die("unused"),
      createCustomer: () => Effect.die("unused"),
      createSubscription: () => Effect.die("unused"),
      createInvoice: () => Effect.die("unused"),
      createPortalSession: () => Effect.die("unused"),
      createCheckoutSession: () => Effect.die("unused"),
      createCheckoutSessionWithVerifiedUser: () => Effect.die("unused"),
      deleteCustomer,
    })
  );

function testDeletionLayer(
  stripe?: Layer.Layer<StripeBillingService>
): Layer.Layer<
  | AccountDeletionService
  | AccountDeletionJobStoreService
  | IdentityStoreService
  | SupabaseAuthService
> {
  const env = process.env;
  const audit = paymentAuditLiveLayer(env).pipe(
    Layer.provide(Layer.mergeAll(AuditLive, lokiPushLiveLayer(env)))
  );
  const stripeLayer =
    stripe ??
    stripeBillingLiveLayer(env).pipe(
      Layer.provide(Layer.mergeAll(stripeClientLiveLayer(env), paymentsConfigLiveLayer(env)))
    );
  const deps = Layer.mergeAll(
    identityStoreLiveLayer(env),
    orgCreditsLiveLayer(env),
    issuedApiKeyStoreLiveLayer(env),
    audit,
    stripeLayer,
    supabaseDeleteStubLayer(),
    accountDeletionJobStoreLiveLayer(env)
  );
  return Layer.mergeAll(accountDeletionLiveLayer().pipe(Layer.provide(deps)), deps);
}

async function runDeletion<A, E>(
  program: Effect.Effect<
    A,
    E,
    | AccountDeletionService
    | AccountDeletionJobStoreService
    | IdentityStoreService
    | SupabaseAuthService
  >,
  stripe?: Layer.Layer<StripeBillingService>
): Promise<A> {
  const exit = await Effect.runPromiseExit(program.pipe(Effect.provide(testDeletionLayer(stripe))));
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

describe("AccountDeletionService", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-account-del-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_MANAGED_HOSTING = "1";
    process.env.CLAWQL_PAYMENTS_AUDIT_STORE = "memory";
    resetDefaultAuditRingBufferForTests();
    resetPaymentsEffectRuntimeForTests();
    await resetPaymentAuditStoreForTests(process.env);
    await resetOrgCreditsForTests(process.env);
    await runPaymentsEffect(
      Effect.gen(function* () {
        const ledger = yield* CreditsLedgerService;
        yield* ledger.reset();
      })
    );
  });

  afterEach(async () => {
    resetPaymentsEffectRuntimeForTests();
    delete process.env.CLAWQL_HOME;
    delete process.env.CLAWQL_CREDITS_ENABLED;
    delete process.env.CLAWQL_MANAGED_HOSTING;
    delete process.env.CLAWQL_PAYMENTS_AUDIT_STORE;
    await rm(home, { recursive: true, force: true });
  });

  async function provisionUser(): Promise<{ userId: string; orgId: string }> {
    return runPaymentsEffect(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        const user = yield* ids.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: "sb-secret-subject",
          email: "gone@acme.com",
        });
        const svc = yield* ProvisionOrgService;
        const provisioned = yield* svc.provisionOrg({
          orgName: "Delete Co",
          orgId: "deleteco",
          ownerEmail: "gone@acme.com",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "credits_only",
          ownerMemberTenantId: user.userId,
          clawqlUserId: user.userId,
          stripeCustomerId: "cus_secret_customer",
        });
        return { userId: user.userId, orgId: provisioned.orgId };
      })
    );
  }

  it("removes the org and writes hashed WORM refs only once systems complete", async () => {
    const { userId, orgId } = await provisionUser();

    const deleted = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteAccount({ clawqlUserId: userId });
      })
    );

    expect(deleted.status).toBe("completed");
    expect(deleted.wormWritten).toBe(true);
    expect(deleted.jobId).toMatch(/^adj_[a-f0-9]{32}$/);
    expect(deleted.orgsDeleted).toBeGreaterThanOrEqual(1);
    expect(deleted.deletionRef).toMatch(/^[a-f0-9]{64}$/);
    expect(deleted.steps.keys.status).toBe("completed");
    expect(deleted.steps.org.status).toBe("completed");
    expect(deleted.steps.supabase.status).toBe("completed");
    expect(await getOrg(orgId, process.env)).toBeUndefined();

    const leftover = await runPaymentsEffect(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        return yield* ids.getByUserId(userId);
      })
    );
    expect(leftover).toBeUndefined();

    const entries = await listPaymentAuditEntries(20);
    const gone = entries.filter((e) => e.action === "ACCOUNT_DELETED");
    expect(gone).toHaveLength(1);
    const blob = JSON.stringify(gone[0]);
    expect(blob).not.toContain("sb-secret-subject");
    expect(blob).not.toContain("cus_secret_customer");
    expect(blob).not.toContain("gone@acme.com");
    expect(gone[0]?.payload.tenant_id).toMatch(/^deletion_job:adj_/);

    const resumed = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.resumeDeletion(deleted.jobId);
      })
    );
    expect(resumed.status).toBe("completed");
    expect(resumed.wormWritten).toBe(true);
    expect(
      (await listPaymentAuditEntries(20)).filter((e) => e.action === "ACCOUNT_DELETED")
    ).toHaveLength(1);
  });

  it("records a resumable job when Stripe fails and retries remaining steps idempotently", async () => {
    const { userId, orgId } = await provisionUser();
    let stripeCalls = 0;
    const failingStripe = stripeDeleteLayer(() => {
      stripeCalls += 1;
      if (stripeCalls === 1) {
        return Effect.fail(new StripeApiError({ reason: "simulated stripe outage" }));
      }
      return Effect.void;
    });

    await expect(
      runDeletion(
        Effect.gen(function* () {
          const del = yield* AccountDeletionService;
          return yield* del.deleteAccount({ clawqlUserId: userId });
        }),
        failingStripe
      )
    ).rejects.toBeInstanceOf(AccountDeletionIncompleteError);

    const open = await runDeletion(
      Effect.gen(function* () {
        const store = yield* AccountDeletionJobStoreService;
        return yield* store.findOpenByUserId(userId);
      }),
      failingStripe
    );
    expect(open).toBeTruthy();
    expect(open?.steps.stripe.status).toBe("failed");
    expect(open?.steps.supabase.status).toBe("pending");
    expect(open?.wormWritten).toBe(false);
    expect(await getOrg(orgId, process.env)).toBeUndefined();

    const stillThere = await runPaymentsEffect(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        return yield* ids.getByUserId(userId);
      })
    );
    expect(stillThere).toBeTruthy();
    expect((await listPaymentAuditEntries(20)).some((e) => e.action === "ACCOUNT_DELETED")).toBe(
      false
    );

    const completed = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.resumeDeletion(open!.jobId);
      }),
      failingStripe
    );
    expect(completed.status).toBe("completed");
    expect(completed.wormWritten).toBe(true);
    expect(completed.steps.stripe.status).toBe("completed");
    expect(completed.steps.supabase.status).toBe("completed");
    expect(stripeCalls).toBe(2);
    expect(
      (await listPaymentAuditEntries(20)).filter((e) => e.action === "ACCOUNT_DELETED")
    ).toHaveLength(1);

    const leftover = await runPaymentsEffect(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        return yield* ids.getByUserId(userId);
      })
    );
    expect(leftover).toBeUndefined();
  });

  it("deleteOrg erases only the named org and leaves sibling memberships intact", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const { userId, orgId } = await provisionUser();
    const other = await runPaymentsEffect(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        const user = yield* ids.getByUserId(userId);
        const svc = yield* ProvisionOrgService;
        const provisioned = yield* svc.provisionOrg({
          orgName: "Client Co",
          orgId: "clientco",
          ownerEmail: "gone@acme.com",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "credits_only",
          ownerMemberTenantId: userId,
          clawqlUserId: userId,
          stripeCustomerId: "cus_client_other",
        });
        yield* ids.recordOrgId({ userId, orgId: provisioned.orgId });
        return { orgId: provisioned.orgId, user };
      })
    );

    const deleted = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteOrg({ clawqlUserId: userId, orgId });
      })
    );

    expect(deleted.status).toBe("completed");
    expect(deleted.orgsDeleted).toBe(1);
    expect(await getOrg(orgId, process.env)).toBeUndefined();
    expect(await getOrg(other.orgId, process.env)).toBeTruthy();

    const stillThere = await runPaymentsEffect(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        return yield* ids.getByUserId(userId);
      })
    );
    expect(stillThere).toBeTruthy();
    expect(stillThere?.orgIds).not.toContain(orgId);
    expect(stillThere?.orgIds.map((id) => id.toLowerCase())).toContain(other.orgId.toLowerCase());
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });

  it("deleteOrg unlinks the org from every identity that listed it", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const { userId, orgId } = await provisionUser();
    const teammateId = await runPaymentsEffect(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        const teammate = yield* ids.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: "sb-teammate-unlink",
          email: "teammate@acme.com",
        });
        const credits = yield* OrgCreditsService;
        yield* credits.addMember({
          orgId,
          memberTenantId: teammate.userId,
          actorTenantId: userId,
          orgRole: "member",
          allocationRoleId: "employee",
          bypassSeatCheck: true,
        });
        yield* ids.recordOrgId({ userId: teammate.userId, orgId });
        return teammate.userId;
      })
    );

    await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteOrg({ clawqlUserId: userId, orgId });
      })
    );

    const after = await runPaymentsEffect(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        const admin = yield* ids.getByUserId(userId);
        const teammate = yield* ids.getByUserId(teammateId);
        return { admin, teammate };
      })
    );
    expect(after.admin).toBeTruthy();
    expect(after.teammate).toBeTruthy();
    expect(after.admin?.orgIds.map((id) => id.toLowerCase())).not.toContain(orgId.toLowerCase());
    expect(after.teammate?.orgIds.map((id) => id.toLowerCase())).not.toContain(orgId.toLowerCase());
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });

  it("deleteOrg revokes every org key, not only the requester's", async () => {
    const { userId, orgId } = await provisionUser();
    await runPaymentsEffect(
      Effect.gen(function* () {
        const keys = yield* IssuedApiKeyStoreService;
        yield* keys.issue({
          subjectId: "usr_other_member",
          orgId,
          role: "member",
          scope: ["mcp"],
          label: "other-member",
        });
      })
    );

    await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteOrg({ clawqlUserId: userId, orgId });
      })
    );

    const leftover = await runPaymentsEffect(
      Effect.gen(function* () {
        const keys = yield* IssuedApiKeyStoreService;
        return yield* keys.listActive({ orgId });
      })
    );
    expect(leftover).toHaveLength(0);
  });

  it("keeps a blocked org-home wipe resumable and finishes after the folder is writable", async () => {
    const { userId, orgId } = await provisionUser();
    const orgRoot = await Effect.runPromise(resolveOrgDataRootEffect({ orgId, env: process.env }));
    const memoryDir = join(orgRoot, "Memory");
    await mkdir(memoryDir, { recursive: true });
    await writeFile(join(memoryDir, "blocked.md"), "blocked\n", "utf8");
    await chmod(memoryDir, 0o000);

    const failed = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteOrg({ clawqlUserId: userId, orgId });
      })
    ).then(
      () => null,
      (err: unknown) => err
    );
    expect(failed).toBeInstanceOf(AccountDeletionIncompleteError);
    const job = (failed as AccountDeletionIncompleteError).job;
    expect(job.steps.vault.status).toBe("failed");
    expect(job.wormWritten).toBe(false);

    await chmod(memoryDir, 0o755);
    const resumed = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.resumeDeletion(job.jobId);
      })
    );
    expect(resumed.status).toBe("completed");
    expect(resumed.wormWritten).toBe(true);
    expect(await getOrg(orgId, process.env)).toBeUndefined();
  });

  it("refuses path-escape org ids before wipe", async () => {
    const exit = await Effect.runPromiseExit(
      resolveOrgDataRootEffect({ orgId: "../etc", env: process.env })
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("DEL-12: a deletion job that holds a path-escape org id is refused and touches nothing outside its folder", async () => {
    const { userId } = await provisionUser();
    // The home sits in its own parent, so files next to it can be watched as well.
    const parent = await mkdtemp(join(tmpdir(), "clawql-del-escape-"));
    process.env.CLAWQL_HOME = join(parent, "home");
    const watched = [
      join(parent, "victim", "keep.txt"),
      join(parent, "home", "orgs", "sibling", "Memory", "keep.md"),
      join(parent, "home", "agents", "registry", "keep.json"),
      join(parent, "home", "network", "registry", "keep.json"),
      join(parent, "home", "vault", "keep.json"),
    ];
    for (const file of watched) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "must stay", "utf8");
    }

    const now = new Date().toISOString();
    const escapes = [
      "../../victim",
      "..",
      "../sibling",
      "sibling/Memory",
      "/etc",
      "a/../../../victim",
      join(parent, "victim"),
    ];
    for (const [i, orgId] of escapes.entries()) {
      const jobId = `adj_${String(i).padStart(32, "0")}`;
      const outcome = await runDeletion(
        Effect.gen(function* () {
          const jobs = yield* AccountDeletionJobStoreService;
          yield* jobs.create({
            jobId,
            clawqlUserId: userId,
            status: "pending",
            scope: "org",
            orgIds: [orgId],
            leaveOrgIds: [],
            stripeCustomerIds: [],
            supabaseSubjects: [],
            // Everything before the wipe is done, so the job goes straight to it.
            steps: {
              ...(yield* emptyAccountDeletionStepsEffect()),
              runners: { status: "completed" },
              oauth: { status: "completed" },
              keys: { status: "completed" },
              org: { status: "completed" },
              stripe: { status: "completed" },
            },
            identityDeleted: false,
            wormWritten: false,
            createdAt: now,
            updatedAt: now,
          });
          const del = yield* AccountDeletionService;
          const result = yield* Effect.result(del.resumeDeletion(jobId));
          return { result, job: yield* jobs.get(jobId) };
        })
      );
      expect(outcome.result._tag, orgId).toBe("Failure");
      const failure = (outcome.result as { failure: { reason: string } }).failure;
      expect(failure.reason, orgId).toMatch(/orgId must|org id/i);
      expect(outcome.job, orgId).toMatchObject({
        status: "failed",
        wormWritten: false,
        steps: { vault: { status: "failed" } },
      });
      for (const file of watched) {
        expect(await readFile(file, "utf8"), `${orgId} -> ${file}`).toBe("must stay");
      }
    }
    await rm(parent, { recursive: true, force: true });
  });

  it("after org delete, no org id remains under CLAWQL_HOME (except retained WORM/job metadata)", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const { userId, orgId } = await provisionUser();
    const home = resolveClawqlHome(process.env);
    const orgRoot = await Effect.runPromise(resolveOrgDataRootEffect({ orgId, env: process.env }));
    const memoryDir = join(orgRoot, "Memory");
    await mkdir(memoryDir, { recursive: true });
    await writeFile(join(memoryDir, "secret-slug-note.md"), `# note for ${orgId}\n`, "utf8");
    await writeFile(join(orgRoot, "memory.db"), `sqlite:${orgId}`, "utf8");
    await mkdir(join(home, "agents", "registry", "orgs", orgId), { recursive: true });
    await writeFile(
      join(home, "agents", "registry", "orgs", orgId, "instances.json"),
      JSON.stringify({ version: 1, instances: { a1: { orgId } } }),
      "utf8"
    );
    await mkdir(join(home, "network", "registry", "orgs", orgId), { recursive: true });
    await writeFile(
      join(home, "network", "registry", "orgs", orgId, "gateways.json"),
      JSON.stringify({ version: 1, gateways: { g1: { orgId } } }),
      "utf8"
    );

    await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteOrg({ clawqlUserId: userId, orgId });
      })
    );

    expect(await getOrg(orgId, process.env)).toBeUndefined();
    const creditsRaw = await readFile(resolveOrgCreditsPath(process.env), "utf8");
    expect(creditsRaw).not.toContain(orgId);

    const hits = await collectPathsWithNeedle(home, orgId, [
      "Payments/audit.jsonl",
      "Payments/audit.meta.json",
      "Auth/account-deletion-jobs.json",
      ".clawql/backup-erasure-tombstones.json",
    ]);
    expect(hits).toEqual([]);
    const tombstonesRaw = await readFile(
      join(home, ".clawql", "backup-erasure-tombstones.json"),
      "utf8"
    );
    const tombstones = JSON.parse(tombstonesRaw) as {
      entries: Array<{ kind: string; orgId?: string }>;
    };
    expect(tombstones.entries.some((e) => e.kind === "org" && e.orgId === orgId)).toBe(true);
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });

  it("deleteAccount refuses when sole billing admin still has active teammates", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const { userId } = await provisionUser();
    await runPaymentsEffect(
      Effect.gen(function* () {
        const credits = yield* OrgCreditsService;
        yield* credits.addMember({
          orgId: "deleteco",
          memberTenantId: "usr_teammate",
          actorTenantId: userId,
          orgRole: "member",
          allocationRoleId: "employee",
          bypassSeatCheck: true,
        });
      })
    );

    await expect(
      runDeletion(
        Effect.gen(function* () {
          const del = yield* AccountDeletionService;
          return yield* del.deleteAccount({ clawqlUserId: userId });
        })
      )
    ).rejects.toBeInstanceOf(AccountDeletionError);

    expect(await getOrg("deleteco", process.env)).toBeTruthy();
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });

  it("deleteAccount refuses when billingAdminTenantIds lists the user without a members[] entry", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const { userId, orgId } = await provisionUser();
    await runPaymentsEffect(
      Effect.gen(function* () {
        const credits = yield* OrgCreditsService;
        yield* credits.addMember({
          orgId,
          memberTenantId: "usr_teammate_keep",
          actorTenantId: userId,
          orgRole: "member",
          allocationRoleId: "employee",
          bypassSeatCheck: true,
        });
      })
    );

    // Simulate inconsistent store: still billing admin, membership row removed.
    const creditsPath = resolveOrgCreditsPath(process.env);
    const file = JSON.parse(await readFile(creditsPath, "utf8")) as {
      version: 1;
      orgs: Record<
        string,
        {
          billingAdminTenantIds: string[];
          members: Array<{ memberTenantId: string }>;
        }
      >;
    };
    const org = file.orgs[orgId.toLowerCase()];
    expect(org).toBeTruthy();
    expect(org!.billingAdminTenantIds).toContain(userId);
    org!.members = org!.members.filter((m) => m.memberTenantId !== userId);
    expect(org!.members.some((m) => m.memberTenantId === userId)).toBe(false);
    await writeFile(creditsPath, JSON.stringify(file, null, 2), "utf8");

    const err = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteAccount({ clawqlUserId: userId });
      })
    ).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(AccountDeletionError);
    expect(String((err as AccountDeletionError).reason)).toMatch(/without a membership record/i);
    expect(await getOrg(orgId, process.env)).toBeTruthy();
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });

  it("deleteAccount destroys only sole-owner orgs and leaves multi-admin orgs", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const { userId, orgId } = await provisionUser();
    const shared = await runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        const provisioned = yield* svc.provisionOrg({
          orgName: "Shared Co",
          orgId: "sharedco",
          ownerEmail: "gone@acme.com",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "credits_only",
          ownerMemberTenantId: userId,
          clawqlUserId: userId,
        });
        const credits = yield* OrgCreditsService;
        const afterAdd = yield* credits.addMember({
          orgId: provisioned.orgId,
          memberTenantId: "usr_co_admin",
          actorTenantId: userId,
          orgRole: "billing_admin",
          allocationRoleId: "staff",
          bypassSeatCheck: true,
        });
        return {
          orgId: provisioned.orgId,
          admins: [...afterAdd.billingAdminTenantIds],
        };
      })
    );
    expect(shared.admins).toContain(userId);
    expect(shared.admins).toContain("usr_co_admin");
    expect(shared.admins.length).toBeGreaterThanOrEqual(2);

    const result = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteAccount({ clawqlUserId: userId });
      })
    );
    expect(result.orgsDeleted).toBe(1);

    expect(await getOrg(orgId, process.env)).toBeUndefined();
    expect(await getOrg(shared.orgId, process.env)).toBeTruthy();
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });

  it("deleteOrg and deleteAccount match a checkout owner by stable user id, not email", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const setup = await runPaymentsEffect(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        const user = yield* ids.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: "sb-checkout-owner",
          email: "owner@checkout.example",
        });
        const stranger = yield* ids.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: "sb-other-account",
          email: "owner@checkout.example",
        });
        const svc = yield* ProvisionOrgService;
        const orgDelete = yield* svc.provisionOrg({
          orgName: "Checkout Delete Co",
          orgId: "checkoutdelete",
          ownerEmail: "owner@checkout.example",
          ownerMemberTenantId: user.userId,
          clawqlUserId: user.userId,
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "credits_only",
        });
        const accountDelete = yield* svc.provisionOrg({
          orgName: "Checkout Account Co",
          orgId: "checkoutaccount",
          ownerEmail: "owner@checkout.example",
          supabaseSubject: "sb-checkout-owner",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "credits_only",
        });
        const slugOnly = yield* svc.provisionOrg({
          orgName: "Slug Only Co",
          orgId: "slugonly",
          ownerEmail: "owner@checkout.example",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "credits_only",
        });
        return {
          userId: user.userId,
          strangerId: stranger.userId,
          orgDeleteId: orgDelete.orgId,
          accountDeleteId: accountDelete.orgId,
          slugOnlyId: slugOnly.orgId,
          memberTenantId: (yield* getOrgEffect(orgDelete.orgId))?.members[0]?.memberTenantId,
          accountMemberTenantId: (yield* getOrgEffect(accountDelete.orgId))?.members[0]
            ?.memberTenantId,
          slugMemberTenantId: (yield* getOrgEffect(slugOnly.orgId))?.members[0]?.memberTenantId,
        };
      })
    );
    expect(setup.memberTenantId).toBe(setup.userId);
    expect(setup.accountMemberTenantId).toBe(setup.userId);
    expect(setup.slugMemberTenantId).toBe("slugonly:owner");

    await expect(
      runDeletion(
        Effect.gen(function* () {
          const del = yield* AccountDeletionService;
          return yield* del.deleteOrg({ clawqlUserId: setup.strangerId, orgId: setup.orgDeleteId });
        })
      )
    ).rejects.toMatchObject({
      reason: "only a billing admin can delete this organization",
    });
    expect(await getOrg(setup.orgDeleteId, process.env)).toBeTruthy();

    const deletedOrg = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteOrg({ clawqlUserId: setup.userId, orgId: setup.orgDeleteId });
      })
    );
    expect(deletedOrg.status).toBe("completed");
    expect(deletedOrg.registryCoverage.registryVersion).toBeTruthy();
    expect(deletedOrg.registryCoverage.executedStoreIds).toContain("state.org.api_keys");
    expect(deletedOrg.registryCoverage.executedStoreIds).toContain("state.org.org_credits");
    expect(deletedOrg.registryCoverage.executedStoreIds).toContain("pg.clawql_state");
    expect(deletedOrg.registryCoverage.executedStoreIds).toContain("fs.memory_notes");
    expect(deletedOrg.registryCoverage.executedStoreIds).toContain("vault.hashicorp_audit_key");
    expect(deletedOrg.registryCoverage.executedStoreIds).toContain("pg.clawql_audit_chain");
    expect(deletedOrg.registryCoverage.keptWithDisclosureIds).toContain("pg.payments_audit_worm");
    expect(deletedOrg.registryCoverage.immutableTombstoneReplayIds).toContain(
      "obj.daily_encrypted_backups"
    );
    expect(await getOrg(setup.orgDeleteId, process.env)).toBeUndefined();

    const deletedAccount = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteAccount({ clawqlUserId: setup.userId });
      })
    );
    expect(deletedAccount.status).toBe("completed");
    expect(deletedAccount.orgsDeleted).toBeGreaterThanOrEqual(1);
    expect(await getOrg(setup.accountDeleteId, process.env)).toBeUndefined();
    expect(await getOrg(setup.slugOnlyId, process.env)).toBeTruthy();
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });

  it("T35-3: live org deletion scrubs all system-state gaps, scrubs completed job PII, and enforces sole-member confirmation when requested", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const { userId, orgId } = await provisionUser();
    // Seed system-level stores for orgId and a sibling org.
    await mkdir(join(home, "Dashboard", "runner-channel-watch"), { recursive: true });
    await mkdir(join(home, "idp-archive", orgId, "objects", "d1"), { recursive: true });
    await mkdir(join(home, "idp-archive", "keeporg", "objects", "d2"), { recursive: true });
    await mkdir(join(home, "Payments", "credits-balances"), { recursive: true });
    await mkdir(join(home, "Payments", "credits-transfers"), { recursive: true });
    await mkdir(join(home, "Payments", "credits-history", orgId), { recursive: true });
    await writeFile(
      join(home, "Dashboard", "runner-channel-watch", "rnr_1111111111111111.json"),
      JSON.stringify({ orgId, runnerId: "rnr_1111111111111111" })
    );
    await writeFile(
      join(home, "Dashboard", "agent-chat-automation-index.json"),
      JSON.stringify({
        version: 1,
        entries: [
          { tokenHash: "gone", orgId, automationId: "aut_1" },
          { tokenHash: "keep", orgId: "keeporg", automationId: "aut_2" },
        ],
      })
    );
    await writeFile(join(home, "idp-archive", orgId, "objects", "d1", "extracted.md"), "SECRET");
    await writeFile(join(home, "idp-archive", "keeporg", "objects", "d2", "extracted.md"), "KEEP");
    await writeFile(join(home, "Payments", "credits-balances", `${orgId}.json`), "{}");
    await writeFile(join(home, "Payments", "credits-transfers", `${orgId}.json`), "{}");
    await writeFile(join(home, "Payments", "credits-history", orgId, "2026-12.json"), "{}");
    await writeFile(
      join(home, "Payments", "org-team-invites.json"),
      JSON.stringify({
        version: 1,
        invites: {
          inv_gone: { inviteId: "inv_gone", orgId, email: "invitee@deleted.example" },
          inv_keep: { inviteId: "inv_keep", orgId: "keeporg", email: "invitee@keep.example" },
        },
      })
    );
    await writeFile(
      join(home, "Payments", "usage.json"),
      JSON.stringify({
        records: [
          { tenantId: orgId, month: "2026-12", inferenceCalls: 9 },
          { tenantId: "keeporg", month: "2026-12", inferenceCalls: 2 },
        ],
        memoryStoredMb: { [orgId]: 30, keeporg: 5 },
      })
    );
    await writeFile(
      join(home, "Payments", "cancelled-org-reminder-claims.json"),
      JSON.stringify({
        version: 1,
        claims: {
          [`${orgId}:1700000000:1`]: { claimedAtUnix: 1700000001, pid: 1, sent: true },
          "keeporg:1700000000:1": { claimedAtUnix: 1700000001, pid: 1, sent: true },
        },
      })
    );

    // 1-person org account deletion refuses when requireSoleOrgConfirmation is true.
    const soleConfirmErr = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteAccount({
          clawqlUserId: userId,
          requireSoleOrgConfirmation: true,
        });
      })
    ).then(
      () => null,
      (e: unknown) => e
    );
    expect(soleConfirmErr).toBeInstanceOf(AccountDeletionError);
    expect((soleConfirmErr as AccountDeletionError).code).toBe(
      "sole_member_company_confirmation_required"
    );

    // Now delete the org and verify every gap is scrubbed and completed job PII is cleared.
    const deleted = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteOrg({ clawqlUserId: userId, orgId });
      }),
      stripeDeleteLayer(() => Effect.void)
    );
    expect(deleted.status).toBe("completed");
    expect(deleted.registryCoverage.executedStoreIds).toContain("pg.pending_executions");
    expect(deleted.registryCoverage.executedStoreIds).toContain("state.sys.runner_channel_watch");
    expect(deleted.registryCoverage.executedStoreIds).toContain("state.sys.idp_archive");
    expect(deleted.registryCoverage.executedStoreIds).toContain("obj.team_vault_sync_bucket");

    const invitesAfter = JSON.parse(
      await readFile(join(home, "Payments", "org-team-invites.json"), "utf8")
    ) as { invites: Record<string, unknown> };
    expect(Object.keys(invitesAfter.invites)).toEqual(["inv_keep"]);

    const usageAfter = JSON.parse(await readFile(join(home, "Payments", "usage.json"), "utf8")) as {
      records: Array<{ tenantId: string }>;
      memoryStoredMb: Record<string, number>;
    };
    expect(usageAfter.records.map((r) => r.tenantId)).toEqual(["keeporg"]);
    expect(usageAfter.memoryStoredMb).toEqual({ keeporg: 5 });

    const autoAfter = JSON.parse(
      await readFile(join(home, "Dashboard", "agent-chat-automation-index.json"), "utf8")
    ) as { entries: Array<{ orgId: string }> };
    expect(autoAfter.entries.map((e) => e.orgId)).toEqual(["keeporg"]);

    const jobsFile = JSON.parse(
      await readFile(join(home, "Auth", "account-deletion-jobs.json"), "utf8")
    ) as {
      jobs: Array<{
        jobId: string;
        status: string;
        stripeCustomerIds: string[];
        supabaseSubjects: string[];
      }>;
    };
    const savedJob = jobsFile.jobs.find((j) => j.jobId === deleted.jobId)!;
    expect(savedJob.status).toBe("completed");
    expect(savedJob.stripeCustomerIds).toEqual([]);
    expect(savedJob.supabaseSubjects).toEqual([]);
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });

  it("T35-3: purgeNatsOrgEventsBestEffortEffect issues $JS.API.STREAM.PURGE.CLAWQL_EVENTS and falls back to 7-day disclosure when unavailable", async () => {
    const calls: Array<{ subject: string; filter: string }> = [];
    const ok = await Effect.runPromise(
      purgeNatsOrgEventsBestEffortEffect({
        orgId: "org_nats_1",
        requestPurge: async (subject, payload) => {
          calls.push({ subject, filter: payload.filter });
          return { success: true, purged: 3 };
        },
      })
    );
    expect(ok.status).toBe("purged");
    expect(ok.purgedCount).toBeGreaterThanOrEqual(6);
    expect(calls[0]?.subject).toBe("$JS.API.STREAM.PURGE.CLAWQL_EVENTS");
    expect(calls.some((c) => c.filter === "clawql.events.*.org_nats_1")).toBe(true);

    // The filters must match the subjects the gateway really uses, and only for this org.
    const matched = (subject: string) =>
      calls.some(({ filter }) =>
        new RegExp(
          `^${filter.replaceAll(".", "\\.").replaceAll("*", "[^.]+").replace(/>$/, ".+")}$`
        ).test(subject)
      );
    for (const event of ["notification.sent", "document.processed", "stream.changed"]) {
      expect(matched(`clawql.events.${event}.org_nats_1`), event).toBe(true);
      expect(matched(`clawql.events.${event}.org_nats_10`), event).toBe(false);
    }

    const unavailable = await Effect.runPromise(
      purgeNatsOrgEventsBestEffortEffect({
        orgId: "org_nats_2",
        requestPurge: async () => {
          throw new Error("connection refused");
        },
      })
    );
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.warning).toMatch(/7 days/);
  });

  it("Review Fix 3: failed authorization precheck does NOT wipe computers or revoke OAuth tokens, and a failed runners step stays incomplete and retries", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const { userId, orgId } = await provisionUser();
    const stranger = await runPaymentsEffect(
      Effect.gen(function* () {
        const ids = yield* IdentityStoreService;
        return yield* ids.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: "sub_stranger_fix3",
          email: "stranger@acme.com",
        });
      })
    );

    // Seed a paired computer and an OAuth connection in the org.
    const runnersDir = join(home, "orgs", orgId, "Dashboard");
    const connsDir = join(home, "orgs", orgId, "Connections");
    const vaultDir = join(home, "orgs", orgId, "vault");
    await mkdir(runnersDir, { recursive: true });
    await mkdir(connsDir, { recursive: true });
    await mkdir(vaultDir, { recursive: true });
    const runnerId = "rnr_1234567890abcdef";
    const runnersPath = join(runnersDir, "runners.json");
    const validRunnersBody = JSON.stringify({
      runners: [
        {
          id: runnerId,
          ownerUserId: userId,
          label: "CEO Laptop",
          platform: "darwin",
          tokenHash: "a".repeat(64),
          createdAt: new Date().toISOString(),
          lastSeenAt: new Date(Date.now() - 10 * 60_000).toISOString(),
          revokedAt: null,
          capabilities: null,
        },
      ],
      pairingCodes: [],
    });
    await writeFile(runnersPath, validRunnersBody, "utf8");
    await writeFile(
      join(connsDir, "accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "acc_slack_1",
            connectionId: "slack",
            providerId: "slack",
            handle: "Acme Slack",
            ownership: "org",
            authMethod: "oauth_code",
            lastFour: "9999",
            status: "connected",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            createdByUserId: userId,
          },
        ],
      }),
      "utf8"
    );

    const upstreamCalls: string[] = [];
    const trackingFetch: typeof fetch = async (input) => {
      upstreamCalls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    // 1. Unauthorized caller fails precheck -> ZERO pending wipes written, runners NOT revoked, ZERO OAuth revoke calls!
    await expect(
      runDeletion(
        Effect.gen(function* () {
          const del = yield* AccountDeletionService;
          return yield* del.deleteOrg({
            clawqlUserId: stranger.userId,
            orgId,
            fetchImpl: trackingFetch,
          });
        })
      )
    ).rejects.toBeInstanceOf(AccountDeletionError);

    expect(upstreamCalls).toHaveLength(0);
    await expect(
      readFile(join(home, "Dashboard", "runner-pending-org-wipe", `${runnerId}.json`), "utf8")
    ).rejects.toThrow();
    const runnersAfterRefusal = JSON.parse(await readFile(runnersPath, "utf8")) as {
      runners: Array<{ revokedAt: string | null }>;
    };
    expect(runnersAfterRefusal.runners[0]?.revokedAt).toBeNull();

    // 2. Corrupt runners.json -> durable `runners` step FAILS (not swallowed!), job stays incomplete & resumable.
    await writeFile(runnersPath, "{corrupt-json", "utf8");
    const incompleteErr = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteOrg({
          clawqlUserId: userId,
          orgId,
          fetchImpl: trackingFetch,
        });
      }),
      stripeDeleteLayer(() => Effect.void)
    ).then(
      () => null,
      (e: unknown) => e
    );
    expect(incompleteErr).toBeInstanceOf(AccountDeletionIncompleteError);
    const failedJob = (incompleteErr as AccountDeletionIncompleteError).job;
    expect(failedJob.status).toBe("failed");
    expect(failedJob.steps.runners.status).toBe("failed");
    expect(failedJob.wormWritten).toBe(false);

    // 3. Fix runners.json and resume -> runners step completes, pending wipe written, computer reported "waiting to connect".
    await writeFile(runnersPath, validRunnersBody, "utf8");
    const resumed = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.resumeDeletion(failedJob.jobId);
      }),
      stripeDeleteLayer(() => Effect.void)
    );
    expect(resumed.status).toBe("completed");
    expect(resumed.runnersRevoked).toBe(1);
    expect(resumed.computers).toEqual([
      { runnerId, label: "CEO Laptop", status: "waiting to connect" },
    ]);
    const pendingWipe = JSON.parse(
      await readFile(join(home, "Dashboard", "runner-pending-org-wipe", `${runnerId}.json`), "utf8")
    ) as Record<string, unknown>;
    expect(String(pendingWipe.commandId)).toMatch(/^cmd_wipe_/);
    expect("label" in pendingWipe).toBe(false);
    expect(Date.parse(String(pendingWipe.expiresAt))).toBeGreaterThan(
      Date.now() + 300 * 86_400_000
    );
    const savedJobsRaw = await readFile(join(home, "Auth", "account-deletion-jobs.json"), "utf8");
    expect(savedJobsRaw).not.toContain("CEO Laptop");
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });

  it("Review Fix 8: sweepExpiredPendingOrgWipesEffect removes pending wipes older than 12 months (365d), keeps younger ones, and strips legacy label", async () => {
    const wipeDir = join(home, "Dashboard", "runner-pending-org-wipe");
    await mkdir(wipeDir, { recursive: true });
    const nowMs = Date.parse("2026-12-27T12:00:00.000Z");
    const oldCreated = new Date(nowMs - PENDING_ORG_WIPE_TTL_MS - 60_000).toISOString();
    const oldExpires = new Date(nowMs - 60_000).toISOString();
    const youngCreated = new Date(nowMs - 10 * 86_400_000).toISOString();
    const youngExpires = new Date(nowMs + 355 * 86_400_000).toISOString();

    await writeFile(
      join(wipeDir, "rnr_1111111111111111.json"),
      JSON.stringify({
        version: 1,
        runnerId: "rnr_1111111111111111",
        orgId: "org_old",
        createdAt: oldCreated,
        expiresAt: oldExpires,
      }),
      "utf8"
    );
    await writeFile(
      join(wipeDir, "rnr_2222222222222222.json"),
      JSON.stringify({
        version: 1,
        runnerId: "rnr_2222222222222222",
        orgId: "org_young",
        label: "Legacy Personal Laptop",
        createdAt: youngCreated,
        expiresAt: youngExpires,
      }),
      "utf8"
    );

    const swept = await Effect.runPromise(
      sweepExpiredPendingOrgWipesEffect({ nowMs, env: process.env })
    );
    expect(swept.expiredCount).toBe(1);
    expect(swept.removedRunnerIds).toEqual(["rnr_1111111111111111"]);
    await expect(readFile(join(wipeDir, "rnr_1111111111111111.json"), "utf8")).rejects.toThrow();
    const youngAfter = await readFile(join(wipeDir, "rnr_2222222222222222.json"), "utf8");
    expect(youngAfter).toContain("org_young");
    expect(youngAfter).not.toContain("Legacy Personal Laptop");
    expect("label" in (JSON.parse(youngAfter) as Record<string, unknown>)).toBe(false);
  });

  it("#1961 follow-up: persists paired computer list before revoking so retry after crash-before-step-save still returns all computers and their wipe statuses", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const { userId, orgId } = await provisionUser();

    const runnersDir = join(home, "orgs", orgId, "Dashboard");
    await mkdir(runnersDir, { recursive: true });
    const runnersPath = join(runnersDir, "runners.json");
    const onlineRunnerId = "rnr_aaaa1111bbbb2222";
    const offlineRunnerId = "rnr_cccc3333dddd4444";
    const nowIso = new Date().toISOString();
    const offlineSeenIso = new Date(Date.now() - 20 * 60_000).toISOString();
    await writeFile(
      runnersPath,
      JSON.stringify({
        runners: [
          {
            id: onlineRunnerId,
            ownerUserId: userId,
            label: "Online Mac Studio",
            platform: "darwin",
            tokenHash: "1".repeat(64),
            createdAt: nowIso,
            lastSeenAt: nowIso,
            revokedAt: null,
            capabilities: null,
          },
          {
            id: offlineRunnerId,
            ownerUserId: userId,
            label: "Offline Laptop",
            platform: "darwin",
            tokenHash: "2".repeat(64),
            createdAt: nowIso,
            lastSeenAt: offlineSeenIso,
            revokedAt: null,
            capabilities: null,
          },
        ],
        pairingCodes: [],
      }),
      "utf8"
    );

    // Build a test layer whose job store simulates a server crash RIGHT AFTER
    // revoking computers and BEFORE saving the completed `runners` step!
    const env = process.env;
    const baseJobsLayer = accountDeletionJobStoreLiveLayer(env);
    let crashedOnRunnersComplete = false;
    const crashingJobsLayer = Layer.effect(
      AccountDeletionJobStoreService,
      Effect.gen(function* () {
        const inner = yield* AccountDeletionJobStoreService;
        return AccountDeletionJobStoreService.of({
          ...inner,
          save: (job) => {
            if (!crashedOnRunnersComplete && job.steps.runners.status === "completed") {
              crashedOnRunnersComplete = true;
              return Effect.fail(
                new AccountDeletionJobStoreError({
                  reason: "simulated server crash after revoking computers before saving step",
                })
              );
            }
            return inner.save(job);
          },
        });
      })
    ).pipe(Layer.provide(baseJobsLayer));

    const audit = paymentAuditLiveLayer(env).pipe(
      Layer.provide(Layer.mergeAll(AuditLive, lokiPushLiveLayer(env)))
    );
    const crashingDeps = Layer.mergeAll(
      identityStoreLiveLayer(env),
      orgCreditsLiveLayer(env),
      issuedApiKeyStoreLiveLayer(env),
      audit,
      stripeDeleteLayer(() => Effect.void),
      supabaseDeleteStubLayer(),
      crashingJobsLayer
    );
    const crashingLayer = Layer.mergeAll(
      accountDeletionLiveLayer().pipe(Layer.provide(crashingDeps)),
      crashingDeps
    );

    // Attempt 1: crashes AFTER revoking computers and BEFORE saving `steps.runners = completed`.
    const crashExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteOrg({ clawqlUserId: userId, orgId });
      }).pipe(Effect.provide(crashingLayer))
    );
    expect(Exit.isFailure(crashExit)).toBe(true);
    expect(crashedOnRunnersComplete).toBe(true);

    // Verify both computers were ALREADY revoked on disk (0 non-revoked runners left!)
    // and both pending wipe records exist.
    const runnersAfterCrash = JSON.parse(await readFile(runnersPath, "utf8")) as {
      runners: Array<{ id: string; revokedAt: string | null }>;
    };
    expect(runnersAfterCrash.runners.every((r) => Boolean(r.revokedAt))).toBe(true);
    const onlinePendingPath = join(
      home,
      "Dashboard",
      "runner-pending-org-wipe",
      `${onlineRunnerId}.json`
    );
    const offlinePendingPath = join(
      home,
      "Dashboard",
      "runner-pending-org-wipe",
      `${offlineRunnerId}.json`
    );
    const offlinePendingBeforeRetry = JSON.parse(await readFile(offlinePendingPath, "utf8")) as {
      commandId: string;
    };
    expect(offlinePendingBeforeRetry.commandId).toMatch(/^cmd_wipe_/);

    // Simulate the online computer wiping and confirming its commandId while the server was down.
    await rm(onlinePendingPath, { force: true });

    // Attempt 2 (server restarts and retries deleteOrg): MUST NOT return an empty computer list!
    const retried = await runDeletion(
      Effect.gen(function* () {
        const del = yield* AccountDeletionService;
        return yield* del.deleteOrg({ clawqlUserId: userId, orgId });
      }),
      stripeDeleteLayer(() => Effect.void)
    );
    expect(retried.status).toBe("completed");
    expect(retried.runnersRevoked).toBe(2);
    expect(retried.computers).toEqual([
      { runnerId: onlineRunnerId, label: "Online Mac Studio", status: "wiped" },
      { runnerId: offlineRunnerId, label: "Offline Laptop", status: "waiting to connect" },
    ]);
    expect(retried.onlineComputersNotified).toEqual([
      { runnerId: onlineRunnerId, label: "Online Mac Studio" },
    ]);
    expect(retried.offlineComputersNotifiedOnReconnect).toEqual([
      { runnerId: offlineRunnerId, label: "Offline Laptop" },
    ]);

    // Confirmed online computer's pending wipe was NOT recreated, and offline computer kept its exact commandId.
    await expect(readFile(onlinePendingPath, "utf8")).rejects.toThrow();
    const offlinePendingAfterRetry = JSON.parse(
      await readFile(offlinePendingPath, "utf8")
    ) as Record<string, unknown>;
    expect(offlinePendingAfterRetry.commandId).toBe(offlinePendingBeforeRetry.commandId);
    expect("label" in offlinePendingAfterRetry).toBe(false);
    const savedJobsAfterRetry = await readFile(
      join(home, "Auth", "account-deletion-jobs.json"),
      "utf8"
    );
    expect(savedJobsAfterRetry).not.toContain("Online Mac Studio");
    expect(savedJobsAfterRetry).not.toContain("Offline Laptop");
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
  });
});
