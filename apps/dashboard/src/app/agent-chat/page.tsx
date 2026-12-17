import { AgentChatPage } from '@/components/managed/AgentChatPage'
import { requireManagedConsole } from '@/lib/managed/require-managed'

export default function AgentChatRoute() {
  requireManagedConsole()
  return <AgentChatPage />
}
