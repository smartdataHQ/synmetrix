import express from "express";
import {
  authenticateSiteMcpRequest,
  buildProtectedResourceMetadata,
  isOriginAllowed,
  SITE_MCP_PATH,
  SITE_MCP_PRM_PATH,
} from "./auth.js";
import { withHiddenCharScan } from "./hiddenChars.js";
import {
  createLocalBackendClient,
  listToolsForAuth,
  SEMANTIC_LAYER_GUIDE_MARKDOWN,
  SITE_GUIDE_MARKDOWN,
  SITE_MCP_TOOLS,
  toolErrorResult,
  validateManageWhy,
} from "./tools.js";

const MCP_PROTOCOL_VERSION = "2026-07-28";
const ALLOWED_METHODS = "POST, DELETE, OPTIONS";

function applyCorsAndNoStore(req, res, opts) {
  res.set("Cache-Control", "no-store");
  res.set("Access-Control-Allow-Methods", ALLOWED_METHODS);
  res.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id"
  );
  res.set(
    "Access-Control-Expose-Headers",
    "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version"
  );
  const origin = req.headers?.origin;
  if (origin && isOriginAllowed(origin, opts)) {
    res.set("Access-Control-Allow-Origin", origin);
    res.vary("Origin");
  }
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function buildInstructions(auth) {
  return [
    `You are connected to the on-prem fraiOS Semantic Layer MCP server for organization \`${auth.accountId}\`${auth.siteId ? ` (site \`${auth.siteId}\`)` : ""}.`,
    auth.readOnly
      ? "**READ-ONLY SESSION**: Only read-only discovery, validation, and query actions are permitted; write actions are disabled."
      : "**READ/WRITE SESSION**: Always inspect (`overview` -> `list_tables`/`probe_table` -> `read_file`) and run `validate` before `save_file` or `delete_file`.",
    "- Every tool call requires a concise plain-language `why` sentence (1-500 chars).",
    "- Read `site://guide` and `manage://semantic-layer/guide` for Cube 1.8.16 authoring conventions, or browse `fraios://cubes/{cubeName}`.",
  ].join("\n");
}

function listResourcesForAuth(auth) {
  const resources = [
    {
      uri: "site://guide",
      name: "site-guide",
      title: "fraiOS On-Prem Semantic Layer MCP Guide",
      description:
        "Overview of this site-hosted Semantic Layer MCP endpoint, auth model, and hosted tools.",
      mimeType: "text/markdown",
    },
  ];
  if (!auth.allowedGroups || auth.allowedGroups.has("dashboards")) {
    resources.push({
      uri: "manage://semantic-layer/guide",
      name: "manage-semantic-layer-guide",
      title: "fraiOS Semantic Layer Authoring Playbook",
      description:
        "Cube 1.8.16 YAML authoring workflow, table probing, validation gates, single-file save/delete, and rollback.",
      mimeType: "text/markdown",
    });
  }
  return resources;
}

function listResourceTemplatesForAuth(auth) {
  if (auth.allowedGroups && !auth.allowedGroups.has("dashboards")) return [];
  return [
    {
      uriTemplate: "fraios://cubes/{cubeName}",
      name: "cube-schema",
      title: "Live Cube Schema Metadata",
      description:
        "Live metadata (measures, dimensions, segments, joins) for a single cube on this site's primary datasource.",
      mimeType: "application/json",
    },
  ];
}

function listPromptsForAuth(auth) {
  if (auth.allowedGroups && !auth.allowedGroups.has("dashboards")) return [];
  return [
    {
      name: "author-semantic-model",
      title: "Author or fix a Cube Semantic Layer YAML model",
      description:
        "Guided discover -> probe -> validate -> save -> verify workflow on this on-prem Semantic Layer.",
      arguments: [
        {
          name: "goal",
          description: "Business domain, KPI, or model change to author or fix.",
          required: false,
        },
        {
          name: "datasourceId",
          description: "Optional datasource UUID.",
          required: false,
        },
        {
          name: "cubeName",
          description: "Optional cube name.",
          required: false,
        },
      ],
    },
  ];
}

