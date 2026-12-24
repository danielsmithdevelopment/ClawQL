/**
 * Minimal in-process ES256 software authenticator for D6b Y2 (DB8 / DB10).
 * Produces COSE public keys and assertions that @simplewebauthn/server accepts.
 */
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { randomBytes } from "node:crypto";

export type SoftAuthenticator = {
  credentialId: string;
  publicKeyCoseBase64Url: string;
  createRegistration: (input: { challenge: string; rpId: string; origin: string }) => {
    id: string;
    rawId: string;
    type: "public-key";
    response: {
      clientDataJSON: string;
      attestationObject: string;
      transports: string[];
    };
    clientExtensionResults: Record<string, never>;
  };
  signAssertion: (input: { challenge: string; rpId: string; origin: string; counter?: number }) => {
    id: string;
    rawId: string;
    type: "public-key";
    response: {
      clientDataJSON: string;
      authenticatorData: string;
      signature: string;
      userHandle?: string;
    };
    clientExtensionResults: Record<string, never>;
  };
};

/** Encode unsigned CBOR major-type values we need for a COSE_Key. */
function cborMapEc2P256(x: Buffer, y: Buffer): Buffer {
  // a5
  //   01 02          kty: EC2 (2)
  //   03 26          alg: ES256 (-7)
  //   20 01          crv: P-256 (1)
  //   21 58 20 <x>
  //   22 58 20 <y>
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function cborText(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > 23) throw new Error("cbor text too long for this helper");
  return Buffer.concat([Buffer.from([0x60 + bytes.length]), bytes]);
}

function cborBytes(value: Buffer): Buffer {
  if (value.length < 24) return Buffer.concat([Buffer.from([0x40 + value.length]), value]);
  if (value.length < 256) return Buffer.concat([Buffer.from([0x58, value.length]), value]);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(value.length, 0);
  return Buffer.concat([Buffer.from([0x59]), len, value]);
}

/** `{ fmt: "none", attStmt: {}, authData }` */
function cborAttestationNone(authData: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([0xa3]),
    cborText("fmt"),
    cborText("none"),
    cborText("attStmt"),
    Buffer.from([0xa0]),
    cborText("authData"),
    cborBytes(authData),
  ]);
}

export function createSoftAuthenticator(): SoftAuthenticator {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x?: string; y?: string };
  const x = Buffer.from(jwk.x!, "base64url");
  const y = Buffer.from(jwk.y!, "base64url");
  const cose = cborMapEc2P256(x, y);
  const credentialId = b64url(randomBytes(32));
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" });

  return {
    credentialId,
    publicKeyCoseBase64Url: b64url(cose),
    createRegistration(input) {
      const clientData = {
        type: "webauthn.create",
        challenge: input.challenge,
        origin: input.origin,
        crossOrigin: false,
      };
      const clientDataJSON = Buffer.from(JSON.stringify(clientData), "utf8");
      const rpIdHash = createHash("sha256").update(input.rpId, "utf8").digest();
      const flags = Buffer.from([0x45]); // UP | UV | AT
      const counter = Buffer.alloc(4);
      const credId = Buffer.from(credentialId, "base64url");
      const credIdLen = Buffer.alloc(2);
      credIdLen.writeUInt16BE(credId.length, 0);
      const authData = Buffer.concat([
        rpIdHash,
        flags,
        counter,
        Buffer.alloc(16),
        credIdLen,
        credId,
        cose,
      ]);
      const attestationObject = cborAttestationNone(authData);
      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: b64url(clientDataJSON),
          attestationObject: b64url(attestationObject),
          transports: ["internal"],
        },
        clientExtensionResults: {},
      };
    },
    signAssertion(input) {
      const clientData = {
        type: "webauthn.get",
        challenge: input.challenge,
        origin: input.origin,
        crossOrigin: false,
      };
      const clientDataJSON = Buffer.from(JSON.stringify(clientData), "utf8");
      // WebAuthn Level 2 §6.1 / §5.2.2: rpIdHash and clientDataHash are SHA-256 digests of
      // protocol fields, not password hashes (CodeQL js/insufficient-password-hash FP).
      // codeql[js/insufficient-password-hash]
      const rpIdHash = createHash("sha256").update(input.rpId, "utf8").digest();
      const flags = Buffer.from([0x05]); // UP | UV
      const counter = Buffer.alloc(4);
      counter.writeUInt32BE(input.counter ?? 1, 0);
      const authenticatorData = Buffer.concat([rpIdHash, flags, counter]);
      // codeql[js/insufficient-password-hash]
      const clientHash = createHash("sha256").update(clientDataJSON).digest();
      const toSign = Buffer.concat([authenticatorData, clientHash]);
      // Node's sign() for ECDSA returns ASN.1 DER; simplewebauthn accepts DER.
      const signature = sign("sha256", toSign, createPrivateKey(privPem));

      return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        response: {
          clientDataJSON: b64url(clientDataJSON),
          authenticatorData: b64url(authenticatorData),
          signature: b64url(signature),
        },
        clientExtensionResults: {},
      };
    },
  };
}

/** Well-formed assertion with a corrupt signature (DB10). */
export function corruptAssertionSignature(
  assertion: ReturnType<SoftAuthenticator["signAssertion"]>
): ReturnType<SoftAuthenticator["signAssertion"]> {
  const sig = Buffer.from(assertion.response.signature, "base64url");
  sig[sig.length - 1] = (sig[sig.length - 1]! ^ 0xff) & 0xff;
  return {
    ...assertion,
    response: {
      ...assertion.response,
      signature: b64url(sig),
    },
  };
}
