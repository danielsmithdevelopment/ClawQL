import { UnavailableLaunchPage } from "@/components/managed/UnavailableLaunchPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

export default function GatewayPageRoute() {
  requireManagedConsole();
  return <UnavailableLaunchPage title="Gateway" />;
}
