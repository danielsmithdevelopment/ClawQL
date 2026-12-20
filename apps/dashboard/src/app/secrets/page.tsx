import { SecretsPage } from "@/components/managed/SecretsPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

export default function SecretsRoute() {
  requireManagedConsole();
  return <SecretsPage />;
}
