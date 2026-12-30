import { classifyAccounting } from "../accounting/classify.js";
import type { PaymentAccounting } from "../accounting/types.js";

export type { PaymentAccounting };

export type PaymentEventKind =
  | "STRIPE_SUBSCRIPTION_CREATED"
  | "STRIPE_INVOICE_PAID"
  | "STRIPE_REFUND"
  | "STRIPE_PAYMENT_FAILED"
  | "STRIPE_SUBSCRIPTION_PAST_DUE"
  | "STRIPE_DUNNING_RECOVERED"
  | "STRIPE_METER_REPORTED"
  | "STRIPE_WEBHOOK_RETRIED"
  | "STRIPE_WEBHOOK_DISMISSED"
  | "X402_PAYMENT_RECEIVED"
  | "X402_PAYMENT_FAILED"
  | "ENTITLEMENT_LIMIT_REACHED"
  | "PLAN_UPGRADED"
  | "PLAN_DOWNGRADED"
  | "AP2_MANDATE_VERIFIED"
  | "AP2_MANDATE_FAILED"
  | "ACP_CHECKOUT_CREATED"
  | "ACP_CHECKOUT_COMPLETED"
  | "PAYPAL_ORDER_CREATED"
  | "PAYPAL_ORDER_CAPTURED"
  | "PAYPAL_CAPTURE_FAILED"
  | "ADYEN_SESSION_CREATED"
  | "ADYEN_PAYMENT_AUTHORIZED"
  | "ADYEN_PAYMENT_FAILED"
  | "ADYEN_WEBHOOK_PROCESSED"
  | "CONNECT_ACCOUNT_CREATED"
  | "PAYOUT_INITIATED"
  | "PAYOUT_PAID"
  | "PAYOUT_FAILED"
  | "PAYOUT_UNCONFIRMED"
  | "RAMP_FUND_CREATED"
  | "RAMP_VIRTUAL_CARD_ISSUED"
  | "RAMP_AGENT_CARD_ISSUED"
  | "CLOUDFLARE_HANDLE_RESOLVED"
  | "CLOUDFLARE_VIRTUAL_WALLET_ISSUED"
  | "CLOUDFLARE_VIRTUAL_WALLET_REVOKED"
  | "OFFRAMP_SESSION_CREATED"
  | "OFFRAMP_UPDATED"
  | "OFFRAMP_COMPLETED"
  | "OFFRAMP_FAILED"
  | "BANK_LINKED"
  | "CREDIT_TOPUP_PENDING"
  | "CREDIT_TOPUP_SETTLED"
  | "CREDIT_TOPUP_FAILED"
  | "CREDIT_DEBITED"
  | "CREDIT_TRANSFER_SENT"
  | "CREDIT_TRANSFER_RECEIVED"
  | "CREDIT_HELD"
  | "CREDIT_CAPTURED"
  | "CREDIT_RELEASED"
  | "COMPENSATION_DEPOSIT_STAGED"
  | "COMPENSATION_DEPOSIT_CONFIRMED"
  | "COMPENSATION_DEPOSIT_FAILED"
  | "COMPENSATION_CASHOUT_STAGED"
  | "COMPENSATION_CASHOUT_COMPLETED"
  | "COMPENSATION_CASHOUT_FAILED"
  | "COMPENSATION_CASHOUT_SETTLED"
  | "COMPENSATION_CANCELLED"
  | "ORG_PROVISIONED"
  | "ORG_MEMBER_ADDED"
  | "ORG_PLAN_CHANGED"
  | "ACCOUNT_DELETED"
  | "USAGE_REPORTED_TO_BILLING";

export type PaymentProvider =
  | "stripe"
  | "x402"
  | "ap2"
  | "acp"
  | "paypal"
  | "adyen"
  | "ramp"
  | "cloudflare_wallets"
  | "payouts"
  | "offramp"
  | "credits"
  | "compensation"
  | "billing";

export type PaymentWormPayload = {
  provider: PaymentProvider;
  amount_usd?: number;
  amount_usdc?: number;
  tenant_id: string;
  plan?: string;
  resource?: string;
  agent_id?: string;
  balance_usd?: number;
  /** Compensation reason (e.g. sgdop_recruit). */
  reason?: string;
  /** SGDOP recruitment / blind-spot correlation. */
  recruitment_id?: string;
  /** Counterparty tenant for P2P credit transfers. */
  counterparty_tenant_id?: string;
  /** CPC org id (billing / provision events). */
  org_id?: string;
  /** Dunning / proration classifier (Stripe invoice / subscription signals). */
  dunning_stage?: string;
  billing_reason?: string;
  attempt_count?: number;
  subscription_id?: string;
  subscription_status?: string;
  is_proration?: boolean;
};

/** Durable payment audit entry with hash-chained integrity fields on disk. */
export type PaymentWormEntry = {
  ts: string;
  category: "payment";
  action: PaymentEventKind;
  summary: string;
  correlationId?: string;
  payload: PaymentWormPayload;
  /** Optional accounting enrichment (auto-filled on new writes). */
  accounting?: PaymentAccounting;
};

