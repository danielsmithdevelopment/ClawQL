import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { AgentChatComputersPanel } from "@/components/managed/AgentChatComputersPanel";
import "@/styles/tailwind.css";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("missing #root");
}

createRoot(rootEl).render(
  <StrictMode>
    <div className="mx-auto max-w-[380px] p-0">
      <AgentChatComputersPanel />
    </div>
  </StrictMode>
);
