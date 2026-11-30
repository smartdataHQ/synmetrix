import { timingSafeEqual } from "node:crypto";
import express from "express";

// Model Management API (feature 011-model-mgmt-api) adds six routes registered
// below — each handler owns its own auth where indicated:
//   POST   /api/v1/validate-in-branch         (direct-verify, US1)
//   POST   /api/v1/internal/refresh-compiler  (direct-verify, US2)
//   DELETE /api/v1/dataschema/:dataschemaId   (direct-verify, US3)
//   PUT    /api/v1/dataschema/:dataschemaId   (direct-verify, save one file)
//   GET    /api/v1/meta/cube/:cubeName        (checkAuthMiddleware, US4)
//   POST   /api/v1/version/diff               (direct-verify, US5)
//   POST   /api/v1/version/rollback           (direct-verify, US5)

import checkAuthMiddleware from "../utils/checkAuth.js";
import { publishCacheInvalidation } from "../utils/cacheInvalidationPubSub.js";
import {
  invalidateUserCache,
  invalidateWorkosSubCache,
} from "../utils/dataSourceHelpers.js";
import { mintedTokenCache } from "../utils/mintedTokenCache.js";
import { invalidateRulesCache } from "../utils/queryRewrite.js";
import { serializeRowsToArrow } from "../utils/arrowSerializer.js";
import { validateFormat } from "../utils/formatValidator.js";
import { writeRowsAsCSV } from "../utils/csvSerializer.js";
import { buildJSONStat } from "../utils/jsonstatBuilder.js";
import {
  applyLoadExportQueryLimit,
  deriveExportColumnsFromLoad,
  getLoadRequestFormat,
  getLoadRequestQuery,
} from "../utils/loadExportUtils.js";
import generateDataSchema from "./generateDataSchema.js";
import getSchema from "./getSchema.js";
import maybeHandleLoadExport from "./loadExport.js";
import preAggregationPreview from "./preAggregationPreview.js";
import preAggregations from "./preAggregations.js";
import profileTable from "./profileTable.js";
import runSql from "./runSql.js";
import smartGenerate from "./smartGenerate.js";
import columnValues from "./columnValues.js";
import discoverNested from "./discoverNested.js";
import discoverRowTypes from "./discoverRowTypes.js";
import publishedTemplate from "./publishedTemplate.js";
import discover from "./discover.js";
import metaAll from "./metaAll.js";
import testConnection from "./testConnection.js";
import deleteDataschema from "./deleteDataschema.js";
import updateDataschema from "./updateDataschema.js";
import metaSingleCube from "./metaSingleCube.js";
import refreshCompiler from "./refreshCompiler.js";
import reconcileTeam from "./reconcileTeam.js";
import dynamicMeta from "./dynamicMeta.js";
import validate from "./validate.js";
import validateInBranch from "./validateInBranch.js";
import versionDiff from "./versionDiff.js";
import versionRollback from "./versionRollback.js";
import version from "./version.js";

const router = express.Router();