export function buildPaymentWormEntry(input: {
  eventKind: PaymentEventKind;
  summary: string;
  payload: PaymentWormPayload;
  correlationId?: string;
  accounting?: PaymentAccounting;
}): PaymentWormEntry {
  const accounting = input.accounting ?? classifyAccounting(input.eventKind, input.payload);
  return {
    ts: new Date().toISOString(),
    category: "payment",
    action: input.eventKind,
    summary: input.summary,
    correlationId: input.correlationId,
    payload: input.payload,
    accounting,
  };
}

export function buildStripeInvoicePaidEntry(input: {
  tenantId: string;
  amountUsd: number;
  plan?: string;
  correlationId?: string;
  resource?: string;
  billingReason?: string;
  isProration?: boolean;
  subscriptionId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "STRIPE_INVOICE_PAID",
    summary: `Stripe invoice paid $${input.amountUsd.toFixed(2)} for tenant ${input.tenantId}`,
    correlationId: input.correlationId,
    payload: {
      provider: "stripe",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      plan: input.plan,
      resource: input.resource,
      billing_reason: input.billingReason,
      is_proration: input.isProration,
      subscription_id: input.subscriptionId,
    },
  });
}

export function buildStripeRefundEntry(input: {
  tenantId: string;
  amountUsd: number;
  plan?: string;
  correlationId?: string;
  resource?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "STRIPE_REFUND",
    summary: `Stripe refund $${input.amountUsd.toFixed(2)} for tenant ${input.tenantId}`,
    correlationId: input.correlationId,
    payload: {
      provider: "stripe",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      plan: input.plan,
      resource: input.resource,
    },
  });
}

export function buildStripePaymentFailedEntry(input: {
  tenantId: string;
  amountUsd: number;
  plan?: string;
  correlationId?: string;
  invoiceId: string;
  dunningStage: string;
  billingReason: string;
  attemptCount: number;
  isProration: boolean;
  subscriptionId?: string | null;
  hostedInvoiceUrl?: string | null;
}): PaymentWormEntry {
  const prorationNote = input.isProration ? " (proration)" : "";
  return buildPaymentWormEntry({
    eventKind: "STRIPE_PAYMENT_FAILED",
    summary: `Stripe invoice payment failed${prorationNote} for ${input.invoiceId} [${input.dunningStage}]`,
    correlationId: input.correlationId,
    payload: {
      provider: "stripe",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      plan: input.plan,
      resource: input.invoiceId,
      dunning_stage: input.dunningStage,
      billing_reason: input.billingReason,
      attempt_count: input.attemptCount,
      is_proration: input.isProration,
      subscription_id: input.subscriptionId ?? undefined,
    },
  });
}

export function buildStripeSubscriptionDunningEntry(input: {
  tenantId: string;
  plan?: string;
  correlationId?: string;
  stage: "past_due" | "unpaid" | "canceled" | "recovered";
  subscriptionId: string;
  subscriptionStatus: string;
}): PaymentWormEntry {
  const eventKind =
    input.stage === "recovered" ? "STRIPE_DUNNING_RECOVERED" : "STRIPE_SUBSCRIPTION_PAST_DUE";
  return buildPaymentWormEntry({
    eventKind,
    summary: `Stripe subscription ${input.subscriptionId} ${input.stage} (status=${input.subscriptionStatus})`,
    correlationId: input.correlationId,
    payload: {
      provider: "stripe",
      tenant_id: input.tenantId,
      plan: input.plan,
      resource: input.subscriptionId,
      dunning_stage: input.stage,
      subscription_id: input.subscriptionId,
      subscription_status: input.subscriptionStatus,
    },
  });
}

export function buildX402PaymentReceivedEntry(input: {
  tenantId: string;
  amountUsdc: number;
  resource: string;
  agentId?: string;
  correlationId?: string;
  /** Settlement transaction hash (audit 6.01 — only after facilitator settle). */
  txHash?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "X402_PAYMENT_RECEIVED",
    summary: `x402 payment ${input.amountUsdc} USDC for ${input.resource}`,
    correlationId: input.correlationId,
    payload: {
      provider: "x402",
      amount_usdc: input.amountUsdc,
      tenant_id: input.tenantId,
      resource: input.resource,
      agent_id: input.agentId,
      ...(input.txHash ? { tx_hash: input.txHash } : {}),
    },
  });
}

export function buildX402PaymentFailedEntry(input: {
  tenantId: string;
  resource: string;
  reason: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "X402_PAYMENT_FAILED",
    summary: `x402 payment failed for ${input.resource}: ${input.reason}`,
    correlationId: input.correlationId,
    payload: {
      provider: "x402",
      tenant_id: input.tenantId,
      resource: input.resource,
    },
  });
}

export function buildEntitlementLimitReachedEntry(input: {
  tenantId: string;
  plan: string;
  resource: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ENTITLEMENT_LIMIT_REACHED",
    summary: `Entitlement limit reached for ${input.resource} on plan ${input.plan}`,
    correlationId: input.correlationId,
    payload: {
      provider: "stripe",
      tenant_id: input.tenantId,
      plan: input.plan,
      resource: input.resource,
    },
  });
}

