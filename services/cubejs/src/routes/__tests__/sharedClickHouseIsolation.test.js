import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";

mock.module("../../utils/graphql.js", {
  namedExports: {
    fetchGraphQL: mock.fn(async (query) => {
      if (query.includes("query_rewrite_rules")) {
        return { data: { query_rewrite_rules: [] } };
      }
      if (query.includes("members(where: {user_id:")) {
        return {
          data: {
            members: [
              {
                id: "m-1",
                team_id: "team-a",
                team: {
                  id: "team-a",
                  name: "org-a",
                  settings: { partition: "org-a" },
                  datasources: [
                    {
                      id: "ds-ch",
                      team_id: "team-a",
                      db_type: "clickhouse",
                      db_params: { host: "db.contextsuite.com", database: "cst" },
                      branches: [{ id: "br-a", name: "main", status: "active", versions: [] }],
                    },
                  ],
                },
                member_roles: [{ id: "r-1", team_role: "owner", access_list: null }],
              },
            ],
          },
        };
      }
      return { data: {} };
    }),
  },
});

mock.module("../../utils/eventEmitter.js", {
  namedExports: {
    emitConnectionCalled: mock.fn(),
    emitModelEvent: mock.fn(),
    emitQueryEvent: mock.fn(),
  },
});

const { default: columnValues } = await import("../columnValues.js");
const { default: profileTableRoute } = await import("../profileTable.js");
const { default: discoverNested } = await import("../discoverNested.js");
const { default: smartGenerate } = await import("../smartGenerate.js");
const { buildWhereClause } = await import("../../utils/smart-generation/profiler.js");

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    headersSent: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    write() {},
    end() {
      this.headersSent = true;
    },
    json(data) {
      this.body = data;
      this.headersSent = true;
      return this;
    },
  };
}

function makeSharedClickHouseSecurityContext({
  partition = "org-a",
  internalTables = [],
  host = "db.contextsuite.com",
  database = "cst",
  tokenPartition = partition,
} = {}) {
  return {
    userId: "user-1",
    allowedTeamIds: ["team-a"],
    tokenPayload: { accountId: "acc-a", partition: tokenPartition },
    queryRules: [],
    userScope: {
      teamProperties: partition ? { partition } : {},
      dataSource: {
        dataSourceId: "ds-ch",
        dbType: "clickhouse",
        dbParams: { host, database },
        partition,
        internalTables,
      },
    },
  };
}

