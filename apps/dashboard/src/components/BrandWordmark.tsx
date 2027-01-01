/**
 * Console wordmark. Files stay in public/brand so the page code does not
 * carry the image bytes. Width and height reserve the slot while the image loads.
 */
export function BrandWordmark({
  tone,
  alt,
  className,
}: {
  tone: "light" | "dark";
  alt: string;
  className?: string;
}) {
  const base = tone === "dark" ? "/brand/clawql-wordmark-dark" : "/brand/clawql-wordmark-light";
  return (
    <img
      src={`${base}.png`}
      srcSet={`${base}.png 1x, ${base}@2x.png 2x`}
      alt={alt}
      width={426}
      height={105}
      decoding="async"
      fetchPriority="high"
      className={className}
    />
  );
}
