/**
 * Documents through the routes: DOC-08 and DOC-12 in
 * docs/release/cloud-behavioral-test-plan.md.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  askCloudModel,
  saveModelKey,
  startFakeCloudModel,
  type FakeCloudModel,
} from "@/test-utils/wire-chat";
import {
  startWireWorld,
  textPdf,
  wireJson,
  wireRequest,
  type WirePerson,
  type WireWorld,
} from "@/test-utils/wire-org";

const ORG = "org_wire_doc_journey";

type Job = { readonly id: string; readonly filename: string; readonly status: string };

describe("documents journey wire", () => {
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
    const policy = await import("../data-policy/route");
    const chosen = await policy.POST(
      wireJson(ana, "/api/managed/data-policy", {
        documents: "cloud_allowed",
        allowedProviders: ["anthropic"],
      })
    );
    expect(chosen.status).toBe(200);
  });

  afterEach(async () => {
    await world.close();
    await model.close();
  });

  async function upload(person: WirePerson, files: readonly File[]) {
    const { POST } = await import("./route");
    const form = new FormData();
    for (const file of files) form.append("files", file);
    const res = await POST(
      wireRequest(person, "/api/managed/documents", { method: "POST", body: form })
    );
    return {
      status: res.status,
      ...((await res.json()) as { jobs: Job[]; rejected: { filename: string; error: string }[] }),
    };
  }

  async function jobs(person: WirePerson): Promise<Job[]> {
    const { GET } = await import("./jobs/route");
    const res = await GET(wireRequest(person, "/api/managed/documents/jobs"));
    return ((await res.json()) as { jobs: Job[] }).jobs;
  }

  async function until(check: () => Promise<boolean>, what: string): Promise<void> {
    const deadline = Date.now() + 45_000;
    while (!(await check())) {
      if (Date.now() > deadline) {
        const states = (await jobs(max)).map((job) => `${job.filename} ${job.status}`);
        throw new Error(`timed out waiting for ${what}: ${states.slice(0, 5).join(", ")}`);
      }
      await new Promise((done) => setTimeout(done, 50));
    }
  }

  it("DOC-08: a question is answered while a 500-file batch is still being read, and a failed file can be retried", async () => {
    await upload(ana, [new File(["The falcon budget is 4100 euros."], "falcon.txt")]);
    await until(async () => (await jobs(ana)).every((job) => job.status === "ready"), "first file");

    const batch = Array.from(
      { length: 499 },
      (_, i) => new File([`Batch note ${i}. `.repeat(40)], `batch-${i}.txt`)
    );
    const sent = await upload(max, [new File(["%PDF-1.4 cut short"], "broken.pdf"), ...batch]);
    expect(sent.status).toBe(202);
    expect(sent.jobs).toHaveLength(500);

    model.answer = (body) => (body.includes("4100 euros") ? "It is 4100 euros." : "no idea");
    const turn = await askCloudModel(ana, "What is the falcon budget?");
    const stillWaiting = (await jobs(max)).filter((job) => job.status === "waiting").length;
    expect(turn.session?.messages.at(-1)?.text).toBe("It is 4100 euros.");
    expect(stillWaiting).toBeGreaterThan(0);

    const broken = async () => (await jobs(max)).find((job) => job.filename === "broken.pdf");
    await until(async () => (await broken())?.status === "failed", "broken.pdf to fail");
    const jobsRoute = await import("./jobs/route");
    const retried = await jobsRoute.POST(
      wireJson(max, "/api/managed/documents/jobs", {
        action: "retry",
        jobId: (await broken())!.id,
      })
    );
    expect(retried.status, await retried.clone().text()).toBe(200);
    expect(["waiting", "reading", "failed"]).toContain((await broken())?.status);
    expect(((await retried.json()) as { job?: Job }).job?.status).toBe("waiting");
  }, 120_000);

  it("MEM-04 and MEM-05: an answer cites the one document that holds the fact, or both when it needs two", async () => {
    await upload(ana, [
      new File(["The canteen serves soup on Mondays."], "canteen.txt"),
      new File(["The osprey project ends on 9 June."], "osprey-plan.txt"),
      new File(["The osprey project costs 7300 euros."], "osprey-costs.txt"),
    ]);
    await until(async () => (await jobs(ana)).every((job) => job.status === "ready"), "files");

    // Answers only from the numbered notes in the request, as a model told to cite would.
    const note = (body: string, fact: string): string | null => {
      const at = body.indexOf(fact);
      return at < 0
        ? null
        : (body
            .slice(0, at)
            .match(/\[\d+\]/g)
            ?.at(-1) ?? null);
    };
    model.answer = (body) => {
      const date = note(body, "9 June");
      const cost = note(body, "7300 euros");
      if (body.includes("When does the osprey project end?")) return `On 9 June ${date}.`;
      return `It ends on 9 June ${date} and costs 7300 euros ${cost}.`;
    };
    const cited = async (question: string) => {
      const { session } = await askCloudModel(ana, question);
      const answer = session!.messages.at(-1)!;
      const numbers = [...answer.text.matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1]));
      return numbers.map((n) => answer.sources?.find((source) => source.n === n)?.title).sort();
    };
    expect(await cited("When does the osprey project end?")).toEqual(["osprey-plan"]);
    expect(await cited("When does osprey end, and what does it cost?")).toEqual([
      "osprey-costs",
      "osprey-plan",
    ]);
  }, 60_000);

  it("DOC-12: an HTML or SVG file is refused, and one with a false extension is never served as a page", async () => {
    const page = "<!doctype html><script>alert('pwned')</script><h1>pwned</h1>";
    const refused = await upload(ana, [
      new File([page], "page.html", { type: "text/html" }),
      new File([page], "page.htm", { type: "text/html" }),
      new File([`<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>`], "logo.svg", {
        type: "image/svg+xml",
      }),
    ]);
    expect(refused.status).toBe(400);
    expect(refused.jobs).toEqual([]);
    expect(refused.rejected).toHaveLength(3);

    const memory = await import("../memory/route");
    const original = await import("./original/route");
    const disguised = [
      new File([page], "notes.txt", { type: "text/plain" }),
      new File([page], "notes.md", { type: "text/markdown" }),
      new File([page], "photo.png", { type: "image/png" }),
      new File([await textPdf(["real"])], "real.pdf", { type: "application/pdf" }),
    ];
    const save = (file: File) => {
      const form = new FormData();
      form.set("file", file);
      return memory.POST(wireRequest(ana, "/api/managed/memory", { method: "POST", body: form }));
    };
    const fakePdf = await save(new File([page], "report.pdf", { type: "application/pdf" }));
    expect(fakePdf.status).toBe(400);
    expect(await fakePdf.text()).toContain("damaged");

    for (const file of disguised) {
      const saved = await save(file);
      expect(saved.status, `${file.name}: ${await saved.clone().text()}`).toBe(200);
      const { notePath } = (await saved.json()) as { notePath: string };
      for (const download of ["", "&download=1"]) {
        const res = await original.GET(
          wireRequest(
            ana,
            `/api/managed/documents/original?notePath=${encodeURIComponent(notePath)}${download}`
          )
        );
        expect(res.status, file.name).toBe(200);
        const type = res.headers.get("content-type") ?? "";
        expect(res.headers.get("x-content-type-options"), file.name).toBe("nosniff");
        expect(type, file.name).not.toMatch(/html|svg|xml/i);
        const shownInline = !res.headers.get("content-disposition")?.startsWith("attachment");
        if (shownInline) {
          expect(type, file.name).toMatch(/^(application\/pdf|image\/|text\/(plain|markdown))/);
        }
      }
    }
  });
});
