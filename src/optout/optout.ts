// Opt-out handling (SPEC FR-8, Flow 2 step 4). Results, errors and audit rows carry IDs and codes only,
// never phone numbers, emails or message text.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { and, eq, inArray, isNull, not, or, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import {
  auditLog,
  businesses,
  channel,
  customers,
  locations,
  optOutConfirmations,
  reviewRequests,
  suppressionList,
  visits,
} from "../db/schema";
import { normalizePhone } from "../intake/normalize";
import { COMPLAINED_SOURCES, NOBODY_ASKED_SOURCES, notAnOptOut, withDeletionMark } from "./deletionBlock";
import { quiet } from "../operator/fields";
import type { SmsProvider } from "../sms/provider";
import { confirmationText, recordConfirmationText, recordSendError } from "./confirmations";

// The source of an opt-out the operator recorded by hand.
export const OPERATOR_SOURCE = "operator";
// The source of an opt-out a correction carried over (src/operator/customerCorrection.ts).
export const CARRIED_SOURCE = "correction";

type Channel = (typeof channel.enumValues)[number];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// Twilio's single-word keywords plus our own; matched as whole words so "stop please" and "STOP!!" count.
// A false positive costs one review request; a missed opt-out is TCPA exposure, so we err toward matching.
const KEYWORDS = new Set(["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "revoke", "optout"]);
const LONGEST = Math.max(...[...KEYWORDS].map((k) => k.length));

// FR-8 strips punctuation and spaces before matching, so a keyword split by them counts anywhere in the message:
// any run of adjacent whole words that joins into a keyword ("opt out", "un-subscribe me", "please s t o p").
// Only whole words are joined, so "I stopped by" and "nonstop" still don't match.
export function isOptOutMessage(body: string): boolean {
  const words = body
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  return words.some((_, i) => {
    let run = "";
    for (let j = i; j < words.length && run.length < LONGEST; j++) {
      run += words[j];
      if (KEYWORDS.has(run)) return true;
    }
    return false;
  });
}

const normalize = (ch: Channel, address: string) =>
  ch === "sms" ? (normalizePhone(address) ?? address) : address.trim().toLowerCase();

// Called before every send: true if the address is suppressed at this location or platform-wide.
export async function isSuppressed(
  locationId: string,
  ch: Channel,
  address: string,
  db: Pick<Db, "select"> = defaultDb,
) {
  const [row] = await db
    .select({ id: suppressionList.id })
    .from(suppressionList)
    .where(
      and(
        eq(suppressionList.channel, ch),
        eq(suppressionList.address, normalize(ch, address)),
        or(isNull(suppressionList.locationId), eq(suppressionList.locationId, locationId)),
      ),
    )
    .limit(1);
  return !!row;
}

// The opt-out figures (FR-17, FR-18) count people, not addresses (owner decision 2026-12-26), each at a location once:
// in the month or window of their first opt-out there. They read the audit log, because a suppression row's date moves
// when a STOP takes over an opt-out the operator recorded. An opt-out by someone already counted there carries REPEAT.
// A deletion request (FR-20) writes no opted_out row, so it is never counted.
export const REPEAT = "person=repeat";
export const countsAsPersonOptedOut = and(
  eq(auditLog.entity, "customer"),
  eq(auditLog.action, "opted_out"),
  sql`coalesce(${auditLog.detail}, '') not like ${`%;${REPEAT}`}`,
);

type Contact = { phone?: string; email?: string };

// Whether any of these addresses is opted out of messages at the location; a block left by a deletion or a
// correction is not an opt-out.
export async function anyOptedOut(tx: Tx, locationId: string, addresses: string[]) {
  const [hit] = await tx
    .select({ id: suppressionList.id })
    .from(suppressionList)
    .where(
      and(eq(suppressionList.locationId, locationId), inArray(suppressionList.address, addresses), not(notAnOptOut)),
    )
    .limit(1);
  return !!hit;
}

// The addresses given and those of the location's customers who have any of them, without the one being opted out.
export async function samePersonAddresses(tx: Tx, locationId: string, address: string, contact: Contact) {
  const given = [address, contact.phone, contact.email].filter((a) => !!a) as string[];
  const onFile = await tx
    .select({ phone: customers.normalizedPhone, email: customers.normalizedEmail })
    .from(customers)
    .where(
      and(
        eq(customers.locationId, locationId),
        or(inArray(customers.normalizedPhone, given), inArray(customers.normalizedEmail, given)),
      ),
    );
  return [...given, ...onFile.flatMap((c) => [c.phone, c.email])].filter((a): a is string => !!a && a !== address);
}

// Held to the end of the transaction. Also taken by a correction of the address (src/operator/customerCorrection.ts).
export const lockOptOut = (tx: Tx, locationId: string, ch: Channel, address: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`optout:${locationId}:${ch}:${address}`}))`);

// Adds the location row (if known) and the platform-wide row, marks the location's customer opted out, and audits.
// Returns true only the first time this location (or, with no location, the platform) records the opt-out,
// so a retried webhook or second STOP changes nothing and triggers no confirmation.
// source is kept with the opt-out; auditActor is who the audit row names, when that is more than the source.
// samePerson: the person's other address, when the caller was given both. The location's customer records link
// addresses as well.
export async function optOut(
  tx: Tx,
  locationId: string | null,
  ch: Channel,
  address: string,
  source: string,
  auditActor = source,
  samePerson: Contact = {},
) {
  // A row left only by a deletion request (FR-20) is not an earlier opt-out: the first STOP after it takes it over,
  // counts as new and gets its confirmation. The mark stays, so imports still refuse the customer. The same goes for a
  // row left by a correction, without a mark to keep.
  // Likewise the first STOP text after an opt-out the operator recorded by hand (src/operator/optOut.ts), which sent
  // nothing: Twilio or we confirm the STOP, so it must count as a text for the consent records (D-13).
  // And after one a correction carried over from the person's other address, which sent nothing to this one.
  const silent = [OPERATOR_SOURCE, CARRIED_SOURCE];
  const plainSilent = inArray(suppressionList.source, silent);
  const silentRow = or(plainSilent, inArray(suppressionList.source, silent.map(withDeletionMark)));
  // And any opt-out takes over a spam complaint, which stops emails only, or a bounce (./emailBlock.ts).
  const complained = inArray(suppressionList.source, COMPLAINED_SOURCES);
  const unmarked = or(plainSilent, complained, inArray(suppressionList.source, NOBODY_ASKED_SOURCES));
  const add = async (loc: string | null) =>
    (
      await tx
        .insert(suppressionList)
        .values({ locationId: loc, channel: ch, address, source })
        .onConflictDoUpdate({
          target: [suppressionList.locationId, suppressionList.channel, suppressionList.address],
          set: {
            source: sql`case when ${unmarked} then ${source}::text else ${withDeletionMark(source)}::text end`,
            createdAt: sql`now()`,
          },
          setWhere: or(notAnOptOut, complained, source === "customer_sms" ? silentRow : undefined),
        })
        .returning({ id: suppressionList.id })
    ).length > 0;
  // An opt-out already here that the row below takes over was the operator's. The lock makes two opt-outs of the same
  // address at one location take turns, so the later one sees the earlier.
  if (locationId) await lockOptOut(tx, locationId, ch, address);
  const hadOptedOut = !!locationId && (await anyOptedOut(tx, locationId, [address]));
  const isNew = locationId ? await add(locationId) : false;
  const platformNew = await add(null);
  const first = locationId ? isNew : platformNew;
  if (!first) return false;

  const addressCol = ch === "sms" ? customers.normalizedPhone : customers.normalizedEmail;
  const updated = locationId
    ? await tx
        .update(customers)
        .set({ optedOutAt: sql`coalesce(${customers.optedOutAt}, now())` })
        .where(and(eq(customers.locationId, locationId), eq(addressCol, address)))
        .returning({ id: customers.id })
    : [];
  // Read after the customer row is locked, so a STOP and an unsubscribe at the same moment count once.
  const repeat =
    !!locationId &&
    (hadOptedOut ||
      (await anyOptedOut(tx, locationId, await samePersonAddresses(tx, locationId, address, samePerson))));
  await tx.insert(auditLog).values({
    locationId,
    entity: "customer",
    entityId: updated[0]?.id ?? null,
    action: "opted_out",
    actor: auditActor,
    detail: `channel=${ch};scope=${locationId ? "location,platform" : "platform"}${repeat ? `;${REPEAT}` : ""}`,
  });
  return true;
}

export type InboundResult =
  { status: "rejected" | "ignored" } | { status: "opted_out"; confirmation: "sent" | "provider" | "none" };

export async function handleInboundSms(
  provider: SmsProvider,
  req: Request,
  db: Db = defaultDb,
): Promise<InboundResult> {
  const msg = await provider.parseInbound(req);
  if (!msg) return { status: "rejected" };
  if (!isOptOutMessage(msg.body)) return { status: "ignored" }; // HELP and everything else: Twilio's job or nothing
  const from = normalizePhone(msg.from);
  if (!from) return { status: "ignored" }; // not a US number, so never one we texted

  const { first, businessName, confirmationId } = await db.transaction(async (tx) => {
    const [loc] = await tx
      .select({ id: locations.id, businessName: businesses.name })
      .from(locations)
      .innerJoin(businesses, eq(businesses.id, locations.businessId))
      .where(eq(locations.smsNumber, normalizePhone(msg.to) ?? msg.to));
    const locationId = loc?.id ?? null;
    const first = await optOut(tx, locationId, "sms", from, "customer_sms");
    // D-13 (owner 2026-11-30, the cautious reading until a lawyer confirms; audit F-133-1): the one opt-out
    // confirmation (ours, or Twilio's own reply to its keywords) goes out from this location's number after commit, so
    // it counts as a text and moves this location's consent evidence's last text forward. If ours is not sent here,
    // the optout-confirmations job moves it again when it sends. greatest() makes a retry a no-op.
    if (first && locationId) await recordConfirmationText(locationId, from, tx);
    if (!first || msg.providerHandled) return { first, businessName: loc?.businessName, confirmationId: null };
    // The confirmation is recorded with the opt-out (audit F-9-2), already claimed as this request's attempt, so the
    // optout-confirmations job retries it if this send never finishes. Keyed by the suppression row that `first`
    // was decided by, so a retried webhook cannot queue a second one.
    const [sup] = await tx
      .select({ id: suppressionList.id })
      .from(suppressionList)
      .where(
        and(
          locationId ? eq(suppressionList.locationId, locationId) : isNull(suppressionList.locationId),
          eq(suppressionList.channel, "sms"),
          eq(suppressionList.address, from),
        ),
      );
    const [row] = await tx
      .insert(optOutConfirmations)
      .values({ suppressionId: sup.id, locationId, fromNumber: msg.to })
      .onConflictDoNothing()
      .returning({ id: optOutConfirmations.id });
    return { first, businessName: loc?.businessName, confirmationId: row?.id ?? null };
  });

  // Sent after commit, so the opt-out holds whatever happens to the text.
  if (!first) return { status: "opted_out", confirmation: "none" };
  if (msg.providerHandled) return { status: "opted_out", confirmation: "provider" };
  if (!confirmationId) return { status: "opted_out", confirmation: "none" }; // `first` makes this unreachable
  try {
    await provider.send(msg.to, msg.from, confirmationText(businessName));
  } catch (e) {
    await recordSendError(confirmationId, e, db);
    // The provider already has the sender opted out (Twilio 21610: they texted one of its keywords and its built-in
    // reply confirmed it), so the one confirmation went out and this is not a failure (Flow 2 step 4).
    if ((e as { recipientOptedOut?: unknown } | null)?.recipientOptedOut === true)
      return { status: "opted_out", confirmation: "provider" };
    throw e; // the row stays open; the optout-confirmations job resolves it within 5 minutes
  }
  await db.update(optOutConfirmations).set({ status: "sent" }).where(eq(optOutConfirmations.id, confirmationId));
  return { status: "opted_out", confirmation: "sent" };
}

// Unsubscribe link token: AES-256-GCM over (location, email), so the URL shows no address, can't be forged,
// and still works after the customer or location row is deleted (CAN-SPAM: links must work 30 days after sending).
function key() {
  const secret = process.env.UNSUBSCRIBE_SECRET;
  if (!secret || secret.length < 32) throw new Error("UNSUBSCRIBE_SECRET missing or shorter than 32 chars");
  return createHash("sha256").update(`unsubscribe:v1:${secret}`).digest();
}

// requestId: the review request the email is for, so an unsubscribe still reaches the customer after their email was
// corrected (optOutEmail). Kept before the email: an email's local part can hold a "|" but never a bare ":".
export function unsubscribeToken(locationId: string, email: string, requestId?: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const text = `${locationId}|${requestId ? `r:${requestId}|` : ""}${normalize("email", email)}`;
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}

function readToken(token: string): { locationId: string; email: string; requestId?: string } | null {
  const raw = Buffer.from(token, "base64url");
  if (raw.length < 29) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
    const i = text.indexOf("|"); // first "|" only: an email's local part may contain one
    if (i <= 0) return null;
    const rest = text.slice(i + 1);
    const m = /^r:([0-9a-f-]{36})\|/.exec(rest); // absent in links sent before 2026-12-28
    return { locationId: text.slice(0, i), email: rest.slice(m?.[0].length ?? 0), requestId: m?.[1] };
  } catch {
    return null; // tampered, truncated or signed with another key; never echo the token
  }
}

// The customer a review request is about, as their details are now.
async function requestCustomer(tx: Tx, locationId: string, requestId: string) {
  const [c] = await tx
    .select({ id: customers.id, phone: customers.normalizedPhone, email: customers.normalizedEmail })
    .from(reviewRequests)
    .innerJoin(visits, eq(visits.id, reviewRequests.visitId))
    .innerJoin(customers, eq(customers.id, visits.customerId))
    .where(and(eq(reviewRequests.id, requestId), eq(customers.locationId, locationId)));
  return c;
}

// The customer this email was about has another address since (src/operator/customerCorrection.ts): opted out at this
// location too, or their reminder would still go to the new one. Not platform-wide, as the old address may have been
// someone else's, and not audited again: optOut has counted this person.
async function optOutCorrected(tx: Tx, locationId: string, requestId: string, oldEmail: string) {
  const c = await requestCustomer(tx, locationId, requestId);
  if (!c?.email || c.email === oldEmail) return;
  await tx
    .insert(suppressionList)
    .values({ locationId, channel: "email", address: c.email, source: CARRIED_SOURCE })
    .onConflictDoNothing();
  await tx
    .update(customers)
    .set({ optedOutAt: sql`coalesce(${customers.optedOutAt}, now())` })
    .where(eq(customers.id, c.id));
}

export async function optOutEmail(token: string, db: Db = defaultDb): Promise<"opted_out" | "invalid"> {
  const t = readToken(token);
  if (!t) return "invalid";
  return db
    .transaction(async (tx) => {
      // A deleted location gets the platform-wide entry only (a location row would violate its FK).
      const [loc] = await tx.select({ id: locations.id }).from(locations).where(eq(locations.id, t.locationId));
      // Their other address, and a corrected one, so someone who opted out by it already is not counted twice.
      const c = loc && t.requestId ? await requestCustomer(tx, loc.id, t.requestId) : undefined;
      const samePerson = { phone: c?.phone ?? undefined, email: c?.email ?? undefined };
      await optOut(tx, loc?.id ?? null, "email", t.email, "customer_email", undefined, samePerson);
      if (loc && t.requestId) await optOutCorrected(tx, loc.id, t.requestId, t.email);
      return "opted_out" as const; // idempotent: a second click is still "opted_out"
    })
    .catch(quiet("unsubscribing")); // the route does not catch, and a database error quotes the addresses
}
