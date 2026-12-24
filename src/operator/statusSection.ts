// The status part of an operator's business page (SPEC Flow 1 step 5, FR-20; moves in ./status.ts). Same page rules
// as the rest of the operator area: no scripts, every value escaped, same-origin form posts only.
import { field, input } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import { STATUS_MOVES, type BusinessStatus } from "./status";

export type StatusErrors = { form?: string; confirm?: string };

const form = (id: string, from: string, to: string, body: string) =>
  `<form method="post" action="/operator/businesses/${e(id)}/status"><input type="hidden" name="from" value="${e(
    from,
  )}"><input type="hidden" name="to" value="${e(to)}">${body}</form>`;

// Flow 1 steps 1 to 4, shown before the switch; the operator checks them. The app checks only the attestation, and
// only for a business that will text (./status.ts).
const GO_LIVE_CHECKLIST = [
  "The owner's signed consent attestation is recorded here (Kindword checks this one if a location has a texting number), and the opt-in, SMS terms and privacy pages are published (Texting registration, under Locations, has their addresses).",
  "The business's 10DLC brand and campaign are approved, or you have agreed with the owner to start by email only until they are.",
  "The owner's Google Business Profile is connected, or the manual fallback is set up.",
  "The written authorization to reply on Google is on record: the owner signed up here and confirmed their email, or a login is linked with its reference. A login can't be linked after the switch, and without one no reply can be posted.",
  "A first customer list is loaded, a test request reached the owner's own email (Send a test request, under Locations) and phone (Kindword cannot send the test text yet), and the owner can sign in.",
];

const MOVE: Record<string, { title: string; text: string; button: string; primary: boolean }> = {
  live_from_onboarding: {
    title: "Switch to live",
    text: "Review requests start going out to this business's customers: a text to customers with consent, only between 9 a.m. and 8 p.m. in each location's time zone, and an email to everyone else. Before you switch, check that:",
    button: "Switch to live",
    primary: true,
  },
  paused: {
    title: "Pause",
    text: "Review requests and reminders stop going out until you resume. Customer lists keep importing and reviews are still read, but new reviews get no reply draft until you resume; drafts already waiting stay in the owner's inbox.",
    button: "Pause business",
    primary: false,
  },
  live_from_paused: {
    title: "Resume",
    text: "Review requests, reminders and reply drafts start again. A request or reminder that can no longer go out within 72 hours of when it was due is skipped.",
    button: "Resume business",
    primary: true,
  },
};

export function statusSection(b: { id: string; name: string; status: string }, errors: StatusErrors = {}) {
  const from = b.status as BusinessStatus;
  const moves = STATUS_MOVES[from] ?? [];
  if (!moves.length) return "";
  const parts = moves
    .filter((to) => to !== "offboarded")
    .map((to) => {
      const m = MOVE[to === "live" ? `live_from_${from}` : to];
      if (!m) return "";
      const list =
        to === "live" && from === "onboarding"
          ? `<ul>${GO_LIVE_CHECKLIST.map((x) => `<li>${e(x)}</li>`).join("")}</ul>`
          : "";
      return `<h2>${e(m.title)}</h2><p>${e(m.text)}</p>${list}${form(
        b.id,
        from,
        to,
        `<button type="submit"${m.primary ? ' class="primary"' : ""}>${e(m.button)}</button>`,
      )}`;
    })
    .join("");
  const offboard = moves.includes("offboarded")
    ? `<h2>Offboard</h2><p>Every review request, reminder and owner email stops (a customer who opts out still gets the confirmation), customer lists and the Google Sheet are no longer read, and Google reviews are no longer checked. Everyone signed in for this business is signed out, including from their Kindword account on every device. Within 30 days everything for this business is deleted except opt-outs, consent records and the audit log; an owner login also linked to another business moves there. The business becomes read-only here and cannot be switched back. Kindword does not yet revoke its Google access: remove that from the owner's Business Profile by hand.</p>${form(
        b.id,
        from,
        "offboarded",
        `${field("offboard-confirm", "Business name", input("confirm", "text", "", ' required autocomplete="off"'), {
          hint: `Type ${b.name} to offboard this business and delete its data in 30 days.`,
          error: errors.confirm,
        })}<button type="submit">Offboard business</button>`,
      )}`
    : "";
  return `<div id="status">${parts}${offboard}</div>`;
}
