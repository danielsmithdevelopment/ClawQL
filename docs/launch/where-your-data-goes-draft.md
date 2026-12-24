# Where your data goes (draft)

**Status:** Draft. Do not publish. This is not a website page. The live page waits until T41b and until T24, T35, and T43 are on `main`. Stage 3 adds Ontologiql Local after T25.

Unknowns stay unknown. See [`daniel-unknowns.md`](./daniel-unknowns.md).

Wording rule from T24: in Ontologiql Cloud, uploaded files are stored on Ontologiql's servers. While documents stay on the company's computers, or the admin has not chosen, say: "Ontologiql stores your documents and does not send them to any AI provider." Do not say documents never leave the customer's computers except for Ontologiql Local.

Admins can see that a private item exists (count, size, owner) and can delete it. They do not see the content. That is a product rule, not encryption (T43).

## Cloud (Stage 1)

| What is stored                               | Where                                                                                                           | Who can see it                                                                                                                          | How long                                                                              |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Account: name, email, company, billing email | Ontologiql Cloud servers. Region: **not published** until Daniel confirms                                       | The person and org admins                                                                                                               | **Unknown** until Daniel confirms retention                                           |
| Payment metadata                             | Stripe. Cards stay with Stripe                                                                                  | Billing admins; Stripe                                                                                                                  | Per Stripe and tax rules                                                              |
| API keys and connection secrets              | Encrypted in the org vault on Ontologiql Cloud                                                                  | Gateway injects secrets at call time; the console shows last four characters only                                                       | Until removed or the org is deleted                                                   |
| Uploaded documents and extracted text        | Ontologiql Cloud servers                                                                                        | After T43: everyone in the company, or only the owner, per the item setting. Until T43 ships, everyone in the company can see org notes | Until deleted, or org deletion. Exact backup window: **unknown**                      |
| Document text sent to a model                | Only if an admin allowed cloud providers (T24). Default is local-only / not chosen, which refuses cloud release | Named allowed providers when allowed                                                                                                    | Provider's terms                                                                      |
| Notes that did not come from a document      | Ontologiql Cloud                                                                                                | Same visibility rule as T43                                                                                                             | Until deleted                                                                         |
| Audit trail                                  | Local hash-chained WORM on by default; remote Object Lock defaults on Cloud paid and regulated when configured  | Org audit views; records kept on purpose hold no document text (T35)                                                                    | Retention window **not published**                                                    |
| Runner copies on a paired computer           | The customer's computer                                                                                         | People the customer allows on that computer                                                                                             | Until the org is deleted and the computer next connects, or the customer removes them |

Ordinary notes that did not come from a document are not covered by the admin document-destination choice (T24).

## Cloud with local-only documents (Stage 1)

Same storage as Cloud. Difference: uploaded documents are not sent to any AI provider. If no local model is available, the product says the company has not allowed cloud AI models to read documents. It does not fall back to a cloud model. Local models arrive in Stage 2.

An outside agent receives document text only when an admin records that key's AI provider and the policy allows that provider.

## Ontologiql Local (Stage 3 — not available)

Not available at Stage 1 launch. When it ships: documents, questions, answers, search indexes, and backups stay on the company's own computer and are not sent to Ontologiql or anyone else. Do not describe this setup as available before Stage 3.

## Deletion and export (must match T35 when it ships)

Org export, org deletion, member removal, and note erasure use one list of stores. Records kept on purpose, such as audit and invoices, hold no document text. The customer sees that kept list before confirming deletion.

## Values still unknown

- Production data region
- How long each class of data is kept
- Production email provider
- Support contact and response time
