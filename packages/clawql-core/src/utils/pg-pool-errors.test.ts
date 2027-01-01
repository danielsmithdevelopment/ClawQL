import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { surviveLostPgConnection, surviveLostPgConnections } from "./pg-pool-errors.js";

describe("surviveLostPgConnections", () => {
  afterEach(() => vi.restoreAllMocks());

  it("handles errors of idle and of used connections, and prints only the code", () => {
    const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = new EventEmitter();
    const client = new EventEmitter();
    const lost = Object.assign(new Error("terminating user dana at 10.0.0.7"), { code: "57P01" });
    expect(() => client.emit("error", lost)).toThrow();

    surviveLostPgConnections(pool, "test");
    pool.emit("connect", client);
    client.emit("error", lost);
    pool.emit("error", lost);

    expect(print.mock.calls).toEqual([["[clawql] lost a connection to the test database (57P01)"]]);
  });

  it("does the same for a single connection", () => {
    const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = new EventEmitter();
    expect(surviveLostPgConnection(client, "test")).toBe(client);
    client.emit("error", new Error("terminating user dana at 10.0.0.7"));
    expect(print.mock.calls).toEqual([["[clawql] lost a connection to the test database"]]);
  });
});