export function buildPlanChangedEntry(input: {
  tenantId: string;
  fromPlan: string;
  toPlan: string;
  upgraded: boolean;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: input.upgraded ? "PLAN_UPGRADED" : "PLAN_DOWNGRADED",
    summary: `Plan ${input.upgraded ? "upgrade" : "downgrade"} ${input.fromPlan} → ${input.toPlan}`,
    correlationId: input.correlationId,
    payload: {
      provider: "stripe",
      tenant_id: input.tenantId,
      plan: input.toPlan,
    },
  });
}

export function buildStripeMeterReportedEntry(input: {
  tenantId: string;
  value: number;
  eventName: string;
  stripeCustomerId: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "STRIPE_METER_REPORTED",
    summary: `Stripe meter ${input.eventName} +${input.value} for tenant ${input.tenantId}`,
    correlationId: input.correlationId,
    payload: {
      provider: "stripe",
      tenant_id: input.tenantId,
      resource: input.eventName,
    },
  });
}

export function buildStripeWebhookRetriedEntry(input: {
  tenantId: string;
  eventId: string;
  eventType: string;
  operator: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "STRIPE_WEBHOOK_RETRIED",
    summary: `Operator ${input.operator} retried Stripe webhook ${input.eventId} (${input.eventType})`,
    correlationId: input.correlationId ?? input.eventId,
    payload: {
      provider: "stripe",
      tenant_id: input.tenantId,
      resource: input.eventId,
      reason: `operator=${input.operator} action=retry event_type=${input.eventType}`,
    },
  });
}

export function buildStripeWebhookDismissedEntry(input: {
  tenantId: string;
  eventId: string;
  operator: string;
  reason: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "STRIPE_WEBHOOK_DISMISSED",
    summary: `Operator ${input.operator} dismissed stuck Stripe webhook ${input.eventId}: ${input.reason}`,
    correlationId: input.correlationId ?? input.eventId,
    payload: {
      provider: "stripe",
      tenant_id: input.tenantId,
      resource: input.eventId,
      reason: `operator=${input.operator} action=dismiss reason=${input.reason}`,
    },
  });
}

export function buildAp2MandateVerifiedEntry(input: {
  tenantId: string;
  resource: string;
  mandateId?: string;
  signed?: boolean;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "AP2_MANDATE_VERIFIED",
    summary: `AP2 mandate verified for ${input.resource}${input.mandateId ? ` (${input.mandateId})` : ""}${input.signed ? " [signed]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "ap2",
      tenant_id: input.tenantId,
      resource: input.resource,
      agent_id: input.mandateId,
    },
  });
}

export function buildAp2MandateFailedEntry(input: {
  tenantId: string;
  resource: string;
  reason: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "AP2_MANDATE_FAILED",
    summary: `AP2 mandate failed for ${input.resource}: ${input.reason}`,
    correlationId: input.correlationId,
    payload: {
      provider: "ap2",
      tenant_id: input.tenantId,
      resource: input.resource,
    },
  });
}

export function buildAcpCheckoutCreatedEntry(input: {
  tenantId: string;
  checkoutSessionId: string;
  amountUsd: number;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ACP_CHECKOUT_CREATED",
    summary: `ACP checkout ${input.checkoutSessionId} created ($${input.amountUsd.toFixed(2)})`,
    correlationId: input.correlationId,
    payload: {
      provider: "acp",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.checkoutSessionId,
    },
  });
}

export function buildAcpCheckoutCompletedEntry(input: {
  tenantId: string;
  checkoutSessionId: string;
  amountUsd: number;
  paymentIntentId?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ACP_CHECKOUT_COMPLETED",
    summary: `ACP checkout ${input.checkoutSessionId} completed ($${input.amountUsd.toFixed(2)})`,
    correlationId: input.correlationId,
    payload: {
      provider: "acp",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.paymentIntentId ?? input.checkoutSessionId,
    },
  });
}

export function buildPaypalOrderCreatedEntry(input: {
  tenantId: string;
  orderId: string;
  amountUsd: number;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "PAYPAL_ORDER_CREATED",
    summary: `PayPal order ${input.orderId} created ($${input.amountUsd.toFixed(2)})`,
    correlationId: input.correlationId,
    payload: {
      provider: "paypal",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.orderId,
    },
  });
}

export function buildPaypalOrderCapturedEntry(input: {
  tenantId: string;
  orderId: string;
  amountUsd?: number;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "PAYPAL_ORDER_CAPTURED",
    summary: `PayPal order ${input.orderId} captured${input.amountUsd !== undefined ? ` ($${input.amountUsd.toFixed(2)})` : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "paypal",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.orderId,
    },
  });
}

