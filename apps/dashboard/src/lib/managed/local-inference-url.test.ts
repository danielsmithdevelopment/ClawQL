import { describe, expect, it } from "vitest";

import {
  assertAgentChatLocalModelUrl,
  assertRegisterableLocalInferenceUrl,
} from "./local-inference-url";

describe("local inference URL allowlist", () => {
  it("allows loopback http for a same-machine console", () => {
    expect(assertRegisterableLocalInferenceUrl("http://127.0.0.1:11434").hostname).toBe(
      "127.0.0.1",
    );
    expect(assertAgentChatLocalModelUrl("http://localhost:11434").hostname).toBe("localhost");
  });

  it("requires https for a non-loopback DNS name", () => {
    expect(() => assertRegisterableLocalInferenceUrl("http://gpu-box.tailnet.ts.net")).toThrow(
      /https/,
    );
    expect(
      assertRegisterableLocalInferenceUrl("https://gpu-box.tailnet.ts.net").hostname,
    ).toBe("gpu-box.tailnet.ts.net");
  });

  it("refuses IP literals used to bypass mixed content", () => {
    expect(() => assertRegisterableLocalInferenceUrl("https://8.8.8.8")).toThrow(/DNS name/);
    expect(() => assertRegisterableLocalInferenceUrl("https://192.168.1.20")).toThrow(/DNS name/);
    expect(() => assertRegisterableLocalInferenceUrl("http://192.168.1.20:8080")).toThrow(
      /https|DNS name/,
    );
  });

  it("refuses javascript:, data:, vbscript:, and credentials in the URL", () => {
    expect(() => assertRegisterableLocalInferenceUrl("javascript:alert(1)")).toThrow(
      /javascript:|data:|vbscript:/,
    );
    expect(() =>
      assertRegisterableLocalInferenceUrl("data:text/html,<script>alert(1)</script>"),
    ).toThrow(/javascript:|data:|vbscript:/);
    expect(() => assertRegisterableLocalInferenceUrl("vbscript:msgbox(1)")).toThrow(
      /javascript:|data:|vbscript:/,
    );
    expect(() =>
      assertRegisterableLocalInferenceUrl("https://user:secret@gpu-box.tailnet.ts.net"),
    ).toThrow(/credentials/);
  });

  it("allows a registered org HTTPS URL for Agent Chat and still refuses arbitrary remote http", () => {
    const registered = "https://gpu-box.tailnet.ts.net";
    expect(assertAgentChatLocalModelUrl(registered, registered).hostname).toBe(
      "gpu-box.tailnet.ts.net",
    );
    expect(() => assertAgentChatLocalModelUrl("http://192.168.1.20:11434")).toThrow(
      /registered org HTTPS|this machine/,
    );
    expect(() =>
      assertAgentChatLocalModelUrl("https://other.tailnet.ts.net", registered),
    ).toThrow(/registered org HTTPS|this machine/);
    expect(() => assertAgentChatLocalModelUrl("http://example.com")).toThrow(
      /registered org HTTPS|this machine/,
    );
  });
});
