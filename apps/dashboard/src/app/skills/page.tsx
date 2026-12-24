import { UnavailableLaunchPage } from "@/components/managed/UnavailableLaunchPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

export default function SkillsPageRoute() {
  requireManagedConsole();
  return <UnavailableLaunchPage title="Skills" />;
}