export function buildPaypalCaptureFailedEntry(input: {
  tenantId: string;
  orderId: string;
  reason: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "PAYPAL_CAPTURE_FAILED",
    summary: `PayPal capture failed for ${input.orderId}: ${input.reason}`,
    correlationId: input.correlationId,
    payload: {
      provider: "paypal",
      tenant_id: input.tenantId,
      resource: input.orderId,
    },
  });
}

export function buildAdyenSessionCreatedEntry(input: {
  tenantId: string;
  sessionId: string;
  amountUsd: number;
  reference?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ADYEN_SESSION_CREATED",
    summary: `Adyen session ${input.sessionId} created ($${input.amountUsd.toFixed(2)})`,
    correlationId: input.correlationId,
    payload: {
      provider: "adyen",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.reference ?? input.sessionId,
    },
  });
}

export function buildAdyenPaymentAuthorizedEntry(input: {
  tenantId: string;
  pspReference?: string;
  amountUsd?: number;
  reference?: string;
  resultCode?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ADYEN_PAYMENT_AUTHORIZED",
    summary: `Adyen payment authorised${input.pspReference ? ` ${input.pspReference}` : ""}${input.amountUsd !== undefined ? ` ($${input.amountUsd.toFixed(2)})` : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "adyen",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.pspReference ?? input.reference,
    },
  });
}

export function buildAdyenPaymentFailedEntry(input: {
  tenantId: string;
  reference?: string;
  reason: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ADYEN_PAYMENT_FAILED",
    summary: `Adyen payment failed${input.reference ? ` for ${input.reference}` : ""}: ${input.reason}`,
    correlationId: input.correlationId,
    payload: {
      provider: "adyen",
      tenant_id: input.tenantId,
      resource: input.reference,
    },
  });
}

export function buildAdyenWebhookProcessedEntry(input: {
  tenantId: string;
  eventCode: string;
  success: boolean;
  pspReference?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ADYEN_WEBHOOK_PROCESSED",
    summary: `Adyen webhook ${input.eventCode} success=${input.success}${input.pspReference ? ` (${input.pspReference})` : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "adyen",
      tenant_id: input.tenantId,
      resource: input.pspReference ?? input.eventCode,
    },
  });
}

export function buildConnectAccountCreatedEntry(input: {
  tenantId: string;
  accountId: string;
  email?: string;
  dryRun?: boolean;
  correlationId?: string;
}): PaymentWormEntry {
  void input.email;
  return buildPaymentWormEntry({
    eventKind: "CONNECT_ACCOUNT_CREATED",
    summary: `Stripe Connect account ${input.accountId} created${input.dryRun ? " [dry-run]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "payouts",
      tenant_id: input.tenantId,
      resource: input.accountId,
    },
  });
}

export function buildPayoutInitiatedEntry(input: {
  tenantId: string;
  payoutId: string;
  amountUsd: number;
  destination: "bank" | "usdc";
  dryRun?: boolean;
  correlationId?: string;
  creatorId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "PAYOUT_INITIATED",
    summary: `Payout ${input.payoutId} initiated $${input.amountUsd.toFixed(2)} → ${input.destination}${input.dryRun ? " [dry-run]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "payouts",
      amount_usd: input.destination === "bank" ? input.amountUsd : undefined,
      amount_usdc: input.destination === "usdc" ? input.amountUsd : undefined,
      tenant_id: input.tenantId,
      resource: input.payoutId,
      agent_id: input.creatorId,
    },
  });
}

export function buildPayoutPaidEntry(input: {
  tenantId: string;
  payoutId: string;
  amountUsd: number;
  destination: "bank" | "usdc";
  correlationId?: string;
  creatorId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "PAYOUT_PAID",
    summary: `Payout ${input.payoutId} paid $${input.amountUsd.toFixed(2)} → ${input.destination}`,
    correlationId: input.correlationId,
    payload: {
      provider: "payouts",
      amount_usd: input.destination === "bank" ? input.amountUsd : undefined,
      amount_usdc: input.destination === "usdc" ? input.amountUsd : undefined,
      tenant_id: input.tenantId,
      resource: input.payoutId,
      agent_id: input.creatorId,
    },
  });
}

export function buildPayoutFailedEntry(input: {
  tenantId: string;
  payoutId?: string;
  reason: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "PAYOUT_FAILED",
    summary: `Payout failed${input.payoutId ? ` ${input.payoutId}` : ""}: ${input.reason}`,
    correlationId: input.correlationId,
    payload: {
      provider: "payouts",
      tenant_id: input.tenantId,
      resource: input.payoutId,
    },
  });
}

/** The payout was sent, but nobody could tell whether it went through. */
export function buildPayoutUnconfirmedEntry(input: {
  tenantId: string;
  /** Stripe transfer group or transaction hash to look up. */
  reference: string;
  reason: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "PAYOUT_UNCONFIRMED",
    summary: `Payout ${input.reference} has an unknown outcome: ${input.reason}`,
    correlationId: input.correlationId,
    payload: {
      provider: "payouts",
      tenant_id: input.tenantId,
      resource: input.reference,
    },
  });
}

