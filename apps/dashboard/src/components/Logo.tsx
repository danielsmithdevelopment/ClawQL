import clsx from "clsx";
import type { ComponentPropsWithoutRef } from "react";

/**
 * Wordmark for dark dashboard chrome: cream letters and the orange Q.
 */
export function Logo({
  className,
  ...rest
}: ComponentPropsWithoutRef<"div">) {
  return (
    <div className={clsx("flex shrink-0 items-center", className)} {...rest}>
      <img
        src="/brand/clawql-wordmark-dark.png"
        srcSet="/brand/clawql-wordmark-dark.png 1x, /brand/clawql-wordmark-dark@2x.png 2x"
        alt="Ontologiql"
        width={146}
        height={50}
        className="h-8 w-auto"
      />
    </div>
  );
}
