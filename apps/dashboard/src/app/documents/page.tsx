import { DocumentsPage } from "@/components/managed/DocumentsPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

export default function DocumentsPageRoute() {
  requireManagedConsole();
  return <DocumentsPage />;
}
