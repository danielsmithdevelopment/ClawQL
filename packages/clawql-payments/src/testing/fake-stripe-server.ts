/**
 * A small Stripe for tests: transfers only, over HTTP, so that several processes can share it.
 * It keeps idempotency keys like Stripe does, and can lose or refuse requests.
 */
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeTransfer = {
  readonly id: string;
  readonly amount: number;
  readonly destination: string;
  readonly transfer_group: string | undefined;
  readonly idempotencyKey: string | undefined;
  /** Stripe account that it was made in. */
  readonly account: string;
  reversed: boolean;
  amount_reversed?: number;
};

/** What happens to the next requests that create a transfer. */
export type FakeStripeMode =
  | "ok"
  /** The transfer is made, but the answer is lost. */
  | "lose_answer"
  /** The request is lost on the way, so there is no transfer. */
  | "lose_request"
  | "refuse"
  /** The transfer is made and the answer is lost. The next requests get 401 or 403. */
  | "lose_answer_then_401"
  | "lose_answer_then_403";

export async function startFakeStripe() {
  const transfers: FakeTransfer[] = [];
  const keys = new Map<string, FakeTransfer>();
  const state = {
    mode: "ok" as FakeStripeMode,
    listWorks: true,
    /** The account of the secret key. */
    account: "acct_platform",
    /** Requests to create a transfer, also the lost ones. */
    creates: 0,
    onCreate: undefined as (() => void) | undefined,
  };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const url = new URL(req.url ?? "/", "http://stripe.test");
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/v1/account") {
      return reply(200, { id: state.account, object: "account" });
    }
    const id = /^\/v1\/transfers\/(\w+)$/.exec(url.pathname)?.[1];
    if (id) {
      if (!state.listWorks) return reply(500, { error: { type: "api_error", message: "down" } });
      const transfer = transfers.find((one) => one.id === id && one.account === state.account);
      return transfer
        ? reply(200, { object: "transfer", ...transfer })
        : reply(404, {
            error: { type: "invalid_request_error", message: `No such transfer: ${id}` },
          });
    }
    if (url.pathname !== "/v1/transfers") {
      return reply(404, { error: { type: "invalid_request_error", message: url.pathname } });
    }
    if (req.method === "GET") {
      if (!state.listWorks) return reply(500, { error: { type: "api_error", message: "down" } });
      const group = url.searchParams.get("transfer_group");
      const data = transfers.filter(
        (transfer) => transfer.transfer_group === group && transfer.account === state.account
      );
      return reply(200, { object: "list", has_more: false, data });
    }

    state.creates += 1;
    const form = new URLSearchParams(body);
    const key = req.headers["idempotency-key"] as string | undefined;
    if (state.mode === "refuse") {
      const message = "Insufficient funds in your Stripe balance";
      return reply(400, { error: { type: "invalid_request_error", message } });
    }
    const status = Number(/_then_(\d+)$/.exec(state.mode)?.[1]);
    if (status && transfers.length > 0) {
      const message = "This key does not work any more";
      return reply(status, { error: { type: "invalid_request_error", message } });
    }
    let transfer = key ? keys.get(key) : undefined;
    if (!transfer && state.mode !== "lose_request") {
      transfer = {
        id: `tr_${transfers.length + 1}`,
        amount: Number(form.get("amount")),
        destination: form.get("destination") ?? "",
        transfer_group: form.get("transfer_group") ?? undefined,
        idempotencyKey: key,
        account: state.account,
        reversed: false,
      };
      transfers.push(transfer);
      if (key) keys.set(key, transfer);
    }
    state.onCreate?.();
    if (state.mode !== "ok") return req.socket.destroy();
    // Long enough for a second confirm to arrive while this one is under way.
    await new Promise((resolve) => setTimeout(resolve, 100));
    reply(200, { object: "transfer", ...transfer });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    transfers,
    state,
    /** Stripe removes keys after a day or more. */
    forgetKeys: () => keys.clear(),
    env: {
      STRIPE_SECRET_KEY: "sk_test_fake",
      STRIPE_API_BASE: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      CLAWQL_PAYOUTS_ENABLED: "1",
      CLAWQL_PAYOUTS_DRY_RUN: "0",
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export type FakeStripe = Awaited<ReturnType<typeof startFakeStripe>>;
