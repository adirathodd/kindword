// A copy of what one business holds about one customer who asks (SPEC FR-20 "delete or export customer data on request",
// FR-23; the privacy pages offer it). The operator finds the customer by the phone and/or email they gave, ticks the
// records that are theirs, and downloads a CSV file to send them. Works for a business of any status, like a deletion
// request (./customerDeletion.ts).
//
// Records that share an address are found together, but unlike a deletion they are not assumed to be one person: two
// people can share a phone, and the file must never give one the other's details. So nothing is included by default.
//
// In the file, one fact per line: the ticked customer records with their consent, visits and what was sent (the same
// facts and rules as the business's own export, ./customerExport.ts), and, for the addresses entered and those on the
// ticked records, opt-in page sign-ups, proof of consent for texted numbers and opt-outs at this business.
// - "Do not contact" also covers a platform-wide opt-out, without saying where or when (owner decision 2026-12-23 for
//   the business export: it can come from another client's customers).
// - Left out: reviews (Google content that is never matched to a customer), internal IDs and the audit log.
//
// The file is only ever the response to the operator's own form post: never stored, emailed, cached or logged. Each copy
// writes audit rows with IDs, counts, the date received and who sent the request, never a name or an address (FR-19).
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import Papa from "papaparse";
import { db as defaultDb, type Db } from "../db/client";
import { auditLog, businesses, consentEvidence, customers, locations, smsOptIns, suppressionList } from "../db/schema";
import {
  BOUNCED_SOURCE,
  COMPLAINED_SOURCE,
  DELETION_SOURCE,
  REPLACED_SOURCE,
  REPLACED_SUFFIX,
} from "../optout/deletionBlock";
import { UUID_RE } from "../web/request";
import type { OperatorSession } from "./auth";
import { findMatches, type CustomerMatch, type DeletionInput } from "./customerDeletion";
import { FORMULA, customerRows, localTime } from "./customerExport";

export const COPY_COLUMNS = ["record", "location", "detail", "value"] as const;
type Line = [record: string, location: string, detail: string, value: string];
type Reader = Pick<Db, "select">;
// Normalized, as every table below stores them.
type Contacts = { phones: string[]; emails: string[] };
type StoredCustomer = Pick<
  typeof customers.$inferSelect,
  "id" | "locationId" | "normalizedPhone" | "normalizedEmail" | "consentAt"
>;

const CONSENT_METHODS = {
  signed_estimate: "Signed estimate",
  web_form: "Web form",
  booking_form: "Booking form",
} satisfies Record<(typeof consentEvidence.$inferSelect)["consentMethod"], string>;

const zoned = (d: Date | null, timeZone: string) => (d ? `${localTime(d, timeZone)} (${timeZone})` : "");

async function recordLines(tx: Reader, businessId: string, ids: string[]): Promise<Line[]> {
  if (!ids.length) return [];
  const rows = await customerRows(tx, and(eq(customers.businessId, businessId), inArray(customers.id, ids)));
  const lines: Line[] = [];
  let record = 0;
  let visit = 0;
  let last = "";
  for (const r of rows) {
    const c = r.customer;
    const tz = r.timeZone;
    if (c.id !== last) {
      last = c.id;
      visit = 0;
      record++;
      const add = (detail: string, value: string | null) =>
        lines.push([`Customer record ${record}`, r.location, detail, value ?? ""]);
      add("Name", c.name);
      add("Phone", c.normalizedPhone);
      add("Email", c.email);
      add("Language", c.language);
      add("Consent to texts: how it was given", c.consentMethod && CONSENT_METHODS[c.consentMethod]);
      add("Consent to texts: wording version", c.consentWordingVersion);
      add("Consent to texts: time", zoned(c.consentAt, tz));
      add("Consent to texts: proof", c.consentEvidenceRef);
    }
    if (!r.visitAt) continue;
    const name = `Customer record ${record}, visit ${++visit}`;
    const sent = (at: Date | null, unknown: boolean | null) => zoned(at, tz) || (unknown ? "unknown" : "");
    lines.push(
      [name, r.location, "Visit time", zoned(r.visitAt, tz)],
      [name, r.location, "Review request sent", sent(r.requestSent, r.requestUnknown)],
      [name, r.location, "Reminder sent", sent(r.reminderSent, r.reminderUnknown)],
      [name, r.location, "Review link opened", zoned(r.clicked, tz)],
    );
  }
  return lines.filter(([, , , value]) => value);
}

