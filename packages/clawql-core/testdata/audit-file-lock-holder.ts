/** Holds the lock of the log in argv, says so, and appends once a line arrives on stdin. */
import { writeSync } from "node:fs";
import { once } from "node:events";
import { sealHashChainRecord } from "../src/hash-chain/index.js";
import { appendToAuditFile } from "../src/utils/audit-file.js";

await appendToAuditFile({
  path: process.argv[2]!,
  findExisting: async () => {
    writeSync(1, "held\n");
    await once(process.stdin, "data");
    return null;
  },
  seal: (head) => sealHashChainRecord({ id: "holder" }, head.seq + 1, head.hash),
});
writeSync(1, "saved\n");
process.exit(0);
