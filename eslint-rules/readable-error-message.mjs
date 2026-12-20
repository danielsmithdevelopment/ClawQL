/**
 * AuditError, AcpError, and ClawQL tagged errors keep the text on `reason`.
 * Direct `.message` reads surface a blank failure. Use readableErrorText.
 *
 * Ordinary `Error.message` reads stay allowed: `instanceof Error` guards,
 * JSON-RPC `error.message`, and `typeof x.message`. Optional `?.message` is
 * not exempt: `auditError?.message` is the blank tagged-error read.
 */
const TAGGED = /\b(AuditError|AcpError|ClawQLError)\b/;

function isOrdinaryMessageRead(node, source) {
  const line = source.lines[node.loc.start.line - 1] ?? "";
  const previous = source.lines[node.loc.start.line - 2] ?? "";
  const context = `${previous}\n${line}`;
  if (/\binstanceof Error\b/.test(context)) return true;
  if (/\btypeof\b/.test(context) && /\.message\b/.test(context)) return true;
  if (/\bexpect\s*\(/.test(line)) return true;
  const object = node.object;
  if (
    object?.type === "MemberExpression" &&
    !object.computed &&
    object.property?.name === "error"
  ) {
    return true;
  }
  return false;
}

export const readableErrorMessageRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Read tagged-error text through readableErrorText, not .message",
    },
    schema: [],
  },
  create(context) {
    const source = context.sourceCode ?? context.getSourceCode();
    const text = source.getText();
    if (!TAGGED.test(text)) return {};
    const filename = context.filename ?? context.getFilename();
    if (filename.endsWith("readable-error-text.ts")) return {};
    return {
      MemberExpression(node) {
        if (node.computed || node.property?.name !== "message") return;
        if (isOrdinaryMessageRead(node, source)) return;
        context.report({
          node,
          message:
            "This file handles a tagged error whose text lives on reason. Read it with readableErrorText from clawql-core.",
        });
      },
    };
  },
};
