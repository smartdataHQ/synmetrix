import { withHiddenCharScan } from "./hiddenChars.js";

export const SITE_GUIDE_MARKDOWN = `# fraiOS On-Prem Semantic Layer MCP Guide

You are connected directly to a customer-site **fraiOS Semantic Layer** (\`synmetrix\` / Cube.js) MCP endpoint (\`/mcp/v1/manage\`).

## Boundary & Authentication
- Authenticated via an **OAuth 2.1 ES256 JWT** issued by \`cxs2\` and verified offline against \`/api/v1/auth/jwks\` (zero cloud data relay).
- Every tool call requires a concise plain-language \`why\` parameter (1–500 characters).
- On read-only sessions (\`mcp:manage:read\` or \`?mode=read\`), mutating actions are pruned from schemas and rejected with \`403 FORBIDDEN\`.

## Tools Hosted on This Site Endpoint
- \`site.whoami\` (\`action="get"\`): inspect verified user, organization, siteId, scopes, and read-only mode.
- \`manage.semantic_layer\`: discover datasources/tables/branches, probe live table columns, inspect and edit single Cube YAML files under Cube 1.8.16 compile validation (\`validate\`, \`save_file\`, \`delete_file\`), run branch-scoped Cube queries (\`query\` with optional \`includeSql\`) & \`run_sql\`, diff/rollback versions, and inspect query logs.
- \`manage.analytics_models\`: read-only cube discovery (\`list_datasources\`, \`list_cubes\`, \`describe_cube\`, \`discover_dynamic\`, \`dimension_values\`, bounded \`preview_query\`).
- \`manage.dashboards\` (\`action="smoke_test"\`): run bounded live panel verification directly against this site's Cube engine without cloud relay.

## Resources & Prompts
- \`site://guide\` — this site overview.
- \`manage://semantic-layer/guide\` — Cube 1.8.16 YAML authoring playbook and validation gates.
- \`fraios://cubes/{cubeName}\` — live single-cube schema metadata.
- Prompt \`author-semantic-model\` — guided discover -> probe -> validate -> save -> verify workflow.
`;

export const SEMANTIC_LAYER_GUIDE_MARKDOWN = `# fraiOS Semantic Layer Authoring Playbook (On-Prem Site)

## Canonical Authoring Loop
1. **Discover**: Call \`manage.semantic_layer(action="overview")\` or \`list_datasources\` to find \`datasourceId\` and active \`branchId\`.
2. **Inspect schema & tables**: Call \`list_tables\` and \`probe_table\` before writing SQL or dimensions. Call \`list_files\` -> \`read_file\` (with optional \`startLine\`/\`endLine\`) to inspect existing YAML files. Check \`hiddenCharactersWarning\` if present.
3. **Validate before saving**: Run \`manage.semantic_layer(action="validate", datasourceId=..., branchId=..., fileName=..., content=..., mode="replace"|"append"|"preview-delete")\` until zero compiler errors remain.
4. **Save cleanly**: Persist one file at a time via \`save_file\` (creates a new immutable branch version preserving all sibling files) or remove reversibly via \`delete_file\`.
5. **Prove execution**: Call \`query(datasourceId=..., branchId=..., query={...}, includeSql=true)\` against the edited branch to confirm real execution and inspect generated SQL.
6. **Version recovery**: Use \`list_versions\` -> \`diff_versions\` -> \`rollback\` whenever a change needs reverting.

## Cube 1.8.16 YAML Gates
- Use \`sql_table\` or \`sql\` (never legacy \`sqlTable\`), \`primary_key: true\` on join keys, and \`CUBE\` / \`{CUBE}\` references cleanly.
- Prefer single-file \`save_file\` / \`delete_file\` over whole-branch rewrites so sibling models are never dropped.
`;

export const WHY_SCHEMA_PROP = {
  type: "string",
  minLength: 1,
  maxLength: 500,
  description:
    "Required short plain-language sentence (1-500 chars) explaining why you are calling this tool.",
};

export function validateManageWhy(raw) {
  if (typeof raw !== "string") {
    return {
      ok: false,
      error:
        'Missing required "why" parameter: provide a concise plain-language sentence (1-500 chars).',
    };
  }
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > 500) {
    return {
      ok: false,
      error:
        'Invalid "why" parameter: must be 1-500 non-blank characters explaining intent.',
    };
  }
  return { ok: true, value: normalized };
}

export function toolJsonResult(payload, isError = false) {
  const safePayload =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload
      : { data: payload };
  return {
    content: [{ type: "text", text: JSON.stringify(safePayload, null, 2) }],
    structuredContent: safePayload,
    ...(isError ? { isError: true } : {}),
  };
}

