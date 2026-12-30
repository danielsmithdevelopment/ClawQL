import { BRAND_WORDMARK_DARK, BRAND_WORDMARK_LIGHT } from "@/lib/brand-wordmarks";

/**
 * Console wordmark. The image bytes ship with the page so a refresh does not
 * wait on a separate request before the mark can paint.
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
  return (
    <img
      src={tone === "dark" ? BRAND_WORDMARK_DARK : BRAND_WORDMARK_LIGHT}
      alt={alt}
      width={426}
      height={105}
      decoding="sync"
      className={className}
    />
  );
}
