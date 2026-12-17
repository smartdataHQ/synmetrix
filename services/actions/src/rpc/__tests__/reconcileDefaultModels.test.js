import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import yaml from "js-yaml";

import handler from "../reconcileDefaultModels.js";
import reconcileTeam from "../reconcileTeamDefaultModels.js";
import { resolveRpcMethod } from "../../utils/rpcGuard.js";

const UUID = (n) => `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}`;

const CONFIG = {
  templateDatasourceId: UUID("1"),
  systemUserId: UUID("2"),
  targetDatasourceName: "Semantic Events",
  canaryTeamIds: [],
  // threshold 1 = never halt: these tests exercise per-team ISOLATION
  // (FR-018), not the halt policy — with 3 teams the hashed cohorts are
  // near-singletons and any failure would otherwise trip the halt.
  haltThreshold: 1,
  cohorts: 4,
  driftProbes: [],
  cronSecret: "cron-s3cret",
};

const TEAMS = [
  { id: "team-a", name: "a.is", settings: { partition: "a.is" } },
  { id: "team-b", name: "b.is", settings: { partition: "b.is" } },
  { id: "team-c", name: "c.is", settings: { partition: "c.is" } },
];

const TEMPLATES = {
  templateChecksum: "tpl-1",
  templates: [
    { name: "semantic_events", fileName: "semantic_events.yml", code: "cubes: []", checksum: "tpl-1" },
  ],
};

const fakeReporter = () => {
  const state = { appended: [], finalized: null, started: null, cohorts: [] };
  return {
    state,
    resolveActiveRun: async () => ({ run: null, stale: false }),
    startRun: async (fields) => {
      state.started = fields;
      return { id: "run-1", status: "running", ...fields };
    },
    appendOutcome: async (runId, outcome) => {
      state.appended.push({ runId, outcome });
    },
    heartbeat: async () => {},
    updateCohortState: async (runId, cohortState) => {
      state.cohorts.push(cohortState);
    },
    finalizeRun: async (runId, payload) => {
      state.finalized = { runId, ...payload };
    },
  };
};

const baseDeps = (reporter, overrides = {}) => ({
  loadConfig: () => CONFIG,
  reporter,
  ensureSystemUser: async () => {},
  fetchTemplates: async () => TEMPLATES,
  listTeams: async () => TEAMS,
  reconcileOneTeam: async (team) => [
    { team_id: team.id, template: "semantic_events", result: "updated" },
  ],
  isAdmin: async () => false,
  ...overrides,
});

