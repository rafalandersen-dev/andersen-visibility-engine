# Scheduling provenance rehearsal

These scripts run in an isolated PGlite test. They are outside the migration directory. No customer data, live database, scheduler, connector or notification is used.

## What the receipt proves

A successful booking records two independent facts. The first is which server function admitted the slot. The second is the project's preparation setting when the slot was booked. Neither fact establishes who originally approved the content, whether the setting existed at an earlier date or whether a particular person clicked a button.

| Booking function              | Saved preparation                         | Effect of a later switch to Review, disabling preparation or pausing its engine             |
| ----------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| schedule_approved_publication | Manual, Review, Autopilot or unclassified | The explicit booking remains subject to normal approval, version and live permission checks |
| arm_scheduler_publication     | Autopilot only                            | The original automatic booking cannot initiate a new send, even after re-enabling           |

Disabled preparation maps to Manual. An absent configuration defaults to Manual and an enabled configuration with no mode defaults to Review, following the application. Malformed settings remain unclassified. The separate project field publishMode and retired values retain their existing meaning. Monthly and weekly engines use the same automatic booking function.

The two original service-only function bodies move intact into a private schema. Their public signatures stay unchanged. A private transaction marker can be consumed only by the matching insert. The resulting fact stays bound to owner, project, asset, slot and queue ID. A withdrawal adds a separate record. The scripts do not rewrite existing bookings or infer provenance for historical rows.

The evidence trigger checks the publishing row before any send. It records admission and savedPreparation under snapshot.scheduledOrigin. It rejects a supplied origin and an unstamped request for the same asset while its slot is publishing. The paired worker must supply scheduledQueueId and route an evidence refusal to review. Booking and claim are separate from sending. The automatic slot remains visible until the runner parks it or the owner cancels or replaces it. A switch cannot recall a send that was already admitted.

## Offline verification

From this checkout run the isolated test.

```sh
node_modules/.bin/vitest run scripts/scheduled-origin/scheduled-origin.test.ts
```

In a separate checkout with the companion scripts/scheduled-version/stage.sql and its matching worker, run the same cases against both SQL layers.

```sh
MILO_TEST_SCHEDULED_VERSION=1 node_modules/.bin/vitest run scripts/scheduled-origin/scheduled-origin.test.ts
```

The version layer goes first. The origin layer is rolled back first. The tests use the real service-role admission, claim, grant and evidence functions and a synthetic clock. They stop at evidence admission. They do not operate external services. PGlite serializes statements, so the results do not verify hosted concurrent transactions or API schema caching.

## Rollback boundaries

Use only a disposable isolated database. Stop scheduling, claims and workers before testing the paired scripts. Both stage.sql and rollback.sql abort if any pending or publishing row exists. A refused transaction must be rolled back. The rollback restores the original service RPCs and drops the private experimental metadata. Existing queue rows, workspace contents and evidence snapshots remain. Production readiness still requires a matched worker, hosted role and schema verification, concurrent admission tests and an independent rollout decision.
