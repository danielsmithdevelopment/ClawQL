import assert from "node:assert/strict";
import { createHash, createVerify } from "node:crypto";
import { describe, it } from "node:test";

import { createSoftwarePasskey } from "./webauthn.mjs";

describe("journey software WebAuthn authenticator", () => {
  it("builds valid ES256 registration and verifiable assertion payloads", () => {
    const passkey = createSoftwarePasskey({
      rpId: "localhost",
      origin: "http://127.0.0.1:23040",
    });

    const reg = passkey.createRegistrationResponse({
      challenge: "reg-challenge-123",
      options: { rp: { id: "localhost" } },
    });
    assert.equal(reg.id, passkey.credentialId);
    assert.equal(reg.type, "public-key");
    const regClient = JSON.parse(
      Buffer.from(reg.response.clientDataJSON, "base64url").toString("utf8")
    );
    assert.equal(regClient.type, "webauthn.create");
    assert.equal(regClient.challenge, "reg-challenge-123");
    assert.equal(regClient.origin, "http://127.0.0.1:23040");
    assert.ok(Buffer.from(reg.response.attestationObject, "base64url").length > 80);

    const assertion = passkey.createAssertionResponse({
      challenge: "assert-challenge-456",
      options: { rpId: "localhost" },
    });
    assert.equal(assertion.id, passkey.credentialId);
    const assertClientBuf = Buffer.from(assertion.response.clientDataJSON, "base64url");
    const assertClient = JSON.parse(assertClientBuf.toString("utf8"));
    assert.equal(assertClient.type, "webauthn.get");
    assert.equal(assertClient.challenge, "assert-challenge-456");

    const authData = Buffer.from(assertion.response.authenticatorData, "base64url");
    const sig = Buffer.from(assertion.response.signature, "base64url");
    const expectedRpIdHash = createHash("sha256").update("localhost").digest();
    assert.deepEqual(authData.subarray(0, 32), expectedRpIdHash);
    assert.equal(authData[32], 0x05);
    assert.equal(authData.readUInt32BE(33), 1);

    const clientHash = createHash("sha256").update(assertClientBuf).digest();
    const verifier = createVerify("SHA256");
    verifier.update(Buffer.concat([authData, clientHash]));
    verifier.end();
    assert.equal(verifier.verify(passkey.publicKey, sig), true);
  });
});
