import { expect, it } from "vitest";
import { signInLinkErrorMessage } from "./sign-in-link-error";

it("explains the errors that our own sign-in sends back", () => {
  expect(signInLinkErrorMessage(null)).toBeNull();
  expect(signInLinkErrorMessage(" ")).toBeNull();
  expect(signInLinkErrorMessage("Email link is invalid or has expired")).toBe(
    "Email link is invalid or has expired"
  );
  for (const sent of [
    "No session in callback",
    "Missing PKCE verifier — restart SSO from sign-in",
  ]) {
    expect(signInLinkErrorMessage(sent)).toContain("Start again");
  }
});

it("never repeats a stranger's words", () => {
  for (const sent of [
    "Account locked. Call 555-0100",
    "Your link expired. Call 555-0100",
    "access_denied: call 555-0100",
  ]) {
    expect(signInLinkErrorMessage(sent)).not.toMatch(/555|call/i);
  }
});
