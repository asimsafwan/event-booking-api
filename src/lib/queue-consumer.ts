import { PartialBatchError, RetryableEmailError } from "./email";

const MAX_DELIVERIES = 8;

/**
 * Shared retry policy for both consumers.
 * - Provider rate limits / outages: retry after the hinted delay.
 * - Anything else: exponential backoff, 10s -> 20s -> ... capped at 10 min.
 * - After MAX_DELIVERIES the message is acknowledged so a poison message
 *   cannot retry forever; email_log keeps the row as 'failed' for follow-up.
 */
export function retryPolicy(error: unknown, metadata: { deliveryCount: number; messageId: string; topicName: string }) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    `[queue] ${metadata.topicName} ${metadata.messageId} delivery ${metadata.deliveryCount} failed: ${message}`,
  );
  if (metadata.deliveryCount >= MAX_DELIVERIES) return { acknowledge: true as const };
  if (error instanceof RetryableEmailError || error instanceof PartialBatchError) {
    // jitter spreads a burst of rate-limited messages out instead of retrying in lockstep
    return { afterSeconds: error.retryAfterSeconds + Math.floor(Math.random() * 10) };
  }
  return { afterSeconds: Math.min(600, 2 ** metadata.deliveryCount * 5) };
}