// What is kept for the addresses themselves, with or without a customer record. A location holds one record per phone and
// per email, so what is kept there for an address on an unticked record (notTheirs) counts as that other person's, and
// only "do not contact" is told. The proof reference is the business's own text and can name a person, so it is given
// only when it belongs to a ticked record (mine).
async function addressLines(
  tx: Reader,
  businessId: string,
  { phones, emails }: Contacts,
  mine: StoredCustomer[] = [],
  notTheirs: StoredCustomer[] = [],
): Promise<Line[]> {
  const someoneElses = (locationId: string, address: string) =>
    notTheirs.some(
      (c) => c.locationId === locationId && (c.normalizedPhone === address || c.normalizedEmail === address),
    );
  const lines: Line[] = [];
  if (phones.length) {
    const signUps = await tx
      .select({ row: smsOptIns, location: locations.name, tz: locations.timezone })
      .from(smsOptIns)
      .innerJoin(locations, eq(locations.id, smsOptIns.locationId))
      .where(and(eq(smsOptIns.businessId, businessId), inArray(smsOptIns.normalizedPhone, phones)))
      .orderBy(asc(smsOptIns.consentAt), asc(smsOptIns.id));
    const ownSignUps = signUps.filter(({ row }) => !someoneElses(row.locationId, row.normalizedPhone));
    ownSignUps.forEach(({ row, location, tz }, i) => {
      const name = `Opt-in page sign-up ${i + 1}`;
      lines.push(
        [name, location, "Phone", row.normalizedPhone],
        [name, location, "Wording version", row.consentWordingVersion],
        [name, location, "Time", zoned(row.consentAt, tz)],
      );
    });
    const proofs = await tx
      .select({ row: consentEvidence, location: locations.name, tz: locations.timezone })
      .from(consentEvidence)
      .innerJoin(locations, eq(locations.id, consentEvidence.locationId))
      .where(and(eq(consentEvidence.businessId, businessId), inArray(consentEvidence.normalizedPhone, phones)))
      .orderBy(asc(consentEvidence.consentAt), asc(consentEvidence.id));
    const ownProofs = proofs.filter(({ row }) => !someoneElses(row.locationId, row.normalizedPhone));
    ownProofs.forEach(({ row, location, tz }, i) => {
      const name = `Proof of consent for texts ${i + 1}`;
      const onRecord = mine.some(
        (c) =>
          c.locationId === row.locationId &&
          c.normalizedPhone === row.normalizedPhone &&
          c.consentAt?.getTime() === row.consentAt.getTime(),
      );
      lines.push(
        [name, location, "Phone", row.normalizedPhone],
        [name, location, "How it was given", CONSENT_METHODS[row.consentMethod]],
        [name, location, "Wording version", row.consentWordingVersion],
        [name, location, "Time", zoned(row.consentAt, tz)],
        [name, location, "Proof", onRecord ? row.evidenceRef : "on file"],
        [name, location, "First text", zoned(row.firstTextAt, tz)],
        [name, location, "Last text", zoned(row.lastTextAt, tz)],
      );
    });
  }

  const own = or(
    phones.length ? and(eq(suppressionList.channel, "sms"), inArray(suppressionList.address, phones)) : undefined,
    emails.length ? and(eq(suppressionList.channel, "email"), inArray(suppressionList.address, emails)) : undefined,
  );
  if (!own) return lines;
  // The left join finds no location for a platform-wide row, or for another business's row, which is dropped.
  const optOuts = await tx
    .select({
      locationId: suppressionList.locationId,
      address: suppressionList.address,
      at: suppressionList.createdAt,
      source: suppressionList.source,
      location: locations.name,
      tz: locations.timezone,
    })
    .from(suppressionList)
    .leftJoin(locations, and(eq(locations.id, suppressionList.locationId), eq(locations.businessId, businessId)))
    .where(and(own, or(isNull(suppressionList.locationId), eq(locations.businessId, businessId))))
    .orderBy(asc(locations.name), asc(suppressionList.createdAt), asc(suppressionList.id));
  let n = 0;
  for (const o of optOuts) {
    if (o.locationId === null || o.location === null || o.tz === null) continue;
    if (someoneElses(o.locationId, o.address)) continue;
    // Only a deletion request's block: the customer never sent a STOP or unsubscribed there (src/optout/deletionBlock.ts).
    const what =
      o.source === DELETION_SOURCE
        ? "Blocked after a deletion request"
        : o.source === REPLACED_SOURCE || o.source === BOUNCED_SOURCE + REPLACED_SUFFIX
          ? "Blocked after a correction"
          : o.source === BOUNCED_SOURCE
            ? "No more emails: the address does not accept mail"
            : o.source.startsWith(COMPLAINED_SOURCE)
              ? "Opted out of emails by marking one as spam"
              : "Opted out";
    const name = `Opt-out ${++n}`;
    lines.push([name, o.location, "Phone or email", o.address], [name, o.location, what, zoned(o.at, o.tz)]);
  }
  // A bounce stops our emails, but the person never asked not to be contacted.
  const asked = optOuts.filter((o) => o.source !== BOUNCED_SOURCE);
  for (const address of new Set(asked.map((o) => o.address))) lines.push(["Do not contact", "", "Yes", address]);
  return lines;
}

