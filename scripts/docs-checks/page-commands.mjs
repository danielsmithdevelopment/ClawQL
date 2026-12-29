/**
 * Reads the commands a reader can copy, from the pages as they are published:
 * the built website, the built docs site and the README.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { stripNonContent, textOf } from "./html.mjs";
import { splitStatements } from "./shell-text.mjs";
import { loadSites, routeOf, walk } from "./sites.mjs";

const SHELL_LANGUAGES = new Set(["bash", "sh", "shell", "zsh", "console", "shellsession"]);

/** The website does not label its code blocks, so the first word decides. */
const STARTS_LIKE_SHELL =
  /^(?:[A-Z][A-Z0-9_]*=\S*\s+)*(?:npx|npm|node|clawql|ontologiql|clawql-[a-z-]+|curl|git|cd|docker|helm|kubectl|make|bash|sh|\.\/\S+|export|brew|cp|mkdir)\s/;

const INLINE_COMMAND =
  /^(?:npx|npm (?:i|install|run|exec)|curl|docker|helm|clawql|ontologiql)\s+\S/;

export function commandsInHtml(html) {
  const blocks = [];
  let rest = stripNonContent(html);
  rest = rest.replace(/<pre\b([^>]*)>([\s\S]*?)<\/pre>/gi, (_, attrs, body) => {
    const language = /data-language="([^"]*)"/.exec(attrs)?.[1];
    const text = textOf(body);
    const first =
      text.split("\n").find((line) => line.trim() && !line.trim().startsWith("#")) ?? "";
    const isShell = language
      ? SHELL_LANGUAGES.has(language)
      : STARTS_LIKE_SHELL.test(`${first.trim()} `);
    if (isShell) blocks.push(text);
    return "";
  });
  const inline = [...rest.matchAll(/<code\b[^>]*>([\s\S]*?)<\/code>/gi)]
    .map((m) => textOf(m[1]).replace(/\s+/g, " ").trim())
    .filter((text) => INLINE_COMMAND.test(text));
  return { blocks, inline };
}

export function commandsInMarkdown(markdown) {
  const blocks = [];
  for (const m of markdown.matchAll(/^( *)(```+|~~~+)([^\n]*)\n([\s\S]*?)^\1\2\s*$/gm)) {
    if (SHELL_LANGUAGES.has(m[3].trim().split(/\s/)[0])) blocks.push(m[4]);
  }
  return { blocks, inline: [] };
}

/** One entry per page. Each block is a list of statements in reading order. */
export function readPublishedCommands(root) {
  const pages = [];
  const add = (page, { blocks, inline }) => {
    const split = blocks.map(splitStatements);
    for (const text of new Set(inline)) if (!split.flat().includes(text)) split.push([text]);
    const filled = split.filter((statements) => statements.length > 0);
    if (filled.length) pages.push({ page, blocks: filled });
  };
  const readme = join(root, "README.md");
  if (existsSync(readme)) add("README.md", commandsInMarkdown(readFileSync(readme, "utf8")));
  for (const site of loadSites(root)) {
    for (const file of walk(site.dist).filter((f) => f.endsWith(".html"))) {
      const found = commandsInHtml(readFileSync(file, "utf8"));
      // The website gives its install command inline. In the docs, inline code only names a
      // command ("run `clawql doctor`"), so there it is not something to copy.
      add(`${site.id}:${routeOf(site.dist, file)}`, {
        blocks: found.blocks,
        inline: site.id === "website" ? found.inline : [],
      });
    }
  }
  return pages;
}
