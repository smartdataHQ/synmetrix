# Contract: Actions RPCs — Default Models

The Actions service exposes these RPCs at `POST /rpc/{method}`. The team provisioning hook and platform admins call them directly.

The [dispatcher](../../../services/actions/src/utils/rpcGuard.js) checks the configured action or cron secret. The three handlers also require either `x-actions-cron-secret` matching `ACTIONS_CRON_SECRET` or a portal admin verified by `isPortalAdmin`. Template ownership alone does not grant access. A request denied by the dispatcher returns HTTP 401. A request denied by the handler returns HTTP 403.

## POST /rpc/reconcileDefaultModels — fleet orchestrator

Platform admins can request a manual refresh or an explicit template rollout. Scheduled profiling is disabled.

Request:
```jsonc
{
  "trigger": "manual",          // required for a fleet run, or "template_publish" for an explicit rollout
  "dryRun": false,               // optional: compute outcomes, write nothing
  "cohortLimit": null            // optional: stop after N cohorts (manual canary inspection)
}
```

Response `200`:
```jsonc
{
  "runId": "uuid",
  "status": "completed",         // 'completed' | 'halted' | 'failed' | 'noop'
  "templateChecksum": "ab12...",
  "totals": { "updated": 12, "skipped_no_change": 480, "skipped_opt_out": 3,
               "skipped_collision": 1, "updated_skeleton": 2, "failed": 2 }
}
```

Traceability note: `dryRun` and `cohortLimit` are operational aids for FR-010 staged rollouts (inspect a canary's outcomes before letting the fleet proceed); they serve no other feature and MUST NOT grow further options.

Semantics:
- Only explicit `manual` and `template_publish` requests start a fleet run. Both process teams in cohorts, starting with the canary. Publishing a template alone does not start a rollout.
- Authorized calls with a missing or scheduled trigger, including old Hasura cron payloads, return HTTP 200 with `status: "noop"`, `reason: "scheduled_profiling_disabled"` and `runId: null`. They create no run and perform no profiling, even when the template datasource or system user is unconfigured.
- Configured drift probes can record a snapshot on an explicit fleet run. Dry runs skip this snapshot.
- Halts when a cohort's failure rate exceeds `DEFAULT_MODELS_HALT_THRESHOLD`; status `halted`, remaining teams untouched.
- A fleet run also returns `noop` when there are no templates.
- Concurrency guard: while another run has `status='running'`, responds HTTP 200 `{"status": "already_running", "runId": "<running run>"}`. **Stale-lease takeover**: a `running` row whose `heartbeat_at` is older than 10 minutes is abandoned (orchestrator crash) — it is marked `failed` (reason `stale_lease`) and the new run proceeds.
- Per-team outcomes are appended **atomically** via Hasura's jsonb `_append` update operator — never read-modify-write — so the concurrent per-team worker calls cannot lose outcomes.
- Errors follow the existing Actions `apiError` shape.

## POST /rpc/reconcileTeamDefaultModels — single team

**Callers**: `provision.js` after team creation (fire-and-forget); platform admin (retry after fixing a failure).
**Auth**: same as above (cron-secret header or portal admin).

Request:
```jsonc
{ "teamId": "uuid", "trigger": "team_created" }   // 'team_created' | 'manual'
```

Response `200`:
```jsonc
{
  "runId": "uuid",              // a single-team reconciliation_runs row
  "teamId": "uuid",
  "outcomes": [ { "template": "semantic_events", "result": "updated", "versionId": "uuid" } ]
}
```

Semantics: idempotently ensures the system user row exists (first-run bootstrap — `versions.user_id` FK), provisions the target datasource if absent (existing `provisionDefaultDatasources`), then reconciles all published templates for this one team. When the target datasource is absent AND unprovisionable (no `default-datasources.json` entry or missing secret env), the outcome is `failed` with reason `target_datasource_unavailable` — recorded, not thrown. Never staged (single team). Retry failed onboarding manually with this endpoint. Scheduled requests return `noop` before any team lookup.

## POST /rpc/getDefaultModelsReport — admin report (FR-017, SC-008)

**Auth**: same as above (cron-secret header or portal admin). Others → 403.

Request:
```jsonc
{ "runId": "uuid" }              // optional; omitted = latest run
```

Response `200`:
```jsonc
{
  "run": { "id": "...", "trigger": "manual", "status": "completed",
            "startedAt": "...", "finishedAt": "...", "templateChecksum": "ab12...",
            "cohortState": { "currentCohort": 4, "cohortsTotal": 4 } },
  "totals": { "updated": 12, "skipped_no_change": 480, "failed": 2, "...": 0 },
  "teamsBehind": [               // answers SC-008 directly
    { "teamId": "uuid", "teamName": "acme.is", "result": "failed",
      "reason": "validation: Unknown dimension 'foo' in cube 'SemanticEvents'" }
  ],
  "breakingChanges": [           // SC-003 companion: members the template update REMOVED/renamed
    { "teamId": "uuid", "template": "semantic_events",
      "removedMembers": ["SemanticEvents.checkout_step"] }   // computed via existing versionDiff
  ]
}
```

## Removing the old schedule

Deploy Actions and apply Hasura metadata to remove `reconcile_default_models`. Keep `audit_logs_retention_90d` enabled. The Actions guard also handles pending deliveries from old metadata.