export function toolErrorResult(code, status, error, hint, detail) {
  return toolJsonResult(
    {
      isError: true,
      code,
      status,
      error,
      hint,
      ...(detail !== undefined ? { detail } : {}),
    },
    true
  );
}

function mapHttpErrorCode(status) {
  if (status === 400 || status === 422) return "VALIDATION_ERROR";
  if (status === 401 || status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 429) return "RATE_LIMITED";
  return "INTERNAL_ERROR";
}

function encodeWhyHeader(why) {
  return Buffer.from(String(why || ""), "utf8").toString("base64url");
}

/**
 * Local loopback fetch client forwarding the caller's verified acting JWT
 * verbatim (`Authorization: Bearer <rawToken>`), never re-minting.
 */
export function createLocalBackendClient({ auth, why, baseUrl, fetchImpl }) {
  const origin = (
    baseUrl || `http://127.0.0.1:${parseInt(process.env.PORT, 10) || 4000}`
  ).replace(/\/+$/, "");
  const doFetch = fetchImpl || globalThis.fetch;

  async function request(path, { method = "GET", headers = {}, body } = {}) {
    const reqHeaders = {
      Authorization: `Bearer ${auth.rawToken}`,
      "x-cxs-surface": "mcp",
      ...(why ? { "x-cxs-why": encodeWhyHeader(why) } : {}),
      ...headers,
    };
    if (body !== undefined && !reqHeaders["Content-Type"]) {
      reqHeaders["Content-Type"] = "application/json";
    }
    const res = await doFetch(`${origin}${path}`, {
      method,
      headers: reqHeaders,
      ...(body !== undefined
        ? { body: typeof body === "string" ? body : JSON.stringify(body) }
        : {}),
    });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    return { ok: res.ok, status: res.status, data };
  }

  async function graphql(query, variables = {}) {
    const res = await request("/v1/graphql", {
      method: "POST",
      headers: { "x-hasura-role": "user" },
      body: { query, variables },
    });
    if (!res.ok) return res;
    if (Array.isArray(res.data?.errors) && res.data.errors.length > 0) {
      return {
        ok: false,
        status: 400,
        data: {
          error: res.data.errors.map((e) => e.message).join("; "),
          errors: res.data.errors,
        },
      };
    }
    return { ok: true, status: 200, data: res.data?.data ?? {} };
  }

  return { request, graphql };
}

function datasourceHeaders(datasourceId, branchId, versionId) {
  return {
    ...(datasourceId ? { "x-hasura-datasource-id": String(datasourceId) } : {}),
    ...(branchId ? { "x-hasura-branch-id": String(branchId) } : {}),
    ...(versionId ? { "x-hasura-branch-version-id": String(versionId) } : {}),
  };
}

function sliceLines(text, startLine, endLine) {
  const lines = String(text || "").split("\n");
  const totalLines = lines.length;
  const start = Math.max(1, Number(startLine) || 1);
  const end = Math.min(totalLines, Number(endLine) || totalLines);
  const sliced = lines.slice(start - 1, end).join("\n");
  return {
    content: sliced,
    totalLines,
    window: { startLine: start, endLine: end },
  };
}

// ---------------------------------------------------------------------------
// Tool Definitions (matching cxs2/src/lib/services/mcp/site-topology.ts)
// ---------------------------------------------------------------------------

const SEMANTIC_READ_ACTIONS = [
  "overview",
  "list_datasources",
  "list_tables",
  "probe_table",
  "list_branches",
  "list_files",
  "read_file",
  "validate",
  "query",
  "run_sql",
  "list_versions",
  "diff_versions",
  "query_logs",
];

const SEMANTIC_WRITE_ACTIONS = [
  "save_file",
  "delete_file",
  "create_branch",
  "delete_branch",
  "generate_models",
  "smart_generate",
  "rollback",
  "refresh_compiler",
];

const ANALYTICS_READ_ACTIONS = [
  "list_datasources",
  "list_cubes",
  "describe_cube",
  "discover_dynamic",
  "dimension_values",
  "preview_query",
];

