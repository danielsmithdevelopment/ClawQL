/**
 * MCP tools for payouts, Ramp agent cards, consumer off-ramps, and agent compensation.
 *
 * Enabled with CLAWQL_PAYMENTS_MCP_TOOLS=1. Optional AP2 gate via
 * CLAWQL_PAYMENTS_MCP_REQUIRE_AP2=1 (mandate JWT in tool args).
 */

import { defineRegisteringProviderPlugin, type ProviderPlugin } from "clawql-core";
import { Effect } from "effect";
import { z } from "zod";
import { runPaymentsEffect } from "../runtime/payments-effect-runtime.js";
import { PayoutService } from "../payouts/payout-service.js";
import { RampService } from "../ramp/ramp-service.js";
import { CloudflareWalletService } from "../cloudflare-wallets/cloudflare-wallet-service.js";
import { ConsumerOffRampService } from "../offramp/consumer-offramp-service.js";
import { OfframpWebhookService } from "../offramp/offramp-webhook-service.js";
import { AgentCompensationService } from "../compensation/agent-compensation-service.js";
import { CreditsService } from "../credits/credits-service.js";
import { CreditsContactsService } from "../credits/contacts.js";
import { CreditsDirectoryService } from "../credits/directory.js";
import { CreditsRequestsService, publicMoneyRequest } from "../credits/requests.js";
import { isCreditsP2pEnabled } from "../credits/config.js";
import { isCompensationEnabled } from "../compensation/config.js";
import {
  CreditsInviteEmailService,
  shouldSendInviteEmailOnCreate,
  type InviteEmailResult,
} from "../credits/invite-email.js";
import { CreditsActivityService } from "../credits/activity.js";
import {
  buildClawqlPayUri,
  buildPayDeepLink,
  buildPayQrPayload,
  buildRequestDeepLink,
  payHateoasEnvelope,
} from "../credits/deeplinks.js";
import { renderQrSvg } from "../credits/hateoas-html.js";
import { Ap2MandateService } from "../ap2/ap2-mandate-service.js";
import { isAp2Enabled } from "../ap2/config.js";

export const PAYMENTS_TOOLS_PLUGIN_ID = "clawql-payments-tools";

function parseTruthy(value: string | undefined): boolean {
  if (!value) return false;
  const n = value.trim().toLowerCase();
  return n === "1" || n === "true" || n === "yes" || n === "on";
}

export function paymentsMcpToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseTruthy(env.CLAWQL_PAYMENTS_MCP_TOOLS);
}

function requireAp2(env: NodeJS.ProcessEnv): boolean {
  return parseTruthy(env.CLAWQL_PAYMENTS_MCP_REQUIRE_AP2) && isAp2Enabled(env);
}

async function assertAp2IfRequired(
  env: NodeJS.ProcessEnv,
  mandateJwt: string | undefined
): Promise<void> {
  if (!requireAp2(env)) return;
  if (!mandateJwt?.trim()) {
    throw new Error("AP2 mandate required — pass mandateJwt (CLAWQL_PAYMENTS_MCP_REQUIRE_AP2=1)");
  }
  await runPaymentsEffect(
    Effect.gen(function* () {
      const ap2 = yield* Ap2MandateService;
      return yield* ap2.verifyPaymentMandate({ raw: mandateJwt.trim(), env });
    }),
    env
  );
}