describe("reconcileDefaultModels RPC (fleet orchestrator)", () => {
  it("rejects callers without the cron secret or portal-admin rights (403)", async () => {
    const reporter = fakeReporter();
    const res = await handler({}, { trigger: "manual" }, {}, baseDeps(reporter));

    assert.equal(res.error, true);
    assert.equal(res.status, 403);
    assert.equal(reporter.state.started, null, "no run row created");
  });

  it("keeps audit retention scheduled without scheduling any profiling", () => {
    const metadata = new URL("../../../../hasura/metadata/cron_triggers.yaml", import.meta.url);
    const triggers = yaml.load(readFileSync(metadata, "utf8"));
    const profilingMethods = [
      "reconcileDefaultModels",
      "reconcileTeamDefaultModels",
      "profileTable",
      "smartGenSchemas",
    ];
    assert.ok(triggers.some((t) => t.name === "audit_logs_retention_90d"));
    for (const { name, webhook } of triggers) {
      assert.notEqual(name, "reconcile_default_models");
      const { methodName } = resolveRpcMethod(webhook.split("/").at(-1));
      assert.ok(!profilingMethods.includes(methodName), webhook);
    }
  });

  it("acknowledges old cron deliveries without checking leases, reading data or starting workers", async () => {
    const calls = [];
    const reporter = fakeReporter();
    const track = (name, result) => async () => {
      calls.push(name);
      return result;
    };
    reporter.resolveActiveRun = track("lease", { run: null });
    const deps = baseDeps(reporter, {
      ensureSystemUser: track("system user"),
      fetchTemplates: track("templates", TEMPLATES),
      listTeams: track("teams", TEAMS),
      captureDrift: track("drift", null),
      reconcileOneTeam: track("worker", []),
    });
    for (const input of [
      { trigger: "schedule" },
      { name: "reconcile_default_models", payload: { trigger: "schedule" } },
      { trigger: "schedule", dryRun: true },
      { trigger: "manual", scheduled_time: "2026-12-17T20:00:00Z" },
      {},
      undefined,
    ]) {
      const res = await handler(null, input, { "x-actions-cron-secret": CONFIG.cronSecret }, deps);
      assert.deepEqual(calls, []);
      assert.equal(res.status, "noop");
      assert.equal(res.reason, "scheduled_profiling_disabled");
      assert.equal(res.runId, null);
      assert.equal(reporter.state.started, null);
    }
  });

  it("still requires authorization for scheduled calls", async () => {
    const res = await handler(null, { trigger: "schedule" }, {}, baseDeps(fakeReporter()));
    assert.equal(res.status, 403);
  });

  it("accepts retired deliveries without requiring a configured datasource or system user", async (t) => {
    const originalEnv = process.env;
    t.after(() => { process.env = originalEnv; });
    process.env = { ACTIONS_CRON_SECRET: CONFIG.cronSecret };
    const headers = { "x-actions-cron-secret": CONFIG.cronSecret };
    const event = { name: "reconcile_default_models", payload: { trigger: "schedule" } };

    for (const reconcile of [handler, reconcileTeam]) {
      assert.equal((await reconcile(null, event, headers)).status, "noop");
      assert.equal((await reconcile(null, event, {})).status, 403);
      const manual = await reconcile(null, { trigger: "manual", teamId: TEAMS[0].id }, headers);
      assert.equal(manual.code, "default_models_unconfigured");
    }
  });

  it("accepts an explicit manual run with the cron-secret header", async () => {
    const reporter = fakeReporter();
    const res = await handler(
      null,
      { trigger: "manual" },
      { "x-actions-cron-secret": "cron-s3cret" },
      baseDeps(reporter)
    );

    assert.ok(!res.error, JSON.stringify(res));
    assert.equal(res.runId, "run-1");
    assert.equal(reporter.state.started.trigger, "manual");
    assert.equal(res.totals.updated, TEAMS.length);
    assert.equal(res.status, "completed");
  });

  it("FR-018 fleet isolation: one team's worker failure never stops the others", async () => {
    const reporter = fakeReporter();
    const deps = baseDeps(reporter, {
      reconcileOneTeam: async (team) => {
        if (team.id === "team-b") {
          throw new Error("worker exploded mid-flight");
        }
        return [{ team_id: team.id, template: "semantic_events", result: "updated" }];
      },
    });

    const res = await handler(
      null,
      { trigger: "manual" },
      { "x-actions-cron-secret": "cron-s3cret" },
      deps
    );

    assert.equal(res.status, "completed");

    const appendedTeams = reporter.state.appended.map((a) => a.outcome.team_id).sort();
    assert.deepEqual(appendedTeams, ["team-a", "team-b", "team-c"]);

    const failed = reporter.state.appended.find((a) => a.outcome.team_id === "team-b");
    assert.equal(failed.outcome.result, "failed");
    assert.match(failed.outcome.reason, /worker exploded/);

    assert.equal(res.totals.updated, 2);
    assert.equal(res.totals.failed, 1);
    assert.equal(reporter.state.finalized.status, "completed");
  });

  it("returns already_running when a fresh run holds the lease", async () => {
    const reporter = fakeReporter();
    reporter.resolveActiveRun = async () => ({
      run: { id: "run-live" },
      stale: false,
    });

    const res = await handler(
      null,
      { trigger: "manual" },
      { "x-actions-cron-secret": "cron-s3cret" },
      baseDeps(reporter)
    );

    assert.equal(res.status, "already_running");
    assert.equal(res.runId, "run-live");
    assert.equal(reporter.state.started, null);
  });

  it("halts the rollout when a cohort's validation-failure rate exceeds the threshold (FR-010)", async () => {
    const reporter = fakeReporter();
    const deps = baseDeps(reporter, {
      loadConfig: () => ({ ...CONFIG, haltThreshold: 0.2 }),
      reconcileOneTeam: async (team) => [
        {
          team_id: team.id,
          template: "semantic_events",
          result: "failed",
          reason: "validation: Unknown dimension 'foo' in cube 'SemanticEvents'",
        },
      ],
    });

    const res = await handler(
      null,
      { trigger: "manual" },
      { "x-actions-cron-secret": "cron-s3cret" },
      deps
    );

    assert.equal(res.status, "halted");
    assert.equal(reporter.state.finalized.status, "halted");
    // the halt fired after the first failing cohort — the fleet was NOT drained
    const processedTeams = new Set(
      reporter.state.appended.map((a) => a.outcome.team_id)
    );
    assert.ok(
      processedTeams.size < TEAMS.length,
      `remaining cohorts untouched (processed ${processedTeams.size}/${TEAMS.length})`
    );
    assert.ok(reporter.state.cohorts.length > 0, "cohort_state persisted");
    assert.equal(reporter.state.cohorts.at(-1).failure_rate, 1);
  });

  it("environmental failures (config gaps, connectivity, pre-broken branches) never trip the halt", async () => {
    // only validation rejections of a FRESH candidate signal a bad rollout —
    // every other failure class writes nothing and says nothing about the
    // template's quality, so it must be reported but must not halt
    const environmental = [
      "no_partition",
      "target_datasource_unavailable",
      "Query failed: Error: default: Authentication failed",
      "probe timeout",
      "preexisting_invalid_branch: FILTER_PARAMS is not defined",
    ];
    let i = 0;
    const reporter = fakeReporter();
    const deps = baseDeps(reporter, {
      loadConfig: () => ({ ...CONFIG, haltThreshold: 0.2 }),
      reconcileOneTeam: async (team) => [
        {
          team_id: team.id,
          result: "failed",
          reason: environmental[i++ % environmental.length],
        },
      ],
    });

    const res = await handler(
      null,
      { trigger: "manual" },
      { "x-actions-cron-secret": "cron-s3cret" },
      deps
    );

    assert.equal(res.status, "completed", "fleet completes despite env failures");
    assert.equal(res.totals.failed, 3, "all failures still recorded");
  });

  it("still records an explicit template rollout with its optional snapshot", async () => {
    const reporter = fakeReporter();
    const snapshot = { "a.is": { row_count: 10, max_event_time: "2026-12-17" } };
    const res = await handler(
      null,
      { trigger: "template_publish" },
      { "x-actions-cron-secret": CONFIG.cronSecret },
      baseDeps(reporter, { captureDrift: async () => snapshot })
    );

    assert.equal(reporter.state.started.trigger, "template_publish");
    assert.deepEqual(reporter.state.started.driftSnapshot, snapshot);
    assert.equal(res.totals.updated, TEAMS.length);
  });

  it("dryRun computes outcomes without recording a run or probing for drift", async () => {
    const reporter = fakeReporter();
    let driftCalls = 0;
    const res = await handler(
      null,
      { trigger: "manual", dryRun: true },
      { "x-actions-cron-secret": "cron-s3cret" },
      baseDeps(reporter, { captureDrift: async () => ++driftCalls })
    );

    assert.equal(driftCalls, 0);
    assert.equal(reporter.state.started, null, "no run row");
    assert.equal(reporter.state.appended.length, 0, "no outcome writes");
    assert.equal(res.totals.updated, 3);
    assert.equal(res.dryRun, true);
  });
});

describe("single-team default models", () => {
  it("skips scheduled requests and preserves onboarding and manual retries", async () => {
    const calls = [];
    const reporter = {
      recordSingleTeamRun: async ({ trigger }) => {
        calls.push(trigger);
        return { runId: "run-1" };
      },
    };
    const deps = baseDeps(reporter, {
      getTeam: async () => {
        calls.push("lookup");
        return TEAMS[0];
      },
      reconcileOneTeam: async () => {
        calls.push("worker");
        return [];
      },
    });
    const run = (input) => reconcileTeam(
      null,
      { teamId: TEAMS[0].id, ...input },
      { "x-actions-cron-secret": CONFIG.cronSecret },
      deps
    );

    assert.equal((await run({ trigger: "schedule" })).status, "noop");
    assert.equal((await run({ payload: { trigger: "schedule" } })).status, "noop");
    assert.deepEqual(calls, []);

    await run({ trigger: "team_created" });
    await run({ trigger: "manual" });
    assert.deepEqual(calls, [
      "lookup", "worker", "team_created",
      "lookup", "worker", "manual",
    ]);
  });
});