export const SITE_MCP_TOOLS = [
  {
    name: "site.whoami",
    group: "identity",
    title: "Inspect verified site Semantic Layer identity & scopes",
    description:
      "Inspect your verified OAuth 2.1 identity, organization, siteId, granted scopes, read-only status, and tools hosted on this on-prem Semantic Layer MCP endpoint.",
    readOnly: true,
    destructive: false,
    idempotent: true,
    readActions: ["get"],
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["get"],
          default: "get",
          description: 'Action: "get".',
        },
        why: WHY_SCHEMA_PROP,
      },
      required: ["why"],
      additionalProperties: false,
    },
    handler: async (_args, { auth }) =>
      toolJsonResult({
        component: "semantic-layer",
        deploymentMode: "site",
        user: { id: auth.userId, email: auth.email },
        organizationId: auth.accountId,
        partition: auth.partition,
        siteId: auth.siteId,
        auth: {
          provider: auth.provider,
          oauthClientId: auth.oauthClientId,
          oauthFamilyId: auth.oauthFamilyId,
          scopes: auth.scopes,
          audience: auth.audience,
          readOnly: auth.readOnly,
          expiresAt: auth.expiresAt,
        },
        tools: SITE_MCP_TOOLS.map((t) => t.name),
        resources: [
          "site://guide",
          "manage://semantic-layer/guide",
          "fraios://cubes/{cubeName}",
        ],
      }),
  },

  {
    name: "manage.semantic_layer",
    group: "dashboards",
    title: "Author, validate & administer Semantic Layer models (On-Prem Site)",
    description:
      "Direct on-prem Semantic Layer (Cube.js / Synmetrix) lifecycle tool: discover datasources/tables/branches, probe live table columns, inspect and save/delete single Cube YAML files under Cube 1.8.16 compile gates, generate models, run branch-scoped Cube queries (with optional SQL) & raw SQL, diff/rollback versions, and inspect query logs. Read manage://semantic-layer/guide for conventions.",
    readOnly: false,
    destructive: true,
    idempotent: false,
    readActions: SEMANTIC_READ_ACTIONS,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...SEMANTIC_READ_ACTIONS, ...SEMANTIC_WRITE_ACTIONS],
          description: "Semantic Layer operation to execute.",
        },
        why: WHY_SCHEMA_PROP,
        datasourceId: { type: "string", description: "Target datasource UUID." },
        branchId: { type: "string", description: "Target branch UUID." },
        versionId: { type: "string", description: "Target version UUID." },
        fileId: { type: "string", description: "Dataschema file UUID (update/delete/validate)." },
        fileName: { type: "string", description: "YAML/JS model filename (e.g. 'orders.yml')." },
        content: { type: "string", description: "YAML/JS model source content (validate/save_file)." },
        mode: {
          type: "string",
          enum: ["append", "replace", "preview-delete"],
          description: "Validation mode for action='validate'.",
        },
        tableName: { type: "string", description: "Physical table name for probe_table." },
        schemaName: { type: "string", description: "Optional SQL schema name for probe_table." },
        startLine: { type: "integer", minimum: 1, description: "1-based start line for read_file." },
        endLine: { type: "integer", minimum: 1, description: "1-based inclusive end line for read_file." },
        name: { type: "string", description: "New branch name (create_branch)." },
        sourceBranchId: { type: "string", description: "Source branch UUID (create_branch)." },
        query: { type: "object", additionalProperties: true, description: "Cube.js JSON query (action='query')." },
        includeSql: { type: "boolean", description: "Also fetch generated SQL in parallel (action='query')." },
        sql: { type: "string", description: "SQL statement for action='run_sql'." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Optional row/item cap." },
        fromVersionId: { type: "string", description: "Base version UUID for diff_versions." },
        toVersionId: { type: "string", description: "Head version UUID for diff_versions." },
        targetVersionId: { type: "string", description: "Target version UUID for rollback." },
        tables: {
          type: "array",
          items: { type: "string" },
          description: "Table names for generate_models / smart_generate.",
        },
        prompt: { type: "string", description: "Guidance prompt for smart_generate." },
      },
      required: ["action", "why"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => handleSemanticLayerTool(args, ctx),
  },

  {
    name: "manage.analytics_models",
    group: "dashboards",
    title: "Discover cubes, metadata & bounded query previews (On-Prem Site)",
    description:
      "Read-only analytics model discovery on this on-prem Semantic Layer: list datasources, list cubes, describe a single cube, discover dynamic map/JSON members, inspect dimension values, and run bounded preview queries (max 25 rows).",
    readOnly: true,
    destructive: false,
    idempotent: true,
    readActions: ANALYTICS_READ_ACTIONS,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ANALYTICS_READ_ACTIONS,
          description: "Read-only analytics model discovery action.",
        },
        why: WHY_SCHEMA_PROP,
        datasourceId: { type: "string", description: "Datasource UUID." },
        branchId: { type: "string", description: "Optional branch UUID." },
        cubeName: { type: "string", description: "Cube name (describe_cube)." },
        dimension: { type: "string", description: "Dimension member name (dimension_values)." },
        search: { type: "string", description: "Optional search filter." },
        query: {
          type: "object",
          additionalProperties: true,
          description: "Cube query (preview_query / discover_dynamic).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 25,
          description: "Bounded row limit (max 25).",
        },
      },
      required: ["action", "why"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => handleAnalyticsModelsTool(args, ctx),
  },

  {
    name: "manage.dashboards",
    group: "dashboards",
    title: "Smoke-test dashboard queries against on-prem Semantic Layer",
    description:
      "On-prem execution slice of manage.dashboards: executes bounded live Cube queries for dashboard panels (`action=\"smoke_test\"`) directly against this site's Semantic Layer with zero cloud relay. Authoring/saving dashboard definitions remains on cxs2 /mcp.",
    readOnly: true,
    destructive: false,
    idempotent: true,
    readActions: ["smoke_test"],
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["smoke_test"],
          default: "smoke_test",
          description: 'Action: "smoke_test".',
        },
        why: WHY_SCHEMA_PROP,
        datasourceId: { type: "string", description: "Target datasource UUID." },
        branchId: { type: "string", description: "Optional branch UUID." },
        queries: {
          type: "array",
          items: {
            type: "object",
            properties: {
              panelId: { type: "string" },
              query: { type: "object", additionalProperties: true },
            },
            required: ["query"],
            additionalProperties: false,
          },
          description: "Panel Cube queries to smoke-test (max 15 panels per call).",
        },
        includeSampleRows: {
          type: "boolean",
          description: "Include up to 3 sample rows per panel.",
        },
      },
      required: ["action", "why", "datasourceId", "queries"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => handleDashboardSmokeTest(args, ctx),
  },
];

