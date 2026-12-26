/**
 * Customer-facing product name and default public addresses.
 * This is the only module that holds these defaults. Setting names stay CLAWQL_*.
 */

export const PRODUCT_NAME = "Ontologiql";
export const PRODUCT_PUBLIC_ORIGIN = "https://ontologiql.com";
export const PRODUCT_CLOUD_ORIGIN = "https://cloud.ontologiql.com";
export const PRODUCT_DOCS_ORIGIN = "https://docs.ontologiql.com";
export const PRODUCT_CLOUD_HOST = "cloud.ontologiql.com";

/**
 * Currently live public site, docs, and mailbox defaults used by console links,
 * CLI help text, and transactional emails until DNS, certificates, and mailboxes
 * for ontologiql.com are live. Flip in one place during the public cutover PR.
 */
export const PRODUCT_LIVE_PUBLIC_ORIGIN = "https://clawql.com";
export const PRODUCT_LIVE_DOCS_ORIGIN = "https://docs.clawql.com";
export const PRODUCT_SUPPORT_EMAIL = "hello@clawql.com";
export const PRODUCT_NOREPLY_EMAIL = "noreply@clawql.local";
