# GitHub REST API

Source: [github/rest-api-description](https://github.com/github/rest-api-description) — OpenAPI descriptions for `api.github.com` (YAML and JSON; this repo uses the root `api.github.com.yaml`).

Refresh the bundled copy:

```bash
npm run fetch-provider-specs
```

The spec is very large; `search` uses the full document, and `pregenerate-graphql` may be slow or fail on some Omnigraph builds.

GitHub's published OpenAPI examples include credential-shaped sample values. Those sample values are replaced with `EXAMPLE_REDACTED` in the bundled copy so the release image does not ship scanner-matching credential examples. After `npm run fetch-provider-specs`, re-apply that replacement and run `npm run providers:generate-lock`.