// ---------------------------------------------------------------------------
// Tool Handlers
// ---------------------------------------------------------------------------

function apiFailure(res, action, hint) {
  const msg =
    (typeof res.data?.message === "string" && res.data.message) ||
    (typeof res.data?.error === "string" && res.data.error) ||
    `Upstream Semantic Layer request failed (HTTP ${res.status})`;
  return toolErrorResult(
    mapHttpErrorCode(res.status),
    res.status,
    `${action} failed: ${msg}`,
    hint,
    res.data
  );
}

async function handleSemanticLayerTool(args, { backend }) {
  const action = args.action;

  switch (action) {
    case "overview":
    case "list_datasources": {
      const res = await backend.request("/api/v1/discover");
      if (!res.ok) {
        return apiFailure(res, action, "Verify your token has access to a datasource on this site.");
      }
      const datasources = Array.isArray(res.data?.datasources)
        ? res.data.datasources
        : [];
      return toolJsonResult({
        datasources,
        count: datasources.length,
        primaryDatasourceId: datasources[0]?.id ?? null,
      });
    }

    case "list_tables": {
      if (!args.datasourceId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId is required for list_tables.",
          'Call manage.semantic_layer(action="overview") first to discover datasourceId.'
        );
      }
      const res = await backend.request("/api/v1/get-schema", {
        headers: datasourceHeaders(args.datasourceId, args.branchId),
      });
      if (!res.ok) {
        return apiFailure(res, "list_tables", "Verify datasourceId is connected and reachable.");
      }
      return toolJsonResult({ datasourceId: args.datasourceId, schema: res.data });
    }

    case "probe_table": {
      if (!args.datasourceId || !args.tableName) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId and tableName are required for probe_table.",
          'Call action="list_tables" to discover table names.'
        );
      }
      const res = await backend.request("/api/v1/profile-table", {
        method: "POST",
        headers: datasourceHeaders(args.datasourceId, args.branchId),
        body: {
          tableName: args.tableName,
          ...(args.schemaName ? { schemaName: args.schemaName } : {}),
        },
      });
      if (!res.ok) {
        return apiFailure(res, "probe_table", "Verify tableName and schemaName exist on the datasource.");
      }
      return toolJsonResult(withHiddenCharScan({ datasourceId: args.datasourceId, profile: res.data }));
    }

    case "list_branches": {
      if (!args.datasourceId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId is required for list_branches.",
          'Call action="overview" to find datasourceId.'
        );
      }
      const res = await backend.graphql(
        `query ListBranches($datasourceId: uuid!) {
          branches(where: { datasource_id: { _eq: $datasourceId } }, order_by: { created_at: desc }) {
            id name status created_at updated_at
          }
        }`,
        { datasourceId: args.datasourceId }
      );
      if (!res.ok) return apiFailure(res, "list_branches", "Verify datasourceId.");
      const branches = Array.isArray(res.data?.branches) ? res.data.branches : [];
      return toolJsonResult({ datasourceId: args.datasourceId, branches, count: branches.length });
    }

    case "list_files": {
      if (!args.branchId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "branchId is required for list_files.",
          'Call action="overview" or action="list_branches" to find branchId.'
        );
      }
      const res = await backend.graphql(
        `query ListFiles($branchId: uuid!) {
          versions(where: { branch_id: { _eq: $branchId } }, order_by: { created_at: desc }, limit: 1) {
            id created_at
            dataschemas(order_by: { name: asc }) { id name checksum updated_at }
          }
        }`,
        { branchId: args.branchId }
      );
      if (!res.ok) return apiFailure(res, "list_files", "Verify branchId.");
      const latest = res.data?.versions?.[0] || null;
      const files = latest?.dataschemas || [];
      return toolJsonResult(
        withHiddenCharScan({
          branchId: args.branchId,
          versionId: latest?.id ?? null,
          files,
          count: files.length,
        })
      );
    }

    case "read_file": {
      if (!args.fileId && !(args.branchId && args.fileName)) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "Provide fileId, or both branchId and fileName, for read_file.",
          'Call action="list_files" to list file IDs and names.'
        );
      }
      let fileRow = null;
      if (args.fileId) {
        const res = await backend.graphql(
          `query GetFile($id: uuid!) {
            dataschemas_by_pk(id: $id) { id name code checksum version_id updated_at }
          }`,
          { id: args.fileId }
        );
        if (!res.ok) return apiFailure(res, "read_file", "Verify fileId.");
        fileRow = res.data?.dataschemas_by_pk || null;
      } else {
        const res = await backend.graphql(
          `query GetFileByName($branchId: uuid!, $name: String!) {
            versions(where: { branch_id: { _eq: $branchId } }, order_by: { created_at: desc }, limit: 1) {
              id
              dataschemas(where: { name: { _eq: $name } }, limit: 1) { id name code checksum version_id updated_at }
            }
          }`,
          { branchId: args.branchId, name: args.fileName }
        );
        if (!res.ok) return apiFailure(res, "read_file", "Verify branchId and fileName.");
        fileRow = res.data?.versions?.[0]?.dataschemas?.[0] || null;
      }
      if (!fileRow) {
        return toolErrorResult(
          "NOT_FOUND",
          404,
          "Dataschema file not found.",
          'Call action="list_files" to see available files on the branch.'
        );
      }
      const sliced = sliceLines(fileRow.code, args.startLine, args.endLine);
      return toolJsonResult(
        withHiddenCharScan({
          file: {
            id: fileRow.id,
            name: fileRow.name,
            checksum: fileRow.checksum,
            versionId: fileRow.version_id,
            updatedAt: fileRow.updated_at,
          },
          ...sliced,
        })
      );
    }

    case "validate": {
      if (!args.branchId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "branchId is required for validate.",
          'Call action="overview" to find branchId.'
        );
      }
      const mode = args.mode || (args.fileId ? "replace" : "append");
      const res = await backend.request("/api/v1/validate-in-branch", {
        method: "POST",
        body: {
          branchId: args.branchId,
          mode,
          ...(args.fileId ? { dataschemaId: args.fileId } : {}),
          ...(args.fileName ? { fileName: args.fileName } : {}),
          ...(args.content !== undefined ? { code: args.content } : {}),
        },
      });
      if (!res.ok) {
        return apiFailure(res, "validate", "Inspect compiler diagnostics and fix YAML syntax/references.");
      }
      return toolJsonResult(withHiddenCharScan(res.data));
    }

    case "save_file": {
      if (!args.fileId || typeof args.content !== "string") {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "fileId and content are required for save_file.",
          'Call action="list_files" to get fileId and run action="validate" before saving.'
        );
      }
      const res = await backend.request(
        `/api/v1/dataschema/${encodeURIComponent(args.fileId)}`,
        { method: "PUT", body: { code: args.content } }
      );
      if (!res.ok) {
        return apiFailure(res, "save_file", "Verify fileId is on the latest version of an active branch and you hold owner/admin role.");
      }
      return toolJsonResult(res.data);
    }

    case "delete_file": {
      if (!args.fileId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "fileId is required for delete_file.",
          'Run action="validate" with mode="preview-delete" first to check cross-cube references.'
        );
      }
      const res = await backend.request(
        `/api/v1/dataschema/${encodeURIComponent(args.fileId)}`,
        { method: "DELETE" }
      );
      if (!res.ok) {
        return apiFailure(res, "delete_file", "Check cross-cube references and owner/admin role.");
      }
      return toolJsonResult(res.data);
    }

    case "create_branch": {
      if (!args.datasourceId || !args.name) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId and name are required for create_branch.",
          "Provide a unique branch name on the datasource."
        );
      }
      const res = await backend.graphql(
        `mutation CreateBranch($datasourceId: uuid!, $name: String!) {
          insert_branches_one(object: { datasource_id: $datasourceId, name: $name, status: "created" }) {
            id name status created_at
          }
        }`,
        { datasourceId: args.datasourceId, name: args.name }
      );
      if (!res.ok) return apiFailure(res, "create_branch", "Check branch name uniqueness and permissions.");
      return toolJsonResult({ branch: res.data?.insert_branches_one ?? null });
    }

    case "delete_branch": {
      if (!args.branchId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "branchId is required for delete_branch.",
          'Call action="list_branches" to inspect branch IDs.'
        );
      }
      const res = await backend.graphql(
        `mutation DeleteBranch($id: uuid!) {
          delete_branches_by_pk(id: $id) { id name }
        }`,
        { id: args.branchId }
      );
      if (!res.ok) return apiFailure(res, "delete_branch", "Verify branchId and permissions.");
      return toolJsonResult({ deleted: true, branch: res.data?.delete_branches_by_pk ?? null });
    }

    case "generate_models":
    case "smart_generate": {
      if (!args.datasourceId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          `datasourceId is required for ${action}.`,
          'Call action="overview" first.'
        );
      }
      const path =
        action === "smart_generate" ? "/api/v1/smart-generate" : "/api/v1/generate-models";
      const res = await backend.request(path, {
        method: "POST",
        headers: datasourceHeaders(args.datasourceId, args.branchId),
        body: {
          ...(args.tables ? { tables: args.tables } : {}),
          ...(args.prompt ? { prompt: args.prompt } : {}),
        },
      });
      if (!res.ok) return apiFailure(res, action, "Verify tables and datasource connectivity.");
      return toolJsonResult(res.data);
    }

    case "query": {
      if (!args.datasourceId || !args.query) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId and query are required for query.",
          "Provide a Cube.js JSON query object and datasourceId."
        );
      }
      const boundedQuery = {
        ...args.query,
        limit: Math.min(Number(args.query.limit) || 100, 500),
      };
      const hdrs = datasourceHeaders(args.datasourceId, args.branchId, args.versionId);
      const [loadRes, sqlRes] = await Promise.all([
        backend.request("/api/v1/load", {
          method: "POST",
          headers: hdrs,
          body: { query: boundedQuery },
        }),
        args.includeSql
          ? backend.request("/api/v1/sql", {
              method: "POST",
              headers: hdrs,
              body: { query: boundedQuery },
            })
          : Promise.resolve(null),
      ]);
      if (!loadRes.ok) return apiFailure(loadRes, "query", "Check cube/member names and filters.");
      return toolJsonResult({
        result: loadRes.data,
        ...(sqlRes ? { sql: sqlRes.ok ? sqlRes.data : { error: sqlRes.data } } : {}),
      });
    }

    case "run_sql": {
      if (!args.datasourceId || !args.sql) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId and sql are required for run_sql.",
          "Provide a read-only SQL query and datasourceId."
        );
      }
      const res = await backend.request("/api/v1/run-sql", {
        method: "POST",
        headers: datasourceHeaders(args.datasourceId, args.branchId),
        body: {
          query: args.sql,
          limit: Math.min(Number(args.limit) || 50, 200),
        },
      });
      if (!res.ok) return apiFailure(res, "run_sql", "Check SQL syntax and datasource permissions.");
      return toolJsonResult(res.data);
    }

    case "list_versions": {
      if (!args.branchId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "branchId is required for list_versions.",
          'Call action="list_branches" to find branchId.'
        );
      }
      const res = await backend.graphql(
        `query ListVersions($branchId: uuid!, $limit: Int!) {
          versions(where: { branch_id: { _eq: $branchId } }, order_by: { created_at: desc }, limit: $limit) {
            id created_at user_id
          }
        }`,
        { branchId: args.branchId, limit: Math.min(Number(args.limit) || 20, 100) }
      );
      if (!res.ok) return apiFailure(res, "list_versions", "Verify branchId.");
      const versions = Array.isArray(res.data?.versions) ? res.data.versions : [];
      return toolJsonResult({ branchId: args.branchId, versions, count: versions.length });
    }

    case "diff_versions": {
      if (!args.fromVersionId || !args.toVersionId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "fromVersionId and toVersionId are required for diff_versions.",
          'Call action="list_versions" to obtain version IDs.'
        );
      }
      const res = await backend.request("/api/v1/version/diff", {
        method: "POST",
        body: {
          fromVersionId: args.fromVersionId,
          toVersionId: args.toVersionId,
        },
      });
      if (!res.ok) return apiFailure(res, "diff_versions", "Verify both version IDs belong to the same branch.");
      return toolJsonResult(res.data);
    }

    case "rollback": {
      if (!args.branchId || !args.targetVersionId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "branchId and targetVersionId are required for rollback.",
          'Call action="list_versions" and action="diff_versions" before rolling back.'
        );
      }
      const res = await backend.request("/api/v1/version/rollback", {
        method: "POST",
        body: {
          branchId: args.branchId,
          targetVersionId: args.targetVersionId,
        },
      });
      if (!res.ok) return apiFailure(res, "rollback", "Verify targetVersionId and owner/admin permissions.");
      return toolJsonResult(res.data);
    }

    case "query_logs": {
      if (!args.datasourceId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId is required for query_logs.",
          'Call action="overview" first.'
        );
      }
      const res = await backend.graphql(
        `query QueryLogs($datasourceId: uuid!, $limit: Int!) {
          request_logs(where: { datasource_id: { _eq: $datasourceId } }, order_by: { created_at: desc }, limit: $limit) {
            id created_at duration query error status
          }
        }`,
        { datasourceId: args.datasourceId, limit: Math.min(Number(args.limit) || 25, 100) }
      );
      if (!res.ok) return apiFailure(res, "query_logs", "Verify datasourceId.");
      const logs = Array.isArray(res.data?.request_logs) ? res.data.request_logs : [];
      return toolJsonResult({ datasourceId: args.datasourceId, logs, count: logs.length });
    }

    case "refresh_compiler": {
      if (!args.branchId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "branchId is required for refresh_compiler.",
          'Call action="overview" first.'
        );
      }
      const res = await backend.request("/api/v1/internal/refresh-compiler", {
        method: "POST",
        body: { branchId: args.branchId },
      });
      if (!res.ok) return apiFailure(res, "refresh_compiler", "Verify branchId and owner/admin role.");
      return toolJsonResult(res.data);
    }

    default:
      return toolErrorResult(
        "VALIDATION_ERROR",
        400,
        `Unknown manage.semantic_layer action "${action}".`,
        `Valid actions: ${[...SEMANTIC_READ_ACTIONS, ...SEMANTIC_WRITE_ACTIONS].join(", ")}.`
      );
  }
}