export function buildRampFundCreatedEntry(input: {
  tenantId: string;
  fundId: string;
  displayName: string;
  limitUsd: number;
  dryRun?: boolean;
  correlationId?: string;
}): PaymentWormEntry {
  void input.displayName;
  return buildPaymentWormEntry({
    eventKind: "RAMP_FUND_CREATED",
    summary: `Ramp fund ${input.fundId} limit $${input.limitUsd.toFixed(2)}${input.dryRun ? " [dry-run]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "ramp",
      amount_usd: input.limitUsd,
      tenant_id: input.tenantId,
      resource: input.fundId,
    },
  });
}

export function buildRampVirtualCardIssuedEntry(input: {
  tenantId: string;
  cardId: string;
  fundId?: string;
  lastFour?: string;
  dryRun?: boolean;
  correlationId?: string;
  agentId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "RAMP_VIRTUAL_CARD_ISSUED",
    summary: `Ramp virtual card ${input.cardId}${input.lastFour ? ` ****${input.lastFour}` : ""} issued${input.dryRun ? " [dry-run]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "ramp",
      tenant_id: input.tenantId,
      resource: input.cardId,
      agent_id: input.agentId,
    },
  });
}

export function buildRampAgentCardIssuedEntry(input: {
  tenantId: string;
  cardId: string;
  fundId?: string;
  amountUsd: number;
  lastFour?: string;
  dryRun?: boolean;
  correlationId?: string;
  agentId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "RAMP_AGENT_CARD_ISSUED",
    summary: `Ramp agent card ${input.cardId} capped $${input.amountUsd.toFixed(2)}${input.lastFour ? ` ****${input.lastFour}` : ""}${input.dryRun ? " [dry-run]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "ramp",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.cardId,
      agent_id: input.agentId,
    },
  });
}

export function buildCloudflareHandleResolvedEntry(input: {
  tenantId: string;
  handle: string;
  reserved: boolean;
  dryRun?: boolean;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CLOUDFLARE_HANDLE_RESOLVED",
    summary: `Cloudflare handle ${input.handle}${input.reserved ? " (reserved)" : " (unknown)"}${input.dryRun ? " [dry-run]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "cloudflare_wallets",
      tenant_id: input.tenantId,
      resource: input.handle,
    },
  });
}

export function buildCloudflareVirtualWalletIssuedEntry(input: {
  tenantId: string;
  walletId: string;
  agentId: string;
  allowanceUsd: number;
  handle: string;
  dryRun?: boolean;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CLOUDFLARE_VIRTUAL_WALLET_ISSUED",
    summary: `Cloudflare Virtual Wallet ${input.walletId} for ${input.agentId} capped $${input.allowanceUsd.toFixed(2)} (${input.handle})${input.dryRun ? " [dry-run]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "cloudflare_wallets",
      amount_usd: input.allowanceUsd,
      tenant_id: input.tenantId,
      resource: input.walletId,
      agent_id: input.agentId,
    },
  });
}

export function buildCloudflareVirtualWalletRevokedEntry(input: {
  tenantId: string;
  walletId: string;
  agentId: string;
  dryRun?: boolean;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CLOUDFLARE_VIRTUAL_WALLET_REVOKED",
    summary: `Cloudflare Virtual Wallet ${input.walletId} revoked for ${input.agentId}${input.dryRun ? " [dry-run]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "cloudflare_wallets",
      tenant_id: input.tenantId,
      resource: input.walletId,
      agent_id: input.agentId,
    },
  });
}

export function buildOfframpSessionCreatedEntry(input: {
  tenantId: string;
  sessionId: string;
  provider: "moonpay" | "transak";
  amountUsd: number;
  walletAddress: string;
  dryRun?: boolean;
  correlationId?: string;
  creatorId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "OFFRAMP_SESSION_CREATED",
    summary: `Off-ramp ${input.provider} session ${input.sessionId} $${input.amountUsd.toFixed(2)}${input.dryRun ? " [dry-run]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "offramp",
      amount_usdc: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.sessionId,
      agent_id: input.creatorId ?? input.walletAddress,
    },
  });
}

export function buildOfframpUpdatedEntry(input: {
  tenantId: string;
  transactionId: string;
  provider: "moonpay" | "transak";
  status: string;
  amountUsd?: number;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "OFFRAMP_UPDATED",
    summary: `Off-ramp ${input.provider} ${input.transactionId} status=${input.status}`,
    correlationId: input.correlationId,
    payload: {
      provider: "offramp",
      amount_usdc: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.transactionId,
      agent_id: input.status,
    },
  });
}

export function buildOfframpCompletedEntry(input: {
  tenantId: string;
  transactionId: string;
  provider: "moonpay" | "transak";
  amountUsd?: number;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "OFFRAMP_COMPLETED",
    summary: `Off-ramp ${input.provider} completed ${input.transactionId}${input.amountUsd != null ? ` $${input.amountUsd.toFixed(2)}` : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "offramp",
      amount_usdc: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.transactionId,
    },
  });
}

