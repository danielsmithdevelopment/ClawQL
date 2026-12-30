/**
 * Live Base USDC ERC-20 transfer for creator payouts (optional `viem`).
 *
 * Uses dynamic import so `clawql-payments` stays usable without viem installed.
 * Live sends wait for transaction receipt (confirmations) unless skipped.
 */

import { Context, Data, Effect, Layer } from "effect";

export class UsdcSendError extends Data.TaggedError("UsdcSendError")<{
  readonly reason: string;
  readonly cause?: unknown;
  /** True when the transaction was sent and can still go through. */
  readonly maybeSent?: boolean;
  /** True when the chain refused it. That is certain only when `maybeSent` is not set as well. */
  readonly reverted?: boolean;
}> {}

export type SignedUsdcTransfer = {
  readonly txHash: string;
  readonly from: string;
  readonly nonce: number;
  readonly chainId: number;
  /** The signed transaction. Sending exactly this one again cannot pay twice. */
  readonly raw: string;
};

export type UsdcSendResult = {
  txHash: string;
  from: string;
  to: string;
  amountAtomic: bigint;
  chainId: number;
  usdcAsset: string;
  dryRun: boolean;
  /** True when receipt succeeded (or dry-run). False only if wait was skipped. */
  confirmed: boolean;
  blockNumber?: bigint;
  confirmations?: number;
};

export type UsdcReceiptResult = {
  status: "success" | "reverted";
  blockNumber: bigint;
  confirmations: number;
};

const ERC20_TRANSFER_ABI = [
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

const ERC20_TRANSFER_EVENT = [
  {
    type: "event",
    name: "Transfer",
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
] as const;

/** Base mainnet USDC. */
export const USDC_BASE_MAINNET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** Base Sepolia USDC (matches x402 default). */
export const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

function parseTruthy(value: string | undefined): boolean {
  if (!value) return false;
  const n = value.trim().toLowerCase();
  return n === "1" || n === "true" || n === "yes" || n === "on";
}

export function isUsdcPayoutConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CLAWQL_PAYOUTS_USDC_PRIVATE_KEY?.trim());
}

export function usdcPayoutChainId(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_PAYOUTS_USDC_CHAIN_ID?.trim();
  if (raw && Number.isFinite(Number(raw))) return Number(raw);
  const network = env.CLAWQL_X402_NETWORK?.trim() || env.CLAWQL_PAYOUTS_USDC_NETWORK?.trim();
  if (network === "eip155:8453" || network === "base") return 8453;
  return 84532; // Base Sepolia default
}

export function usdcPayoutAsset(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.CLAWQL_PAYOUTS_USDC_ASSET?.trim() || env.CLAWQL_X402_USDC_ASSET?.trim();
  if (explicit) return explicit;
  return usdcPayoutChainId(env) === 8453 ? USDC_BASE_MAINNET : USDC_BASE_SEPOLIA;
}

export function usdcPayoutRpcUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.CLAWQL_PAYOUTS_USDC_RPC_URL?.trim();
  if (explicit) return explicit;
  return usdcPayoutChainId(env) === 8453 ? "https://mainnet.base.org" : "https://sepolia.base.org";
}

/** Confirmations to wait for after broadcast (default 1). */
export function usdcReceiptConfirmations(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_PAYOUTS_USDC_CONFIRMATIONS?.trim();
  if (raw && Number.isFinite(Number(raw)) && Number(raw) >= 0) return Math.floor(Number(raw));
  return 1;
}

export function usdcReceiptTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAWQL_PAYOUTS_USDC_RECEIPT_TIMEOUT_MS?.trim();
  if (raw && Number.isFinite(Number(raw)) && Number(raw) > 0) return Math.floor(Number(raw));
  return 120_000;
}

export function usdcSkipReceipt(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseTruthy(env.CLAWQL_PAYOUTS_USDC_SKIP_RECEIPT);
}

function toAtomicUsdc(amountUsd: number): bigint {
  return BigInt(Math.round(amountUsd * 1_000_000));
}

export type WaitForUsdcReceiptInput = {
  txHash: string;
  chainId?: number;
  confirmations?: number;
  timeoutMs?: number;
};

/**
 * Wait for a previously broadcast USDC payout tx to be mined (Effect-primary).
 */
