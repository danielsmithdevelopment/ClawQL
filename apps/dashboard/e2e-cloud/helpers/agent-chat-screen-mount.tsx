import { createRoot } from "react-dom/client";

import { AgentChatPage } from "@/components/managed/AgentChatPage";
import { AgentChatSetupPage } from "@/components/managed/AgentChatSetupPage";
import { ManagedSessionProvider } from "@/components/managed/ManagedSessionProvider";
import type { ManagedSession } from "@/lib/managed/session";
import "@/styles/tailwind.css";

const params = new URLSearchParams(window.location.search);
const session = JSON.parse(params.get("session") ?? "{}") as ManagedSession;

createRoot(document.getElementById("root")!).render(
  <ManagedSessionProvider session={session}>
    <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      {params.get("page") === "setup" ? <AgentChatSetupPage /> : <AgentChatPage />}
    </div>
  </ManagedSessionProvider>
);