const unique = (xs: (string | null | undefined)[]) => [...new Set(xs.filter((x) => x != null))];
const contactsOf = (input: DeletionInput, rows: StoredCustomer[]): Contacts => ({
  phones: unique([input.phone, ...rows.map((r) => r.normalizedPhone)]),
  emails: unique([input.email, ...rows.map((r) => r.normalizedEmail)]),
});

export type CopyView = {
  matches: CustomerMatch[];
  // Something is kept for the entered phone or email itself: a sign-up, proof of consent or an opt-out.
  other: boolean;
};

async function find(businessId: string, input: DeletionInput, db: Db): Promise<CopyView> {
  if (!UUID_RE.test(businessId)) return { matches: [], other: false };
  const matches = await findMatches(businessId, input, db);
  return { matches, other: (await addressLines(db, businessId, contactsOf(input, []))).length > 0 };
}

export type CopyResult =
  | { ok: true; csv: string }
  // changed: the matching records are not the ones the operator was shown. empty: nothing kept to put in a file.
  // unticked: records were shown, and the operator neither ticked one nor said none is theirs (or did both).
  | { ok: false; reason: "no_business" | "changed" | "unticked" | "empty" };

// shown: every record on the page; include: the ones ticked as this person's; none: "none of these is theirs" is ticked.
export type Picked = { shown: string[]; include: string[]; none?: boolean };

async function copy(
  session: OperatorSession,
  businessId: string,
  input: DeletionInput,
  picked: Picked,
  db: Db,
): Promise<CopyResult> {
  if (!UUID_RE.test(businessId)) return { ok: false, reason: "no_business" };
  return db.transaction(async (tx): Promise<CopyResult> => {
    const [b] = await tx
      .select({ id: businesses.id })
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .for("share");
    if (!b) return { ok: false, reason: "no_business" };
    const matches = await findMatches(businessId, input, tx);
    // Only a record found now for these addresses, and shown to the operator, can be in the file.
    if (matches.some((m) => !picked.shown.includes(m.id))) return { ok: false, reason: "changed" };
    if (picked.include.some((id) => !matches.some((m) => m.id === id))) return { ok: false, reason: "changed" };
    // A forgotten tick must not become a file that leaves the person's record out.
    if (matches.length && !picked.include.length !== !!picked.none) return { ok: false, reason: "unticked" };
    const stored: StoredCustomer[] = matches.length
      ? await tx
          .select({
            id: customers.id,
            locationId: customers.locationId,
            normalizedPhone: customers.normalizedPhone,
            normalizedEmail: customers.normalizedEmail,
            consentAt: customers.consentAt,
          })
          .from(customers)
          .where(
            inArray(
              customers.id,
              matches.map((m) => m.id),
            ),
          )
      : [];
    const mine = stored.filter((c) => picked.include.includes(c.id));
    const notTheirs = stored.filter((c) => !picked.include.includes(c.id));
    const ids = mine.map((c) => c.id);
    const lines = [
      ...(await recordLines(tx, businessId, ids)),
      ...(await addressLines(tx, businessId, contactsOf(input, mine), mine, notTheirs)),
    ];
    if (!lines.length) return { ok: false, reason: "empty" };

    const actor = `operator_session:${session.sessionId}`;
    await tx.insert(auditLog).values([
      ...ids.map((id) => ({
        entity: "customer",
        entityId: id,
        action: "exported",
        actor,
        detail: "reason=customer_request",
      })),
      {
        entity: "business",
        entityId: businessId,
        action: "customer_copy_request",
        actor,
        detail: `received=${input.receivedOn};from=${input.requestedBy};customers=${ids.length};rows=${lines.length}`,
      },
    ]);
    return { ok: true, csv: Papa.unparse({ fields: [...COPY_COLUMNS], data: lines }, { escapeFormulae: FORMULA }) };
  });
}

// A database error quotes the query's values; rethrow one that does not, so no phone number or email reaches the
// runtime log (CLAUDE.md, audit F-159-1).
const quiet = (what: string) => (e: unknown) => {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null; // drizzle wraps the pg error as the cause
  const code = err?.cause?.code ?? err?.code;
  throw new Error(`${what} failed (${typeof code === "string" ? code : "unknown"})`);
};

// What is stored for these addresses, for the operator to check. Writes nothing.
export const findForCopy = (businessId: string, input: DeletionInput, db: Db = defaultDb) =>
  find(businessId, input, db).catch(quiet("finding a customer to copy"));

export const copyCustomerOnRequest = (
  session: OperatorSession,
  businessId: string,
  input: DeletionInput,
  picked: Picked,
  db: Db = defaultDb,
) => copy(session, businessId, input, picked, db).catch(quiet("copying a customer's data"));
