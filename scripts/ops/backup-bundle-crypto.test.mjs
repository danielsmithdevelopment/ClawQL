import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { decryptFile, encryptFile } from "./backup-bundle-crypto.mjs";

test("encryptFile / decryptFile round-trip with AES-256-GCM and reject wrong key or tamper", async () => {
  const dir = await mkdtemp(join(tmpdir(), "clawql-backup-crypto-test-"));
  try {
    const plainIn = join(dir, "sample.tar.gz");
    const encOut = join(dir, "sample.tar.gz.enc");
    const plainOut = join(dir, "restored.tar.gz");
    const key = "test-backup-encryption-key-material";
    const secretPayload = Buffer.from("SECRET_SENTINEL_PAYLOAD_T32_BACKUP_TEST\n", "utf8");

    await writeFile(plainIn, secretPayload);
    const encStats = await encryptFile(plainIn, encOut, key);
    assert.ok(encStats.outputBytes > secretPayload.length);

    const encBytes = await readFile(encOut);
    assert.equal(encBytes.includes(Buffer.from("SECRET_SENTINEL_PAYLOAD")), false);

    await decryptFile(encOut, plainOut, key);
    const restored = await readFile(plainOut);
    assert.deepEqual(restored, secretPayload);

    // Wrong key fails
    await assert.rejects(
      () => decryptFile(encOut, plainOut, "wrong-key"),
      /authentication failed/i
    );

    // Tampered ciphertext fails
    const tampered = Buffer.from(encBytes);
    tampered[tampered.length - 1] ^= 0xff;
    const tamperedPath = join(dir, "tampered.enc");
    await writeFile(tamperedPath, tampered);
    await assert.rejects(
      () => decryptFile(tamperedPath, plainOut, key),
      /authentication failed/i
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