async function handleAnalyticsModelsTool(args, { backend }) {
  const action = args.action;

  switch (action) {
    case "list_datasources": {
      const res = await backend.request("/api/v1/discover");
      if (!res.ok) return apiFailure(res, action, "Verify token permissions.");
      return toolJsonResult(res.data);
    }

    case "list_cubes": {
      if (args.datasourceId) {
        const res = await backend.request("/api/v1/meta", {
          headers: datasourceHeaders(args.datasourceId, args.branchId),
        });
        if (!res.ok) return apiFailure(res, action, "Verify datasourceId.");
        return toolJsonResult(res.data);
      }
      const res = await backend.request("/api/v1/meta-all");
      if (!res.ok) return apiFailure(res, action, "Verify token permissions.");
      return toolJsonResult(res.data);
    }

    case "describe_cube": {
      if (!args.datasourceId || !args.cubeName) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId and cubeName are required for describe_cube.",
          'Call action="list_cubes" first.'
        );
      }
      const res = await backend.request(
        `/api/v1/meta/cube/${encodeURIComponent(args.cubeName)}`,
        { headers: datasourceHeaders(args.datasourceId, args.branchId) }
      );
      if (!res.ok) return apiFailure(res, action, "Verify cubeName exists on this datasource.");
      return toolJsonResult(withHiddenCharScan(res.data));
    }

    case "discover_dynamic": {
      if (!args.datasourceId) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId is required for discover_dynamic.",
          'Call action="list_datasources" first.'
        );
      }
      const res = await backend.request("/api/v1/meta/dynamic", {
        method: "POST",
        headers: datasourceHeaders(args.datasourceId, args.branchId),
        body: args.query || {},
      });
      if (!res.ok) return apiFailure(res, action, "Verify datasourceId and dynamic query filters.");
      return toolJsonResult(res.data);
    }

    case "dimension_values": {
      if (!args.datasourceId || !args.dimension) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId and dimension are required for dimension_values.",
          'Use "Cube.dimension" format from describe_cube.'
        );
      }
      const res = await backend.request("/api/v1/column-values", {
        method: "POST",
        headers: datasourceHeaders(args.datasourceId, args.branchId),
        body: {
          member: args.dimension,
          ...(args.search ? { search: args.search } : {}),
          limit: Math.min(Number(args.limit) || 25, 25),
        },
      });
      if (!res.ok) return apiFailure(res, action, "Verify dimension member name.");
      return toolJsonResult(res.data);
    }

    case "preview_query": {
      if (!args.datasourceId || !args.query) {
        return toolErrorResult(
          "VALIDATION_ERROR",
          400,
          "datasourceId and query are required for preview_query.",
          "Provide a Cube query object and datasourceId."
        );
      }
      const limit = Math.min(Number(args.limit ?? args.query.limit) || 10, 25);
      const res = await backend.request("/api/v1/load", {
        method: "POST",
        headers: datasourceHeaders(args.datasourceId, args.branchId),
        body: { query: { ...args.query, limit } },
      });
      if (!res.ok) return apiFailure(res, action, "Verify cube members and filters.");
      return toolJsonResult({ limit, result: res.data });
    }

    default:
      return toolErrorResult(
        "VALIDATION_ERROR",
        400,
        `Unknown manage.analytics_models action "${action}".`,
        `Valid actions: ${ANALYTICS_READ_ACTIONS.join(", ")}.`
      );
  }
}