export function buildOfframpFailedEntry(input: {
  tenantId: string;
  transactionId: string;
  provider: "moonpay" | "transak";
  reason: string;
  amountUsd?: number;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "OFFRAMP_FAILED",
    summary: `Off-ramp ${input.provider} failed ${input.transactionId}: ${input.reason}`,
    correlationId: input.correlationId,
    payload: {
      provider: "offramp",
      amount_usdc: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.transactionId,
      agent_id: input.reason.slice(0, 120),
    },
  });
}

export function buildBankLinkedEntry(input: {
  tenantId: string;
  customerId: string;
  sessionId: string;
  dryRun?: boolean;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "BANK_LINKED",
    summary: `Bank link session ${input.sessionId} for ${input.customerId}${input.dryRun ? " [dry-run]" : ""}`,
    correlationId: input.correlationId,
    payload: {
      provider: "credits",
      tenant_id: input.tenantId,
      resource: input.sessionId,
    },
  });
}

export function buildCreditTopupPendingEntry(input: {
  tenantId: string;
  amountUsd: number;
  paymentIntentId: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CREDIT_TOPUP_PENDING",
    summary: `Credit top-up pending $${input.amountUsd.toFixed(2)} (${input.paymentIntentId})`,
    correlationId: input.correlationId,
    payload: {
      provider: "credits",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.paymentIntentId,
    },
  });
}

export function buildCreditTopupSettledEntry(input: {
  tenantId: string;
  amountUsd: number;
  balanceUsd: number;
  paymentIntentId: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CREDIT_TOPUP_SETTLED",
    summary: `Credit top-up settled $${input.amountUsd.toFixed(2)} → balance $${input.balanceUsd.toFixed(2)}`,
    correlationId: input.correlationId,
    payload: {
      provider: "credits",
      amount_usd: input.amountUsd,
      balance_usd: input.balanceUsd,
      tenant_id: input.tenantId,
      resource: input.paymentIntentId,
    },
  });
}

export function buildCreditTopupFailedEntry(input: {
  tenantId: string;
  amountUsd: number;
  paymentIntentId: string;
  reason: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CREDIT_TOPUP_FAILED",
    summary: `Credit top-up failed $${input.amountUsd.toFixed(2)} (${input.paymentIntentId}): ${input.reason}`,
    correlationId: input.correlationId,
    payload: {
      provider: "credits",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.paymentIntentId,
    },
  });
}

export function buildCreditDebitedEntry(input: {
  tenantId: string;
  amountUsd: number;
  balanceUsd: number;
  resource?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CREDIT_DEBITED",
    summary: `Credits debited $${input.amountUsd.toFixed(2)} → balance $${input.balanceUsd.toFixed(2)}`,
    correlationId: input.correlationId,
    payload: {
      provider: "credits",
      amount_usd: input.amountUsd,
      balance_usd: input.balanceUsd,
      tenant_id: input.tenantId,
      resource: input.resource,
    },
  });
}

export function buildCreditTransferSentEntry(input: {
  tenantId: string;
  toTenantId: string;
  amountUsd: number;
  balanceUsd: number;
  transferId: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CREDIT_TRANSFER_SENT",
    summary: `Credits transferred $${input.amountUsd.toFixed(2)} ${input.tenantId} → ${input.toTenantId} (${input.transferId})`,
    correlationId: input.correlationId,
    payload: {
      provider: "credits",
      amount_usd: input.amountUsd,
      balance_usd: input.balanceUsd,
      tenant_id: input.tenantId,
      counterparty_tenant_id: input.toTenantId,
      resource: input.transferId,
      agent_id: input.toTenantId,
    },
  });
}

export function buildCreditTransferReceivedEntry(input: {
  tenantId: string;
  fromTenantId: string;
  amountUsd: number;
  balanceUsd: number;
  transferId: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CREDIT_TRANSFER_RECEIVED",
    summary: `Credits received $${input.amountUsd.toFixed(2)} ${input.fromTenantId} → ${input.tenantId} (${input.transferId})`,
    correlationId: input.correlationId,
    payload: {
      provider: "credits",
      amount_usd: input.amountUsd,
      balance_usd: input.balanceUsd,
      tenant_id: input.tenantId,
      counterparty_tenant_id: input.fromTenantId,
      resource: input.transferId,
      agent_id: input.fromTenantId,
    },
  });
}

export function buildCompensationDepositStagedEntry(input: {
  tenantId: string;
  actionId: string;
  agentId: string;
  amountUsd: number;
  asset: "credits" | "funds";
  reason?: string;
  recruitmentId?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "COMPENSATION_DEPOSIT_STAGED",
    summary: `Compensation deposit staged ${input.asset} $${input.amountUsd.toFixed(2)} for ${input.agentId}${input.reason ? ` (${input.reason})` : ""}`,
    correlationId: input.correlationId ?? input.recruitmentId ?? input.actionId,
    payload: {
      provider: "compensation",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.actionId,
      agent_id: input.agentId,
      plan: input.asset,
      reason: input.reason,
      recruitment_id: input.recruitmentId,
    },
  });
}

