import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import YAML from "yaml";

const resolveTemplate = mock.fn();
const validate = mock.fn(async () => ({ valid: true }));
mock.module("../../utils/smart-generation/templateResolver.js", {
  namedExports: { fetchPublishedTemplate: resolveTemplate },
});
mock.module("../../utils/smart-generation/modelValidator.js", {
  namedExports: {
    validateModelSyntax: validate,
    smokeTestQuery: async () => ({ success: true }),
  },
});
mock.module("../../utils/dataSourceHelpers.js", {
  namedExports: {
    authorizeBranchAccess: async () => null,
    findDataSchemas: async () => [],
    findDataSchemasByIds: assert.fail,
    createDataSchema: assert.fail,
  },
});
const { default: smartGenerate } = await import("../smartGenerate.js");

const fixed = {
  name: "Relations",
  sql: "SELECT partition, event FROM cst.semantic_events",
  meta: { field_policy: "explicit" },
  dimensions: [{ name: "event", sql: "event", type: "string" }],
  measures: [{ name: "count", type: "count" }],
};

async function preview(seed, { filters = [], hasPartition = true } = {}) {
  resolveTemplate.mock.mockImplementation(async () => seed && { cubes: [seed], checksum: "v1" });
  validate.mock.resetCalls();
  const queries = [];
  const driver = {
    async query(sql) {
      queries.push(sql);
      if (sql.startsWith("DESCRIBE")) {
        return (hasPartition ? ["partition", "event"] : ["event"]).map((name) => ({
          name,
          type: "String",
        }));
      }
      if (sql.includes("as row_count")) return [{ row_count: 10 }];
      return [];
    },
  };
  const req = {
    headers: {},
    securityContext: {
      userId: "u1",
      queryRules: [],
      tokenPayload: { partition: "org-a" },
      userScope: {
        teamProperties: { partition: "org-a" },
        dataSource: {
          dataSourceId: "ds",
          dbType: "clickhouse",
          dbParams: { database: "cst" },
          partition: "org-a",
          internalTables: [],
        },
      },
    },
    body: {
      schema: "cst",
      table: "semantic_events",
      branchId: "b1",
      dryRun: true,
      template_name: "relations",
      filters,
    },
  };
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
    },
  };
  await smartGenerate(req, res, { tenantDriverFactory: async () => driver });
  return { res, queries };
}

describe("template-seeded smart generation", () => {
  it("preserves filters, partition and declared fields without profiling a fixed template", async () => {
    const { res, queries } = await preview(fixed, {
      filters: [{ column: "event", operator: "=", value: "signup" }],
    });
    assert.equal(res.body.code, "ok", res.body.message);
    assert.deepEqual(queries, ["DESCRIBE TABLE cst.`semantic_events`"]);
    const [cube] = YAML.parse(validate.mock.calls[0].arguments[0]).cubes;
    assert.match(cube.sql, /partition = 'org-a'/);
    assert.match(cube.sql, /`?event`? = 'signup'/);
    assert.deepEqual(
      cube.dimensions.map((d) => d.name),
      ["event"],
    );
    assert.deepEqual(
      cube.measures.map((m) => m.name),
      ["count"],
    );
  });

  it("checks the partition column and rejects unknown filter columns", async () => {
    const missing = await preview(fixed, { hasPartition: false });
    assert.equal(missing.res.statusCode, 403);
    assert.match(missing.res.body.message, /partition/i);
    const invalid = await preview(fixed, {
      filters: [{ column: "absent", operator: "=", value: "signup" }],
    });
    assert.match(invalid.res.body.message, /Invalid filter column/);
    assert.equal(validate.mock.callCount(), 0);
  });

  it("rejects a missing template before querying ClickHouse", async () => {
    const { res, queries } = await preview(null);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "smart_generate_template_not_found");
    assert.deepEqual(queries, []);
  });

  for (const [name, seed] of [
    ["inferred fields", { ...fixed, meta: {} }],
    [
      "registry keys",
      { ...fixed, measures: [{ ...fixed.measures[0], meta: { registry_key: "metrics.cost" } }] },
    ],
    [
      "registry paths",
      { ...fixed, segments: [{ name: "vip", sql: "vip", meta: { registry_path: "data.vip" } }] },
    ],
  ]) {
    it(`keeps scoped data probes for ${name}`, async () => {
      const { queries, res } = await preview(seed);
      assert.equal(res.body.code, "ok", res.body.message);
      const initial = queries.find((q) => q.includes("as row_count"));
      assert.match(initial, /partition IN \('org-a'\)/);
    });
  }
});
