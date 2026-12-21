import { describe, expect, it } from "vitest";

import { diagnoseLocalInferenceVerify } from "./local-inference-diagnostics";

const base = {
  registeredUrl: "https://gpu-box.tailnet.ts.net",
  certTier: "internal-acme" as const,
  healthOk: false,
  healthStatus: null,
  completionOk: false,
  completionChars: 0,
  completionTimedOut: false,
  browserError: null,
  mixedContent: false,
  corsBlocked: false,
  endpointIsHttp: false,
  pageIsHttps: true,
  memoryBytes: 8 * 1024 * 1024 * 1024,
  memoryFloorGb: 16,
  previouslyWorked: false,
  platform: "linux",
};

describe("local inference diagnostics", () => {
  it("names mixed content separately from CORS", () => {
    const mixed = diagnoseLocalInferenceVerify({ ...base, mixedContent: true, endpointIsHttp: true });
    expect(mixed.detail).toMatch(/mixed content/i);
    expect(mixed.remedy).toMatch(/https/i);
    const cors = diagnoseLocalInferenceVerify({ ...base, corsBlocked: true });
    expect(cors.detail).toMatch(/CORS origin is not pinned/i);
  });

  it("names the certificate tier when the node is still HTTP", () => {
    const diagnosis = diagnoseLocalInferenceVerify({
      ...base,
      endpointIsHttp: true,
      pageIsHttps: false,
    });
    expect(diagnosis.detail).toMatch(/internal-acme/);
    expect(diagnosis.step).toBe("Register endpoint");
  });

  it("does not claim the node refused when the browser only reports Failed to fetch", () => {
    const diagnosis = diagnoseLocalInferenceVerify({
      ...base,
      browserError: "Failed to fetch",
    });
    expect(diagnosis.detail).toMatch(/could not fetch the registered HTTPS name/i);
    expect(diagnosis.detail).not.toMatch(/node is named, but the endpoint refused/i);
  });

  it("reports memory versus floor on completion timeout", () => {
    const diagnosis = diagnoseLocalInferenceVerify({
      ...base,
      healthOk: true,
      completionTimedOut: true,
    });
    expect(diagnosis.detail).toMatch(/8 GB/);
    expect(diagnosis.detail).toMatch(/16 GB/);
  });
});