async function handleResourceRead(uri, { auth, backend }) {
  if (uri === "site://guide") {
    return {
      contents: [
        { uri, mimeType: "text/markdown", text: SITE_GUIDE_MARKDOWN },
      ],
    };
  }
  if (uri === "manage://semantic-layer/guide") {
    return {
      contents: [
        {
          uri,
          mimeType: "text/markdown",
          text: SEMANTIC_LAYER_GUIDE_MARKDOWN,
        },
      ],
    };
  }
  const cubeMatch = /^fraios:\/\/cubes\/([^/?#]+)$/i.exec(String(uri || ""));
  if (cubeMatch) {
    const cubeName = decodeURIComponent(cubeMatch[1]);
    const disc = await backend.request("/api/v1/discover");
    const primaryDs = disc.ok ? disc.data?.datasources?.[0] : null;
    if (!primaryDs?.id) {
      return { error: { code: -32004, message: "No accessible datasource found for cube lookup" } };
    }
    const metaRes = await backend.request(
      `/api/v1/meta/cube/${encodeURIComponent(cubeName)}`,
      {
        headers: {
          "x-hasura-datasource-id": primaryDs.id,
          ...(primaryDs.branch_id
            ? { "x-hasura-branch-id": primaryDs.branch_id }
            : {}),
        },
      }
    );
    if (!metaRes.ok) {
      return {
        error: {
          code: -32004,
          message: `Cube "${cubeName}" not found (HTTP ${metaRes.status})`,
        },
      };
    }
    const scanned = withHiddenCharScan({
      datasourceId: primaryDs.id,
      branchId: primaryDs.branch_id || null,
      cube: metaRes.data,
    });
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(scanned, null, 2),
        },
      ],
    };
  }
  return { error: { code: -32004, message: `Unknown resource URI: ${uri}` } };
}

