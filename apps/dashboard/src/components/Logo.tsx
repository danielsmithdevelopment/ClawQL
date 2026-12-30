import clsx from "clsx";
import type { ComponentPropsWithoutRef } from "react";

import { BrandWordmark } from "@/components/BrandWordmark";

/**
 * Wordmark for dark dashboard chrome: gray letters and the copper ql.
 */
export function Logo({
  className,
  ...rest
}: ComponentPropsWithoutRef<"div">) {
  return (
    <div className={clsx("flex shrink-0 items-center", className)} {...rest}>
      <BrandWordmark tone="dark" alt="Ontologiql" className="h-8 w-auto" />
    </div>
  );
}
