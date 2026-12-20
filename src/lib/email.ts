import { Resend } from "resend";
import nodemailer, { type Transporter } from "nodemailer";

/**
 * Two interchangeable providers:
 *  - "smtp":   Gmail (or any SMTP server). No domain needed; mail is sent by
 *              Gmail itself from SMTP_USER, so it lands in inboxes. Used when
 *              SMTP_PASSWORD is set.
 *  - "resend": Resend's HTTP API; needs a verified sending domain.
 * EMAIL_PROVIDER forces one or the other.
 */
export function emailProvider(): "smtp" | "resend" {
  const forced = process.env.EMAIL_PROVIDER;
  if (forced === "smtp" || forced === "resend") return forced;
  return process.env.SMTP_PASSWORD ? "smtp" : "resend";
}

export interface OutgoingEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Resend de-duplicates sends with the same key for 24h (SMTP has no equivalent; email_log covers it). */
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

/** The provider refused this one recipient (e.g. no such mailbox). Other emails can still go out. */
export class RecipientRejectedError extends Error {}

/**
 * Thrown when a batch was only partly sent (SMTP sends one message at a
 * time). providerIds[i] is set for every email that did go out, so the
 * caller can mark those sent and a retry does not send them twice.
 */
export class PartialBatchError extends Error {
  constructor(
    public cause: Error,
    public providerIds: (string | null)[],
  ) {
    super(cause.message);
  }
  get retryAfterSeconds() {
    return this.cause instanceof RetryableEmailError ? this.cause.retryAfterSeconds : 60;
  }
}

export async function sendEmail(mail: OutgoingEmail): Promise<{ id: string }> {
  return emailProvider() === "smtp" ? smtpSend(mail) : resendSend(mail);
}

/**
 * Sends up to 100 emails. Resend does it in one HTTP call (batch API), so
 * notifying 1,000 customers is 10 requests, far below its rate limit. SMTP
 * reuses one pooled, authenticated connection for the whole batch.
 *
 * Returns a provider id per email; null means that one recipient failed
 * permanently (e.g. the address does not exist) and the rest still went out.
 * A temporary failure stops the batch with a PartialBatchError so the queue
 * retries it later.
 */
export async function sendEmailBatch(mails: OutgoingEmail[], idempotencyKey: string): Promise<(string | null)[]> {
  if (mails.length === 0) return [];
  if (mails.length > 100) throw new Error("Batch limit is 100 emails");
  if (emailProvider() === "resend") return resendBatch(mails, idempotencyKey);

  const ids: (string | null)[] = mails.map(() => null);
  for (let i = 0; i < mails.length; i++) {
    try {
      ids[i] = (await smtpSend(mails[i])).id;
    } catch (err) {
      if (err instanceof RecipientRejectedError) {
        console.error(`[email] recipient rejected: ${err.message}`);
        continue; // only this address is bad: record it as failed and keep going
      }
      // anything else (bad credentials, provider down, rate limit) affects
      // every email: stop and let the queue retry the rest later
      if (ids.every((id) => id === null)) throw err;
      throw new PartialBatchError(err as Error, ids);
    }
  }
  return ids;
}

// ---------------------------------------------------------------- SMTP

let transport: Transporter | null = null;
function smtp(): Transporter {
  if (!transport) {
    const user = process.env.SMTP_USER?.trim();
    const pass = process.env.SMTP_PASSWORD;
    if (!user || !pass) throw new Error("SMTP_USER and SMTP_PASSWORD must be set");
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST ?? "smtp.gmail.com",
      port: Number(process.env.SMTP_PORT ?? 465),
      secure: Number(process.env.SMTP_PORT ?? 465) === 465,
      auth: { user, pass: pass.replace(/\s+/g, "") }, // Google shows app passwords in groups of 4
      pool: true, // keep the authenticated connection open between messages
      maxConnections: 2,
      connectionTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }
  return transport;
}

async function smtpSend(mail: OutgoingEmail): Promise<{ id: string }> {
  const user = process.env.SMTP_USER!.trim();
  try {
    const info = await smtp().sendMail({
      // Gmail only sends From the account itself (or its verified aliases)
      from: { name: process.env.EMAIL_FROM_NAME ?? "Event Booking", address: user },
      to: mail.to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      headers: { "X-Entity-Ref-ID": mail.idempotencyKey }, // stops Gmail threading unrelated emails
    });
    const rejected = info.rejected ?? [];
    if (rejected.length) throw Object.assign(new Error(`rejected: ${rejected.join(", ")}`), { responseCode: 550 });
    return { id: info.messageId };
  } catch (err) {
    throw classifySmtp(err as Error & { responseCode?: number; code?: string });
  }
}

function classifySmtp(err: Error & { responseCode?: number; code?: string }): Error {
  const code = err.responseCode ?? 0;
  const msg = `smtp ${code || err.code || "error"}: ${err.message}`;
  // 4xx = temporary (greylisting, rate limit); no code = network/timeout
  if (code >= 400 && code < 500) return new RetryableEmailError(msg, 60);
  // Gmail's sending quota answers 550 5.4.5: retryable, but not soon
  if (/5\.4\.5|daily user sending limit/i.test(err.message)) return new RetryableEmailError(msg, 3600);
  if (code === 0) return new RetryableEmailError(msg, 30);
  // bad credentials or auth required: a configuration problem, not this
  // email's fault. Retry slowly so mail goes out once the config is fixed.
  if (code === 535 || code === 534 || code === 530) {
    transport = null;
    return new RetryableEmailError(msg, 300);
  }
  // mailbox unavailable / not found / bad address: only this recipient
  if ([550, 551, 552, 553].includes(code)) return new RecipientRejectedError(msg);
  return new Error(msg);
}

// -------------------------------------------------------------- Resend

let resendClient: Resend | null = null;
function resend(): Resend {
  if (!resendClient) {
    const key = process.env.RESEND_API_KEY;
    if (!key) throw new Error("RESEND_API_KEY is not set");
    resendClient = new Resend(key);
  }
  return resendClient;
}

function resendFrom(): string {
  return process.env.RESEND_FROM_EMAIL ?? "Event Booking <onboarding@resend.dev>";
}

function classifyResend(error: { name?: string; message?: string; statusCode?: number | null }): Error {
  const status = error.statusCode ?? 0;
  const msg = `${error.name ?? "resend_error"}: ${error.message ?? "unknown"}`;
  if (status === 429 || error.name === "rate_limit_exceeded") return new RetryableEmailError(msg, 5);
  if (status >= 500 || status === 0) return new RetryableEmailError(msg, 30);
  return new Error(msg); // 4xx: bad address, unverified domain, ... retrying will not help
}

async function resendSend(mail: OutgoingEmail): Promise<{ id: string }> {
  const { data, error } = await resend().emails.send(
    { from: resendFrom(), to: mail.to, subject: mail.subject, html: mail.html, text: mail.text },
    { idempotencyKey: mail.idempotencyKey },
  );
  if (error || !data) throw classifyResend(error ?? { message: "no data returned" });
  return { id: data.id };
}

async function resendBatch(mails: OutgoingEmail[], idempotencyKey: string): Promise<string[]> {
  const { data, error } = await resend().batch.send(
    mails.map((m) => ({ from: resendFrom(), to: m.to, subject: m.subject, html: m.html, text: m.text })),
    { idempotencyKey },
  );
  if (error || !data) throw classifyResend(error ?? { message: "no data returned" });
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
