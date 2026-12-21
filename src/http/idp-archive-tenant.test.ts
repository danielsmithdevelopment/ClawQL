import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Request, Response } from "express";

import { handleIdpArchiveUploadRequest } from "./idp-archive-upload-http.js";
import { handleIdpPipelineRunRequest } from "./idp-pipeline-run-http.js";

type JsonResponse = {
  statusCode: number;
  body: unknown;
};

function mockResponse(): Response & JsonResponse {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & JsonResponse;
}

function mockRequest(body: unknown, claims?: { orgId?: string; tenantId?: string }): Request {
  return {
    body,
    header(name: string) {
      if (name.toLowerCase() === "authorization") return "Bearer test-idp-token";
      return undefined;
    },
    clawqlClaims: claims,
  } as unknown as Request;
}

describe("IDP archive tenant boundary", () => {
  const prev = {
    token: process.env.CLAWQL_IDP_PIPELINE_RUN_TOKEN,
    root: process.env.CLAWQL_IDP_ARCHIVE_ROOT,
    multi: process.env.CLAWQL_MANAGED_MULTI_TENANT,
    org: process.env.CLAWQL_ORG_ID,
  };

  afterEach(() => {
    if (prev.token === undefined) delete process.env.CLAWQL_IDP_PIPELINE_RUN_TOKEN;
    else process.env.CLAWQL_IDP_PIPELINE_RUN_TOKEN = prev.token;
    if (prev.root === undefined) delete process.env.CLAWQL_IDP_ARCHIVE_ROOT;
    else process.env.CLAWQL_IDP_ARCHIVE_ROOT = prev.root;
    if (prev.multi === undefined) delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    else process.env.CLAWQL_MANAGED_MULTI_TENANT = prev.multi;
    if (prev.org === undefined) delete process.env.CLAWQL_ORG_ID;
    else process.env.CLAWQL_ORG_ID = prev.org;
  });

  it("stores under the authenticated org and ignores body.org", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-idp-http-"));
    process.env.CLAWQL_IDP_PIPELINE_RUN_TOKEN = "test-idp-token";
    process.env.CLAWQL_IDP_ARCHIVE_ROOT = root;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";

    const res = mockResponse();
    await handleIdpArchiveUploadRequest(
      mockRequest(
        {
          filename: "w2.pdf",
          content_base64: Buffer.from("org-a-bytes").toString("base64"),
          org: "org-b",
          idempotency_key: "shared-key",
        },
        { orgId: "org-a" }
      ),
      res
    );

    expect(res.statusCode).toBe(200);
    const archive = (res.body as { archive: { document_path: string; org: string } }).archive;
    expect(archive.org).toBe("org-a");
    expect(archive.document_path.startsWith("org-a/inbox/")).toBe(true);
  });

  it("does not return another org's idempotent upload", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-idp-http-"));
    process.env.CLAWQL_IDP_PIPELINE_RUN_TOKEN = "test-idp-token";
    process.env.CLAWQL_IDP_ARCHIVE_ROOT = root;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";

    const first = mockResponse();
    await handleIdpArchiveUploadRequest(
      mockRequest(
        {
          filename: "a.pdf",
          content_base64: Buffer.from("aaa").toString("base64"),
          idempotency_key: "shared-key",
        },
        { orgId: "org-a" }
      ),
      first
    );
    const second = mockResponse();
    await handleIdpArchiveUploadRequest(
      mockRequest(
        {
          filename: "b.pdf",
          content_base64: Buffer.from("bbb").toString("base64"),
          idempotency_key: "shared-key",
        },
        { orgId: "org-b" }
      ),
      second
    );

    const a = (first.body as { archive: { id: string } }).archive;
    const b = (second.body as { archive: { id: string } }).archive;
    expect(b.id).not.toBe(a.id);
  });

  it("rejects a pipeline path from another org", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-idp-http-"));
    process.env.CLAWQL_IDP_PIPELINE_RUN_TOKEN = "test-idp-token";
    process.env.CLAWQL_IDP_ARCHIVE_ROOT = root;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";

    const uploaded = mockResponse();
    await handleIdpArchiveUploadRequest(
      mockRequest(
        {
          filename: "a.pdf",
          content_base64: Buffer.from("aaa").toString("base64"),
        },
        { orgId: "org-a" }
      ),
      uploaded
    );
    const documentPath = (uploaded.body as { archive: { document_path: string } }).archive
      .document_path;

    const denied = mockResponse();
    await handleIdpPipelineRunRequest(
      mockRequest({ document_path: documentPath, dry_run: true }, { orgId: "org-b" }),
      denied
    );
    expect(denied.statusCode).toBe(400);
    expect(JSON.stringify(denied.body)).toMatch(/caller org segment/);
  });

  it("refuses an upload when no org is configured", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-idp-http-"));
    process.env.CLAWQL_IDP_PIPELINE_RUN_TOKEN = "test-idp-token";
    process.env.CLAWQL_IDP_ARCHIVE_ROOT = root;
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    delete process.env.CLAWQL_ORG_ID;
    delete process.env.CLAWQL_MANAGED_ORG_ID;
    delete process.env.CLAWQL_IDP_ARCHIVE_SINGLE_TENANT;

    const res = mockResponse();
    await handleIdpArchiveUploadRequest(
      mockRequest({
        filename: "w2.pdf",
        content_base64: Buffer.from("bytes").toString("base64"),
      }),
      res
    );
    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.body)).toMatch(/CLAWQL_ORG_ID/);
  });
});