export function waitForUsdcReceiptEffect(
  input: WaitForUsdcReceiptInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<UsdcReceiptResult, UsdcSendError> {
  return Effect.tryPromise({
    try: async () => {
      const chainId = input.chainId ?? usdcPayoutChainId(env);
      const confirmations = input.confirmations ?? usdcReceiptConfirmations(env);
      const timeout = input.timeoutMs ?? usdcReceiptTimeoutMs(env);

      let viem: typeof import("viem");
      let chains: typeof import("viem/chains");
      try {
        viem = await import("viem");
        chains = await import("viem/chains");
      } catch (cause) {
        throw new UsdcSendError({
          reason: "viem is required for USDC receipt confirmation — npm i viem",
          cause,
        });
      }

      const chain = chainId === 8453 ? chains.base : chains.baseSepolia;
      const publicClient = viem.createPublicClient({
        chain,
        transport: viem.http(usdcPayoutRpcUrl(env)),
      });

      try {
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: input.txHash as `0x${string}`,
          confirmations: Math.max(1, confirmations),
          timeout,
          // Otherwise viem can return the receipt of another transaction with the same number.
          checkReplacement: false,
        });
        if (receipt.status !== "success") {
          throw new UsdcSendError({
            reason: `USDC transfer reverted (tx ${input.txHash})`,
            reverted: true,
          });
        }
        return {
          status: "success" as const,
          blockNumber: receipt.blockNumber,
          confirmations: Math.max(1, confirmations),
        };
      } catch (cause) {
        if (cause instanceof UsdcSendError) throw cause;
        throw new UsdcSendError({
          reason: cause instanceof Error ? cause.message : "USDC receipt wait failed",
          cause,
        });
      }
    },
    catch: (cause) =>
      cause instanceof UsdcSendError
        ? cause
        : new UsdcSendError({
            reason: cause instanceof Error ? cause.message : "USDC receipt wait failed",
            cause,
          }),
  });
}

export type FoundUsdcTransfer =
  | { readonly status: "paid" }
  | { readonly status: "not_paid" }
  /** It can still go through. Sending it again only helps it along. */
  | { readonly status: "send_again" }
  | { readonly status: "unknown"; readonly reason: string };

