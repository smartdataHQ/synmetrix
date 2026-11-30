import ServerCore from "@cubejs-backend/server-core";
import express from "express";
import fs from "fs";
import swaggerUi from "swagger-ui-express";
import YAML from "yaml";

import createHasuraProxy from "./src/routes/hasuraProxy.js";
import routes from "./src/routes/index.js";
import { createSiteMcpRouter } from "./src/siteMcp/server.js";
import { logging } from "./src/utils/logging.js";

import { checkAuth } from "./src/utils/checkAuth.js";
import checkSqlAuth from "./src/utils/checkSqlAuth.js";
import {
  closeCacheInvalidationPubSub,
  startCacheInvalidationSubscriber,
} from "./src/utils/cacheInvalidationPubSub.js";
import {
  invalidateUserCache,
  invalidateWorkosSubCache,
} from "./src/utils/dataSourceHelpers.js";
import { mintedTokenCache } from "./src/utils/mintedTokenCache.js";
import driverFactory, {
  driverConfigFactory,
} from "./src/utils/driverFactory.js";
import { installProcessGuards } from "./src/utils/processGuards.js";
import createQueryPreprocessor from "./src/utils/queryPreprocessor.js";
import queryRewrite, {
  invalidateRulesCache,
  memberPathHops,
} from "./src/utils/queryRewrite.js";
import {
  aggregateAppIdSuffix,
  installAggregateRouting,
} from "./src/utils/aggregates/routing.js";
import repositoryFactory from "./src/utils/repositoryFactory.js";
import scheduledRefreshContexts, {
  scheduledRefreshStalledFor,
} from "./src/utils/scheduledRefreshContexts.js";
import shareCompilerApiBuilds from "./src/utils/shareCompilerApiBuilds.js";

// Installed before anything else so failures during startup are covered too.
// A pre-aggregation whose build query fails rejects past Cube's orchestrator;
// without this the refresh worker exits and loses every in-flight build.
installProcessGuards({ logger: logging });

const {
  CUBEJS_SECRET,
  CUBEJS_SQL_PORT,
  CUBEJS_PG_SQL_PORT,
  CUBEJS_CUBESTORE_PORT,
  CUBEJS_CUBESTORE_HOST,
  CUBEJS_TELEMETRY = false,
  CUBEJS_SCHEDULED_REFRESH = true,
  CUBEJS_REFRESH_TIMER = 60,
  CUBEJS_SQL_API = true,
} = process.env;

const port = parseInt(process.env.PORT, 10) || 4000;
const app = express();

// Hasura auth proxy — mounted BEFORE body parsers for raw body passthrough (R8)
const hasuraProxy = createHasuraProxy();
app.use(hasuraProxy);

