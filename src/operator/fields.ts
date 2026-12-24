// Small form helpers for the operator pages.
import type { Fields } from "./businesses";

// The same form, reading only fields named "<prefix><name>" (the new-business form holds the first location too).
export const prefixed = (f: Fields, prefix: string): Fields => ({
  get: (k) => f.get(prefix + k),
  all: (k) => f.all(prefix + k),
});

// Today's date (YYYY-MM-DD) for the operator, who works in New York. A form date later than this is in the future.
export const operatorToday = (now: Date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);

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
