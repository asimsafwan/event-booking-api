import { Resend } from "resend";

let client: Resend | null = null;
function resend(): Resend {
  if (!client) {
    const key = process.env.RESEND_API_KEY;
    if (!key) throw new Error("RESEND_API_KEY is not set");
    client = new Resend(key);
  }
  return client;
}

export interface OutgoingEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Resend de-duplicates sends with the same key for 24h. */
  idempotencyKey: string;
}

/** Thrown for errors worth retrying (rate limits, provider outages). */
export class RetryableEmailError extends Error {
  constructor(
    message: string,
    public retryAfterSeconds = 30,
  ) {
    super(message);
  }
}

function from(): string {
  return process.env.RESEND_FROM_EMAIL ?? "Event Booking <onboarding@resend.dev>";
}

function classify(error: { name?: string; message?: string; statusCode?: number | null }): Error {
  const status = error.statusCode ?? 0;
  const msg = `${error.name ?? "resend_error"}: ${error.message ?? "unknown"}`;
  if (status === 429 || error.name === "rate_limit_exceeded") return new RetryableEmailError(msg, 5);
  if (status >= 500 || status === 0) return new RetryableEmailError(msg, 30);
  return new Error(msg); // 4xx: bad address, unverified domain, ... retrying will not help
}

export async function sendEmail(mail: OutgoingEmail): Promise<{ id: string }> {
  const { data, error } = await resend().emails.send(
    { from: from(), to: mail.to, subject: mail.subject, html: mail.html, text: mail.text },
    { idempotencyKey: mail.idempotencyKey },
  );
  if (error || !data) throw classify(error ?? { message: "no data returned" });
  return { id: data.id };
}

/**
 * Sends up to 100 emails in one HTTP call (Resend's batch API). The event
 * update fan-out uses this, so notifying 1,000 customers is 10 requests
 * instead of 1,000, which keeps it far below the provider's rate limit.
 */
export async function sendEmailBatch(
  mails: OutgoingEmail[],
  idempotencyKey: string,
): Promise<string[]> {
  if (mails.length === 0) return [];
  if (mails.length > 100) throw new Error("Resend batch limit is 100 emails");
  const { data, error } = await resend().batch.send(
    mails.map((m) => ({ from: from(), to: m.to, subject: m.subject, html: m.html, text: m.text })),
    { idempotencyKey },
  );
  if (error || !data) throw classify(error ?? { message: "no data returned" });
  return data.data.map((d) => d.id);
}

// ---------------------------------------------------------------- templates

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtDate(d: Date | string): string {
  return new Date(d).toLocaleString("en-US", {
    dateStyle: "full",
    timeStyle: "short",
    timeZone: "UTC",
  }) + " UTC";
}

function fmtMoney(cents: number): string {
  return cents === 0 ? "Free" : `$${(cents / 100).toFixed(2)}`;
}

function layout(title: string, body: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f5f5f4;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#1c1917">
<div style="max-width:560px;margin:0 auto;padding:32px 20px">
<div style="background:#fff;border-radius:12px;padding:28px;border:1px solid #e7e5e4">
<h1 style="font-size:20px;margin:0 0 16px">${escapeHtml(title)}</h1>${body}
</div>
<p style="font-size:12px;color:#78716c;text-align:center;margin-top:16px">Event Booking API demo</p>
</div></body></html>`;
}

function row(label: string, value: string): string {
  return `<tr><td style="padding:6px 0;color:#78716c;width:120px">${escapeHtml(label)}</td><td style="padding:6px 0">${escapeHtml(value)}</td></tr>`;
}

export interface BookingEmailData {
  customerName: string;
  bookingId: string;
  quantity: number;
  unitPriceCents: number;
  event: { title: string; venue: string; starts_at: Date | string };
}

export function bookingConfirmationEmail(d: BookingEmailData) {
  const total = fmtMoney(d.quantity * d.unitPriceCents);
  const subject = `Booking confirmed: ${d.event.title}`;
  const html = layout(
    "Your booking is confirmed",
    `<p>Hi ${escapeHtml(d.customerName)}, you're going to <strong>${escapeHtml(d.event.title)}</strong>.</p>
<table style="width:100%;border-collapse:collapse;font-size:14px">
${row("When", fmtDate(d.event.starts_at))}
${row("Where", d.event.venue)}
${row("Tickets", String(d.quantity))}
${row("Total", total)}
${row("Booking ID", d.bookingId)}
</table>`,
  );
  const text = `Hi ${d.customerName}, your booking is confirmed.

Event: ${d.event.title}
When: ${fmtDate(d.event.starts_at)}
Where: ${d.event.venue}
Tickets: ${d.quantity}
Total: ${total}
Booking ID: ${d.bookingId}`;
  return { subject, html, text };
}

export interface ChangeLine {
  field: string;
  from: unknown;
  to: unknown;
}

const FIELD_LABELS: Record<string, string> = {
  title: "Title",
  description: "Description",
  venue: "Venue",
  starts_at: "Starts",
  ends_at: "Ends",
  capacity: "Capacity",
  price_cents: "Price",
  status: "Status",
};

function fmtValue(field: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (field === "starts_at" || field === "ends_at") return fmtDate(String(v));
  if (field === "price_cents") return fmtMoney(Number(v));
  return String(v);
}

export function eventUpdatedEmail(d: {
  customerName: string;
  event: { title: string; venue: string; starts_at: Date | string; status: string };
  changes: ChangeLine[];
}) {
  const cancelled = d.event.status === "cancelled";
  const subject = cancelled
    ? `Cancelled: ${d.event.title}`
    : `Update to ${d.event.title}`;
  const lines = d.changes
    .filter((c) => c.field !== "capacity") // capacity is internal to the organizer
    .map((c) => ({
      label: FIELD_LABELS[c.field] ?? c.field,
      from: fmtValue(c.field, c.from),
      to: fmtValue(c.field, c.to),
    }));
  const html = layout(
    cancelled ? "This event has been cancelled" : "An event you booked has changed",
    `<p>Hi ${escapeHtml(d.customerName)}, the organizer of <strong>${escapeHtml(d.event.title)}</strong> ${
      cancelled ? "has cancelled it." : "made these changes:"
    }</p>
<table style="width:100%;border-collapse:collapse;font-size:14px">
<tr><th align="left" style="padding:6px 0;color:#78716c">What</th><th align="left" style="color:#78716c">Was</th><th align="left" style="color:#78716c">Now</th></tr>
${lines
  .map(
    (l) =>
      `<tr><td style="padding:6px 0">${escapeHtml(l.label)}</td><td style="padding:6px 0;color:#78716c;text-decoration:line-through">${escapeHtml(l.from)}</td><td style="padding:6px 0"><strong>${escapeHtml(l.to)}</strong></td></tr>`,
  )
  .join("\n")}
</table>
<p style="font-size:14px;margin-top:16px">Current details: ${escapeHtml(fmtDate(d.event.starts_at))} at ${escapeHtml(d.event.venue)}.</p>`,
  );
  const text = `Hi ${d.customerName}, the organizer of "${d.event.title}" ${
    cancelled ? "has cancelled it." : "made these changes:"
  }

${lines.map((l) => `- ${l.label}: ${l.from} -> ${l.to}`).join("\n")}

Current details: ${fmtDate(d.event.starts_at)} at ${d.event.venue}.`;
  return { subject, html, text };
}