function textResult(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

const payoutCreateSchema = {
  amountUsd: z.number().positive().describe("Payout amount in USD"),
  destination: z.enum(["bank", "usdc"]).optional().describe("bank (Connect) or usdc (Base)"),
  connectAccountId: z.string().optional().describe("Stripe Connect account id for bank payouts"),
  usdcWallet: z.string().optional().describe("0x wallet for USDC payouts"),
  creatorId: z.string().optional().describe("Creator id with saved payout preference"),
  tenantId: z.string().optional(),
  description: z.string().optional(),
  idempotencyKey: z
    .string()
    .optional()
    .describe("Bank payouts: send the same value again after a timeout, so that it is paid once"),
  mandateJwt: z.string().optional().describe("AP2 Payment Mandate JWT when required"),
};

const rampAgentCardSchema = {
  userId: z.string().describe("Ramp user id backing the agent card"),
  amountUsd: z.number().positive().describe("Spend cap in USD"),
  agentId: z.string().optional(),
  displayName: z.string().optional(),
  allowedVendorIds: z.array(z.string()).optional(),
  tenantId: z.string().optional(),
  mandateJwt: z.string().optional(),
};

const cfwHandleSchema = {
  handle: z
    .string()
    .optional()
    .describe("Handle to resolve (default CLAWQL_CLOUDFLARE_WALLETS_HANDLE)"),
  tenantId: z.string().optional(),
  mandateJwt: z.string().optional(),
};

const cfwVirtualWalletSchema = {
  agentId: z.string().describe("Agent id receiving the Virtual Wallet"),
  allowanceUsd: z.number().positive().describe("Total spend allowance in USD"),
  maxTxUsd: z.number().positive().optional().describe("Max single transaction USD"),
  merchantAllowList: z.array(z.string()).optional().describe("Allowed merchant URLs/ids"),
  handle: z.string().optional(),
  tenantId: z.string().optional(),
  mandateJwt: z.string().optional(),
};

const offrampSessionSchema = {
  amountUsd: z.number().positive().describe("USDC amount to sell for fiat"),
  walletAddress: z.string().describe("Creator USDC wallet (0x…)"),
  provider: z.enum(["moonpay", "transak"]).optional(),
  email: z.string().optional(),
  redirectUrl: z.string().optional(),
  tenantId: z.string().optional(),
  creatorId: z.string().optional(),
  mandateJwt: z.string().optional(),
};

const offrampWebhookSchema = {
  provider: z.enum(["moonpay", "transak"]).describe("Off-ramp provider"),
  rawBody: z.string().describe("Raw webhook JSON body"),
  signatureHeader: z
    .string()
    .optional()
    .describe("Moonpay-Signature-V2 header (required for moonpay)"),
  tenantId: z.string().optional(),
  mandateJwt: z.string().optional(),
};

/** Logical: agent.compensation.deposit.stage */
const compensationDepositStageSchema = {
  agentId: z.string().describe("Agent identity to credit"),
  amountUsd: z.number().positive().describe("Amount in USD (or credit units)"),
  asset: z
    .enum(["credits", "funds"])
    .optional()
    .describe("credits (swarm budget, default) or treasury-backed funds"),
  reason: z
    .enum(["sgdop_recruit", "diversity_dividend", "task_bounty", "manual"])
    .optional()
    .describe("Why this compensation exists — use sgdop_recruit when Coordinator recruits"),
  recruitmentId: z
    .string()
    .optional()
    .describe("SGDOP recruitment / blind-spot id for WORM traceability"),
  tenantId: z.string().optional(),
  mandateJwt: z
    .string()
    .optional()
    .describe("AP2 mandate JWT when CLAWQL_PAYMENTS_MCP_REQUIRE_AP2=1"),
};

/** Logical: agent.compensation.cashout.stage */
const compensationCashoutStageSchema = {
  agentId: z.string().describe("Agent whose balance to debit"),
  amountUsd: z.number().positive(),
  source: z.enum(["credits", "funds"]).optional().describe("Ledger bucket to debit"),
  destination: z.enum(["bank", "usdc"]).optional().describe("PayoutService destination"),
  connectAccountId: z.string().optional().describe("Stripe Connect account for bank cash-out"),
  usdcWallet: z.string().optional().describe("0x wallet for USDC cash-out"),
  tenantId: z.string().optional(),
  mandateJwt: z.string().optional(),
};

/** Logical: agent.compensation.*.confirm */
const compensationConfirmSchema = {
  actionId: z.string().describe("Pending action_id from the stage response"),
  code: z.string().describe("confirmation_code from the stage response"),
  mandateJwt: z.string().optional(),
};

/** Safe entry: stage prepaid credit P2P (inert until confirm). */
const creditsTransferStageSchema = {
  toTenantId: z
    .string()
    .optional()
    .describe("Recipient ClawQL tenant id (use toHandle for @payee)"),
  toHandle: z.string().optional().describe("Recipient @username from payments directory"),
  toEmail: z.string().optional().describe("Recipient email (default directory identity)"),
  amountUsd: z.number().positive().describe("Amount in USD to transfer from prepaid credits"),
  fromTenantId: z
    .string()
    .optional()
    .describe("Sender tenant (defaults to payments.json tenant / default)"),
  idempotencyKey: z.string().optional().describe("Replay-safe transfer key"),
  note: z.string().optional(),
  mandateJwt: z.string().optional(),
};

const creditsDirectoryClaimSchema = {
  email: z
    .string()
    .optional()
    .describe("Primary payee identity (recommended default, like Venmo/Cash App email)"),
  handle: z
    .string()
    .optional()
    .describe("Optional privacy username (@alice) — hide email from payers who use @handle"),
  phone: z
    .string()
    .optional()
    .describe(
      "Optional E.164 phone alias (+15551234567). Not a full IdP — verify via customer IdP."
    ),
  phoneVerified: z
    .boolean()
    .optional()
    .describe("IdP/operator assertion phone was verified out-of-band"),
  tenantId: z.string().optional().describe("Tenant that owns the profile"),
  displayName: z.string().optional(),
};

const creditsDirectoryResolveSchema = {
  payee: z.string().optional().describe("Email, @username, phone (+E.164), or tenant id"),
  email: z.string().optional(),
  handle: z.string().optional().describe("Username e.g. @alice"),
  phone: z.string().optional().describe("E.164 phone e.g. +15551234567"),
};

const creditsRequestCreateSchema = {
  to: z.string().describe("Payer email (invites if unknown), @username, or tenant id"),
  amountUsd: z.number().positive(),
  fromTenantId: z.string().optional().describe("Requester tenant"),
  note: z.string().optional().describe("Invoice memo"),
  sendEmail: z
    .boolean()
    .optional()
    .describe("Send invite email (dry-run by default; set CLAWQL_CREDITS_INVITE_EMAIL=1)"),
  emailDryRun: z.boolean().optional().describe("Force email dry-run preview"),
  mandateJwt: z.string().optional(),
};

const creditsRequestAcceptSchema = {
  requestId: z.string(),
  payerTenantId: z.string().optional(),
  mandateJwt: z.string().optional(),
};

const creditsRequestClaimInviteSchema = {
  requestId: z.string(),
  token: z.string().describe("Invite token from create response (shown once)"),
  tenantId: z.string().describe("New or existing tenant id for the invitee"),
  email: z.string().optional(),
  handle: z.string().optional(),
  displayName: z.string().optional(),
};

/** High-impact: confirm staged P2P transfer (+ optional TOTP). */
const creditsTransferConfirmSchema = {
  actionId: z.string().describe("Pending action_id from payments_credits_transfer_stage"),
  code: z.string().describe("confirmation_code from the stage response"),
  totp: z.string().optional().describe("6-digit TOTP when CLAWQL_CREDITS_TRANSFER_REQUIRE_TOTP=1"),
  mandateJwt: z.string().optional(),
};

export function createPaymentsToolsPlugin(env: NodeJS.ProcessEnv = process.env): ProviderPlugin {
  return defineRegisteringProviderPlugin({
    id: PAYMENTS_TOOLS_PLUGIN_ID,
    version: "0.1.0",
    description: "Payments payout, ramp, offramp, credits, and compensation MCP tools",
    register: (api) =>
      Effect.gen(function* () {
        yield* api.registerMcpTool({
          name: "payments_payout_create",
          schema: payoutCreateSchema,
          handler: async (args) => {
            const a = args as {
              amountUsd: number;
              destination?: "bank" | "usdc";
              connectAccountId?: string;
              usdcWallet?: string;
              creatorId?: string;
              tenantId?: string;
              description?: string;
              idempotencyKey?: string;
              mandateJwt?: string;
            };
            await assertAp2IfRequired(env, a.mandateJwt);
            const result = await runPaymentsEffect(
              Effect.gen(function* () {
                const payouts = yield* PayoutService;
                return yield* payouts.createPayout({
                  amountUsd: a.amountUsd,
                  destination: a.destination,
                  connectAccountId: a.connectAccountId,
                  usdcWallet: a.usdcWallet,
                  creatorId: a.creatorId,
                  tenantId: a.tenantId,
                  description: a.description,
                  idempotencyKey: a.idempotencyKey,
                });
              }),
              env
            );
            return textResult(result);
          },
        });

        yield* api.registerMcpTool({
          name: "payments_ramp_agent_card_issue",
          schema: rampAgentCardSchema,
          handler: async (args) => {
            const a = args as {
              userId: string;
              amountUsd: number;
              agentId?: string;
              displayName?: string;
              allowedVendorIds?: string[];
              tenantId?: string;
              mandateJwt?: string;
            };
            await assertAp2IfRequired(env, a.mandateJwt);
            const result = await runPaymentsEffect(
              Effect.gen(function* () {
                const ramp = yield* RampService;
                return yield* ramp.issueAgentCard({
                  userId: a.userId,
                  amountUsd: a.amountUsd,
                  agentId: a.agentId,
                  displayName: a.displayName,
                  allowedVendorIds: a.allowedVendorIds,
                  tenantId: a.tenantId,
                });
              }),
              env
            );
            // Never return PAN/CVV over MCP by default.
            return textResult({
              id: result.id,
              fundId: result.fundId,
              lastFour: result.lastFour,
              amountUsd: result.amountUsd,
              agentScoped: result.agentScoped,
              issuancePath: result.issuancePath,
              dryRun: result.dryRun,
            });
          },
        });

        yield* api.registerMcpTool({
          name: "payments_cloudflare_handle_resolve",
          description:
            "Resolve a Cloudflare Wallets handle (e.g. clawql.cloudflare.pay) for agent identity.",
          schema: cfwHandleSchema,
          handler: async (args) => {
            const a = args as { handle?: string; tenantId?: string; mandateJwt?: string };
            await assertAp2IfRequired(env, a.mandateJwt);
            const result = await runPaymentsEffect(
              Effect.gen(function* () {
                const cfw = yield* CloudflareWalletService;
                return yield* cfw.resolveHandle({
                  handle: a.handle,
                  tenantId: a.tenantId,
                });
              }),
              env
            );
            return textResult(result);
          },
        });

        yield* api.registerMcpTool({
          name: "payments_cloudflare_virtual_wallet_create",
          description:
            "Create a capped Cloudflare Virtual Wallet for an agent (dry-run until CF API ships).",
          schema: cfwVirtualWalletSchema,
          handler: async (args) => {
            const a = args as {
              agentId: string;
              allowanceUsd: number;
              maxTxUsd?: number;
              merchantAllowList?: string[];
              handle?: string;
              tenantId?: string;
              mandateJwt?: string;
            };
            await assertAp2IfRequired(env, a.mandateJwt);
            const result = await runPaymentsEffect(
              Effect.gen(function* () {
                const cfw = yield* CloudflareWalletService;
                return yield* cfw.createVirtualWallet({
                  agentId: a.agentId,
                  allowanceUsd: a.allowanceUsd,
                  maxTxUsd: a.maxTxUsd,
                  merchantAllowList: a.merchantAllowList,
                  handle: a.handle,
                  tenantId: a.tenantId,
                });
              }),
              env
            );
            return textResult(result);
          },
        });

        yield* api.registerMcpTool({
          name: "payments_offramp_session_create",
          schema: offrampSessionSchema,
          handler: async (args) => {
            const a = args as {
              amountUsd: number;
              walletAddress: string;
              provider?: "moonpay" | "transak";
              email?: string;
              redirectUrl?: string;
              tenantId?: string;
              creatorId?: string;
              mandateJwt?: string;
            };
            await assertAp2IfRequired(env, a.mandateJwt);
            const result = await runPaymentsEffect(
              Effect.gen(function* () {
                const offramp = yield* ConsumerOffRampService;
                return yield* offramp.createSession({
                  amountUsd: a.amountUsd,
                  walletAddress: a.walletAddress,
                  provider: a.provider,
                  email: a.email,
                  redirectUrl: a.redirectUrl,
                  tenantId: a.tenantId,
                  creatorId: a.creatorId,
                });
              }),
              env
            );
            return textResult(result);
          },
        });

        yield* api.registerMcpTool({
          name: "payments_offramp_webhook_process",
          schema: offrampWebhookSchema,
          handler: async (args) => {
            const a = args as {
              provider: "moonpay" | "transak";
              rawBody: string;
              signatureHeader?: string;
              tenantId?: string;
              mandateJwt?: string;
            };
            await assertAp2IfRequired(env, a.mandateJwt);
            const result = await runPaymentsEffect(
              Effect.gen(function* () {
                const wh = yield* OfframpWebhookService;
                return yield* wh.process({
                  provider: a.provider,
                  rawBody: a.rawBody,
                  signatureHeader: a.signatureHeader,
                  tenantId: a.tenantId,
                });
              }),
              env
            );
            return textResult(result);
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_directory_claim",
          description:
            "Register pay-by-email (default), optional @username, and optional phone alias in the payments directory.",
          schema: creditsDirectoryClaimSchema,
          handler: async (args) => {
            const a = args as {
              email?: string;
              handle?: string;
              phone?: string;
              phoneVerified?: boolean;
              tenantId?: string;
              displayName?: string;
            };
            const result = await runPaymentsEffect(
              Effect.gen(function* () {
                const directory = yield* CreditsDirectoryService;
                return yield* directory.claim({
                  email: a.email,
                  handle: a.handle,
                  phone: a.phone,
                  phoneVerified: a.phoneVerified,
                  tenantId: a.tenantId?.trim() || "default",
                  displayName: a.displayName,
                });
              }),
              env
            );
            return textResult(result);
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_directory_resolve",
          description:
            "Resolve email, @username, phone, or payee string to a tenant id via the payments directory.",
          schema: creditsDirectoryResolveSchema,
          handler: async (args) => {
            const a = args as {
              payee?: string;
              email?: string;
              handle?: string;
              phone?: string;
            };
            const raw = a.payee?.trim() || a.email?.trim() || a.handle?.trim() || a.phone?.trim();
            if (!raw) throw new Error("Provide payee, email, handle, or phone");
            const resolved = await runPaymentsEffect(
              Effect.gen(function* () {
                const directory = yield* CreditsDirectoryService;
                if (a.email?.trim() && !a.payee) {
                  const entry = yield* directory.getEmail(a.email);
                  if (entry) return entry;
                }
                if (a.handle?.trim() && !a.payee) {
                  const entry = yield* directory.getHandle(a.handle);
                  if (entry) return entry;
                }
                if (a.phone?.trim() && !a.payee) {
                  const entry = yield* directory.getPhone(a.phone);
                  if (entry) return entry;
                }
                return yield* directory.resolveRecipient(raw);
              }),
              env
            );
            return textResult(resolved);
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_directory_list",
          description: "List payments directory profiles (email + optional @username / phone).",
          schema: {},
          handler: async () =>
            textResult({
              profiles: await runPaymentsEffect(
                Effect.gen(function* () {
                  const directory = yield* CreditsDirectoryService;
                  return yield* directory.list();
                }),
                env
              ),
            }),
        });

        yield* api.registerMcpTool({
          name: "payments_credits_contacts_add",
          description:
            "Save a frequent payee (email / @username / phone) to the owner contacts book.",
          schema: {
            to: z.string().describe("Payee email, @username, phone, or tenant id"),
            label: z.string().optional(),
            ownerTenantId: z.string().optional(),
          },
          handler: async (args) => {
            const a = args as { to: string; label?: string; ownerTenantId?: string };
            return textResult(
              await runPaymentsEffect(
                Effect.gen(function* () {
                  const contacts = yield* CreditsContactsService;
                  return yield* contacts.add({
                    ownerTenantId: a.ownerTenantId?.trim() || "default",
                    payee: a.to,
                    label: a.label,
                  });
                }),
                env
              )
            );
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_contacts_list",
          description: "List saved contacts for an owner tenant.",
          schema: { ownerTenantId: z.string().optional() },
          handler: async (args) => {
            const a = args as { ownerTenantId?: string };
            const ownerTenantId = a.ownerTenantId?.trim() || "default";
            return textResult({
              ownerTenantId,
              contacts: await runPaymentsEffect(
                Effect.gen(function* () {
                  const contacts = yield* CreditsContactsService;
                  return yield* contacts.list(ownerTenantId);
                }),
                env
              ),
            });
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_contacts_remove",
          description: "Remove a saved contact by id.",
          schema: {
            contactId: z.string(),
            ownerTenantId: z.string().optional(),
          },
          handler: async (args) => {
            const a = args as { contactId: string; ownerTenantId?: string };
            const ok = await runPaymentsEffect(
              Effect.gen(function* () {
                const contacts = yield* CreditsContactsService;
                return yield* contacts.remove(a.ownerTenantId?.trim() || "default", a.contactId);
              }),
              env
            );
            if (!ok) throw new Error("Unknown contact id");
            return textResult({ removed: true, contactId: a.contactId });
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_contacts_resolve",
          description: "Resolve a contact id or payee string through the directory.",
          schema: {
            contactId: z.string().optional(),
            to: z.string().optional(),
            ownerTenantId: z.string().optional(),
          },
          handler: async (args) => {
            const a = args as { contactId?: string; to?: string; ownerTenantId?: string };
            return textResult(
              await runPaymentsEffect(
                Effect.gen(function* () {
                  const contacts = yield* CreditsContactsService;
                  return yield* contacts.resolvePayee(a.ownerTenantId?.trim() || "default", {
                    contactId: a.contactId,
                    payee: a.to,
                  });
                }),
                env
              )
            );
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_activity",
          description:
            "Recent prepaid activity for a tenant: transfers, money requests/invoices, top-ups (Venmo-style feed).",
          schema: {
            tenantId: z.string().optional(),
            limit: z.number().int().positive().max(100).optional(),
            filter: z.enum(["all", "transfers", "requests", "money", "ledger"]).optional(),
          },
          handler: async (args) => {
            const a = args as {
              tenantId?: string;
              limit?: number;
              filter?: "all" | "transfers" | "requests" | "money" | "ledger";
            };
            const feed = await runPaymentsEffect(
              Effect.gen(function* () {
                const activity = yield* CreditsActivityService;
                return yield* activity.getFeed({
                  tenantId: a.tenantId?.trim() || "default",
                  limit: a.limit,
                  filter: a.filter ?? "money",
                });
              }),
              env
            );
            return textResult(feed);
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_link",
          description:
            "Build HATEOAS / clawql:// deep links for pay or a money request (QR-friendly; does not move money).",
          schema: {
            to: z.string().optional().describe("Payee email, @username, or tenant id"),
            amountUsd: z.number().positive().optional(),
            note: z.string().optional(),
            fromTenantId: z.string().optional(),
            requestId: z
              .string()
              .optional()
              .describe("When set, emit a request deep link instead of pay"),
            includeQrSvg: z
              .boolean()
              .optional()
              .describe("When true with a pay link, include an SVG QR payload"),
          },
          handler: async (args) => {
            const a = args as {
              to?: string;
              amountUsd?: number;
              note?: string;
              fromTenantId?: string;
              requestId?: string;
              includeQrSvg?: boolean;
            };
            const requestId = a.requestId?.trim();
            if (requestId) {
              const url = Effect.runSync(buildRequestDeepLink({ requestId }, env));
              return textResult({
                ok: true,
                kind: "credits.request",
                links: { self: url, approval_url: url },
                approval_url: url,
              });
            }
            const to = a.to?.trim();
            if (!to) throw new Error("Provide to= (payee) or requestId");
            const pay = {
              to,
              amountUsd: a.amountUsd,
              note: a.note,
              fromTenantId: a.fromTenantId,
            };
            const envelope = Effect.runSync(payHateoasEnvelope(pay, env));
            let qrSvg: string | undefined;
            if (a.includeQrSvg) {
              qrSvg = await Effect.runPromise(
                Effect.flatMap(buildPayQrPayload(pay), (payload) => renderQrSvg(payload))
              );
            }
            return textResult({
              ...envelope,
              clawql: Effect.runSync(buildClawqlPayUri(pay)),
              http: Effect.runSync(buildPayDeepLink(pay, env)),
              qrSvg,
            });
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_request_create",
          description:
            "Create a money request / invoice. Prefer email — unknown emails get an invite URL to join ClawQL and pay. Optional invite email (dry-run by default).",
          schema: creditsRequestCreateSchema,
          handler: async (args) => {
            const a = args as {
              to: string;
              amountUsd: number;
              fromTenantId?: string;
              note?: string;
              sendEmail?: boolean;
              emailDryRun?: boolean;
              mandateJwt?: string;
            };
            await assertAp2IfRequired(env, a.mandateJwt);
            const fromTenantId = a.fromTenantId?.trim() || "default";
            const { result, email } = await runPaymentsEffect(
              Effect.gen(function* () {
                const requests = yield* CreditsRequestsService;
                const created = yield* requests.create({
                  requesterTenantId: fromTenantId,
                  to: a.to,
                  amountCents: Math.round(a.amountUsd * 100),
                  note: a.note,
                });
                let sent: InviteEmailResult | undefined;
                if (
                  created.invite &&
                  created.inviteToken &&
                  created.request.inviteUrl &&
                  created.request.payerEmail &&
                  shouldSendInviteEmailOnCreate({ sendEmail: a.sendEmail }, env)
                ) {
                  const directory = yield* CreditsDirectoryService;
                  const inviteEmail = yield* CreditsInviteEmailService;
                  const requester = yield* directory.getTenant(fromTenantId);
                  sent = yield* inviteEmail.send(
                    {
                      toEmail: created.request.payerEmail,
                      inviteUrl: created.request.inviteUrl,
                      requestId: created.request.requestId,
                      amountCents: created.request.amountCents,
                      note: created.request.note,
                      fromLabel:
                        requester?.displayName ||
                        (requester?.handle ? `@${requester.handle}` : undefined) ||
                        requester?.email ||
                        fromTenantId,
                      inviteToken: created.inviteToken,
                      expiresAt: created.request.expiresAt,
                    },
                    { dryRun: a.emailDryRun === true ? true : a.emailDryRun }
                  );
                }
                return { result: created, email: sent };
              }),
              env
            );
            return textResult({
              ...publicMoneyRequest(result.request),
              invite: result.invite,
              inviteToken: result.inviteToken,
              email,
              next: result.invite
                ? "Share inviteUrl / inviteToken (or use email preview); payer runs claim-invite then accept."
                : "Payer: payments_credits_request_accept with requestId.",
            });
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_request_send_invite",
          description:
            "Preview or send the money-request invite email (needs cleartext token from create). Dry-run by default.",
          schema: {
            requestId: z.string(),
            token: z.string().describe("Cleartext invite token from create"),
            email: z.string().optional().describe("Override recipient email"),
            emailDryRun: z.boolean().optional(),
          },
          handler: async (args) => {
            const a = args as {
              requestId: string;
              token: string;
              email?: string;
              emailDryRun?: boolean;
            };
            const { buildRequestInviteUrl } = await import("../credits/requests.js");
            return textResult(
              await runPaymentsEffect(
                Effect.gen(function* () {
                  const requests = yield* CreditsRequestsService;
                  const req = yield* requests.get(a.requestId);
                  if (!req) return yield* Effect.fail(new Error("Unknown request id"));
                  const toEmail = a.email?.trim() || req.payerEmail;
                  if (!toEmail) return yield* Effect.fail(new Error("No payer email — pass email"));
                  const inviteUrl =
                    req.inviteUrl || (yield* buildRequestInviteUrl(a.requestId, a.token, env));
                  const directory = yield* CreditsDirectoryService;
                  const inviteEmail = yield* CreditsInviteEmailService;
                  const requester = yield* directory.getTenant(req.requesterTenantId);
                  return yield* inviteEmail.send(
                    {
                      toEmail,
                      inviteUrl,
                      requestId: a.requestId,
                      amountCents: req.amountCents,
                      note: req.note,
                      fromLabel:
                        requester?.displayName ||
                        (requester?.handle ? `@${requester.handle}` : undefined) ||
                        requester?.email ||
                        req.requesterTenantId,
                      inviteToken: a.token,
                      expiresAt: req.expiresAt,
                    },
                    { dryRun: a.emailDryRun === true ? true : a.emailDryRun }
                  );
                }),
                env
              )
            );
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_request_list",
          description: "List money requests / invoices for a tenant.",
          schema: {
            tenantId: z.string().optional(),
            role: z.enum(["requester", "payer", "any"]).optional(),
          },
          handler: async (args) => {
            const a = args as { tenantId?: string; role?: "requester" | "payer" | "any" };
            const rows = await runPaymentsEffect(
              Effect.gen(function* () {
                const requests = yield* CreditsRequestsService;
                return yield* requests.list({ tenantId: a.tenantId, role: a.role ?? "any" });
              }),
              env
            );
            return textResult({ requests: rows.map(publicMoneyRequest) });
          },
        });

        yield* api.registerMcpTool({
          name: "payments_credits_request_claim_invite",
          description:
            "Claim an email invite from a money request: registers directory identity and links payer tenant.",
          schema: creditsRequestClaimInviteSchema,
          handler: async (args) => {
            const a = args as {
              requestId: string;
              token: string;
              tenantId: string;
              email?: string;
              handle?: string;
              displayName?: string;
            };
            const result = await runPaymentsEffect(
              Effect.gen(function* () {
                const requests = yield* CreditsRequestsService;
                return yield* requests.claimInvite({
                  requestId: a.requestId,
                  token: a.token,
                  tenantId: a.tenantId,
                  email: a.email,
                  handle: a.handle,
                  displayName: a.displayName,
                });
              }),
              env
            );
            return textResult({
              request: publicMoneyRequest(result.request),
              directoryCreated: result.directoryCreated,
              next: "Call payments_credits_request_accept to stage payment.",
            });
          },
        });

        if (Effect.runSync(isCreditsP2pEnabled(env))) {
          yield* api.registerMcpTool({
            name: "payments_credits_request_accept",
            description:
              "Payer accepts a money request: stages a credits transfer (confirm with payments_credits_transfer_confirm). Self-hosted only — requires CLAWQL_CREDITS_P2P_ENABLED=1.",
            schema: creditsRequestAcceptSchema,
            handler: async (args) => {
              const a = args as {
                requestId: string;
                payerTenantId?: string;
                mandateJwt?: string;
              };
              await assertAp2IfRequired(env, a.mandateJwt);
              const payerTenantId = a.payerTenantId?.trim() || "default";
              const { request, staged } = await runPaymentsEffect(
                Effect.gen(function* () {
                  const requests = yield* CreditsRequestsService;
                  const credits = yield* CreditsService;
                  const reqRow = yield* requests.get(a.requestId);
                  if (!reqRow) return yield* Effect.fail(new Error("Unknown request id"));
                  if (reqRow.status === "expired")
                    return yield* Effect.fail(new Error("Request expired"));
                  if (reqRow.status !== "pending") {
                    return yield* Effect.fail(new Error(`Request is ${reqRow.status}`));
                  }
                  if (!reqRow.payerTenantId) {
                    return yield* Effect.fail(
                      new Error(
                        "Payer has not joined yet — claim the invite first: clawql payments credits request claim-invite …"
                      )
                    );
                  }
                  if (reqRow.payerTenantId !== payerTenantId) {
                    return yield* Effect.fail(new Error("Only the payer can accept this request"));
                  }
                  const stagedResult = yield* credits.stageTransfer({
                    fromTenantId: reqRow.payerTenantId,
                    toTenantId: reqRow.requesterTenantId,
                    amountCents: reqRow.amountCents,
                    note: reqRow.note ?? `Payment for request ${reqRow.requestId}`,
                    correlationId: reqRow.correlationId,
                    requestId: reqRow.requestId,
                  });
                  const updated = yield* requests.markAccepted({
                    requestId: reqRow.requestId,
                    payerTenantId,
                    stagedTransferActionId: stagedResult.actionId,
                  });
                  return { request: updated, staged: stagedResult };
                }),
                env
              );
              return textResult({
                request: publicMoneyRequest(request),
                staged,
                next: "High-impact: payments_credits_transfer_confirm with actionId + code (+ totp if required).",
              });
            },
          });

          yield* api.registerMcpTool({
            name: "payments_credits_transfer_stage",
            description:
              "Safe entry point: stage a prepaid credit P2P transfer (self-hosted; CLAWQL_CREDITS_P2P_ENABLED=1). Prefer toEmail or toHandle (@bob). Inert until payments_credits_transfer_confirm.",
            schema: creditsTransferStageSchema,
            handler: async (args) => {
              const a = args as {
                toTenantId?: string;
                toHandle?: string;
                toEmail?: string;
                amountUsd: number;
                fromTenantId?: string;
                idempotencyKey?: string;
                note?: string;
                mandateJwt?: string;
              };
              await assertAp2IfRequired(env, a.mandateJwt);
              const toTenantId = a.toTenantId?.trim();
              if (!a.toEmail?.trim() && !a.toHandle?.trim() && !toTenantId) {
                throw new Error("Provide toEmail, toHandle (@bob), or toTenantId");
              }
              const { result, toHandle, toEmail } = await runPaymentsEffect(
                Effect.gen(function* () {
                  let resolvedTenantId = toTenantId;
                  let resolvedHandle: string | undefined;
                  let resolvedEmail: string | undefined;
                  if (a.toEmail?.trim() || a.toHandle?.trim()) {
                    const directory = yield* CreditsDirectoryService;
                    const resolved = a.toEmail?.trim()
                      ? yield* directory.resolveRecipient(a.toEmail, { forceEmail: true })
                      : yield* directory.resolveRecipient(a.toHandle!, { forceHandle: true });
                    resolvedTenantId = resolved.tenantId;
                    resolvedHandle = resolved.handle;
                    resolvedEmail = resolved.email;
                  }
                  const credits = yield* CreditsService;
                  const staged = yield* credits.stageTransfer({
                    fromTenantId: a.fromTenantId?.trim() || "default",
                    toTenantId: resolvedTenantId!,
                    amountCents: Math.round(a.amountUsd * 100),
                    idempotencyKey: a.idempotencyKey,
                    note: a.note,
                  });
                  return { result: staged, toHandle: resolvedHandle, toEmail: resolvedEmail };
                }),
                env
              );
              return textResult({
                ...result,
                toHandle,
                toEmail,
                next: "High-impact next step: call payments_credits_transfer_confirm with actionId + code (+ totp if required).",
              });
            },
          });

          yield* api.registerMcpTool({
            name: "payments_credits_transfer_confirm",
            description:
              "High-impact: confirm a staged prepaid credit P2P transfer (self-hosted; CLAWQL_CREDITS_P2P_ENABLED=1). Prefer payments_credits_transfer_stage first. Requires TOTP when CLAWQL_CREDITS_TRANSFER_REQUIRE_TOTP=1.",
            schema: creditsTransferConfirmSchema,
            handler: async (args) => {
              const a = args as {
                actionId: string;
                code: string;
                totp?: string;
                mandateJwt?: string;
              };
              await assertAp2IfRequired(env, a.mandateJwt);
              const result = await runPaymentsEffect(
                Effect.gen(function* () {
                  const credits = yield* CreditsService;
                  return yield* credits.confirmTransfer({
                    actionId: a.actionId,
                    code: a.code,
                    totp: a.totp,
                  });
                }),
                env
              );
              return textResult(result);
            },
          });
        }

        if (isCompensationEnabled(env)) {
          yield* api.registerMcpTool({
            name: "agent_compensation_deposit_stage",
            description:
              "Safe entry point: stage an agent compensation deposit (credits/funds). Inert until agent_compensation_deposit_confirm — does not credit the ledger. Self-hosted; CLAWQL_COMPENSATION_ENABLED=1.",
            schema: compensationDepositStageSchema,
            handler: async (args) => {
              const a = args as {
                agentId: string;
                amountUsd: number;
                asset?: "credits" | "funds";
                reason?: "sgdop_recruit" | "diversity_dividend" | "task_bounty" | "manual";
                recruitmentId?: string;
                tenantId?: string;
                mandateJwt?: string;
              };
              await assertAp2IfRequired(env, a.mandateJwt);
              const result = await runPaymentsEffect(
                Effect.gen(function* () {
                  const comp = yield* AgentCompensationService;
                  return yield* comp.stageDeposit({
                    agentId: a.agentId,
                    amountUsd: a.amountUsd,
                    asset: a.asset ?? "credits",
                    reason: a.reason ?? "manual",
                    recruitmentId: a.recruitmentId,
                    tenantId: a.tenantId,
                  });
                }),
                env
              );
              return textResult({
                ...result,
                next: "High-impact next step: call agent_compensation_deposit_confirm with actionId + code to credit the ledger.",
              });
            },
          });

          yield* api.registerMcpTool({
            name: "agent_compensation_deposit_confirm",
            description:
              "High-impact: confirm a staged deposit and credit the agent ledger. Prefer agent_compensation_deposit_stage first; rejects non-deposit pending kinds.",
            schema: compensationConfirmSchema,
            handler: async (args) => {
              const a = args as { actionId: string; code: string; mandateJwt?: string };
              await assertAp2IfRequired(env, a.mandateJwt);
              const view = await runPaymentsEffect(
                Effect.gen(function* () {
                  const comp = yield* AgentCompensationService;
                  return yield* comp.approve({ actionId: a.actionId, code: a.code });
                }),
                env
              );
              if (view.kind !== "deposit_credits" && view.kind !== "deposit_funds") {
                throw new Error(
                  `action ${a.actionId} is kind=${view.kind}; use agent_compensation_cashout_confirm`
                );
              }
              const result = await runPaymentsEffect(
                Effect.gen(function* () {
                  const comp = yield* AgentCompensationService;
                  return yield* comp.confirm({ actionId: a.actionId, code: a.code });
                }),
                env
              );
              return textResult(result);
            },
          });

          yield* api.registerMcpTool({
            name: "agent_compensation_cashout_stage",
            description:
              "Safe entry point: stage an agent cash-out. Inert until agent_compensation_cashout_confirm — does not debit or call PayoutService. Self-hosted; CLAWQL_COMPENSATION_ENABLED=1.",
            schema: compensationCashoutStageSchema,
            handler: async (args) => {
              const a = args as {
                agentId: string;
                amountUsd: number;
                source?: "credits" | "funds";
                destination?: "bank" | "usdc";
                connectAccountId?: string;
                usdcWallet?: string;
                tenantId?: string;
                mandateJwt?: string;
              };
              await assertAp2IfRequired(env, a.mandateJwt);
              const result = await runPaymentsEffect(
                Effect.gen(function* () {
                  const comp = yield* AgentCompensationService;
                  return yield* comp.stageCashout({
                    agentId: a.agentId,
                    amountUsd: a.amountUsd,
                    source: a.source,
                    destination: a.destination,
                    connectAccountId: a.connectAccountId,
                    usdcWallet: a.usdcWallet,
                    tenantId: a.tenantId,
                  });
                }),
                env
              );
              return textResult({
                ...result,
                next: "High-impact next step: call agent_compensation_cashout_confirm with actionId + code to debit and pay out.",
              });
            },
          });

          yield* api.registerMcpTool({
            name: "agent_compensation_cashout_confirm",
            description:
              "High-impact: confirm a staged cash-out (ledger debit + PayoutService). Prefer agent_compensation_cashout_stage first; rejects non-cashout pending kinds.",
            schema: compensationConfirmSchema,
            handler: async (args) => {
              const a = args as { actionId: string; code: string; mandateJwt?: string };
              await assertAp2IfRequired(env, a.mandateJwt);
              const view = await runPaymentsEffect(
                Effect.gen(function* () {
                  const comp = yield* AgentCompensationService;
                  return yield* comp.approve({ actionId: a.actionId, code: a.code });
                }),
                env
              );
              if (view.kind !== "cashout") {
                throw new Error(
                  `action ${a.actionId} is kind=${view.kind}; use agent_compensation_deposit_confirm`
                );
              }
              const result = await runPaymentsEffect(
                Effect.gen(function* () {
                  const comp = yield* AgentCompensationService;
                  return yield* comp.confirm({ actionId: a.actionId, code: a.code });
                }),
                env
              );
              return textResult(result);
            },
          });
        } // isCompensationEnabled
      }),
  });
}