/** What happened to a transfer that was signed and may have been sent. */
export function findUsdcTransferEffect(
  signed: SignedUsdcTransfer,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<FoundUsdcTransfer, UsdcSendError> {
  return Effect.tryPromise({
    try: async (): Promise<FoundUsdcTransfer> => {
      const viem = await import("viem");
      const client = viem.createPublicClient({ transport: viem.http(usdcPayoutRpcUrl(env)) });
      const unknown = (reason: string) => ({ status: "unknown" as const, reason });
      if ((await client.getChainId()) !== signed.chainId) {
        return unknown(`transaction ${signed.txHash} was sent on chain ${signed.chainId}`);
      }
      const receipt = () =>
        client
          .getTransactionReceipt({ hash: signed.txHash as `0x${string}` })
          .catch((cause: unknown) => {
            if (cause instanceof viem.TransactionReceiptNotFoundError) return null;
            throw cause;
          });
      // Read before the receipt. A nonce is used once, so when another transaction has used it
      // and ours has no receipt, ours can never go through.
      const usedNonces = await client.getTransactionCount({
        address: signed.from as `0x${string}`,
        blockTag: "finalized",
      });
      const found = await receipt();
      if (!found) return { status: usedNonces > signed.nonce ? "not_paid" : "send_again" };
      if (found.status === "success") {
        const confirmations = (await client.getBlockNumber()) - found.blockNumber + 1n;
        return {
          status: confirmations >= usdcReceiptConfirmations(env) ? "paid" : "send_again",
        };
      }
      // Until the block is final, the chain can still replace it by one where this succeeds.
      const final = await client.getBlock({ blockTag: "finalized" });
      return final.number !== null && final.number >= found.blockNumber
        ? { status: "not_paid" }
        : unknown(`transaction ${signed.txHash} failed, but that is not final yet`);
    },
    catch: (cause) =>
      new UsdcSendError({
        reason: cause instanceof Error ? cause.message : "USDC lookup failed",
        cause,
      }),
  });
}

/**
 * Whether a transaction succeeded and, with `expected`, sent that USDC to that wallet. Fails when
 * the chain cannot be asked, or is another one.
 */
export function usdcTransactionSucceededEffect(
  input: {
    txHash: string;
    chainId?: number;
    expected?: { to: string; amountCents: number };
  },
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<boolean, UsdcSendError> {
  return Effect.tryPromise({
    try: async () => {
      const viem = await import("viem");
      const client = viem.createPublicClient({ transport: viem.http(usdcPayoutRpcUrl(env)) });
      if ((await client.getChainId()) !== (input.chainId ?? usdcPayoutChainId(env))) {
        throw new Error("The RPC address is for another chain");
      }
      const receipt = await client
        .getTransactionReceipt({ hash: input.txHash as `0x${string}` })
        .catch((cause: unknown) => {
          if (cause instanceof viem.TransactionReceiptNotFoundError) return null;
          throw cause;
        });
      if (receipt?.status !== "success") return false;
      const { expected } = input;
      if (!expected) return true;
      return viem
        .parseEventLogs({ abi: ERC20_TRANSFER_EVENT, logs: receipt.logs })
        .some(
          ({ address, args }) =>
            viem.isAddressEqual(address, usdcPayoutAsset(env) as `0x${string}`) &&
            viem.isAddressEqual(args.to, expected.to as `0x${string}`) &&
            args.value === toAtomicUsdc(expected.amountCents / 100)
        );
    },
    catch: (cause) =>
      new UsdcSendError({
        reason: cause instanceof Error ? cause.message : "USDC lookup failed",
        cause,
      }),
  });
}

export type SendUsdcPayoutInput = {
  to: string;
  amountUsd: number;
  correlationId?: string;
  /** Called with the signed transaction before it is sent. */
  beforeSend?: (signed: SignedUsdcTransfer) => Promise<void>;
  /** Sends exactly this transaction instead of a new one. */
  again?: SignedUsdcTransfer;
};

/**
 * Send USDC on Base (Effect-primary). Dry-run when no private key or CLAWQL_PAYOUTS_USDC_DRY_RUN=1.
 * Live path waits for receipt unless CLAWQL_PAYOUTS_USDC_SKIP_RECEIPT=1.
 */
export function sendUsdcPayoutEffect(
  input: SendUsdcPayoutInput,
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<UsdcSendResult, UsdcSendError> {
  return Effect.gen(function* () {
    const to = input.to.trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(to)) {
      return yield* Effect.fail(
        new UsdcSendError({ reason: `Invalid USDC wallet address: ${to}` })
      );
    }
    if (!Number.isFinite(input.amountUsd) || input.amountUsd <= 0) {
      return yield* Effect.fail(new UsdcSendError({ reason: "amountUsd must be > 0" }));
    }

    const amountAtomic = toAtomicUsdc(input.amountUsd);
    const chainId = usdcPayoutChainId(env);
    const usdcAsset = usdcPayoutAsset(env);
    const dryFlag = env.CLAWQL_PAYOUTS_USDC_DRY_RUN?.trim().toLowerCase();
    const forceDry = dryFlag === "1" || dryFlag === "true" || dryFlag === "yes" || dryFlag === "on";

    if (input.again && forceDry) {
      return yield* Effect.fail(
        new UsdcSendError({ reason: "Dry-run is on, so nothing is sent again", maybeSent: true })
      );
    }
    if (!input.again && (forceDry || !isUsdcPayoutConfigured(env))) {
      return {
        txHash: `0xdry${Date.now().toString(16)}`,
        from: "0x0000000000000000000000000000000000000000",
        to,
        amountAtomic,
        chainId,
        usdcAsset,
        dryRun: true,
        confirmed: true,
        confirmations: usdcReceiptConfirmations(env),
      };
    }

    const pk = env.CLAWQL_PAYOUTS_USDC_PRIVATE_KEY?.trim() ?? "";
    const { signed, sendError } = yield* Effect.tryPromise({
      try: async () => {
        let viem: typeof import("viem");
        let accounts: typeof import("viem/accounts");
        let chains: typeof import("viem/chains");
        try {
          viem = await import("viem");
          accounts = await import("viem/accounts");
          chains = await import("viem/chains");
        } catch (cause) {
          throw new UsdcSendError({
            reason: "viem is required for live USDC payouts — npm i viem",
            cause,
          });
        }

        const chain = chainId === 8453 ? chains.base : chains.baseSepolia;
        const transport = viem.http(usdcPayoutRpcUrl(env));
        const send = (raw: string) =>
          viem
            .createWalletClient({ chain, transport })
            .sendRawTransaction({ serializedTransaction: raw as `0x${string}` });

        if (input.again) {
          try {
            await input.beforeSend?.(input.again);
          } catch (cause) {
            throw new UsdcSendError({
              reason: cause instanceof Error ? cause.message : "USDC transfer failed",
              cause,
              maybeSent: true,
            });
          }
          // An error is normal when the chain already has it. Only the receipt counts.
          const sendError = await send(input.again.raw).then(
            () => undefined,
            (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
          );
          return { signed: input.again, sendError };
        }

        // Sign and save first, so that exactly this transaction can be found or sent again.
        let signed: SignedUsdcTransfer;
        try {
          const account = accounts.privateKeyToAccount(
            pk.startsWith("0x") ? (pk as `0x${string}`) : `0x${pk}`
          );
          const client = viem.createWalletClient({ account, chain, transport });
          const request = await client.prepareTransactionRequest({
            to: usdcAsset as `0x${string}`,
            data: viem.encodeFunctionData({
              abi: ERC20_TRANSFER_ABI,
              functionName: "transfer",
              args: [to as `0x${string}`, amountAtomic],
            }),
          });
          const raw = await client.signTransaction(
            request as Parameters<typeof client.signTransaction>[0]
          );
          signed = {
            txHash: viem.keccak256(raw),
            from: account.address,
            nonce: request.nonce,
            chainId,
            raw,
          };
          await input.beforeSend?.(signed);
        } catch (cause) {
          throw new UsdcSendError({
            reason: cause instanceof Error ? cause.message : "USDC transfer failed",
            cause,
          });
        }
        try {
          await send(signed.raw);
        } catch (cause) {
          throw new UsdcSendError({
            reason: cause instanceof Error ? cause.message : "USDC transfer failed",
            cause,
            maybeSent: true,
          });
        }
        return { signed, sendError: undefined };
      },
      catch: (cause) =>
        cause instanceof UsdcSendError
          ? cause
          : new UsdcSendError({
              reason: cause instanceof Error ? cause.message : "USDC transfer failed",
              cause,
            }),
    });

    const sent = {
      txHash: signed.txHash,
      from: signed.from,
      to,
      amountAtomic,
      chainId: signed.chainId,
      usdcAsset,
      dryRun: false,
    };
    if (usdcSkipReceipt(env) && !sendError) {
      return {
        ...sent,
        confirmed: false,
      };
    }
    const unconfirmed = (error: UsdcSendError) =>
      new UsdcSendError({
        ...error,
        reason: sendError ? `${error.reason} (sending it said: ${sendError})` : error.reason,
        maybeSent: true,
      });
    const receipt = yield* waitForUsdcReceiptEffect(
      { txHash: signed.txHash, chainId: signed.chainId },
      env
    ).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const isFinal =
            error.reverted &&
            (yield* findUsdcTransferEffect(signed, env).pipe(
              Effect.map((found) => found.status === "not_paid"),
              Effect.orElseSucceed(() => false)
            ));
          return yield* Effect.fail(isFinal ? error : unconfirmed(error));
        })
      )
    );
    return {
      ...sent,
      confirmed: true,
      blockNumber: receipt.blockNumber,
      confirmations: receipt.confirmations,
    };
  });
}