export function buildCompensationDepositConfirmedEntry(input: {
  tenantId: string;
  actionId: string;
  agentId: string;
  amountUsd: number;
  asset: "credits" | "funds";
  reason?: string;
  recruitmentId?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "COMPENSATION_DEPOSIT_CONFIRMED",
    summary: `Compensation deposit confirmed ${input.asset} $${input.amountUsd.toFixed(2)} → ${input.agentId}${input.reason ? ` (${input.reason})` : ""}`,
    correlationId: input.correlationId ?? input.recruitmentId ?? input.actionId,
    payload: {
      provider: "compensation",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.actionId,
      agent_id: input.agentId,
      plan: input.asset,
      reason: input.reason,
      recruitment_id: input.recruitmentId,
    },
  });
}

export function buildCompensationCashoutStagedEntry(input: {
  tenantId: string;
  actionId: string;
  agentId: string;
  amountUsd: number;
  destination: string;
  source?: "credits" | "funds";
  recruitmentId?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "COMPENSATION_CASHOUT_STAGED",
    summary: `Compensation cash-out staged $${input.amountUsd.toFixed(2)} → ${input.destination} for ${input.agentId}`,
    correlationId: input.correlationId ?? input.recruitmentId ?? input.actionId,
    payload: {
      provider: "compensation",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.actionId,
      agent_id: input.agentId,
      plan: input.destination,
      reason: input.source,
      recruitment_id: input.recruitmentId,
    },
  });
}

export function buildCompensationCashoutCompletedEntry(input: {
  tenantId: string;
  actionId: string;
  agentId: string;
  amountUsd: number;
  payoutId: string;
  destination: string;
  source?: "credits" | "funds";
  recruitmentId?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "COMPENSATION_CASHOUT_COMPLETED",
    summary: `Compensation cash-out completed $${input.amountUsd.toFixed(2)} payout ${input.payoutId}`,
    correlationId: input.correlationId ?? input.recruitmentId ?? input.actionId,
    payload: {
      provider: "compensation",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.payoutId,
      agent_id: input.agentId,
      plan: input.destination,
      reason: input.source,
      recruitment_id: input.recruitmentId,
    },
  });
}

export function buildCompensationDepositFailedEntry(input: {
  tenantId: string;
  actionId: string;
  agentId: string;
  amountUsd?: number;
  failureReason: string;
  reason?: string;
  recruitmentId?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "COMPENSATION_DEPOSIT_FAILED",
    summary: `Compensation deposit failed ${input.actionId}: ${input.failureReason}`,
    correlationId: input.correlationId ?? input.recruitmentId ?? input.actionId,
    payload: {
      provider: "compensation",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.actionId,
      agent_id: input.agentId,
      reason: input.reason ?? input.failureReason.slice(0, 120),
      recruitment_id: input.recruitmentId,
    },
  });
}

export function buildCompensationCashoutFailedEntry(input: {
  tenantId: string;
  actionId: string;
  agentId: string;
  amountUsd?: number;
  failureReason: string;
  destination?: string;
  recruitmentId?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "COMPENSATION_CASHOUT_FAILED",
    summary: `Compensation cash-out failed ${input.actionId}: ${input.failureReason}`,
    correlationId: input.correlationId ?? input.recruitmentId ?? input.actionId,
    payload: {
      provider: "compensation",
      amount_usd: input.amountUsd,
      tenant_id: input.tenantId,
      resource: input.actionId,
      agent_id: input.agentId,
      plan: input.destination,
      reason: input.failureReason.slice(0, 120),
      recruitment_id: input.recruitmentId,
    },
  });
}

/** An operator decided what happened to a cash-out with an unknown outcome. */
export function buildCompensationCashoutSettledEntry(input: {
  tenantId: string;
  actionId: string;
  agentId: string;
  outcome: "paid" | "not_paid";
  payoutId?: string;
  /** What a reader must know, for example that nobody could check it. */
  remark?: string;
  operator: string;
  reason: string;
}): PaymentWormEntry {
  const details = [input.outcome === "paid" && input.payoutId, input.remark]
    .filter(Boolean)
    .join(", ");
  return buildPaymentWormEntry({
    eventKind: "COMPENSATION_CASHOUT_SETTLED",
    summary: `Compensation cash-out ${input.actionId} settled as ${
      input.outcome === "paid" ? "paid" : "not paid"
    }${details ? ` (${details})` : ""} by ${input.operator}: ${input.reason}`,
    correlationId: input.actionId,
    payload: {
      provider: "compensation",
      tenant_id: input.tenantId,
      resource: input.actionId,
      agent_id: input.agentId,
      reason: input.reason,
    },
  });
}

export function buildCompensationCancelledEntry(input: {
  tenantId: string;
  actionId: string;
  agentId: string;
  kind?: string;
  recruitmentId?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "COMPENSATION_CANCELLED",
    summary: `Compensation action cancelled ${input.actionId} for ${input.agentId}`,
    correlationId: input.correlationId ?? input.recruitmentId ?? input.actionId,
    payload: {
      provider: "compensation",
      tenant_id: input.tenantId,
      resource: input.actionId,
      agent_id: input.agentId,
      plan: input.kind,
      recruitment_id: input.recruitmentId,
    },
  });
}

