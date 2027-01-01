/** One process that runs one credit action. It waits for a line on stdin, so that two start together. */
import { once } from "node:events";
import { resetStatePostgresPoolForTests } from "clawql-core";
import { REPEAT_ACTIONS } from "../testing/repeat-actions.js";

process.stdout.write("ready\n");
await once(process.stdin, "data");
process.stdin.destroy();
// The second of two can be refused. The balances show whether that is right.
await REPEAT_ACTIONS[process.argv[2]!]!.run(process.env).catch(() => undefined);
await resetStatePostgresPoolForTests();
process.exit(0);