async function handleJsonRpcMessage(rpc, auth, opts) {
  const { id, method, params = {} } = rpc || {};

  if (method === "notifications/initialized") {
    return { status: 202, body: null };
  }
  if (method === "ping") {
    return { status: 200, body: jsonRpcResult(id, {}) };
  }
  if (method === "initialize" || method === "server/discover") {
    const requestedVersion =
      typeof params.protocolVersion === "string" && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : MCP_PROTOCOL_VERSION;
    return {
      status: 200,
      body: jsonRpcResult(id, {
        protocolVersion: requestedVersion,
        serverInfo: {
          name: "fraios-site-semantic",
          title: "fraiOS Semantic Layer (Site)",
          version: "1.0.0",
        },
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          prompts: { listChanged: false },
        },
        instructions: buildInstructions(auth),
      }),
    };
  }
  if (method === "tools/list") {
    return {
      status: 200,
      body: jsonRpcResult(id, { tools: listToolsForAuth(auth) }),
    };
  }
  if (method === "resources/list") {
    return {
      status: 200,
      body: jsonRpcResult(id, { resources: listResourcesForAuth(auth) }),
    };
  }
  if (method === "resources/templates/list") {
    return {
      status: 200,
      body: jsonRpcResult(id, {
        resourceTemplates: listResourceTemplatesForAuth(auth),
      }),
    };
  }
  if (method === "resources/read") {
    const uri = params?.uri;
    const backend = createLocalBackendClient({
      auth,
      why: `Read resource ${uri}`,
      baseUrl: opts.localBaseUrl,
      fetchImpl: opts.fetchImpl,
    });
    const out = await handleResourceRead(uri, { auth, backend });
    if (out.error) {
      return {
        status: 200,
        body: jsonRpcError(id, out.error.code, out.error.message),
      };
    }
    return { status: 200, body: jsonRpcResult(id, out) };
  }
  if (method === "prompts/list") {
    return {
      status: 200,
      body: jsonRpcResult(id, { prompts: listPromptsForAuth(auth) }),
    };
  }
  if (method === "prompts/get") {
    const promptName = params?.name;
    if (promptName !== "author-semantic-model") {
      return {
        status: 200,
        body: jsonRpcError(id, -32602, `Unknown prompt: ${promptName}`),
      };
    }
    const pArgs = params?.arguments || {};
    const text = [
      `Goal: ${pArgs.goal || "Author or update a Cube YAML model cleanly on this site."}`,
      pArgs.datasourceId ? `Datasource: ${pArgs.datasourceId}` : null,
      pArgs.cubeName ? `Cube: ${pArgs.cubeName}` : null,
      auth.readOnly
        ? "Note: Read-only session active — perform discovery, probing, and validation only."
        : "Workflow: read `manage://semantic-layer/guide` -> `overview` -> `list_tables`/`probe_table` -> `validate` -> `save_file` -> `query(includeSql=true)`.",
    ]
      .filter(Boolean)
      .join("\n");
    return {
      status: 200,
      body: jsonRpcResult(id, {
        description: "Guided Cube 1.8.16 Semantic Layer authoring workflow",
        messages: [{ role: "user", content: { type: "text", text } }],
      }),
    };
  }
  if (method === "tools/call") {
    const toolName = params?.name;
    const toolArgs =
      params?.arguments && typeof params.arguments === "object"
        ? params.arguments
        : {};
    const tool = SITE_MCP_TOOLS.find((t) => t.name === toolName);
    if (!tool) {
      return {
        status: 200,
        body: jsonRpcResult(
          id,
          toolErrorResult(
            "NOT_FOUND",
            404,
            `Unknown tool "${toolName}" on Semantic Layer site MCP.`,
            `Available tools: ${SITE_MCP_TOOLS.map((t) => t.name).join(", ")}.`
          )
        ),
      };
    }
    if (auth.allowedGroups && !auth.allowedGroups.has(tool.group)) {
      return {
        status: 200,
        body: jsonRpcResult(
          id,
          toolErrorResult(
            "FORBIDDEN",
            403,
            `Tool "${tool.name}" is outside the active ?groups= filter.`,
            `Reconnect with ?groups=identity,dashboards (or remove ?groups=).`
          )
        ),
      };
    }

    const whyCheck = validateManageWhy(toolArgs.why);
    if (!whyCheck.ok) {
      return {
        status: 200,
        body: jsonRpcResult(
          id,
          toolErrorResult(
            "VALIDATION_ERROR",
            400,
            whyCheck.error,
            'Include a concise plain-language "why" string (1-500 chars) on every tool call.'
          )
        ),
      };
    }

    const actionValue =
      typeof toolArgs.action === "string"
        ? toolArgs.action
        : tool.name === "site.whoami"
          ? "get"
          : tool.name === "manage.dashboards"
            ? "smoke_test"
            : undefined;
    const isRead = Array.isArray(tool.readActions)
      ? actionValue !== undefined && tool.readActions.includes(actionValue)
      : tool.readOnly === true;

    if (auth.readOnly && !isRead) {
      return {
        status: 200,
        body: jsonRpcResult(
          id,
          toolErrorResult(
            "FORBIDDEN",
            403,
            `Action "${actionValue || tool.name}" is disabled in read-only mode.`,
            `Permitted read-only actions: ${(tool.readActions || []).join(", ")}. Re-authenticate without mcp:manage:read / ?mode=read to mutate.`
          )
        ),
      };
    }

    const backend = createLocalBackendClient({
      auth,
      why: whyCheck.value,
      baseUrl: opts.localBaseUrl,
      fetchImpl: opts.fetchImpl,
    });

    try {
      const result = await tool.handler(
        { ...toolArgs, action: actionValue, why: whyCheck.value },
        { auth, backend, why: whyCheck.value }
      );
      return { status: 200, body: jsonRpcResult(id, result) };
    } catch (err) {
      return {
        status: 200,
        body: jsonRpcResult(
          id,
          toolErrorResult(
            "INTERNAL_ERROR",
            500,
            err?.message || "Unexpected Semantic Layer site MCP error",
            "Retry the operation or check Semantic Layer server logs."
          )
        ),
      };
    }
  }

  return {
    status: 200,
    body: jsonRpcError(id, -32601, `Method not found: ${method}`),
  };
}

