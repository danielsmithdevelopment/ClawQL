/**
 * Pure Node.js software WebAuthn (ECDSA P-256 / ES256) authenticator for the
 * T22 launch journey. Enrolls a real passkey through `/api/managed/security-keys`
 * and produces real cryptographic WebAuthn assertions verified by
 * `@simplewebauthn/server` — never uses `e2e_passkey` bypasses.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";

function cborUint(major, value) {
  const prefix = major << 5;
  if (value < 24) return Buffer.from([prefix | value]);
  if (value < 0x100) return Buffer.from([prefix | 24, value]);
  if (value < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = prefix | 25;
    b.writeUInt16BE(value, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = prefix | 26;
  b.writeUInt32BE(value >>> 0, 1);
  return b;
}

function cborEncode(val) {
  if (typeof val === "number") {
    if (val >= 0) return cborUint(0, val);
    return cborUint(1, -1 - val);
  }
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    const buf = Buffer.from(val);
    return Buffer.concat([cborUint(2, buf.length), buf]);
  }
  if (typeof val === "string") {
    const buf = Buffer.from(val, "utf8");
    return Buffer.concat([cborUint(3, buf.length), buf]);
  }
  if (val instanceof Map) {
    const parts = [cborUint(5, val.size)];
    for (const [k, v] of val.entries()) {
      parts.push(cborEncode(k), cborEncode(v));
    }
    return Buffer.concat(parts);
  }
  if (val && typeof val === "object") {
    const entries = Object.entries(val);
    const parts = [cborUint(5, entries.length)];
    for (const [k, v] of entries) {
      parts.push(cborEncode(k), cborEncode(v));
    }
    return Buffer.concat(parts);
  }
  throw new Error(`Unsupported CBOR type: ${typeof val}`);
}

function cosePublicKeyFromKeyObject(publicKey) {
  const jwk = publicKey.export({ format: "jwk" });
  const x = Buffer.from(String(jwk.x), "base64url");
  const y = Buffer.from(String(jwk.y), "base64url");
  if (x.length !== 32 || y.length !== 32) {
    throw new Error(`Expected 32-byte P-256 coordinates, got x=${x.length}, y=${y.length}`);
  }
  const map = new Map([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, x],
    [-3, y],
  ]);
  return cborEncode(map);
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest();
}

export function createSoftwarePasskey({ rpId, origin }) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credIdBytes = randomBytes(32);
  const credentialId = credIdBytes.toString("base64url");
  const cosePublicKey = cosePublicKeyFromKeyObject(publicKey);
  let signCount = 0;

  function buildClientData(type, challenge) {
    return Buffer.from(
      JSON.stringify({
        type,
        challenge,
        origin,
        crossOrigin: false,
      }),
      "utf8"
    );
  }

  function createRegistrationResponse(challengePayload) {
    const options = challengePayload?.options ?? challengePayload ?? {};
    const challenge = String(challengePayload?.challenge ?? options?.challenge ?? "").trim();
    const effectiveRpId = String(options?.rp?.id ?? rpId).trim();
    if (!challenge) throw new Error("registration challenge missing");

    const rpIdHash = sha256(Buffer.from(effectiveRpId, "utf8"));
    // Flags: UP (0x01) | UV (0x04) | AT (0x40) = 0x45
    const flags = Buffer.from([0x45]);
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(signCount, 0);
    const aaguid = Buffer.alloc(16, 0);
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(credIdBytes.length, 0);

    const authData = Buffer.concat([
      rpIdHash,
      flags,
      counterBuf,
      aaguid,
      credIdLen,
      credIdBytes,
      cosePublicKey,
    ]);

    const attestationObject = cborEncode({
      fmt: "none",
      attStmt: {},
      authData,
    });

    const clientDataJSON = buildClientData("webauthn.create", challenge);

    return {
      id: credentialId,
      rawId: credentialId,
      type: "public-key",
      response: {
        clientDataJSON: clientDataJSON.toString("base64url"),
        attestationObject: attestationObject.toString("base64url"),
        transports: ["internal"],
      },
      clientExtensionResults: {},
    };
  }

  function createAssertionResponse(challengePayload) {
    const options = challengePayload?.options ?? challengePayload ?? {};
    const challenge = String(challengePayload?.challenge ?? options?.challenge ?? "").trim();
    const effectiveRpId = String(options?.rpId ?? rpId).trim();
    if (!challenge) throw new Error("assertion challenge missing");

    signCount += 1;
    const rpIdHash = sha256(Buffer.from(effectiveRpId, "utf8"));
    // Flags: UP (0x01) | UV (0x04) = 0x05
    const flags = Buffer.from([0x05]);
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(signCount, 0);
    const authenticatorData = Buffer.concat([rpIdHash, flags, counterBuf]);

    const clientDataJSON = buildClientData("webauthn.get", challenge);
    const clientDataHash = sha256(clientDataJSON);

    const signer = createSign("SHA256");
    signer.update(Buffer.concat([authenticatorData, clientDataHash]));
    signer.end();
    const signature = signer.sign(privateKey);

    return {
      id: credentialId,
      rawId: credentialId,
      type: "public-key",
      response: {
        clientDataJSON: clientDataJSON.toString("base64url"),
        authenticatorData: authenticatorData.toString("base64url"),
        signature: signature.toString("base64url"),
      },
      clientExtensionResults: {},
    };
  }

  return {
    credentialId,
    publicKey,
    createRegistrationResponse,
    createAssertionResponse,
  };
}
