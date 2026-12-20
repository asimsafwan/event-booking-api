import { handleCallback } from "@vercel/queue";
import { processEventUpdated, type EventUpdatedMessage } from "@/lib/jobs";
import { retryPolicy } from "@/lib/queue-consumer";

// Background Task 2: email every customer who booked an event that changed.
// Invoked by Vercel Queues (topic "event-updated"), see vercel.json.
export const maxDuration = 300;

export const POST = handleCallback<EventUpdatedMessage>(
  async (message, metadata) => {
    const result = await processEventUpdated(message);
    console.log(
      `[queue] event-updated ${message.eventUpdateId} -> ${result.status} sent=${result.sent} skipped=${result.skipped} (delivery ${metadata.deliveryCount})`,
    );
  },
  { retry: retryPolicy, visibilityTimeoutSeconds: 300 },
);
