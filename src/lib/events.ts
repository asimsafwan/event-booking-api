import type { PoolClient } from "pg";
import { one } from "./db";
import { forbidden, notFound } from "./http";

export const EVENT_COLUMNS = `e.id, e.organizer_id, e.title, e.description, e.venue, e.starts_at, e.ends_at,
  e.capacity, e.seats_available, e.price_cents, e.status, e.version, e.created_at, e.updated_at`;

export interface EventRow {
  id: string;
  organizer_id: string;
  title: string;
  description: string;
  venue: string;
  starts_at: Date;
  ends_at: Date | null;
  capacity: number;
  seats_available: number;
  price_cents: number;
  status: "published" | "cancelled";
  version: number;
  created_at: Date;
  updated_at: Date;
}

/**
 * Loads an event the organizer is about to change, row-locked for the rest
 * of the transaction. 404 if it does not exist, 403 if it belongs to
 * another organizer.
 */
export async function lockOwnEvent(client: PoolClient, eventId: string, organizerId: string) {
  const { rows } = await client.query<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM events e WHERE e.id = $1 FOR UPDATE`,
    [eventId],
  );
  const event = rows[0];
  if (!event) throw notFound("Event not found");
  if (event.organizer_id !== organizerId) throw forbidden("You can only manage your own events");
  return event;
}

/** Same ownership check without a lock, for read-only organizer views. */
export async function getOwnEvent(eventId: string, organizerId: string) {
  const event = await one<EventRow>(`SELECT ${EVENT_COLUMNS} FROM events e WHERE e.id = $1`, [eventId]);
  if (!event) throw notFound("Event not found");
  if (event.organizer_id !== organizerId) throw forbidden("You can only manage your own events");
  return event;
}

/** Escapes LIKE/ILIKE wildcards so user input is matched literally. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export function encodeCursor(startsAt: Date, id: string): string {
  return Buffer.from(JSON.stringify([startsAt.toISOString(), id])).toString("base64url");
}

export function decodeCursor(cursor: string): [string, string] | null {
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(v) && v.length === 2 && !Number.isNaN(Date.parse(v[0])) && typeof v[1] === "string") {
      return [v[0], v[1]];
    }
  } catch {}
  return null;
}