describe("Shared ClickHouse cross-tenant isolation (C2)", () => {
  it("buildWhereClause enforces partition on shared schema (cst) even with empty internalTables and fails closed without partition", () => {
    const clause = buildWhereClause("cst", "semantic_events", "org-a", []);
    assert.equal(clause, " WHERE partition IN ('org-a')");

    // Escapes single quotes and backslashes safely
    const escaped = buildWhereClause("cst", "semantic_events", "org'a\\x", []);
    assert.equal(escaped, " WHERE partition IN ('org''a\\\\x')");

    // Missing partition on shared schema fails closed with 403
    assert.throws(
      () => buildWhereClause("cst", "semantic_events", null, []),
      (err) => err.status === 403,
    );
    assert.throws(
      () => buildWhereClause("custom_db", "events", null, [], [], [], { forcePartition: true }),
      (err) => err.status === 403,
    );
  });

  it("columnValues enforces partition even when internalTables is empty, blocks partition enumeration/filters, system schema, and SQLi", async () => {
    const executedSql = [];
    const fakeCubejs = {
      tenantDriverFactory: async () => ({
        query: async (sql) => {
          executedSql.push(sql);
          if (sql.startsWith("DESCRIBE TABLE")) {
            return [
              { name: "partition", type: "String" },
              { name: "event", type: "String" },
              { name: "country", type: "String" },
            ];
          }
          return [{ v: "Order Placed" }];
        },
      }),
    };

    // 1. Legitimate column query with empty internalTables MUST inject partition IN ('org-a')
    const okRes = makeRes();
    await columnValues(
      {
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "cst", table: "semantic_events", column: "event" },
      },
      okRes,
      fakeCubejs,
    );
    assert.equal(okRes.statusCode, 200);
    const selectSql = executedSql.find((q) => q.startsWith("SELECT DISTINCT"));
    assert.ok(selectSql, "Expected SELECT DISTINCT query");
    assert.match(selectSql, /WHERE partition IN \('org-a'\)/);

    // 2. Reading column: "partition" to enumerate tenants -> 403 before DB call
    executedSql.length = 0;
    const enumRes = makeRes();
    await columnValues(
      {
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "cst", table: "semantic_events", column: "partition" },
      },
      enumRes,
      fakeCubejs,
    );
    assert.equal(enumRes.statusCode, 403);
    assert.equal(executedSql.length, 0);

    // 3. Caller-supplied filter targeting partition="victim.is" -> 403 before DB call
    const filterRes = makeRes();
    await columnValues(
      {
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: {
          schema: "cst",
          table: "semantic_events",
          column: "event",
          filters: [{ column: "partition", operator: "=", value: "victim.is" }],
        },
      },
      filterRes,
      fakeCubejs,
    );
    assert.equal(filterRes.statusCode, 403);
    assert.equal(executedSql.length, 0);

    // 4. Targeting system schema on shared ClickHouse host -> 403 before DB call
    const sysRes = makeRes();
    await columnValues(
      {
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "system", table: "query_log", column: "query" },
      },
      sysRes,
      fakeCubejs,
    );
    assert.equal(sysRes.statusCode, 403);
    assert.equal(executedSql.length, 0);

    // 5. Missing partition on shared ClickHouse store -> 403 fail-closed
    const noPartRes = makeRes();
    await columnValues(
      {
        securityContext: makeSharedClickHouseSecurityContext({
          partition: null,
          tokenPartition: null,
          internalTables: [],
        }),
        body: { schema: "cst", table: "semantic_events", column: "event" },
      },
      noPartRes,
      fakeCubejs,
    );
    assert.equal(noPartRes.statusCode, 403);
    assert.equal(executedSql.length, 0);

    // 6. SQL injection in schema/table/column -> 400 before DB call
    for (const badBody of [
      { schema: "cst; DROP TABLE x", table: "semantic_events", column: "event" },
      { schema: "cst", table: "semantic_events` OR 1=1 --", column: "event" },
      { schema: "cst", table: "semantic_events", column: "event` OR 1=1 --" },
    ]) {
      const sqliRes = makeRes();
      await columnValues(
        {
          securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
          body: badBody,
        },
        sqliRes,
        fakeCubejs,
      );
      assert.equal(sqliRes.statusCode, 400);
      assert.equal(executedSql.length, 0);
    }

    // 7. Table without a `partition` column on shared ClickHouse store -> 403 fail-closed
    const unpartitionedCubejs = {
      tenantDriverFactory: async () => ({
        query: async (sql) => {
          executedSql.push(sql);
          if (sql.startsWith("DESCRIBE TABLE")) {
            return [{ name: "secret_token", type: "String" }];
          }
          return [{ v: "LEAKED" }];
        },
      }),
    };
    const noPartColRes = makeRes();
    await columnValues(
      {
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "other_db", table: "global_secrets", column: "secret_token" },
      },
      noPartColRes,
      unpartitionedCubejs,
    );
    assert.equal(noPartColRes.statusCode, 403);
    assert.equal(executedSql.filter((q) => q.startsWith("SELECT")).length, 0);
  });

  it("profileTable enforces partition when internalTables is empty and rejects partition filters, system schema, and SQLi", async () => {
    const executedSql = [];
    const fakeCubejs = {
      tenantDriverFactory: async () => ({
        query: async (sql) => {
          executedSql.push(sql);
          if (sql.startsWith("DESCRIBE TABLE")) {
            return [
              { name: "partition", type: "String" },
              { name: "event", type: "String" },
            ];
          }
          if (sql.includes("system.tables") || sql.includes("system.columns")) {
            return [];
          }
          return [{ row_count: 5, event__count: 2 }];
        },
      }),
    };

    // 1. Empty internalTables on cst.semantic_events MUST scope every data query to org-a
    const okRes = makeRes();
    await profileTableRoute(
      {
        headers: {},
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "cst", table: "semantic_events" },
      },
      okRes,
      fakeCubejs,
    );
    assert.equal(okRes.statusCode, 200);
    const dataQueries = executedSql.filter(
      (q) =>
        !q.startsWith("DESCRIBE TABLE") &&
        !q.includes("FROM system."),
    );
    assert.ok(dataQueries.length > 0, "Expected at least one ClickHouse data profile query");
    for (const q of dataQueries) {
      assert.match(q, /partition IN \('org-a'\)/, `Missing partition guard in query: ${q}`);
    }

    // 2. Caller-supplied partition filter -> 403 before DB call
    executedSql.length = 0;
    const evilFilterRes = makeRes();
    await profileTableRoute(
      {
        headers: {},
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: {
          schema: "cst",
          table: "semantic_events",
          filters: [{ column: "partition", operator: "=", value: "victim.is" }],
        },
      },
      evilFilterRes,
      fakeCubejs,
    );
    assert.equal(evilFilterRes.statusCode, 403);
    assert.equal(executedSql.length, 0);

    // 3. system schema on shared ClickHouse host -> 403
    const sysRes = makeRes();
    await profileTableRoute(
      {
        headers: {},
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "system", table: "query_log" },
      },
      sysRes,
      fakeCubejs,
    );
    assert.equal(sysRes.statusCode, 403);
    assert.equal(executedSql.length, 0);

    // 4. SQLi in table name -> 400
    const sqliRes = makeRes();
    await profileTableRoute(
      {
        headers: {},
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "cst", table: "semantic_events' OR '1'='1" },
      },
      sqliRes,
      fakeCubejs,
    );
    assert.equal(sqliRes.statusCode, 400);
    assert.equal(executedSql.length, 0);
  });

  it("discoverNested enforces partition predicate even when internalTables is empty and rejects unpartitioned shared tables", async () => {
    const executedSql = [];
    const fakeCubejs = {
      tenantDriverFactory: async () => ({
        query: async (sql) => {
          executedSql.push(sql);
          if (sql.includes("FROM system.columns")) {
            return [
              { name: "partition", type: "String" },
              { name: "items.item_type", type: "Array(LowCardinality(String))" },
            ];
          }
          return [{ val: "sku" }];
        },
      }),
    };

    const okRes = makeRes();
    await discoverNested(
      {
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "cst", table: "semantic_events" },
      },
      okRes,
      fakeCubejs,
    );
    assert.equal(okRes.statusCode, 200);
    const distinctSql = executedSql.find((q) => q.startsWith("SELECT DISTINCT"));
    assert.ok(distinctSql);
    assert.match(distinctSql, /AND partition = 'org-a'/);

    // Invalid identifier with dots or SQLi -> 400
    const badRes = makeRes();
    await discoverNested(
      {
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "cst.evil", table: "semantic_events" },
      },
      badRes,
      fakeCubejs,
    );
    assert.equal(badRes.statusCode, 400);

    // Missing partition on shared ClickHouse store -> 403
    const noPartRes = makeRes();
    await discoverNested(
      {
        securityContext: makeSharedClickHouseSecurityContext({
          partition: null,
          tokenPartition: null,
          internalTables: [],
        }),
        body: { schema: "cst", table: "semantic_events" },
      },
      noPartRes,
      fakeCubejs,
    );
    assert.equal(noPartRes.statusCode, 403);
  });

  it("smartGenerate blocks partition filters, system schema, and SQLi on shared ClickHouse stores before opening driver", async () => {
    let driverCalled = false;
    const fakeCubejs = {
      tenantDriverFactory: async () => {
        driverCalled = true;
        throw new Error("driver must not be opened");
      },
    };

    // Partition override filter -> 403
    const filterRes = makeRes();
    await smartGenerate(
      {
        headers: {},
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: {
          schema: "cst",
          table: "semantic_events",
          branchId: "br-a",
          dryRun: true,
          filters: [{ column: "partition", operator: "=", value: "victim.is" }],
        },
      },
      filterRes,
      fakeCubejs,
    );
    assert.equal(filterRes.statusCode, 403);

    // system schema -> 403
    const sysRes = makeRes();
    await smartGenerate(
      {
        headers: {},
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "system", table: "query_log", branchId: "br-a", dryRun: true },
      },
      sysRes,
      fakeCubejs,
    );
    assert.equal(sysRes.statusCode, 403);

    // SQLi in schema -> 400
    const sqliRes = makeRes();
    await smartGenerate(
      {
        headers: {},
        securityContext: makeSharedClickHouseSecurityContext({ internalTables: [] }),
        body: { schema: "cst; DROP TABLE x", table: "semantic_events", branchId: "br-a", dryRun: true },
      },
      sqliRes,
      fakeCubejs,
    );
    assert.equal(sqliRes.statusCode, 400);
    assert.equal(driverCalled, false);
  });
});