/** Promise façade for callers that still await USDC receipt confirmation. */
export async function waitForUsdcReceipt(
  input: WaitForUsdcReceiptInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<UsdcReceiptResult> {
  return Effect.runPromise(waitForUsdcReceiptEffect(input, env));
}

/** Promise façade for callers that still await USDC sends. */
export async function sendUsdcPayout(
  input: SendUsdcPayoutInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<UsdcSendResult> {
  return Effect.runPromise(sendUsdcPayoutEffect(input, env));
}

/** Effect surface over Base USDC payout broadcast + receipt wait. */
export class UsdcSendService extends Context.Service<
  UsdcSendService,
  {
    readonly send: (input: SendUsdcPayoutInput) => Effect.Effect<UsdcSendResult, UsdcSendError>;
    readonly waitForReceipt: (
      input: WaitForUsdcReceiptInput
    ) => Effect.Effect<UsdcReceiptResult, UsdcSendError>;
  }
>()("clawql/UsdcSendService") {}

export function usdcSendLiveLayer(
  env: NodeJS.ProcessEnv = process.env
): Layer.Layer<UsdcSendService> {
  return Layer.succeed(
    UsdcSendService,
    UsdcSendService.of({
      send: (input) => sendUsdcPayoutEffect(input, env),
      waitForReceipt: (input) => waitForUsdcReceiptEffect(input, env),
    })
  );
}
