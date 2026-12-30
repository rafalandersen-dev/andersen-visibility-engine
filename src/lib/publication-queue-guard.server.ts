import { activeRow } from "./schedule-booking.server";
import { instantKey } from "./schedule-instant";
import { PublishNotPossibleError } from "./publish-outcome";

type Scope = { projectId: string; assetId: string };
export type PublicationBooking = { queueId: string; publishAt: string; claimedAt: string };

// The booking can commit without the editor ever receiving a receipt. A missing
// schedule in the workspace is not permission to write to a customer's site.
export async function assertManualQueueClear(owner: string, { projectId, assetId }: Scope) {
  if (owner && projectId && assetId) {
    try {
      if ((await activeRow(owner, { projectId, assetId })) === undefined) return;
    } catch {
      // The client must not mark the article as a failed send on an uncertain read.
    }
  }
  throw new PublishNotPossibleError("schedule_unconfirmed");
}

export function bookingHold() {
  return Object.assign(
    new PublishNotPossibleError(
      "Milo could not confirm the scheduled publication. Review the booking before sending.",
    ),
    { publicationHold: true },
  );
}

// A previously valid claim can disappear during approval or a custom draft send.
// Only the exact row still in progress can authorise a connector write.
export async function assertPublishingBooking(
  owner: string,
  scope: Scope,
  booking: PublicationBooking,
) {
  const slot = instantKey(booking.publishAt);
  const claim = instantKey(booking.claimedAt);
  if (slot === null || claim === null) throw bookingHold();
  try {
    const row = await activeRow(owner, scope, "claim");
    if (
      row?.status === "publishing" &&
      row.id === booking.queueId &&
      instantKey(row.publish_at) === slot &&
      "claimed_at" in row &&
      typeof row.claimed_at === "string" &&
      instantKey(row.claimed_at) === claim
    )
      return;
  } catch {
    // No implicit retry or provider call on an uncertain read.
  }
  throw bookingHold();
}
