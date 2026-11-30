import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from "jose";
import { createSiteMcpRouter } from "../server.js";
import {
  authenticateSiteMcpRequest,
  buildProtectedResourceMetadata,
  buildWwwAuthenticateHeader,
  isOriginAllowed,
  resolvePublicOrigin,
  resolveResourceUrl,
} from "../auth.js";

describe("On-prem Semantic Layer /mcp/v1/manage", () => {
  let server;
  let baseUrl;
  let privateKey;
  let localJwks;
  let recordedCalls = [];

  const PUBLIC_ORIGIN = "https://semantic.customer.example";
  const RESOURCE_URL = `${PUBLIC_ORIGIN}/mcp/v1/manage`;
  const OAUTH_ISSUER = "https://app.fraios.dev";
  const SITE_ID = "site-acme-01";

  async function signEs256Token(claims = {}) {
    return new SignJWT({
      userId: "user-123",
      email: "dev@acme.example",
      accountId: "org-acme",
      partition: "acme.is",
      siteId: SITE_ID,
      provider: "mcp-oauth",
      scope: "mcp:manage:dashboards",
      aud: RESOURCE_URL,
      ...claims,
    })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(privateKey);
  }

  async function rpc(method, params, { token, query = "", headers = {} } = {}) {
    const res = await fetch(`${baseUrl}/mcp/v1/manage${query}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? JSON.parse(text) : null,
    };
  }

  before(async () => {
    const pair = await generateKeyPair("ES256");
    privateKey = pair.privateKey;
    const jwk = await exportJWK(pair.publicKey);
    jwk.kid = "k1";
    jwk.alg = "ES256";
    localJwks = createLocalJWKSet({ keys: [jwk] });

    const mockFetch = async (url, init = {}) => {
      recordedCalls.push({ url, init });
      if (url.endsWith("/api/v1/discover")) {
        return new Response(
          JSON.stringify({
            datasources: [
              { id: "ds-1", name: "ClickHouse", branch_id: "br-1", cubes: [{ name: "Orders" }] },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/api/v1/meta/cube/Orders")) {
        return new Response(
          JSON.stringify({ name: "Orders", measures: ["Orders.count"], dimensions: ["Orders.status"] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/graphql")) {
        return new Response(
          JSON.stringify({
            data: {
              dataschemas_by_pk: {
                id: "file-1",
                name: "orders.yml",
                code: "cubes:\n  - name: Orders\u202E\n    sql_table: public.orders",
                checksum: "abc",
                version_id: "ver-1",
                updated_at: "2026-11-29T00:00:00Z",
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/api/v1/load")) {
        return new Response(
          JSON.stringify({
            data: [
              { "Orders.count": 10 },
              { "Orders.count": 20 },
              { "Orders.count": 30 },
              { "Orders.count": 40 },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const app = express();
    app.use(express.json());
    app.use(
      createSiteMcpRouter({
        publicUrl: PUBLIC_ORIGIN,
        oauthIssuer: OAUTH_ISSUER,
        verifyOptions: {
          jwks: localJwks,
          siteId: SITE_ID,
          requireEs256: true,
        },
        localBaseUrl: "http://127.0.0.1:49999",
        fetchImpl: mockFetch,
      })
    );
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("publishes RFC 9728 Protected Resource Metadata pointing to cxs2 AS", async () => {
    const res = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp/v1/manage`);
    assert.equal(res.status, 200);
    const meta = await res.json();
    assert.equal(meta.resource, RESOURCE_URL);
    assert.deepEqual(meta.authorization_servers, [OAUTH_ISSUER]);
    assert.ok(meta.scopes_supported.includes("mcp:manage:dashboards"));
  });

  it("challenges unauthenticated requests with 401 WWW-Authenticate mirroring ?mode=read", async () => {
    const res = await rpc("initialize", {}, { query: "?mode=read" });
    assert.equal(res.status, 401);
    const www = res.headers.get("www-authenticate") || "";
    assert.ok(www.includes(`resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp/v1/manage"`));
    assert.ok(www.includes('scope="mcp:manage:dashboards mcp:manage:read"'));
  });

  it("enforces Origin DNS-rebinding check, 405 on GET, and 204 on DELETE", async () => {
    const badOrigin = await rpc("ping", {}, { headers: { Origin: "https://evil.example" } });
    assert.equal(badOrigin.status, 403);

    const getRes = await fetch(`${baseUrl}/mcp/v1/manage`);
    assert.equal(getRes.status, 405);

    const delRes = await fetch(`${baseUrl}/mcp/v1/manage`, { method: "DELETE" });
    assert.equal(delRes.status, 204);
  });

  it("rejects non-mcp-oauth tokens, audience mismatches, wrong siteId, and insufficient scope", async () => {
    const nonOAuth = await signEs256Token({ provider: "chat" });
    assert.equal((await rpc("tools/list", {}, { token: nonOAuth })).status, 403);

    const wrongAud = await signEs256Token({ aud: "https://other.example/mcp/v1/manage" });
    assert.equal((await rpc("tools/list", {}, { token: wrongAud })).status, 401);

    const wrongSite = await signEs256Token({ siteId: "site-other" });
    assert.equal((await rpc("tools/list", {}, { token: wrongSite })).status, 401);

    const wrongScope = await signEs256Token({ scope: "mcp:manage:evals" });
    assert.equal((await rpc("tools/list", {}, { token: wrongScope })).status, 403);

    const missingPartition = await signEs256Token({ partition: undefined });
    assert.equal((await rpc("tools/list", {}, { token: missingPartition })).status, 403);

    const blankPartition = await signEs256Token({ partition: "   " });
    assert.equal((await rpc("tools/list", {}, { token: blankPartition })).status, 403);
  });

  it("lists all 4 Semantic Layer site tools with required why and narrows on ?mode=read", async () => {
    const token = await signEs256Token();
    const listRes = await rpc("tools/list", {}, { token });
    assert.equal(listRes.status, 200);
    const tools = listRes.body.result.tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ["site.whoami", "manage.semantic_layer", "manage.analytics_models", "manage.dashboards"]
    );
    for (const t of tools) {
      assert.ok(t.inputSchema.required.includes("why"), `${t.name} must require why`);
    }

    const roRes = await rpc("tools/list", {}, { token, query: "?mode=read" });
    const slTool = roRes.body.result.tools.find((t) => t.name === "manage.semantic_layer");
    assert.equal(slTool.annotations.readOnlyHint, true);
    assert.ok(!slTool.inputSchema.properties.action.enum.includes("save_file"));
    assert.ok(slTool.inputSchema.properties.action.enum.includes("validate"));

    // Write call in ?mode=read fails closed with 403 FORBIDDEN
    const blocked = await rpc(
      "tools/call",
      {
        name: "manage.semantic_layer",
        arguments: { action: "save_file", fileId: "f1", content: "x", why: "Attempt write" },
      },
      { token, query: "?mode=read" }
    );
    assert.equal(blocked.body.result.isError, true);
    assert.equal(blocked.body.result.structuredContent.code, "FORBIDDEN");
  });

  it("enforces mandatory why, forwards JWT verbatim, scans hidden chars, and bounds smoke_test", async () => {
    recordedCalls = [];
    const token = await signEs256Token();

    // Missing why rejected
    const missingWhy = await rpc(
      "tools/call",
      { name: "site.whoami", arguments: { action: "get", why: "   " } },
      { token }
    );
    assert.equal(missingWhy.body.result.isError, true);
    assert.equal(missingWhy.body.result.structuredContent.code, "VALIDATION_ERROR");

    // site.whoami succeeds
    const whoami = await rpc(
      "tools/call",
      { name: "site.whoami", arguments: { action: "get", why: "Verify site Semantic Layer" } },
      { token }
    );
    assert.equal(whoami.body.result.structuredContent.component, "semantic-layer");
    assert.equal(whoami.body.result.structuredContent.siteId, SITE_ID);

    // read_file forwards exact ES256 token verbatim and flags bidi U+202E
    const readRes = await rpc(
      "tools/call",
      {
        name: "manage.semantic_layer",
        arguments: {
          action: "read_file",
          fileId: "file-1",
          startLine: 1,
          endLine: 2,
          why: "Inspect orders cube model",
        },
      },
      { token }
    );
    const readPayload = readRes.body.result.structuredContent;
    assert.equal(readPayload.totalLines, 3);
    assert.equal(readPayload.window.endLine, 2);
    assert.equal(readPayload.hiddenCharactersWarning?.detected, true);
    assert.ok(readPayload.hiddenCharactersWarning?.codePoints.includes("U+202E"));
    assert.equal(recordedCalls[0].init.headers.Authorization, `Bearer ${token}`);
    assert.equal(recordedCalls[0].init.headers["x-cxs-surface"], "mcp");

    // manage.dashboards smoke_test caps sampleRows at 3
    const smokeRes = await rpc(
      "tools/call",
      {
        name: "manage.dashboards",
        arguments: {
          action: "smoke_test",
          datasourceId: "ds-1",
          includeSampleRows: true,
          queries: [{ panelId: "kpi-1", query: { measures: ["Orders.count"] } }],
          why: "Smoke-test KPI panel on site",
        },
      },
      { token }
    );
    const smokePayload = smokeRes.body.result.structuredContent;
    assert.equal(smokePayload.passed, true);
    assert.equal(smokePayload.panels[0].rowCount, 4);
    assert.equal(smokePayload.panels[0].sampleRows.length, 3);
  });

  it("serves site://guide, manage://semantic-layer/guide, fraios://cubes/{cubeName}, and author-semantic-model prompt", async () => {
    const token = await signEs256Token();

    const rList = await rpc("resources/list", {}, { token });
    assert.deepEqual(
      rList.body.result.resources.map((r) => r.uri),
      ["site://guide", "manage://semantic-layer/guide"]
    );

    const tList = await rpc("resources/templates/list", {}, { token });
    assert.equal(tList.body.result.resourceTemplates[0].uriTemplate, "fraios://cubes/{cubeName}");

    const cubeRead = await rpc("resources/read", { uri: "fraios://cubes/Orders" }, { token });
    const cubeJson = JSON.parse(cubeRead.body.result.contents[0].text);
    assert.equal(cubeJson.cube.name, "Orders");

    const promptGet = await rpc(
      "prompts/get",
      { name: "author-semantic-model", arguments: { goal: "Add net revenue measure" } },
      { token }
    );
    assert.ok(promptGet.body.result.messages[0].content.text.includes("Add net revenue measure"));
  });

  it("refuses caller-supplied X-Forwarded-* headers for aud/origin in production when public URL env vars are unset", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevPublic = process.env.SITE_MCP_PUBLIC_URL;
    const prevSynmetrix = process.env.SYNMETRIX_PUBLIC_URL;
    const prevResource = process.env.SITE_MCP_RESOURCE_URL;
    delete process.env.SITE_MCP_PUBLIC_URL;
    delete process.env.SYNMETRIX_PUBLIC_URL;
    delete process.env.SITE_MCP_RESOURCE_URL;

    const spoofedReq = {
      protocol: "http",
      query: {},
      headers: {
        host: "internal-pod:4000",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "victim-site.example",
      },
    };

    try {
      // Dev/test fallback still resolves X-Forwarded-* when NODE_ENV !== "production"
      process.env.NODE_ENV = "test";
      assert.equal(resolvePublicOrigin(spoofedReq), "https://victim-site.example");
      assert.equal(
        resolveResourceUrl(spoofedReq),
        "https://victim-site.example/mcp/v1/manage"
      );

      // Production MUST fail closed without trusting X-Forwarded-*
      process.env.NODE_ENV = "production";
      assert.equal(resolvePublicOrigin(spoofedReq), null);
      assert.equal(resolveResourceUrl(spoofedReq), null);
      assert.equal(buildProtectedResourceMetadata(spoofedReq), null);

      const www = buildWwwAuthenticateHeader(spoofedReq, { readOnly: true });
      assert.ok(!www.includes("victim-site.example"));
      assert.ok(www.includes('realm="fraios-site-semantic-mcp"'));

      const tokenForVictimSite = await signEs256Token({
        aud: "https://victim-site.example/mcp/v1/manage",
      });
      const authRes = await authenticateSiteMcpRequest(
        {
          ...spoofedReq,
          headers: {
            ...spoofedReq.headers,
            authorization: `Bearer ${tokenForVictimSite}`,
          },
        },
        {
          verifyOptions: {
            jwks: localJwks,
            siteId: SITE_ID,
            requireEs256: true,
          },
        }
      );
      assert.equal(authRes.ok, false);
      assert.equal(authRes.status, 500);

      // Explicit SITE_MCP_PUBLIC_URL in production ignores spoofed X-Forwarded-Host
      process.env.SITE_MCP_PUBLIC_URL = "https://real-site.example";
      assert.equal(resolvePublicOrigin(spoofedReq), "https://real-site.example");
      const mismatchRes = await authenticateSiteMcpRequest(
        {
          ...spoofedReq,
          headers: {
            ...spoofedReq.headers,
            authorization: `Bearer ${tokenForVictimSite}`,
          },
        },
        {
          verifyOptions: {
            jwks: localJwks,
            siteId: SITE_ID,
            requireEs256: true,
          },
        }
      );
      assert.equal(mismatchRes.ok, false);
      assert.equal(mismatchRes.status, 401);

      // PRM endpoint fails closed with 500 when unconfigured in production
      delete process.env.SITE_MCP_PUBLIC_URL;
      const unconfiguredApp = express();
      unconfiguredApp.use(express.json());
      unconfiguredApp.use(
        createSiteMcpRouter({
          oauthIssuer: OAUTH_ISSUER,
          verifyOptions: {
            jwks: localJwks,
            siteId: SITE_ID,
            requireEs256: true,
          },
        })
      );
      let unconfServer;
      await new Promise((resolve) => {
        unconfServer = unconfiguredApp.listen(0, "127.0.0.1", resolve);
      });
      try {
        const unconfPort = unconfServer.address().port;
        const prmRes = await fetch(
          `http://127.0.0.1:${unconfPort}/.well-known/oauth-protected-resource/mcp/v1/manage`,
          { headers: { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "victim-site.example" } }
        );
        assert.equal(prmRes.status, 500);
      } finally {
        await new Promise((resolve) => unconfServer.close(resolve));
      }
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevPublic === undefined) delete process.env.SITE_MCP_PUBLIC_URL;
      else process.env.SITE_MCP_PUBLIC_URL = prevPublic;
      if (prevSynmetrix === undefined) delete process.env.SYNMETRIX_PUBLIC_URL;
      else process.env.SYNMETRIX_PUBLIC_URL = prevSynmetrix;
      if (prevResource === undefined) delete process.env.SITE_MCP_RESOURCE_URL;
      else process.env.SITE_MCP_RESOURCE_URL = prevResource;
    }
  });

  it("allows CORS Origin derived from SITE_MCP_RESOURCE_URL alone when SITE_MCP_PUBLIC_URL and SYNMETRIX_PUBLIC_URL are unset", async () => {
    const prevPublic = process.env.SITE_MCP_PUBLIC_URL;
    const prevSynmetrix = process.env.SYNMETRIX_PUBLIC_URL;
    const prevResource = process.env.SITE_MCP_RESOURCE_URL;
    const prevIssuer = process.env.FRAIOS_OAUTH_ISSUER;
    const prevCxs2 = process.env.CXS2_URL;

    delete process.env.SITE_MCP_PUBLIC_URL;
    delete process.env.SYNMETRIX_PUBLIC_URL;
    delete process.env.FRAIOS_OAUTH_ISSUER;
    delete process.env.CXS2_URL;
    process.env.SITE_MCP_RESOURCE_URL =
      "https://resource-only.customer.example/mcp/v1/manage";

    try {
      assert.equal(
        isOriginAllowed("https://resource-only.customer.example"),
        true
      );
      assert.equal(isOriginAllowed("https://evil.example"), false);
      assert.equal(
        isOriginAllowed("https://opts-resource.example", {
          resourceUrl: "https://opts-resource.example/mcp/v1/manage",
        }),
        true
      );

      // End-to-end HTTP OPTIONS check on a router configured only via SITE_MCP_RESOURCE_URL
      const resourceOnlyApp = express();
      resourceOnlyApp.use(express.json());
      resourceOnlyApp.use(
        createSiteMcpRouter({
          verifyOptions: {
            jwks: localJwks,
            siteId: SITE_ID,
            requireEs256: true,
          },
        })
      );
      let resServer;
      await new Promise((resolve) => {
        resServer = resourceOnlyApp.listen(0, "127.0.0.1", resolve);
      });
      try {
        const resPort = resServer.address().port;
        const okCors = await fetch(`http://127.0.0.1:${resPort}/mcp/v1/manage`, {
          method: "OPTIONS",
          headers: { Origin: "https://resource-only.customer.example" },
        });
        assert.equal(okCors.status, 204);
        assert.equal(
          okCors.headers.get("access-control-allow-origin"),
          "https://resource-only.customer.example"
        );

        const badCors = await fetch(`http://127.0.0.1:${resPort}/mcp/v1/manage`, {
          method: "OPTIONS",
          headers: { Origin: "https://evil.example" },
        });
        assert.equal(badCors.status, 403);
      } finally {
        await new Promise((resolve) => resServer.close(resolve));
      }
    } finally {
      if (prevPublic === undefined) delete process.env.SITE_MCP_PUBLIC_URL;
      else process.env.SITE_MCP_PUBLIC_URL = prevPublic;
      if (prevSynmetrix === undefined) delete process.env.SYNMETRIX_PUBLIC_URL;
      else process.env.SYNMETRIX_PUBLIC_URL = prevSynmetrix;
      if (prevResource === undefined) delete process.env.SITE_MCP_RESOURCE_URL;
      else process.env.SITE_MCP_RESOURCE_URL = prevResource;
      if (prevIssuer === undefined) delete process.env.FRAIOS_OAUTH_ISSUER;
      else process.env.FRAIOS_OAUTH_ISSUER = prevIssuer;
      if (prevCxs2 === undefined) delete process.env.CXS2_URL;
      else process.env.CXS2_URL = prevCxs2;
    }
  });
});
