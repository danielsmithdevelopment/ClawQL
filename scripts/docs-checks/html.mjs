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

const SPACE = /\s/;

/** Reads one tag that starts at `start`. A ">" inside a quoted value does not end it. */
function readTag(html, start) {
  let i = start + 1;
  const closing = html[i] === "/";
  if (closing) i += 1;
  const nameStart = i;
  while (i < html.length && !SPACE.test(html[i]) && html[i] !== ">" && html[i] !== "/") i += 1;
  const name = html.slice(nameStart, i).toLowerCase();
  const attrs = {};
  while (i < html.length && html[i] !== ">") {
    if (SPACE.test(html[i]) || html[i] === "/") {
      i += 1;
      continue;
    }
    const keyStart = i;
    while (i < html.length && !SPACE.test(html[i]) && !"=>/".includes(html[i])) i += 1;
    const key = html.slice(keyStart, i).toLowerCase();
    while (i < html.length && SPACE.test(html[i])) i += 1;
    let value = "";
    if (html[i] === "=") {
      i += 1;
      while (i < html.length && SPACE.test(html[i])) i += 1;
      const quote = html[i] === '"' || html[i] === "'" ? html[i] : "";
      const valueStart = quote ? i + 1 : i;
      if (quote) {
        const end = html.indexOf(quote, valueStart);
        i = end === -1 ? html.length : end;
      } else {
        while (i < html.length && !SPACE.test(html[i]) && html[i] !== ">") i += 1;
      }
      value = html.slice(valueStart, i);
      if (quote) i += 1;
    }
    if (key) attrs[key] = decodeEntities(value);
  }
  const end = Math.min(i + 1, html.length);
  return { name, closing, attrs, raw: html.slice(start, end), end };
}

/** Yields text and tags in order. Comments, and the contents of scripts and styles, are left out. */
function* tokens(html) {
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf("<", i);
    if (open === -1) {
      yield { text: html.slice(i) };
      return;
    }
    if (open > i) yield { text: html.slice(i, open) };
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (!/[a-z/!]/i.test(html[open + 1] ?? "")) {
      yield { text: "<" };
      i = open + 1;
      continue;
    }
    const tag = readTag(html, open);
    yield { tag };
    i = tag.end;
    const hidesText = tag.name === "script" || tag.name === "style";
    if (hidesText && !tag.closing && !tag.raw.endsWith("/>")) {
      const close = new RegExp(`</${tag.name}`, "gi");
      close.lastIndex = i;
      i = close.exec(html)?.index ?? html.length;
    }
  }
}

/** Scripts, styles and comments can contain text that looks like markup. */
export function stripNonContent(html) {
  let out = "";
  for (const { text, tag } of tokens(html)) out += text ?? tag.raw;
  return out;
}

export function* tags(html) {
  for (const { tag } of tokens(html)) if (tag && !tag.closing) yield tag;
}

export function textOf(fragment) {
  let out = "";
  for (const { text } of tokens(fragment)) out += text ?? "";
  return decodeEntities(out);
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
