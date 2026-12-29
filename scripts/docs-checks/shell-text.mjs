/** Splits a copied shell block into whole statements, so each one can be judged and run alone. */
export function splitStatements(block) {
  const statements = [];
  let current = "";
  let quote = "";
  let depth = 0;
  const flush = () => {
    if (current.trim()) statements.push(current.trim());
    current = "";
  };
  for (let i = 0; i < block.length; i += 1) {
    const ch = block[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"') current += block[(i += 1)] ?? "";
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") {
      const next = block[(i += 1)] ?? "";
      if (next === "\n") current = `${current.trimEnd()} `;
      else current += ch + next;
      if (next === "\n") while (/[ \t]/.test(block[i + 1] ?? "")) i += 1;
      continue;
    }
    if (ch === "#" && (current === "" || /\s$/.test(current))) {
      while (i + 1 < block.length && block[i + 1] !== "\n") i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    if (ch === "(") depth += 1;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "\n" && depth === 0 && !/(?:\|\||&&|\|)\s*$/.test(current)) {
      // A pipe may also start the next line.
      const rest = block.slice(i + 1);
      if (!/^\s*(?:\|\||&&|\|)/.test(rest)) {
        flush();
        continue;
      }
    }
    current += ch === "\n" ? " " : ch;
  }
  flush();
  return statements.map((s) => s.replace(/^\$\s+/, ""));
}
