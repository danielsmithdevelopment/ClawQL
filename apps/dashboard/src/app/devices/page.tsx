import { LocalInferenceDevicesPage } from "@/components/managed/LocalInferenceDevicesPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

export default function DevicesRoute() {
  requireManagedConsole();
  return <LocalInferenceDevicesPage />;
}