export function buildCreditHeldEntry(input: {
  tenantId: string;
  amountUsd: number;
  balanceUsd: number;
  holdId: string;
  resource?: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CREDIT_HELD",
    summary: `Credits held $${input.amountUsd.toFixed(2)} (${input.holdId}) → balance $${input.balanceUsd.toFixed(2)}`,
    correlationId: input.correlationId,
    payload: {
      provider: "credits",
      amount_usd: input.amountUsd,
      balance_usd: input.balanceUsd,
      tenant_id: input.tenantId,
      resource: input.resource ?? input.holdId,
    },
  });
}

export function buildCreditCapturedEntry(input: {
  tenantId: string;
  amountUsd: number;
  refundedUsd: number;
  balanceUsd: number;
  holdId: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CREDIT_CAPTURED",
    summary: `Credits captured $${input.amountUsd.toFixed(2)} (refunded $${input.refundedUsd.toFixed(2)}) → balance $${input.balanceUsd.toFixed(2)}`,
    correlationId: input.correlationId,
    payload: {
      provider: "credits",
      amount_usd: input.amountUsd,
      balance_usd: input.balanceUsd,
      tenant_id: input.tenantId,
      resource: input.holdId,
    },
  });
}

export function buildCreditReleasedEntry(input: {
  tenantId: string;
  amountUsd: number;
  balanceUsd: number;
  holdId: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "CREDIT_RELEASED",
    summary: `Credits released $${input.amountUsd.toFixed(2)} (${input.holdId}) → balance $${input.balanceUsd.toFixed(2)}`,
    correlationId: input.correlationId,
    payload: {
      provider: "credits",
      amount_usd: input.amountUsd,
      balance_usd: input.balanceUsd,
      tenant_id: input.tenantId,
      resource: input.holdId,
    },
  });
}

export function buildOrgProvisionedEntry(input: {
  orgId: string;
  ownerTenantId: string;
  planId: string;
  billingMode: string;
  createdVia: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ORG_PROVISIONED",
    summary: `Org ${input.orgId} provisioned (${input.createdVia}, ${input.billingMode}, plan=${input.planId})`,
    correlationId: input.correlationId,
    payload: {
      provider: "billing",
      tenant_id: input.ownerTenantId,
      plan: input.planId,
      org_id: input.orgId,
      resource: input.billingMode,
      reason: input.createdVia,
    },
  });
}

export function buildOrgMemberAddedEntry(input: {
  orgId: string;
  memberTenantId: string;
  orgRole: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ORG_MEMBER_ADDED",
    summary: `Org ${input.orgId} member added ${input.memberTenantId} (${input.orgRole})`,
    correlationId: input.correlationId,
    payload: {
      provider: "billing",
      tenant_id: input.memberTenantId,
      org_id: input.orgId,
      resource: input.orgRole,
    },
  });
}

export function buildOrgPlanChangedEntry(input: {
  orgId: string;
  tenantId: string;
  fromPlan: string;
  toPlan: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ORG_PLAN_CHANGED",
    summary: `Org ${input.orgId} plan ${input.fromPlan} → ${input.toPlan}`,
    correlationId: input.correlationId,
    payload: {
      provider: "billing",
      tenant_id: input.tenantId,
      plan: input.toPlan,
      org_id: input.orgId,
      resource: input.fromPlan,
    },
  });
}

/**
 * Account-deletion WORM entry. Records the deletion job id and counts only —
 * never plain or SHA-256 hashes of user/org/Stripe ids (audit 3.06 / T3 Code pattern).
 */
export function buildAccountDeletedEntry(input: {
  deletionJobId: string;
  orgCount: number;
  stripeCustomerCount: number;
  supabaseSubjectCount: number;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "ACCOUNT_DELETED",
    summary: `Account deleted (job refs only; no subject hashes)`,
    correlationId: input.correlationId,
    payload: {
      provider: "billing",
      tenant_id: `deletion_job:${input.deletionJobId}`,
      org_id: `org_count:${input.orgCount}`,
      resource: `supabase_subject_count:${input.supabaseSubjectCount}`,
      reason: `stripe_customer_count:${input.stripeCustomerCount}`,
    },
  });
}

export function buildUsageReportedToBillingEntry(input: {
  orgId: string;
  tenantId: string;
  overageUnits: number;
  eventName: string;
  stripeCustomerId: string;
  correlationId?: string;
}): PaymentWormEntry {
  return buildPaymentWormEntry({
    eventKind: "USAGE_REPORTED_TO_BILLING",
    summary: `Org ${input.orgId} reported ${input.overageUnits} overage units to Stripe meter ${input.eventName}`,
    correlationId: input.correlationId,
    payload: {
      provider: "stripe",
      tenant_id: input.tenantId,
      org_id: input.orgId,
      resource: input.eventName,
      amount_usd: input.overageUnits,
      reason: input.stripeCustomerId,
    },
  });
}
