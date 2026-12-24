/**
 * Hosted-mode billing gate for gRPC MCP.
 * The host supplies the check so this package does not depend on clawql-payments.
 */

export type HostedGrpcBillingAuth = {
  readonly orgId?: string;
  readonly tenantId?: string;
};

export type HostedGrpcBillingCheck = (
  auth: HostedGrpcBillingAuth,
  env: NodeJS.ProcessEnv
) => Promise<boolean>;

let hostedGrpcBillingCheck: HostedGrpcBillingCheck | undefined;

/** Host installs the payments check. Unset means the transport does not add a billing refusal. */
export function setHostedGrpcBillingCheck(check: HostedGrpcBillingCheck | undefined): void {
  hostedGrpcBillingCheck = check;
}

export async function hostedGrpcBillingAllows(
  auth: HostedGrpcBillingAuth,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (!hostedGrpcBillingCheck) return true;
  try {
    return await hostedGrpcBillingCheck(auth, env);
  } catch {
    return false;
  }
}
