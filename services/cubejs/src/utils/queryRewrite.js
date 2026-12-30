import YAML from "yaml";

import { fetchGraphQL } from "./graphql.js";
import { findDataSchemasByIds } from "./dataSourceHelpers.js";
import { parseCubesFromJs } from "./smart-generation/diffModels.js";
import { assertNoLegacyEnrichmentQuery } from "./legacyEnrichmentGuard.js";
import { authorizeAudvitadQuery } from "./audvitadSqlAuth.js";

const getColumnsArray = (cube) => [
  ...(cube?.dimensions || []),
  ...(cube?.measures || []),
  ...(cube?.segments || []),
];

// Every member a query reads, wherever it names it: a query whose cube appears
// only in its timeDimensions or filters must meet the same row rules and
// partition pruning as one that selects it.
const filterMembers = (filters) =>
  (filters || []).flatMap((filter) => [
    ...(typeof filter?.member === "string" ? [filter.member] : []),
    ...(typeof filter?.dimension === "string" ? [filter.dimension] : []),
    ...filterMembers(filter?.and),
    ...filterMembers(filter?.or),
  ]);

const queryMembers = (query) => [
  ...getColumnsArray(query),
  ...(query?.timeDimensions || [])
    .map((td) => td?.dimension)
    .filter((member) => typeof member === "string"),
  ...filterMembers(query?.filters),
];

// --- Partition pruning policy (owner rule, 2026-09-03) ---
// A cube over a partitioned event table must never reach the warehouse
// without a predicate on the partition time column. `cst.semantic_events`
// is partitioned by (partition, toStartOfMonth(timestamp)); a row-type cube
// whose time dimension is a JSON payload path (e.g. `properties.started_at`)
// makes ClickHouse read the JSON column for every row of every month —
// measured 10 GiB / 18.6M rows for a one-week POI query, 13 MiB / 119 ms
// once the timestamp window is present. The rewrite derives that window from
// the query's explicit date ranges, widened by `marginDays` on both sides so
// events recorded later than the payload time (a stay ends days after it
// starts) are never excluded. Policy per source table; override with
// CUBEJS_PARTITION_PRUNING (JSON: { table: { dimension, marginDays } }), and
// per cube with `meta.partition_dimension`.
const DEFAULT_PARTITION_PRUNING = {
  semantic_events: { dimension: "timestamp", marginDays: 31 },
};

function loadPartitionPruningPolicy() {
  const raw = process.env.CUBEJS_PARTITION_PRUNING;
  if (!raw) return DEFAULT_PARTITION_PRUNING;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object"
      ? { ...DEFAULT_PARTITION_PRUNING, ...parsed }
      : DEFAULT_PARTITION_PRUNING;
  } catch (err) {
    console.error(
      "[queryRewrite] CUBEJS_PARTITION_PRUNING is not valid JSON:",
      err.message,
    );
    return DEFAULT_PARTITION_PRUNING;
  }
}

const PARTITION_PRUNING = loadPartitionPruningPolicy();

// --- Row-rule exemption (owner rule, 2026-10-12) ---
// Teams whose `settings.partition` is listed here skip the rule-based row
// filters (Step 1) and see every partition: the platform owner (fftech.is).
// Deployment config only — teams cannot write `settings` through Hasura.
// Comma-separated: CUBEJS_ROW_RULES_EXEMPT_PARTITIONS=fftech.is
const ROW_RULES_EXEMPT_PARTITIONS = new Set(
  String(process.env.CUBEJS_ROW_RULES_EXEMPT_PARTITIONS || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean),
);

const DAY_MS = 24 * 60 * 60 * 1000;

function parseExplicitDate(value) {
  if (typeof value !== "string") return null;
  // Cube accepts "YYYY-MM-DD" and ISO datetimes; relative expressions
  // ("last 7 days") are left to Cube and yield no pruning window.
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const ms = Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value);
  return Number.isFinite(ms) ? ms : null;
}

function formatDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Explicit [from, to] windows the query states for members of `cubeName`,
 * from timeDimensions.dateRange and inDateRange filters.
 */
