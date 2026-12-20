/**
 * AuditError, AcpError, and ClawQL tagged errors keep the text on `reason`.
 * Direct `.message` reads surface a blank failure. Use readableErrorText.
 */
const TAGGED = /\b(AuditError|AcpError|ClawQLError)\b/;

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
        context.report({
          node,
          message:
            "This file handles a tagged error whose text lives on reason. Read it with readableErrorText from clawql-core.",
        });
      },
    };
  },
};