// Service-to-service shared secret for /internal/invalidate-cache. Refuses
// everything when HASURA_GRAPHQL_ADMIN_SECRET is unset.
const hasAdminSecret = (req) => {
  const expected = process.env.HASURA_GRAPHQL_ADMIN_SECRET;
  const given = req.headers["x-hasura-admin-secret"];
  if (!expected || typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

const parseBooleanFlag = (value) => {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "on") return true;
  if (normalized === "false" || normalized === "0" || normalized === "off") return false;
  return undefined;
};

export default ({ basePath, cubejs }) => {
  router.use(basePath, (req, res, next) => {
    if (
      !["/v1/load", "/v1/meta", "/v1/scope"].includes(
        req.path.replace(/\/$/, ""),
      )
    ) {
      return next();
    }
    // read here: the path is relative to the mount point only inside this middleware
    const isLoad = req.path.replace(/\/$/, "") === "/v1/load";
    if (isLoad) {
      // Per-request aggregate routing toggle (query param, body field, or header).
      // Stripped from query/body before Cube's Joi schema validator sees the payload.
      let pref;
      if (req.query && "useAggregates" in req.query) {
        pref = parseBooleanFlag(Array.isArray(req.query.useAggregates) ? req.query.useAggregates[0] : req.query.useAggregates);
        delete req.query.useAggregates;
      }
      if (req.body && typeof req.body === "object" && !Array.isArray(req.body) && "useAggregates" in req.body) {
        if (pref === undefined) pref = parseBooleanFlag(req.body.useAggregates);
        delete req.body.useAggregates;
      }
      if (pref === undefined && req.headers?.["x-synmetrix-use-aggregates"] !== undefined) {
        pref = parseBooleanFlag(String(req.headers["x-synmetrix-use-aggregates"]));
      }
      if (typeof pref === "boolean") {
        req.useAggregates = pref;
      }
    }
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
      const revision = req.securityContext?.authorityRevision;
      const status = args[0] || this.statusCode;
      if (revision && status >= 200 && status < 300) {
        this.setHeader("x-synmetrix-authority-revision", revision);
        // Exports fail closed: an overflow or a failure after the headers
        // errors the response instead of ending it, so rows under the limit a
        // request names are the whole result. A request that names none gets
        // CUBEJS_DB_QUERY_LIMIT, which it cannot see: name the limit to rely on it.
        this.setHeader("x-synmetrix-capabilities", "fail-closed-exports");
        this.setHeader("Cache-Control", "no-store");
      }
      // An answer served from an aggregate table (015) says through what time
      // that aggregate holds data; an answer from the source carries nothing.
      // The routing hook leaves that time on the request context. Contract:
      // specs/015-aggregate-routing/contracts/answer-mark.md
      const covered = isLoad ? req.context?.aggregateRouting?.coveredUntil : undefined;
      if (typeof covered === "number" && status >= 200 && status < 300) {
        this.setHeader(
          "x-synmetrix-aggregate-covered-until",
          new Date(covered).toISOString(),
        );
      }
      const decision = isLoad ? req.context?.aggregateDecision : undefined;
      if (decision && status >= 200 && status < 300) {
        this.setHeader("x-synmetrix-aggregate-used", decision.aggregate || "none");
        if (!decision.aggregate && decision.reason) {
          this.setHeader("x-synmetrix-aggregate-reason", decision.reason);
        }
      }
      return writeHead.apply(this, args);
    };
    next();
  });
  router.get(`${basePath}/v1/scope`, checkAuthMiddleware, (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ authorityRevision: req.securityContext.authorityRevision });
  });
  router.get(`${basePath}/v1/load`, (req, res, next) =>
    maybeHandleLoadExport(req, res, next, cubejs)
  );
  router.post(`${basePath}/v1/load`, (req, res, next) =>
    maybeHandleLoadExport(req, res, next, cubejs)
  );

  // Format-aware middleware for the load endpoint.
  // When format=csv, format=jsonstat, or format=arrow, Cube.js processes the query as normal
  // but the response is intercepted and re-serialized in the requested format.
  // When format is absent or "json", the request passes through unchanged.
  router.use(`${basePath}/v1/load`, (req, res, next) => {
    if (req.method !== "POST" && req.method !== "GET") return next();

    let format;
    try {
      format = validateFormat(getLoadRequestFormat(req));
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    if (format === "json") return next();

    const abortController = new AbortController();
    let responseFinished = false;
    res.on("finish", () => {
      responseFinished = true;
    });
    res.on("close", () => {
      if (!responseFinished && !abortController.signal.aborted) {
        abortController.abort();
      }
    });

    // For CSV/JSON-Stat/Arrow, override the query limit to CUBEJS_DB_QUERY_LIMIT so
    // exports are not capped by CUBEJS_DB_QUERY_DEFAULT_LIMIT (10k).
    // The user can still set an explicit limit in the query body to cap results.
    applyLoadExportQueryLimit(req);

    // Wrap response methods to intercept Cube.js output
    const originalSend = res.send.bind(res);

    // Use originalSend for ALL transformed responses to avoid re-triggering
    // the override (Express's res.json() internally calls res.send()).
    const sendJson = (obj) => {
      res.set("Content-Type", "application/json");
      originalSend(JSON.stringify(obj));
    };

    const transform = async (cubeResponse) => {
      try {
        // Pass through Cube.js polling responses ("Continue wait") and errors
        // unchanged — the client handles retry logic
        if (cubeResponse?.error) {
          sendJson(cubeResponse);
          return;
        }

        const data = cubeResponse?.data
          || cubeResponse?.results?.[0]?.data
          || [];
        const annotation = cubeResponse?.annotation
          || cubeResponse?.results?.[0]?.annotation
          || {};

        if (format === "csv") {
          res.set("Content-Type", "text/csv");
          res.set("Content-Disposition", 'attachment; filename="query-result.csv"');
          if (data.length === 0) {
            res.set("Content-Length", "0");
            originalSend("");
            return;
          }
          await writeRowsAsCSV(res, data, { signal: abortController.signal });
          res.end();
          return;
        }

        if (format === "jsonstat") {
          const columns = deriveExportColumnsFromLoad(
            getLoadRequestQuery(req),
            annotation,
            data
          );
          const measures = Object.keys(annotation.measures || {});
          const timeDimensions = Object.keys(annotation.timeDimensions || {});
          const dataset = buildJSONStat(data, columns, { measures, timeDimensions });

          if (dataset.error) {
            res.status(dataset.status || 400);
            sendJson({ error: dataset.error });
            return;
          }

          res.set("Content-Disposition", 'attachment; filename="query-result.json"');
          sendJson(dataset);
          return;
        }

        if (format === "arrow") {
          const columns = deriveExportColumnsFromLoad(
            getLoadRequestQuery(req),
            annotation,
            data
          );
          const body = serializeRowsToArrow(data, { columns });
          res.set("Content-Type", "application/vnd.apache.arrow.stream");
          res.set("Content-Disposition", 'attachment; filename="query-result.arrow"');
          originalSend(body);
          return;
        }
      } catch (err) {
        console.error("Format transform error:", err);
        if (res.headersSent) {
          if (!res.writableEnded) res.destroy();
          return;
        }
        res.status(err.status || 500);
        sendJson({ error: "Failed to transform response to " + format });
      }
    };

    res.json = (data) => {
      void transform(data);
      return res;
    };
    res.send = (buf) => {
      try {
        const str = Buffer.isBuffer(buf) ? buf.toString() : buf;
        const data = JSON.parse(str);
        void transform(data);
        return res;
      } catch {
        return originalSend(buf);
      }
    };

    next();
  });

  // Internal cache invalidation endpoint (called by the Actions service with
  // the Hasura admin secret — the route is reachable through the ingress).
  router.post(`${basePath}/v1/internal/invalidate-cache`, (req, res) => {
    if (!hasAdminSecret(req)) {
      return res.status(401).json({ code: "unauthorized", message: "Unauthorized" });
    }
    const { type, userId } = req.body || {};

    if (type === "user") {
      invalidateUserCache(userId || null, { broadcast: false });
      if (userId) {
        mintedTokenCache.invalidate(userId, { broadcast: false });
      } else {
        mintedTokenCache.invalidateAll({ broadcast: false });
      }
      void publishCacheInvalidation({ type: "user", userId: userId || null });
    } else if (type === "workos") {
      invalidateWorkosSubCache(req.body.sub || null, { broadcast: false });
      void publishCacheInvalidation({ type: "workos", sub: req.body.sub || null });
    } else if (type === "rules") {
      invalidateRulesCache();
      void publishCacheInvalidation({ type: "rules" });
    } else if (type === "all") {
      invalidateUserCache(null, { broadcast: false });
      invalidateWorkosSubCache(null, { broadcast: false });
      invalidateRulesCache();
      mintedTokenCache.invalidateAll({ broadcast: false });
      void publishCacheInvalidation({ type: "all" });
    }

    res.json({ ok: true });
  });
  router.post(`${basePath}/v1/run-sql`, checkAuthMiddleware, (req, res) =>
    runSql(req, res, cubejs)
  );
  router.get(`${basePath}/v1/test`, checkAuthMiddleware, (req, res) =>
    testConnection(req, res, cubejs)
  );

  router.get(
    `${basePath}/v1/get-schema`,
    checkAuthMiddleware,
    async (req, res) => getSchema(req, res, cubejs)
  );

  router.post(
    `${basePath}/v1/generate-models`,
    checkAuthMiddleware,
    async (req, res) => generateDataSchema(req, res, cubejs)
  );

  router.post(
    `${basePath}/v1/pre-aggregation-preview`,
    checkAuthMiddleware,
    async (req, res) => preAggregationPreview(req, res, cubejs)
  );

  router.get(
    `${basePath}/v1/pre-aggregations`,
    checkAuthMiddleware,
    async (req, res) => preAggregations(req, res, cubejs)
  );

  router.post(
    `${basePath}/v1/profile-table`,
    checkAuthMiddleware,
    async (req, res) => profileTable(req, res, cubejs)
  );

  router.post(
    `${basePath}/v1/smart-generate`,
    checkAuthMiddleware,
    async (req, res) => smartGenerate(req, res, cubejs)
  );

  router.post(
    `${basePath}/v1/column-values`,
    checkAuthMiddleware,
    async (req, res) => columnValues(req, res, cubejs)
  );

  router.post(
    `${basePath}/v1/discover-nested`,
    checkAuthMiddleware,
    async (req, res) => discoverNested(req, res, cubejs)
  );

  router.post(
    `${basePath}/v1/discover-row-types`,
    checkAuthMiddleware,
    async (req, res) => discoverRowTypes(req, res, cubejs)
  );

  router.get(`${basePath}/v1/published-template`, async (req, res) =>
    publishedTemplate(req, res)
  );

  router.post(
    `${basePath}/v1/validate`,
    checkAuthMiddleware,
    async (req, res) => validate(req, res)
  );

  // Discovery endpoint — WorkOS auth only, no datasource selection required
  router.get(`${basePath}/v1/discover`, async (req, res) => discover(req, res));

  // Aggregated meta across all visible datasources — WorkOS/FraiOS auth only
  router.get(`${basePath}/v1/meta-all`, async (req, res) =>
    metaAll(req, res, cubejs)
  );

  // Model Management API: contextual validation (US1).
  // Direct-verify auth — NOT behind checkAuthMiddleware (no x-hasura-datasource-id header).
  router.post(`${basePath}/v1/validate-in-branch`, async (req, res) =>
    validateInBranch(req, res)
  );

  // Model Management API: compiler-cache refresh (US2). Owner/admin only.
  router.post(`${basePath}/v1/internal/refresh-compiler`, async (req, res) =>
    refreshCompiler(req, res, cubejs)
  );

  // Default Models (013): per-team reconcile worker. System-user only.
  router.post(`${basePath}/v1/internal/reconcile-team`, async (req, res) =>
    reconcileTeam(req, res, cubejs)
  );

  // Dynamic Map/JSON access (014): filter-scoped property discovery.
  router.post(
    `${basePath}/v1/meta/dynamic`,
    checkAuthMiddleware,
    async (req, res) => dynamicMeta(req, res, cubejs)
  );

  // Model Management API: delete a single dataschema (US3). Owner/admin only.
  router.delete(
    `${basePath}/v1/dataschema/:dataschemaId`,
    async (req, res) => deleteDataschema(req, res)
  );

  // Save one dataschema's code as a new version. Owner/admin only.
  router.put(
    `${basePath}/v1/dataschema/:dataschemaId`,
    async (req, res) => updateDataschema(req, res)
  );

  // Model Management API: single-cube metadata (US4).
  // Datasource-scoped: runs behind checkAuthMiddleware (x-hasura-datasource-id
  // is mandatory by contract). The /cube/ path segment prevents collision
  // with Cube.js's built-in aggregate /api/v1/meta endpoint.
  router.get(
    `${basePath}/v1/meta/cube/:cubeName`,
    checkAuthMiddleware,
    async (req, res) => metaSingleCube(req, res, cubejs)
  );

  // Model Management API: diff + rollback (US5).
  router.post(`${basePath}/v1/version/diff`, async (req, res) =>
    versionDiff(req, res)
  );
  router.post(`${basePath}/v1/version/rollback`, async (req, res) =>
    versionRollback(req, res, cubejs)
  );

  // Version endpoint is public — returns only the schema-compiler version string
  router.get(`${basePath}/v1/version`, (req, res) => version(req, res));

  return router;
};