function explicitDateWindows(query, instance, cubeToTable, resolve) {
  const windows = [];
  const consider = (member, range) => {
    if (
      typeof member !== "string" ||
      !member.startsWith(`${instance}.`) ||
      memberInstance(member, cubeToTable, resolve).instance !== instance
    ) {
      return;
    }
    const pair = Array.isArray(range) ? range : [range, range];
    if (pair.length !== 2) return;
    const from = parseExplicitDate(pair[0]);
    const to = parseExplicitDate(pair[1]);
    if (from === null || to === null) return;
    windows.push([from, to]);
  };
  for (const td of query.timeDimensions || []) {
    if (td?.dateRange) consider(td.dimension, td.dateRange);
  }
  for (const f of query.filters || []) {
    if (f?.operator === "inDateRange") consider(f.member, f.values);
  }
  return windows;
}

function mentionsMember(query, member) {
  return (
    (query.timeDimensions || []).some((td) => td?.dimension === member) ||
    (query.filters || []).some((f) => f?.member === member) ||
    (query.dimensions || []).includes(member)
  );
}

/**
 * Add the partition-column window for every query cube whose source table
 * is governed by the pruning policy. Mutates and returns `query`.
 * Exported for tests.
 */
export function applyPartitionPruning(
  query,
  cubeToTable,
  policy = PARTITION_PRUNING,
  resolve = undefined,
) {
  if (!query || !cubeToTable || cubeToTable.size === 0) return query;
  if (process.env.CUBEJS_PARTITION_PRUNING_DEBUG === "1") {
    console.log("[queryRewrite] pruning map", {
      cubes: [...cubeToTable.entries()].map(([k, v]) => `${k}→${v.sourceTable}`),
      query: [...queryInstances(query, cubeToTable, { resolve }).keys()],
    });
  }
  for (const [instance, cubeName] of queryInstances(query, cubeToTable, { resolve })) {
    const info = cubeToTable.get(cubeName);
    if (!info?.sourceTable) continue;
    const rule = policy[info.sourceTable];
    if (!rule) continue;
    const dimension = info.partitionDimension || rule.dimension;
    if (!dimension || !info.dimensions?.has(dimension)) continue;
    const member = `${instance}.${dimension}`;
    // Already constrained on the partition column — nothing to add.
    if (mentionsMember(query, member)) continue;
    const windows = explicitDateWindows(query, instance, cubeToTable, resolve);
    if (windows.length === 0) continue;
    const margin = (Number(rule.marginDays) || 0) * DAY_MS;
    const from = Math.min(...windows.map((w) => w[0])) - margin;
    const to = Math.max(...windows.map((w) => w[1])) + margin;
    if (!query.filters) query.filters = [];
    query.filters.push({
      member,
      operator: "inDateRange",
      values: [formatDay(from), formatDay(to)],
    });
  }
  return query;
}

// --- Cube-to-table mapping cache, keyed by schemaVersion ---
// Sized for fleet-wide default models (013 D15): every team gets its own
// schemaVersion, so 50 would thrash once the scoping rule is active fleet-wide.
const cubeTableMapCache = new Map();
const CUBE_TABLE_MAP_MAX_SIZE = 1000;

const rulesQuery = `
  query {
    query_rewrite_rules {
      id
      cube_name
      dimension
      property_source
      property_key
      operator
    }
  }
`;

export function invalidateRulesCache() {}

/**
 * Load current query rewrite rules from the database.
 * Exported so runSql.js can reuse it for SQL API blocking.
 */
export async function loadRules() {
  const res = await fetchGraphQL(rulesQuery);
  if (res?.errors?.length || !Array.isArray(res?.data?.query_rewrite_rules)) {
    throw new Error("Query rewrite rules could not be resolved");
  }
  return res.data.query_rewrite_rules;
}

/**
 * Extract the bare table name from a sql_table or sql property.
 * Strips schema prefix (e.g. "cst.semantic_events" → "semantic_events")
 * and backtick/quote wrapping.
 */