app.use(express.json({ limit: "50mb", extended: true }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

const contextToOrchestratorId = ({ securityContext }) =>
  `CUBEJS_APP_${securityContext?.userScope?.dataSource?.dataSourceVersion}_${securityContext?.userScope?.dataSource?.schemaVersion}}`;

// A request routed to an aggregate table (015) compiles its own model variant.
// Only the app id carries it: the orchestrator, schema version and
// pre-aggregation schema stay the tenant's, so driver and queue are shared.
const contextToAppId = (context) =>
  `CUBEJS_APP_${context.securityContext?.userScope?.dataSource?.dataSourceVersion}_${context.securityContext?.userScope?.dataSource?.schemaVersion}}${aggregateAppIdSuffix(context)}`;

const schemaVersion = ({ securityContext }) =>
  securityContext?.userScope?.dataSource?.schemaVersion;

const preAggregationsSchema = ({ securityContext }) =>
  `pre_aggregations_${securityContext?.userScope?.dataSource?.preAggregationSchema}`;

const externalDriverFactory = async () =>
  ServerCore.createDriver("cubestore", {
    host: CUBEJS_CUBESTORE_HOST,
    port: CUBEJS_CUBESTORE_PORT,
  });

const basePath = `/api`;

// Row rules follow a member path the way Cube resolves it (join aliases, and
// plain joins after an alias), on the model compiled for this request.
const queryRewriteOnModel = async (query, context) => {
  const compilerApi = await cubejs.getCompilerApi(context);
  const { cubeEvaluator } = await compilerApi.getCompilers({
    requestId: context.requestId,
  });
  return queryRewrite(query, {
    ...context,
    resolveMemberPath: (path) => {
      const resolved = cubeEvaluator.resolveMemberPath(path);
      return (
        resolved && {
          ...resolved,
          hops: memberPathHops(path, cubeEvaluator.evaluatedCubes),
        }
      );
    },
  });
};

const options = {
  queryRewrite: queryRewriteOnModel,
  contextToAppId,
  contextToOrchestratorId,
  devServer: false,
  checkAuth,
  apiSecret: CUBEJS_SECRET,
  basePath,
  schemaVersion,
  driverFactory: driverConfigFactory,
  repositoryFactory,
  preAggregationsSchema,
  telemetry: CUBEJS_TELEMETRY,
  scheduledRefreshTimer:
    String(CUBEJS_SCHEDULED_REFRESH) !== "false"
      ? parseInt(CUBEJS_REFRESH_TIMER, 10)
      : undefined,
  scheduledRefreshContexts,
  externalDbType: "cubestore",
  externalDriverFactory,
  cacheAndQueueDriver: process.env.CUBEJS_CACHE_AND_QUEUE_DRIVER || "cubestore",
  logger: logging,

  // sql server
  pgSqlPort: parseInt(CUBEJS_PG_SQL_PORT, 10),
  sqlPort: parseInt(CUBEJS_SQL_PORT, 10),
  canSwitchSqlUser: () => false,
  checkSqlAuth,
};

const cubejs = new ServerCore(options);
// Before anything reads `cubejs.getCompilerApi`: the API gateway binds it once.
shareCompilerApiBuilds(cubejs, contextToAppId);
// Custom raw-SQL routes require driver instances; Cube's server-level factory
// must remain config-only so 1.7 can derive the dialect per tenant context.
cubejs.tenantDriverFactory = driverFactory;

// Refresh-worker liveness. A hung scheduler logs nothing and never restarts on
// its own (dev, 2026-10-08: 4.5 days without a pre-aggregation refresh).
if (options.scheduledRefreshTimer) {
  app.get("/scheduler-health", (req, res) => {
    const stalledFor = scheduledRefreshStalledFor();
    if (stalledFor) {
      console.error(
        `Refresh scheduler stalled: no interval started for ${Math.round(stalledFor / 60000)}m`,
      );
    }
    res.sendStatus(stalledFor ? 503 : 200);
  });
}

const file = fs.readFileSync("./src/swagger.yaml", "utf8");
const swaggerDocument = YAML.parse(file);

app.use("/docs", swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// Default-models query pre-processor (013, FR-015): MUST run before all
// gateway processing — including Joi normalizeQuery — which is why it is
// mounted ahead of cubejs.initApp. Fails open to gateway auth on any error.
app.use(
  ["/api/v1/load", "/api/v1/dry-run", "/api/v1/sql"],
  createQueryPreprocessor(),
);

let shuttingDown = false;
let sqlServerReady = String(CUBEJS_SQL_API) !== "true";

// Real readiness check mounted BEFORE cubejs.initApp(app) so Kubernetes does not
// route PostgreSQL traffic to a pod before sqlServer.init() binds :15432 or while
// the pod is draining on SIGTERM.
app.get("/readyz", (_req, res) => {
  if (shuttingDown || !sqlServerReady) {
    res.status(503).json({ status: "not_ready", sqlServerReady, shuttingDown });
    return;
  }
  res.status(200).json({ health: "HEALTH", sqlServerReady: true });
});

app.use(createSiteMcpRouter());
app.use(routes({ basePath, cubejs }));

cubejs.initApp(app);

// Aggregate routing (015). Does nothing unless AGGREGATE_ROUTING_ENABLED=true.
installAggregateRouting(cubejs);

if (String(CUBEJS_SQL_API) === "true") {
  const sqlServer = cubejs.initSQLServer();
  sqlServer
    .init(options)
    .then(() => {
      sqlServerReady = true;
    })
    .catch((err) => {
      console.error("[cubejs] Fatal: SQL server failed to initialize:", err);
      process.exit(1);
    });
}

app.use((err, req, res, next) => {
  console.error(err.stack);

  if (res.headersSent) {
    return next(err);
  }

  res.status(err.status || 500).send(err.message);
});

const server = app.listen(port);

// Cross-replica cache invalidation over Redis Pub/Sub (best-effort when REDIS_ADDR/REDIS_URL is set)
void startCacheInvalidationSubscriber({
  invalidateUserCache,
  invalidateWorkosSubCache,
  invalidateRulesCache,
  mintedTokenCache,
});

const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await closeCacheInvalidationPubSub();
  server.close();
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

// WebSocket proxy: guard /v1/graphql and /v1/ws upgrade requests before forwarding to Hasura (T016)
server.on("upgrade", (req, socket, head) => {
  if (hasuraProxy.handleUpgrade) {
    hasuraProxy.handleUpgrade(req, socket, head);
  }
});
