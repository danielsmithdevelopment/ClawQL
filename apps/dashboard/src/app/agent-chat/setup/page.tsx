import { AgentChatSetupPage } from "@/components/managed/AgentChatSetupPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

export default function AgentChatSetupRoute() {
  requireManagedConsole();
  return <AgentChatSetupPage />;
}
