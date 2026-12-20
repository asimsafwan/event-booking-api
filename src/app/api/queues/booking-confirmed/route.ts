import { handleCallback } from "@vercel/queue";
import { processBookingConfirmation, type BookingConfirmedMessage } from "@/lib/jobs";
import { retryPolicy } from "@/lib/queue-consumer";

// Background Task 1: send the booking confirmation email.
// Invoked by Vercel Queues (topic "booking-confirmed"), see vercel.json.
export const POST = handleCallback<BookingConfirmedMessage>(
  async (message, metadata) => {
    const r = await processBookingConfirmation(message);
    console.log(
      `[queue] booking-confirmed ${r.found} booking(s): sent=${r.sent} skipped=${r.skipped} already_done=${r.already_done} (delivery ${metadata.deliveryCount})`,
    );
  },
  { retry: retryPolicy, visibilityTimeoutSeconds: 60 },
);
