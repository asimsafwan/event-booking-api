import { z } from "zod";

const email = z.string().trim().toLowerCase().email().max(254);

export const signupSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email,
  password: z.string().min(8).max(128),
  role: z.enum(["organizer", "customer"]),
});

export const loginSchema = z.object({
  email,
  password: z.string().min(1).max(128),
});

const isoDate = z.iso.datetime({ offset: true }).transform((s) => new Date(s));

export const createEventSchema = z
  .object({
    title: z.string().trim().min(3).max(200),
    description: z.string().trim().max(5000).default(""),
    venue: z.string().trim().min(2).max(300),
    starts_at: isoDate,
    ends_at: isoDate.optional(),
    capacity: z.number().int().min(1).max(1_000_000),
    price_cents: z.number().int().min(0).max(100_000_000).default(0),
  })
  .refine((e) => e.starts_at.getTime() > Date.now(), {
    message: "starts_at must be in the future",
    path: ["starts_at"],
  })
  .refine((e) => !e.ends_at || e.ends_at > e.starts_at, {
    message: "ends_at must be after starts_at",
    path: ["ends_at"],
  });

export const updateEventSchema = z
  .object({
    title: z.string().trim().min(3).max(200),
    description: z.string().trim().max(5000),
    venue: z.string().trim().min(2).max(300),
    starts_at: isoDate,
    ends_at: isoDate.nullable(),
    capacity: z.number().int().min(1).max(1_000_000),
    price_cents: z.number().int().min(0).max(100_000_000),
  })
  .partial()
  .strict()
  .refine((u) => Object.keys(u).length > 0, { message: "Send at least one field to update" });

export const createBookingSchema = z.object({
  quantity: z.number().int().min(1).max(10).default(1),
});

export const listEventsQuery = z.object({
  q: z.string().trim().max(100).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
});