function extractTableName(cube) {
  // 1. meta.source_table (explicit, highest priority)
  if (cube.meta?.source_table) return cube.meta.source_table;

  // 2. sql_table property (YAML string or JS template result)
  const sqlTable = cube.sql_table;
  if (typeof sqlTable === "string" && sqlTable.trim()) {
    const bare = sqlTable.replace(/[`"]/g, "").trim();
    const lastDot = bare.lastIndexOf(".");
    return lastDot >= 0 ? bare.substring(lastDot + 1) : bare;
  }

  // 3. sql property — parse "SELECT * FROM [schema.]table_name"
  const sql = cube.sql;
  if (typeof sql === "string") {
    const match = sql.match(
      /\bFROM\s+[`"]?(?:[\w-]+\.)?[`"]?([a-zA-Z_][\w]*)[`"]?/i,
    );
    if (match) return match[1];
  }

  return null;
}

/**
 * Build a Map of cubeName → sourceTable by parsing all active dataschema files.
 * Resolves the source table from meta.source_table, sql_table, or the sql FROM
 * clause so that query rewrite rules (which target table names) apply to ALL
 * cubes backed by a given table regardless of the cube name.
 * Cached by schemaVersion since the mapping only changes when models change.
 */
async function buildCubeToTableMap(schemaVersion, fileIds, expectedChecksums) {
  if (cubeTableMapCache.has(schemaVersion)) {
    return cubeTableMapCache.get(schemaVersion);
  }

  // Maps cubeName → { sourceTable, dimensions: Set<string> }
  const mapping = new Map();
  // Model files whose cubes could not be read: a query on a cube the map lacks
  // is refused while row rules apply, since it may be one of theirs.
  mapping.unreadable = [];
  // Every join alias any cube declares: a path through one the map cannot
  // resolve is refused rather than read without its cube's rules.
  mapping.joinAliases = new Set();

  try {
    const schemas = await findDataSchemasByIds({ ids: fileIds, expectedChecksums });

    for (const schema of schemas) {
      const { code, name } = schema;
      if (!code) continue;

      const isYaml = name?.endsWith(".yml") || name?.endsWith(".yaml");
      let cubes;

      if (isYaml) {
        try {
          // Cube reads models with js-yaml, which allows a repeated key.
          cubes = YAML.parse(code, { uniqueKeys: false })?.cubes;
        } catch {
          mapping.unreadable.push(name);
          continue;
        }
      } else {
        cubes = parseCubesFromJs(code);
      }

      if (!Array.isArray(cubes)) continue;

      for (const cube of cubes) {
        if (!cube.name) continue;
        const sourceTable = extractTableName(cube);
        const dims = new Set(
          (cube.dimensions || []).map((d) => d.name).filter(Boolean),
        );
        const joinAliases = new Map();
        for (const join of cube.joins || []) {
          if (!join?.alias) continue;
          mapping.joinAliases.add(join.alias);
          if (join.name) joinAliases.set(join.alias, join.name);
        }
        mapping.set(cube.name, {
          sourceTable,
          dimensions: dims,
          partitionDimension: cube.meta?.partition_dimension || null,
          joinAliases,
          extends: typeof cube.extends === "string" ? cube.extends : null,
        });
      }
    }
    // An `extends` child inherits its parent's aliased joins.
    for (const info of mapping.values()) {
      const seen = new Set();
      for (let parent = info.extends; parent && !seen.has(parent); ) {
        seen.add(parent);
        const parentInfo = mapping.get(parent);
        for (const [alias, target] of parentInfo?.joinAliases || []) {
          if (!info.joinAliases.has(alias)) info.joinAliases.set(alias, target);
        }
        parent = parentInfo?.extends;
      }
    }
  } catch (err) {
    console.error(
      "[queryRewrite] Failed to build cube-to-table map:",
      err.message,
    );
    throw err;
  }

  // Evict oldest entry if cache is full
  if (cubeTableMapCache.size >= CUBE_TABLE_MAP_MAX_SIZE) {
    const oldest = cubeTableMapCache.keys().next().value;
    cubeTableMapCache.delete(oldest);
  }
  cubeTableMapCache.set(schemaVersion, mapping);

  return mapping;
}

// A member path names the cube instance it reads: the cube named first, then
// any join aliases its model declares (Cube 1.8: `orders.customer.city` reads
// `users` as orders' `customer`). Row rules, partition pruning and the access
// list apply to that instance and its cube. Exported for tests.
const refuseMember = (member, why) => {
  const error = new Error(
    `'${member}' ${why}, so row rules could not follow it; query the member on its own cube`,
  );
  error.type = "UserError"; // the gateway answers 400
  throw error;
};

// Every cube instance a member path passes through, in order, following the
// compiled model exactly as Cube's CubeEvaluator.resolveMemberPath does: a
// ruled cube joined in the middle of orders.customer.events.city is read too.
// Exported for index.js (which has the compiled cubes) and tests.
export function memberPathHops(path, cubes) {
  const parts = String(path).split(".");
  if (parts.length < 2 || !cubes?.[parts[0]]) return null;
  let instancePath = parts[0];
  let targetCube = parts[0];
  let aliased = false;
  const hops = [{ instancePath, targetCube }];
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i];
    const rest = parts.length - i - 1;
    const cube = cubes[targetCube];
    const dimension = cube?.dimensions?.[part];
    const isMember = dimension || cube?.measures?.[part] || cube?.segments?.[part];
    if (isMember && (rest === 0 || (rest === 1 && dimension?.type === "time"))) return hops;
    if (!aliased || part !== targetCube) {
      const join = (cube?.joins || []).find((j) => (j.alias ?? j.name) === part);
      if (join && (join.alias || aliased)) {
        instancePath = `${instancePath}.${part}`;
        targetCube = join.name;
        aliased = true;
      } else if (!aliased && cubes[part]) {
        instancePath = part;
        targetCube = part;
      } else {
        return null;
      }
      hops.push({ instancePath, targetCube });
    }
  }
  return null;
}

export function memberInstance(member, cubeToTable, resolve) {
  const parts = member.split(".");
  if (parts.length <= 2) return { instance: parts[0], cube: parts[0] };
  // Cube's own resolver (CubeEvaluator.resolveMemberPath), from the compiled
  // model: it follows aliases, and plain joins after an alias, as Cube does.
  if (resolve) {
    const resolved = resolve(member);
    if (!resolved) refuseMember(member, "is not a path the model resolves");
    return {
      instance: resolved.instancePath,
      cube: resolved.targetCube,
      hops: resolved.hops ?? [resolved],
    };
  }
  // Without the compiled model (tests): the aliases the model map read.
  let cube = parts[0];
  let depth = 1;
  while (depth < parts.length - 1) {
    const target = cubeToTable.get(cube)?.joinAliases?.get(parts[depth]);
    if (!target) break;
    cube = target;
    depth += 1;
  }
  // What remains is a member, or a time dimension and its granularity.
  const rest = parts.length - depth;
  if (rest > 2 || (rest === 2 && !cubeToTable.get(cube)?.dimensions?.has(parts[depth]))) {
    refuseMember(member, "goes through a join the model map cannot resolve");
  }
  return { instance: parts.slice(0, depth).join("."), cube };
}

const orderMembers = (query) => {
  const order = query?.order;
  return Array.isArray(order)
    ? order.map((o) => (Array.isArray(o) ? o[0] : o?.id))
    : Object.keys(order || {});
};

// The cubes a member expression reads. The SQL API pushes projections down as
// { cubeName, expression: [...cubeParams, sql] } or a PatchMeasure.
const expressionCubes = (member) => {
  const expression = member?.expression;
  const cubes = typeof member?.cubeName === "string" ? [member.cubeName] : [];
  if (Array.isArray(expression)) return [...cubes, ...expression.slice(0, -1)];
  if (expression?.type === "PatchMeasure") {
    return [
      ...cubes,
      String(expression.sourceMeasure ?? "").split(".")[0],
      // Parsed filters carry cubeParams; normalised ones are [...cubes, sql].
      ...(expression.addFilters || []).flatMap((f) =>
        Array.isArray(f) ? f.slice(0, -1) : f?.cubeParams || [],
      ),
    ];
  }
  return null;
};

/**
 * Every cube instance the query reads: instance path -> cube name. With
 * `strict` (row rules apply) a member of a shape it cannot read is refused.
 * Exported for tests.
 */
export function queryInstances(query, cubeToTable, { resolve, strict = false } = {}) {
  const instances = new Map();
  // The SQL API also names cubes in join hints and in the ON of a subquery
  // join; a cube read only there is read all the same.
  for (const hint of query?.joinHints || []) {
    for (const cube of [hint].flat()) {
      if (typeof cube === "string" && /^[A-Za-z0-9_]+$/.test(cube)) instances.set(cube, cube);
      else if (strict) refuseMember(String(cube), "is a join hint row rules can't read");
    }
  }
  const subqueryOns = (query?.subqueryJoins || []).map((join) => join?.on);
  for (const member of [...queryMembers(query), ...orderMembers(query), ...subqueryOns]) {
    if (typeof member === "string") {
      if (member.indexOf(".") <= 0) continue;
      const { instance, cube, hops } = memberInstance(member, cubeToTable, resolve);
      instances.set(instance, cube);
      // Every cube the path passes through is read, not only the last one.
      for (const hop of hops || []) instances.set(hop.instancePath, hop.targetCube);
      continue;
    }
    const cubes = expressionCubes(member);
    if (cubes?.every((c) => typeof c === "string" && /^[A-Za-z0-9_]+$/.test(c))) {
      for (const cube of cubes) instances.set(cube, cube);
    } else if (strict) {
      refuseMember(JSON.stringify(member).slice(0, 80), "is a member expression of a shape row rules can't read");
    }
  }
  return instances;
}

// The members a member expression reads. Cube's SQL server writes every column
// into the expression's SQL as ${cube.member}; anything else is refused.
const expressionMembers = (member) => {
  const { expression } = member;
  const parts = Array.isArray(expression)
    ? [expression]
    : [[`\${${expression.sourceMeasure}}`], ...(expression.addFilters || [])];
  return parts.flatMap((part) => {
    const sql = Array.isArray(part) ? part[part.length - 1] : null;
    if (typeof sql !== "string") refuseMember("filter", "has a shape the access policy can't read");
    return [...sql.matchAll(/\$\{([^}]*)\}/g)].map(([, ref]) => {
      const name = ref.trim();
      if (!/^\w+(\.\w+)+$/.test(name)) refuseMember(name, "is a reference the access policy can't read");
      return name;
    });
  });
};

/**
 * Everything a query reads must be on the access list: selected, filtered,
 * grouped by date, sorted or joined. A hidden column used only in a filter
 * still tells its values. Runs on the query as asked, before row rules add
 * their own filters. Exported for tests.
 */
export function assertAccessList(query, accessList, cubeToTable, resolve) {
  if (!accessList) {
    throw new Error("403: You have no access to the datasource");
  }
  const allowed = new Set(Object.values(accessList).flatMap(getColumnsArray));
  const allowedCubes = new Set([...allowed].map((name) => name.split(".")[0]));

  // Expressions first: queryInstances (strict) refuses shapes it can't read.
  for (const cube of queryInstances(query, cubeToTable, { resolve, strict: true }).values()) {
    if (!allowedCubes.has(cube)) {
      throw new Error(`403: You have no access to "${cube}" cube`);
    }
  }

  const asked = [
    ...queryMembers(query),
    ...orderMembers(query),
    ...(query.subqueryJoins || []).map((join) => join?.on),
  ].flatMap((member) => (typeof member === "string" ? [member] : expressionMembers(member)));

  for (const cn of asked) {
    // Sorting by a calculated column names its alias; the column is checked itself.
    if (!cn.includes(".")) continue;
    // An aliased path reads its target cube's member: orders.customer.city
    // needs access to users.city.
    const { instance, cube } = memberInstance(cn, cubeToTable, resolve);
    const name = instance !== cube ? `${cube}.${cn.slice(instance.length + 1)}` : cn;
    // cube.time.month is the time dimension at a granularity.
    const [cubeName, memberName] = name.split(".");
    if (!allowed.has(name) && !(cubeName === cube && allowed.has(`${cube}.${memberName}`))) {
      throw new Error(`403: You have no access to "${cn}" cube property`);
    }
  }
}

/**
 * Rewrite a query based on the user's permissions.
 * 1. Check the query against the access lists: the person's (non-owner/non-admin
 *    only) and the SQL login's own, which holds whoever owns the login.
 * 2. Apply rule-based row filtering (all roles, including owner/admin)
 *    Rules are defined by source table name — they apply to ALL cubes
 *    backed by that table, not just cubes with a matching name.
 *    Skipped for teams in CUBEJS_ROW_RULES_EXEMPT_PARTITIONS.
 */
const queryRewrite = async (query, { securityContext, resolveMemberPath, requestId }) => {
  // Retired managed enrichment cubes remain unavailable even if an old
  // historical tenant version is restored.
  assertNoLegacyEnrichmentQuery(query);

  // Auðvitað / QuickLookup SQL sessions enforce live revocation, mandatory IP
  // allowlist, tier and monthly quota on every query through quicklookup-web,
  // and serve only curated public/licensed cubes (no Hasura row rules).
  if (securityContext?.audvitadSql) {
    await authorizeAudvitadQuery(securityContext, query, { requestId });
    // Enforce per-tier result row cap (Pro/Fag: 50k, Enterprise: 250k) so
    // unbounded SELECT * queries stay well below CUBEJS_DB_QUERY_LIMIT.
    const maxRows = securityContext.audvitadSql.premium ? 250000 : 50000;
    if (!Number.isFinite(query.limit) || query.limit > maxRows) {
      query.limit = maxRows;
    }
    return query;
  }

  const { userScope } = securityContext;
  const {
    dataSourceAccessList,
    hasAccessList,
    loginAccessList,
    role,
    teamProperties,
    memberProperties,
  } = userScope;

  // --- Step 0: Strip unresolvable "no order" placeholders ---
  // The client query builder emits `emptyCube.emptyKey` as a sentinel for
  // "no order selected". The legacy planner silently ignored the unresolvable
  // member; the Tesseract planner rejects it ("Cannot resolve: emptyCube") and
  // 500s the query. Removing it is safe — it just means "no explicit order".
  if (query && query.order) {
    const isPlaceholder = (m) =>
      typeof m === "string" && m.startsWith("emptyCube.");
    if (Array.isArray(query.order)) {
      query.order = query.order.filter((o) =>
        Array.isArray(o)
          ? !isPlaceholder(o[0])
          : !isPlaceholder(o && (o.id || o.member)),
      );
    } else if (typeof query.order === "object") {
      for (const key of Object.keys(query.order)) {
        if (isPlaceholder(key)) delete query.order[key];
      }
    }
  }

  // --- Step 0b: Partition pruning (applies to ALL roles, before any rule) ---
  const { schemaVersion, files, fileChecksums } = userScope.dataSource;
  const cubeToTable = await buildCubeToTableMap(schemaVersion, files, fileChecksums);

  // --- Access lists, on the query as asked: the steps below add filters of their own ---
  // No list assigned = no restriction: members start without one and get full
  // access until an admin assigns one.
  if (hasAccessList && !["owner", "admin"].includes(role)) {
    assertAccessList(query, dataSourceAccessList, cubeToTable, resolveMemberPath);
  }
  if (loginAccessList) {
    assertAccessList(query, loginAccessList, cubeToTable, resolveMemberPath);
  }

  applyPartitionPruning(query, cubeToTable, undefined, resolveMemberPath);

  // --- Step 1: Rule-based row filtering (applies to ALL roles) ---
  const rules = securityContext.queryRules || (await loadRules());
  const exempt = ROW_RULES_EXEMPT_PARTITIONS.has(teamProperties?.partition);

  if (rules.length > 0 && !exempt) {
    const instances = queryInstances(query, cubeToTable, {
      resolve: resolveMemberPath,
      strict: true,
    });

    // Index rules by table name for fast lookup
    const rulesByTable = new Map();
    for (const rule of rules) {
      const tableName = rule.cube_name; // cube_name column stores the table name
      if (!rulesByTable.has(tableName)) {
        rulesByTable.set(tableName, []);
      }
      rulesByTable.get(tableName).push(rule);
    }

    let blocked = false;

    if (!query.filters) {
      query.filters = [];
    }

    // Deduplicate by tracking which cube.dimension pairs are already filtered.
    const appliedFilters = new Set();

    for (const [instance, cubeName] of instances) {
      // Resolve the source table and available dimensions for this cube.
      // Fall back to the cube name itself for cubes without meta.source_table
      // (e.g. hand-written schemas where cube name matches table name).
      const cubeInfo = cubeToTable.get(cubeName);
      if (!cubeInfo && cubeToTable.unreadable?.length) {
        blocked = true;
        break;
      }
      const sourceTable = cubeInfo?.sourceTable || cubeName;
      const cubeDimensions = cubeInfo?.dimensions;
      const tableRules = rulesByTable.get(sourceTable);
      if (!tableRules) continue;

      for (const rule of tableRules) {
        // If the cube is backed by a ruled table but lacks the required
        // dimension, block the query — dropping a dimension must not
        // bypass access control.
        if (cubeDimensions && !cubeDimensions.has(rule.dimension)) {
          blocked = true;
          break;
        }

        const filterKey = `${instance}.${rule.dimension}`;

        if (appliedFilters.has(filterKey)) continue;

        const source =
          rule.property_source === "team" ? teamProperties : memberProperties;
        const value = source?.[rule.property_key];

        if (value === undefined || value === null) {
          blocked = true;
          break;
        }

        query.filters.push({
          member: filterKey,
          operator: rule.operator,
          values: [String(value)],
        });
        appliedFilters.add(filterKey);
      }

      if (blocked) break;
    }

    // If blocked (missing property), block the ENTIRE query
    if (blocked) {
      const allMembers = [
        ...getColumnsArray(query),
        ...(query.timeDimensions || []).map((td) => td?.dimension),
      ].filter((m) => typeof m === "string");
      // With nothing to attach the sentinel to, the query would run unfiltered.
      if (allMembers.length === 0) {
        throw new Error("403: You have no access to this data");
      }
      query.filters = [
        {
          member: allMembers[0],
          operator: "equals",
          values: ["__blocked_by_access_control__"],
        },
      ];
      return query;
    }
  }

  return query;
};

export default queryRewrite;
