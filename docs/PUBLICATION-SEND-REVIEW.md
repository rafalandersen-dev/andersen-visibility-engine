# Recovering an uncertain publication

This procedure covers the service-side hold in `20261228160000_publication_send_holds.sql`. A successful connector receipt records what the website reported. It cannot prove the public page contains the approved text.

## Rollout

1. Deploy the application that records the destination binding in each publication snapshot and parks a refused queue row for review. Check the running version and let older requests drain. An older client cannot supply the new binding.
2. Check aggregate counts of pending, publishing and review-required work, unresolved evidence and older CMS receipts. Identify affected active work through the owner before changing its behavior. Preserve all prior evidence and schedules. Confirm the application database has the existing approval, evidence, queue and workspace functions and a recovery plan.
3. Exercise two competing database sessions with synthetic data. Only one attempt may start. A second request with a new UUID must wait and return false. A skipped test leaves this prerequisite open.
4. Apply the forward migration as one transaction after review. Verify service-only privileges, the trigger and the original six-argument entry point. Check the same counts again. Do not send customer content to test the change.

## Review a held attempt

- Leave the item on hold. Sign in as its owner and compare the saved title, body, destination, connector object, version and time to the original website and its delivery history. Review both draft and live writes. A missing page, a timeout or an expired queue lease alone cannot prove absence.
- For a confirmed live result, verify the actual page body and original target. Restore any missing identity in the workspace only after verifying it separately. WordPress needs the original site, object type and post ID. Shopify needs the original shop, blog and article ID. A legacy CMS receipt without a target binding requires independent evidence. For custom sites confirm that the website still updates the same object by project and asset.
- For confirmed absence, verify that there was no write or later queued action. When there is uncertainty, keep the hold. Do not infer success from a reply or infer absence from a lack of traffic.
- Keep a private verification record linked by a fresh review UUID. The service-only `review_publication_send` operation records a human decision. It does not inspect the website. Derive the actor from the authenticated owner. Check the original attempt ID, outcome, snapshot hash, current workspace revision, original target, body hash, current binding, and recent verification time. The review must follow the attempt, and any unfinished attempt must be at least 15 minutes old. The check must be within two hours. Resolve multiple outstanding attempts individually.
- Recheck the audit entry and obtain a fresh version approval before scheduling any new action. The review does not publish, alter a draft, remove a historical record or initiate a retry.

## If checks fail

Keep the compatible application in place and stop new sends on the affected project while investigating. Retain the evidence, review history and holds. Avoid reverting to code that can replay an uncertain write. A queue marked for review reserves its slot and requires a separate owner decision.