async function handleDashboardSmokeTest(args, { backend }) {
  if (!args.datasourceId || !Array.isArray(args.queries) || args.queries.length === 0) {
    return toolErrorResult(
      "VALIDATION_ERROR",
      400,
      "datasourceId and a non-empty queries array are required for smoke_test.",
      "Provide up to 15 panel queries to execute against this site's Semantic Layer."
    );
  }
  const panels = args.queries.slice(0, 15);
  const hdrs = datasourceHeaders(args.datasourceId, args.branchId);
  const results = await Promise.all(
    panels.map(async (panel, idx) => {
      const panelId = panel?.panelId || `panel_${idx + 1}`;
      const query = {
        ...(panel?.query || {}),
        limit: Math.min(Number(panel?.query?.limit) || 25, 25),
      };
      const started = Date.now();
      const res = await backend.request("/api/v1/load", {
        method: "POST",
        headers: hdrs,
        body: { query },
      });
      const rows = Array.isArray(res.data?.data)
        ? res.data.data
        : Array.isArray(res.data?.results?.[0]?.data)
          ? res.data.results[0].data
          : [];
      return {
        panelId,
        ok: res.ok && !res.data?.error,
        status: res.status,
        durationMs: Date.now() - started,
        rowCount: rows.length,
        ...(args.includeSampleRows ? { sampleRows: rows.slice(0, 3) } : {}),
        ...(!res.ok || res.data?.error
          ? { error: res.data?.error || res.data?.message || `HTTP ${res.status}` }
          : {}),
      };
    })
  );

  const failedCount = results.filter((r) => !r.ok).length;
  return toolJsonResult({
    datasourceId: args.datasourceId,
    branchId: args.branchId || null,
    passed: failedCount === 0,
    totalPanels: results.length,
    failedCount,
    panels: results,
  });
}

