/**
 * Shared P6 hostile-path generator: random segments joined with `/`, `\`, or a mix.
 * Consumers assert each path is either rejected or resolves under their root.
 */
import fc from "fast-check";

const SAFE_NAME = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{0,8}$/);

const HOSTILE_SEG = fc.oneof(
  SAFE_NAME,
  fc.constant(".."),
  fc.constant("."),
  fc.constant(""),
  fc.constant("\0"),
  fc.constant("\uFF0E\uFF0E"), // fullwidth ．．
  fc.constant(".\u200B."),
  fc.constant("%2e%2e"),
  fc.constant(".. "),
  fc.constant("..."),
  fc.constant("foo."),
  fc.constant("bar ")
);

const SEP = fc.constantFrom("/", "\\", "/\\");

const ABS_PREFIX = fc.constantFrom("/", "C:\\", "\\\\?\\", "");

/**
 * Arbitrary relative/absolute-ish path strings for containment properties.
 */
export const hostilePathArb: fc.Arbitrary<string> = fc
  .tuple(ABS_PREFIX, fc.array(HOSTILE_SEG, { minLength: 1, maxLength: 6 }), SEP)
  .map(([prefix, segs, sepChoice]) => {
    const sep = sepChoice === "/\\" ? (segs.length % 2 === 0 ? "/" : "\\") : sepChoice;
    // Mix: alternate separators when "/\\" chosen.
    if (sepChoice === "/\\") {
      let out = prefix;
      for (let i = 0; i < segs.length; i++) {
        if (i > 0 || (prefix && !prefix.endsWith("\\") && !prefix.endsWith("/"))) {
          out += i % 2 === 0 ? "/" : "\\";
        }
        out += segs[i];
      }
      return out;
    }
    return prefix + segs.join(sep);
  });

/** Named examples kept alongside the generator (review regression pins). */
export const NAMED_BAD_PATHS = [
  "../etc/passwd",
  "../../x",
  "Memory/../vault/x",
  "/etc/passwd",
  "Memory/\0evil",
  "Memory//double",
  "",
  "Memory/foo/../bar.md",
  "..\\..\\windows",
  "Memory\\..\\vault\\x",
  "vault/providers.json",
  "Auth/api-keys.json",
] as const;
