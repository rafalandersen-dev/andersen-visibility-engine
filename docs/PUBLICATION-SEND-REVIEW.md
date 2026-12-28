# Recovering an uncertain publication

This procedure covers the service-side hold in `20261228160000_publication_send_holds.sql`. A successful connector receipt records what the website reported. It cannot prove the public page contains the approved text.

## Production verification on 28 December 2026

The application at [1597642](https://github.com/rafalandersen-dev/andersen-visibility-engine/commit/15976424e38450958a90d401ffbdfedb9b040e02) was live before activation. Its source fingerprint matched the reviewed application. The [migration tests](https://github.com/rafalandersen-dev/andersen-visibility-engine/actions/runs/52316791045) and [checks on main](https://github.com/rafalandersen-dev/andersen-visibility-engine/actions/runs/52318791646) each exercised a two-session PostgreSQL race in both environments. Only one attempt started.

The production ledger recorded version `20261228160000` once. The service permissions, seven function bodies, three protected tables, outcome trigger and history index matched the release. A read-only synthetic receipt check accepted the expected custom destination and rejected a different object, URL or endpoint. No publication was sent for verification.

## Rollout for a new environment

1. Deploy the application that records the destination binding in each publication snapshot and parks a refused queue row for review. Check the running version and let older requests drain. An older client cannot supply the new binding.
2. Check aggregate counts of pending, publishing and review-required work, unresolved evidence and older CMS receipts. Identify affected active work through the owner before changing its behavior. Preserve all prior evidence and schedules. Confirm the application database has the existing approval, evidence, queue and workspace functions and a recovery plan.
3. Exercise two competing database sessions with synthetic data. Only one attempt may start. A second request with a new UUID must wait and return false. A skipped test leaves this prerequisite open.
4. Apply the forward migration as one transaction after review. Verify service-only privileges, the trigger and the original six-argument entry point. Check the same counts again. Do not send customer content to test the change.

## Review a held attempt

- Leave the item on hold. Sign in as its owner and compare the saved title, body, destination, connector object, version and time to the original website and its delivery history. Review both draft and live writes. A missing page, a timeout or an expired queue lease alone cannot prove absence.
- For a confirmed live result, verify the actual page body and original target. Restore any missing identity in the workspace only after verifying it separately. WordPress needs the original site, object type and post ID. Shopify needs the original shop, blog and article ID. A legacy CMS receipt without a target binding requires independent evidence. For custom sites confirm that the website still updates the same object by project and asset.
- For confirmed absence, verify that there was no write or later queued action. When there is uncertainty, keep the hold. Do not infer success from a reply or infer absence from a lack of traffic.
- Keep a private verification record linked by a fresh review UUID. The service-only `review_publication_send` operation records a human decision. It does not inspect the website. Derive the actor from the authenticated owner. Check the original attempt ID, outcome, snapshot hash, current workspace revision, original target, body hash, current binding, and recent verification time. The review must follow the attempt, and any unfinished attempt must be at least 15 minutes old. The check must be within two hours. Resolve multiple outstanding attempts individually.
- Recheck the audit entry. If the editor still shows a current approval after review, the owner must withdraw it and approve the exact version again. An approval from before the review cannot release the hold. Confirm the new approval before scheduling any new action. The review does not publish, alter a draft, remove a historical record or initiate a retry.

## Failed CMS click with no attempt record

Only use this path if the original WordPress or Shopify account shows no draft or live write after all requests have drained. Check the original connector history, current binding, saved version and timestamp of the failed click. Keep a private verification record linked by a fresh UUID. Leave uncertain results blocked.

The service-only `review_publication_absence` operation requires an authenticated owner, a matching workspace revision and an independent verification within two hours. An existing connector identity, publication record or active schedule blocks this exception. A successful review withdraws the prior approval for that exact version. It preserves all timestamps and does not change the workspace, enqueue work or call a website.

Require a fresh approval from the owner after review. A delegate cannot renew it. Only a separate, deliberate first manual send with the reviewed binding and failure markers can use the exception. Its first evidence record consumes the exception. Review subsequent outcomes using the ordinary procedure above.

## If checks fail

Keep the compatible application in place and stop new sends on the affected project while investigating. Retain the evidence, review history and holds. Avoid reverting to code that can replay an uncertain write. A queue marked for review reserves its slot and requires a separate owner decision.