// ---------------------------------------------------------------------------
// Wire Listing Projection (readOnly + groups filtering)
// ---------------------------------------------------------------------------

export function listToolsForAuth(auth) {
  const out = [];
  for (const tool of SITE_MCP_TOOLS) {
    if (auth.allowedGroups && !auth.allowedGroups.has(tool.group)) continue;
    const schema = structuredClone(tool.inputSchema);
    let description = tool.description;
    let readOnly = tool.readOnly;
    let destructive = tool.destructive;
    let idempotent = tool.idempotent;

    if (auth.readOnly && !tool.readOnly) {
      if (!tool.readActions || tool.readActions.length === 0) continue;
      if (schema.properties?.action) {
        schema.properties.action.enum = [...tool.readActions];
        schema.properties.action.description = `Read-only session: permitted actions are ${tool.readActions.join(", ")}.`;
      }
      description = `${description} [Read-only session: only ${tool.readActions.join(", ")} actions are enabled.]`;
      readOnly = true;
      destructive = false;
      idempotent = true;
    }

    out.push({
      name: tool.name,
      title: tool.title,
      description,
      inputSchema: schema,
      annotations: {
        title: tool.title,
        readOnlyHint: readOnly,
        destructiveHint: destructive,
        idempotentHint: idempotent,
        openWorldHint: false,
      },
      _meta: {
        "cxs.group": tool.group,
        "cxs.readActions": tool.readActions,
        "cxs.origin": "platform",
      },
    });
  }
  return out;
}
