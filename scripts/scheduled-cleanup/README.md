# Interrupted and late publications

Isolated rehearsal on the app review branch. Do not merge or deploy. This combines the scheduled transition experiment with the newer app. All booking and connector data in the tests are invented.

## What this checks

- An interrupted send can finish long after the worker's deadline. The original cleanup endpoint returned an owner, article and error. The new service-only endpoint returns the original queue, project, time and claim identity directly from the update. It parks claims strictly older than 15 minutes. A missing endpoint stops this worker before it claims work. The original endpoint stays installed.
- Manual, weekly and monthly bookings save the returned queue ID with the editor’s scheduled time. An automatic booking uses a separate service-only function after activation. It returns the admitted UUID in the booking transaction, refuses missing or mismatched bindings and retains the original boolean endpoint for earlier callers. An error or receipt must still match the active booking before it can change the editor. The success path checks again on each workspace revision retry. A late successful publication can leave a receipt against the original attempt without clearing a newer booking.
- Queue completion checks the original owner, project, article, booking, scheduled time, publishing state and full-precision claim. A stale worker cannot count success without the database acknowledgement. Cleanup never releases a send hold or retries an uncertain delivery.
- Existing first sends created through earlier clients can lack a saved ID. Time and state alone cannot distinguish two such bookings at the same instant. An editor write is separate from the authoritative booking. A conflicting change may leave the editor out of sync. The worker requires an array of claimed rows before reporting a healthy empty queue. Hosted role permissions, API schema visibility and a real delivery are outside this rehearsal.

## Run

Use the repository's existing dependencies and run `node_modules/.bin/vitest run scripts/scheduled-cleanup/cleanup.test.ts scripts/scheduled-transition/transition.test.ts src/lib/scheduled-first-version.integration.test.ts src/lib/publish-cron.server.test.ts src/lib/publish-cron-http.test.ts src/lib/schedule-mirror.server.test.ts src/lib/scheduler-approval.server.test.ts`.

The tests create the temporary marker `milo_scheduled_cleanup_rehearsal` in the same session as installation and removal. The scripts accept only an isolated PGlite fixture or a local rehearsal cluster listening exclusively on a Unix socket under the expected temporary layout. Rollback checks the tag and removes only this experiment's function.

The GitHub Linux test in `src/lib/publication-send-holds-concurrency.test.ts` uses independent PostgreSQL sessions. It checks rollback, competing cleanup workers, retention of unresolved evidence and both commit orders between a delayed completion and cleanup. See the scheduled transition notes for the separate capture and activation constraints. No SQL in this directory belongs in automatic migrations.
