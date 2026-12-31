/** Mounts the phone app's own Agent Chat screen and session provider. */
import { createRoot } from "react-dom/client";

import AgentChatThreadScreen from "@/app/agent-chat/[id]";
import { SessionProvider } from "@/src/state/SessionContext";

createRoot(document.getElementById("root")).render(
  <SessionProvider>
    <AgentChatThreadScreen />
  </SessionProvider>
);
