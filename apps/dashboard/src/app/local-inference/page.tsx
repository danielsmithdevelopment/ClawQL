import { LocalInferenceOnboardingPage } from "@/components/managed/LocalInferenceOnboardingPage";
import { requireManagedConsole } from "@/lib/managed/require-managed";

export default function LocalInferenceRoute() {
  requireManagedConsole();
  return <LocalInferenceOnboardingPage />;
}