/**
 * Create the Express router mounting RFC 9728 Protected Resource Metadata and
 * stateless Streamable HTTP `/mcp/v1/manage` for on-prem Semantic Layer sites.
 */
export function createSiteMcpRouter(opts = {}) {
  const router = express.Router();

  router.options(SITE_MCP_PRM_PATH, (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Accept, Content-Type");
    res.status(204).end();
  });

  router.get(SITE_MCP_PRM_PATH, (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Cache-Control", "no-store");
    const metadata = buildProtectedResourceMetadata(req, opts);
    if (!metadata) {
      return res.status(500).json({
        error:
          "Site MCP resource URL is not configured (set SITE_MCP_PUBLIC_URL, SYNMETRIX_PUBLIC_URL, or SITE_MCP_RESOURCE_URL in production)",
      });
    }
    return res.status(200).json(metadata);
  });

  router.options(SITE_MCP_PATH, (req, res) => {
    const origin = req.headers?.origin;
    if (origin && !isOriginAllowed(origin, opts)) {
      return res
        .status(403)
        .json(jsonRpcError(null, -32000, "Forbidden: Origin not allowed"));
    }
    applyCorsAndNoStore(req, res, opts);
    res.set("Allow", ALLOWED_METHODS);
    return res.status(204).end();
  });

  router.get(SITE_MCP_PATH, (req, res) => {
    const origin = req.headers?.origin;
    if (origin && !isOriginAllowed(origin, opts)) {
      return res
        .status(403)
        .json(jsonRpcError(null, -32000, "Forbidden: Origin not allowed"));
    }
    applyCorsAndNoStore(req, res, opts);
    res.set("Allow", ALLOWED_METHODS);
    return res
      .status(405)
      .json(
        jsonRpcError(
          null,
          -32600,
          "Method Not Allowed: fraiOS Semantic Layer MCP uses stateless Streamable HTTP POST"
        )
      );
  });

  router.delete(SITE_MCP_PATH, (req, res) => {
    const origin = req.headers?.origin;
    if (origin && !isOriginAllowed(origin, opts)) {
      return res
        .status(403)
        .json(jsonRpcError(null, -32000, "Forbidden: Origin not allowed"));
    }
    applyCorsAndNoStore(req, res, opts);
    return res.status(204).end();
  });

  router.post(SITE_MCP_PATH, async (req, res) => {
    const origin = req.headers?.origin;
    if (origin && !isOriginAllowed(origin, opts)) {
      return res
        .status(403)
        .json(jsonRpcError(null, -32000, "Forbidden: Origin not allowed"));
    }
    applyCorsAndNoStore(req, res, opts);

    const authResult = await authenticateSiteMcpRequest(req, opts);
    if (!authResult.ok) {
      if (authResult.wwwAuthenticate) {
        res.set("WWW-Authenticate", authResult.wwwAuthenticate);
      }
      return res
        .status(authResult.status)
        .json(jsonRpcError(null, authResult.code, authResult.message));
    }

    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return res
        .status(400)
        .json(jsonRpcError(null, -32600, "Invalid JSON-RPC 2.0 request payload"));
    }

    const handled = await handleJsonRpcMessage(body, authResult.auth, opts);
    if (handled.body === null) {
      return res.status(handled.status).end();
    }
    return res.status(handled.status).json(handled.body);
  });

  return router;
}
