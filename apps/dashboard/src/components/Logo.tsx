import clsx from "clsx";
import type { ComponentPropsWithoutRef } from "react";

/**
 * Wordmark for dark dashboard chrome: gray letters and the copper ql.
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
        width={426}
        height={105}
        className="h-8 w-auto"
      />
    </div>
  );
}
