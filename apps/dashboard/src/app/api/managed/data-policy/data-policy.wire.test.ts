/**
 * Where documents may go, through the routes: POL-01, POL-08, POL-09 and POL-10 in
 * docs/release/cloud-behavioral-test-plan.md. The fake cloud model keeps every request it gets.
 */
import { join } from "node:path";

import {
  damageState,
  plantFile,
  readStateText,
  removeState,
} from "../../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  askCloudModel,
  saveModelKey,
  startFakeCloudModel,
  type FakeCloudModel,
} from "@/test-utils/wire-chat";
import {
  startWireWorld,
  wireJson,
  wireRequest,
  type WirePerson,
  type WireWorld,
} from "@/test-utils/wire-org";

const ORG = "org_wire_policy";

describe("/api/managed/data-policy wire", () => {
  let world: WireWorld;
  let model: FakeCloudModel;
  let ana: WirePerson;
  let max: WirePerson;

  beforeEach(async () => {
    model = await startFakeCloudModel();
    world = await startWireWorld({
      orgIds: [ORG],
      env: { CLAWQL_ANTHROPIC_BASE_URL: model.baseUrl },
    });
    ana = await world.addPerson({
      orgId: ORG,
      userId: "user-ana",
      name: "Ana Admin",
      role: "Org admin",
      orgRole: "billing_admin",
    });
    max = await world.addPerson({ orgId: ORG, userId: "user-max", name: "Max", role: "Member" });
    await saveModelKey(world.home, ORG);
  });

  afterEach(async () => {
    await world.close();
    await model.close();
  });

  const policyFile = () => join(world.home, "orgs", ORG, "Dashboard", "data-policy.json");
  const sent = () => model.requests.join("\n");

  async function choose(person: WirePerson, documents: string, allowedProviders: string[] = []) {
    const { POST } = await import("./route");
    return POST(wireJson(person, "/api/managed/data-policy", { documents, allowedProviders }));
  }

  async function readPolicy(person: WirePerson) {
    const { GET } = await import("./route");
    return (await (await GET(wireRequest(person, "/api/managed/data-policy"))).json()) as {
      policy: { documents: string; allowedProviders: string[] };
      needsAdminChoice: boolean;
    };
  }

  async function upload(name: string, text: string): Promise<string> {
    const { POST } = await import("../memory/route");
    const form = new FormData();
    form.set("file", new File([text], name, { type: "text/plain" }));
    const res = await POST(wireRequest(ana, "/api/managed/memory", { method: "POST", body: form }));
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { notePath: string }).notePath;
  }

  async function auditActions(): Promise<string[]> {
    const { GET } = await import("../audit/route");
    const res = await GET(wireRequest(ana, "/api/managed/audit"));
    return ((await res.json()) as { entries: { action: string }[] }).entries.map((e) => e.action);
  }

  it("POL-01: before anyone chooses, uploads work, an admin is asked, and no cloud model gets the text", async () => {
    await upload("contract.txt", "The contract penalty is unchosenword.");
    expect(await readPolicy(ana)).toMatchObject({
      policy: { documents: "not_chosen", allowedProviders: [] },
      needsAdminChoice: true,
    });
    const turn = await askCloudModel(ana, "What is the contract penalty?");
    expect(turn.session?.status, JSON.stringify(turn)).not.toBe("working");
    expect(model.requests, sent()).toHaveLength(1);
    expect(sent()).toContain("What is the contract penalty?");
    expect(sent()).not.toContain("unchosenword");
  }, 60_000);

  it("POL-08: a member can change neither the choice nor a key's provider, and each admin change is audited once", async () => {
    const keys = await import("../keys/route");
    const made = await keys.POST(
      wireJson(ana, "/api/managed/keys", { name: "Laptop", scopes: ["memory"] })
    );
    const { key } = (await made.json()) as { key: { id: string } };
    const setProvider = (person: WirePerson) =>
      keys.POST(
        wireJson(person, "/api/managed/keys", {
          action: "set_ai_provider",
          keyId: key.id,
          aiProvider: "openai",
        })
      );

    expect((await choose(max, "cloud_allowed", ["openai"])).status).toBe(403);
    expect((await setProvider(max)).status).toBe(403);
    expect((await readPolicy(max)).policy.documents).toBe("not_chosen");
    const stored = await readStateText(join(world.home, "orgs", ORG, "Auth", "api-keys.json"));
    expect(stored).not.toContain('"aiProvider"');
    const before = await auditActions();
    expect(before).not.toContain("data_policy.update");

    expect((await choose(ana, "cloud_allowed", ["openai"])).status).toBe(200);
    expect((await setProvider(ana)).status).toBe(200);
    const after = await auditActions();
    expect(after.filter((action) => action === "data_policy.update")).toHaveLength(1);
    expect(after).toHaveLength(before.length + 2);
    expect((await readPolicy(max)).policy).toMatchObject({
      documents: "cloud_allowed",
      allowedProviders: ["openai"],
    });
  }, 60_000);

  it("POL-09: a document marked to stay never goes out, while others do", async () => {
    await choose(ana, "cloud_allowed", ["anthropic"]);
    const marked = await upload("marked.txt", "The falcon password is stayswithusword.");
    await upload("open.txt", "The osprey budget is allowedword.");
    await askCloudModel(ana, "What is the falcon password?");
    expect(sent()).toContain("stayswithusword");

    const memory = await import("../memory/route");
    const res = await memory.POST(
      wireJson(ana, "/api/managed/memory", {
        action: "set_upload_local_only",
        notePath: marked,
        localOnly: true,
      })
    );
    expect(res.status).toBe(200);
    model.requests.length = 0;

    await askCloudModel(ana, "What is the falcon password?");
    await askCloudModel(ana, "What is the falcon password?", { attachedNotePaths: [marked] });
    await askCloudModel(ana, "What is the osprey budget?");
    expect(sent()).toContain("allowedword");
    expect(sent()).not.toContain("stayswithusword");
  }, 60_000);

  it("POL-10: a damaged or deleted settings file stops documents going to a cloud model", async () => {
    await choose(ana, "cloud_allowed", ["anthropic"]);
    await upload("contract.txt", "The contract penalty is damagedpolicyword.");
    await askCloudModel(ana, "What is the contract penalty?");
    expect(sent()).toContain("damagedpolicyword");
    const saved = await readStateText(policyFile());

    const breakIt = [
      () => damageState(policyFile(), process.env, "{ not json"),
      () => plantFile(policyFile(), '{"version":1,"documents":"everywhere"}'),
      () => damageState(policyFile(), process.env, ""),
      () => removeState(policyFile()),
    ];
    for (const damage of breakIt) {
      await damage();
      model.requests.length = 0;
      await askCloudModel(ana, "What is the contract penalty?");
      expect(sent()).not.toContain("damagedpolicyword");
      expect(model.requests, sent()).toHaveLength(1);
    }
    await plantFile(policyFile(), saved);
    await askCloudModel(ana, "What is the contract penalty?");
    expect(sent()).toContain("damagedpolicyword");
  }, 60_000);
});
