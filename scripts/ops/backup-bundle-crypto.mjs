#!/usr/bin/env node
/**
 * Authenticated AES-256-GCM encryption for off-host ClawQL backup bundles (T32).
 *
 * Envelope binary layout:
 *   [0..9]   ASCII magic "CLAWQLBK01" (10 bytes, bound as AAD)
 *   [10..25] Random salt (16 bytes, scrypt KDF)
 *   [26..37] Random IV / nonce (12 bytes)
 *   [38..53] GCM authentication tag (16 bytes)
 *   [54..]   Ciphertext
 *
 * Key material is read from CLAWQL_BACKUP_ENCRYPTION_KEY or --key-file (never argv).
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BACKUP_MAGIC = Buffer.from("CLAWQLBK01", "ascii");
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = BACKUP_MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN;
const SCRYPT_KEY_LEN = 32;
const SCRYPT_PARAMS = { N: 16_384, r: 8, p: 1 };

export function encryptBuffer(plaintext, keyMaterial) {
  if (!keyMaterial || typeof keyMaterial !== "string" || !keyMaterial.trim()) {
    throw new Error("CLAWQL_BACKUP_ENCRYPTION_KEY is required to encrypt backup bundles");
  }
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = scryptSync(keyMaterial.trim(), salt, SCRYPT_KEY_LEN, SCRYPT_PARAMS);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(BACKUP_MAGIC);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([BACKUP_MAGIC, salt, iv, tag, ciphertext]);
}

export function decryptBuffer(payload, keyMaterial) {
  if (!keyMaterial || typeof keyMaterial !== "string" || !keyMaterial.trim()) {
    throw new Error("CLAWQL_BACKUP_ENCRYPTION_KEY is required to decrypt backup bundles");
  }
  if (!Buffer.isBuffer(payload) || payload.length < HEADER_LEN) {
    throw new Error("Invalid encrypted backup bundle: truncated header");
  }
  const magic = payload.subarray(0, BACKUP_MAGIC.length);
  if (!magic.equals(BACKUP_MAGIC)) {
    throw new Error("Invalid encrypted backup bundle: bad magic header");
  }
  const saltStart = BACKUP_MAGIC.length;
  const ivStart = saltStart + SALT_LEN;
  const tagStart = ivStart + IV_LEN;
  const salt = payload.subarray(saltStart, ivStart);
  const iv = payload.subarray(ivStart, tagStart);
  const tag = payload.subarray(tagStart, HEADER_LEN);
  const ciphertext = payload.subarray(HEADER_LEN);
  const key = scryptSync(keyMaterial.trim(), salt, SCRYPT_KEY_LEN, SCRYPT_PARAMS);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(BACKUP_MAGIC);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (cause) {
    throw new Error("Backup bundle authentication failed (wrong key or tampered ciphertext)", {
      cause,
    });
  }
}

export async function encryptFile(inputPath, outputPath, keyMaterial) {
  const plaintext = await readFile(inputPath);
  const encrypted = encryptBuffer(plaintext, keyMaterial);
  await writeFile(outputPath, encrypted, { mode: 0o600 });
  return {
    inputBytes: plaintext.length,
    outputBytes: encrypted.length,
  };
}

export async function decryptFile(inputPath, outputPath, keyMaterial) {
  const payload = await readFile(inputPath);
  const plaintext = decryptBuffer(payload, keyMaterial);
  await writeFile(outputPath, plaintext, { mode: 0o600 });
  return {
    inputBytes: payload.length,
    outputBytes: plaintext.length,
  };
}

async function resolveKey(keyFile) {
  if (keyFile) {
    const raw = await readFile(resolve(keyFile), "utf8");
    const trimmed = raw.trim();
    if (!trimmed) throw new Error(`Encryption key file is empty: ${keyFile}`);
    return trimmed;
  }
  const envKey = process.env.CLAWQL_BACKUP_ENCRYPTION_KEY?.trim();
  if (!envKey) {
    throw new Error(
      "Missing encryption key: set CLAWQL_BACKUP_ENCRYPTION_KEY or pass --key-file <path>"
    );
  }
  return envKey;
}

async function main() {
  const args = process.argv.slice(2);
  let keyFile = "";
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--key-file") {
      keyFile = args[i + 1] ?? "";
      i += 1;
    } else if (args[i] === "-h" || args[i] === "--help") {
      console.log(
        "Usage: node scripts/ops/backup-bundle-crypto.mjs <encrypt|decrypt> <inPath> <outPath> [--key-file <path>]"
      );
      process.exit(0);
    } else {
      positional.push(args[i]);
    }
  }
  const [cmd, inputPath, outputPath] = positional;
  if (!cmd || !inputPath || !outputPath || (cmd !== "encrypt" && cmd !== "decrypt")) {
    console.error(
      "Usage: node scripts/ops/backup-bundle-crypto.mjs <encrypt|decrypt> <inPath> <outPath> [--key-file <path>]"
    );
    process.exit(1);
  }
  const key = await resolveKey(keyFile);
  const result =
    cmd === "encrypt"
      ? await encryptFile(resolve(inputPath), resolve(outputPath), key)
      : await decryptFile(resolve(inputPath), resolve(outputPath), key);
  console.log(JSON.stringify({ ok: true, cmd, ...result }));
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
