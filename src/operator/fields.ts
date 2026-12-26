// Small form helpers for the operator pages.
import { z } from "zod";
import { normalizePhone } from "../intake/normalize";
import type { Fields } from "./businesses";

// The same form, reading only fields named "<prefix><name>" (the new-business form holds the first location too).
export const prefixed = (f: Fields, prefix: string): Fields => ({
  get: (k) => f.get(prefix + k),
  all: (k) => f.all(prefix + k),
});

// Today's date (YYYY-MM-DD) for the operator, who works in New York. A form date later than this is in the future.
export const operatorToday = (now: Date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);

// The phone and/or email a customer gave, normalized as intake stores them (E.164, lower case). Adds to errors.
export function parseContact(f: Fields, errors: { phone?: string; email?: string }) {
  const rawPhone = f.get("phone").trim();
  const phone = rawPhone ? normalizePhone(rawPhone) : null;
  if (rawPhone && !phone) errors.phone = "Enter a valid US phone number.";
  const email = f.get("email").trim().toLowerCase();
  if (email && !z.email().safeParse(email).success) errors.email = "Enter a valid email address.";
  if (!rawPhone && !email) errors.phone = "Enter the customer's phone number, email or both.";
  return { phone: phone ?? undefined, email: email || undefined };
}

// A database error quotes the query's values; rethrow one that does not, so no phone number or email reaches the
// runtime log (CLAUDE.md, audit F-159-1).
export const quiet = (what: string) => (e: unknown) => {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null; // drizzle wraps the pg error as the cause
  const code = err?.cause?.code ?? err?.code;
  throw new Error(`${what} failed (${typeof code === "string" ? code : "unknown"})`);
};

// The confirmation after a redirect; only fixed messages, never echoed input.
const SAVED: Record<string, string> = {
  created: "Business added. It is in onboarding; nothing is sent to customers until it is switched to live.",
  business: "Business saved.",
  location: "Location saved.",
  login: "Login linked. The owner now sees this business when signed in.",
  loginAlready: "That login already reaches this business.",
  live: "The business is live. Review requests now go out inside texting hours.",
  paused: "The business is paused. No review requests go out until you resume it.",
  offboarded:
    "The business is offboarded. Review requests and owner emails have stopped, and its data is deleted within 30 days.",
  "signed-out": "Everyone is signed out of this business.",
  attestation: "Consent attestation recorded. Choose it when you upload this list.",
};
export const savedNotice = (key: string | null) => (key && Object.hasOwn(SAVED, key) ? SAVED[key] : null);
