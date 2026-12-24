import { UnavailableLaunchPage } from "@/components/managed/UnavailableLaunchPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

export default function AutomationsPageRoute() {
  requireManagedConsole();
  return <UnavailableLaunchPage title="Automations" />;
}
