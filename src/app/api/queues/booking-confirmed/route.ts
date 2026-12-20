import { handleCallback } from "@vercel/queue";
import { processBookingConfirmation, type BookingConfirmedMessage } from "@/lib/jobs";
import { retryPolicy } from "@/lib/queue-consumer";

// Background Task 1: send the booking confirmation email.
// Invoked by Vercel Queues (topic "booking-confirmed"), see vercel.json.
export const POST = handleCallback<BookingConfirmedMessage>(
  async (message, metadata) => {
    const result = await processBookingConfirmation(message);
    console.log(
      `[queue] booking-confirmed ${message.bookingId} -> ${result.status} (delivery ${metadata.deliveryCount})`,
    );
  },
  { retry: retryPolicy, visibilityTimeoutSeconds: 60 },
);
