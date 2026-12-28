/**
 * Small readers for built HTML. The input is always our own static build, so this only
 * handles well-formed output. It is not a general HTML parser.
 */
const NAMED = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  copy: "©",
};

export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
    if (/^#x/i.test(body)) return String.fromCodePoint(parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return String.fromCodePoint(parseInt(body.slice(1), 10));
    return NAMED[body.toLowerCase()] ?? whole;
  });
}

/** Scripts, styles and comments can contain text that looks like markup. */
export function stripNonContent(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1\s*>)/gi, (whole, tag) => {
      const src = /^<script\b[^>]*\bsrc=/i.test(whole)
        ? whole.slice(0, whole.indexOf(">") + 1)
        : "";
      return src || `<${tag.toLowerCase()}>`;
    });
}

const TAG =
  /<([a-z][a-z0-9-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?|\s*\/)*)\s*>/gi;
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

export function* tags(html) {
  for (const m of stripNonContent(html).matchAll(TAG)) {
    const attrs = {};
    for (const a of m[2].matchAll(ATTR)) {
      attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "");
    }
    yield { name: m[1].toLowerCase(), attrs };
  }
}

export function textOf(fragment) {
  return decodeEntities(fragment.replace(/<[^>]+>/g, ""));
}

export function anchorsOf(html) {
  const ids = new Set();
  for (const { name, attrs } of tags(html)) {
    if (attrs.id) ids.add(attrs.id);
    if (name === "a" && attrs.name) ids.add(attrs.name);
  }
  return ids;
}

export function metaRefreshTarget(html) {
  for (const { name, attrs } of tags(html)) {
    if (name !== "meta" || (attrs["http-equiv"] ?? "").toLowerCase() !== "refresh") continue;
    const m = /url\s*=\s*['"]?([^'"]+)/i.exec(attrs.content ?? "");
    if (m) return m[1].trim();
  }
  return null;
}
