// The owner's name and email set by the operator (SPEC FR-1, FR-13, Flow 1 steps 1 and 4, D-15). Runs against the
// Postgres in DATABASE_URL. Fake data only.
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client";
import * as s from "../db/schema";
import type { EmailMessage } from "../email/provider";
import { createSignInLink, getOwnerSession, redeemSignInToken } from "../inbox/auth";
import { requestSignInLinks } from "../inbox/linkRequest";
import { recipients } from "../notifications/ownerEmails";
import {
  createBusinessWithLocation,
  getBusiness,
  OwnerEmailReferenceNeeded,
  parseBusinessInput,
  updateBusiness,
  type BusinessInput,
} from "./businesses";

const SESSION = { sessionId: "00000000-0000-4000-8000-000000000001" };
const BASE = "https://reviews.example.test";
const businessIds: string[] = [];
const mail = (who: string) => `${who}.${randomUUID()}@owner-contact.example.test`;

const BIZ: BusinessInput = {
  name: "Owner Contact Plumbing",
  vertical: "plumbing",
  languages: ["en"],
  toneNotes: null,
  approvedFacts: null,
};
const REF = { ownerEmailAuthorizationRef: "DOC-1" }; // the signed document naming the address (D-22)
const LOC = { name: "Hoboken", reviewLink: "https://g.page/r/oc/review", timezone: "America/New_York" };
async function create(over: Partial<BusinessInput> = {}) {
  const r = await createBusinessWithLocation(SESSION, { ...BIZ, ...(over.ownerEmail ? REF : {}), ...over }, LOC);
  businessIds.push(r.businessId);
  return r;
}
const parse = (o: Record<string, string>) => {
  const all: Record<string, string> = { name: "Acme", vertical: "hvac", languages: "en", ...o };
  return parseBusinessInput({ get: (k) => all[k] ?? "", all: (k) => (k in all ? [all[k]] : []) });
};
// A session started from an emailed link, as the owner would.
async function signIn(locationId: string) {
  const { url } = await createSignInLink(locationId, { baseUrl: BASE });
  return (await redeemSignInToken(url.split("/").pop()!))!.secret;
}
const audits = async (businessId: string, action: string) =>
  (await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, businessId))).filter((a) => a.action === action);

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
afterAll(async () => {
  if (businessIds.length) await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds));
});

describe("parsing", () => {
  it("trims the name, lower-cases the email, and reads empty fields as none", () => {
    expect(parse({ ownerName: " Pat Owner ", ownerEmail: " Pat@Example.TEST " })).toMatchObject({
      ok: true,
      value: { ownerName: "Pat Owner", ownerEmail: "pat@example.test" },
    });
    expect(parse({ ownerName: " ", ownerEmail: "" })).toMatchObject({
      ok: true,
      value: { ownerName: null, ownerEmail: null },
    });
  });

  it("leaves both out when the form did not have the fields", () => {
    const r = parse({});
    expect(r.ok && Object.keys(r.value).filter((k) => k.startsWith("owner"))).toEqual([]);
  });

  it("refuses an address the email sender would refuse, and overlong values", () => {
    for (const ownerEmail of [
      "pat",
      "pat@example",
      "a@example.test, b@example.test",
      "Pat <pat@example.test>",
      "pat@example.test\r\nBcc: x@example.test",
      "pat@exa_mple.test",
      "p\u0000at@example.test",
      `${"a".repeat(250)}@example.test`,
    ]) {
      const r = parse({ ownerEmail });
      expect(r.ok ? [] : Object.keys(r.errors), ownerEmail).toEqual(["ownerEmail"]);
    }
    for (const ownerName of ["x".repeat(201), "Pat\u0000 Owner"]) {
      const r = parse({ ownerName });
      expect(r.ok ? [] : Object.keys(r.errors)).toEqual(["ownerName"]);
    }
  });
});

describe("an owner the operator set up", () => {
  it("gets owner emails and an emailed sign-in link that opens the inbox, with no login of their own", async () => {
    const none = await create();
    expect(await recipients(db, [none.locationId])).toEqual([]);

    const ownerEmail = mail("pat");
    const r = await create({ ownerName: "Pat Owner", ownerEmail });
    expect(await getBusiness(r.businessId)).toMatchObject({ ownerName: "Pat Owner", ownerEmail });
    expect(await recipients(db, [r.locationId])).toEqual([expect.objectContaining({ ownerEmail })]);

    const sent: EmailMessage[] = [];
    const res = await requestSignInLinks(ownerEmail, `test-${randomUUID()}`, {
      baseUrl: BASE,
      email: { send: async (m) => void sent.push(m) },
    });
    expect(res).toEqual({ ok: true });
    expect(sent.map((m) => m.to)).toEqual([ownerEmail]);
    const token = /\/inbox\/sign-in\/([A-Za-z0-9_-]{43})/.exec(sent[0].text)![1];
    expect((await redeemSignInToken(token))!.session.locationId).toBe(r.locationId);
  });

  it("audits the changed field names only, never the name or address", async () => {
    const r = await create();
    const ownerEmail = mail("audit");
    await updateBusiness(SESSION, r.businessId, {
      ...BIZ,
      ownerName: "Sam Secret",
      ownerEmail,
      ownerEmailAuthorizationRef: "SECRET-DOC",
    });
    const [a] = await audits(r.businessId, "updated");
    expect(a.detail).toBe("fields=ownerName,ownerEmail,ownerEmailAuthorizationRef");
    expect(JSON.stringify(a)).not.toMatch(/Secret|@/i);
  });
});

describe("the authorization reference for an owner email (D-22)", () => {
  const stored = async (id: string) => {
    const b = (await getBusiness(id))!;
    return [b.ownerEmail, b.ownerEmailAuthorizationRef];
  };

  it("reads the reference trimmed, leaves an empty one out, and refuses control characters and overlong text", () => {
    const ref = (ownerEmailAuthorizationRef: string, ownerEmail = "pat@example.test") =>
      parse({ ownerEmail, ownerEmailAuthorizationRef });
    expect(ref(" DOC-9 ")).toMatchObject({ ok: true, value: { ownerEmailAuthorizationRef: "DOC-9" } });
    for (const r of [ref("  "), ref("DOC-9", "")]) expect(r.ok && "ownerEmailAuthorizationRef" in r.value).toBe(false);
    for (const bad of ["D\n9", "x".repeat(201)]) {
      const r = ref(bad);
      expect(r.ok ? [] : Object.keys(r.errors)).toEqual(["ownerEmailAuthorizationRef"]);
    }
  });

  it("is needed to set or change the address; without it nothing is saved and nobody is signed out", async () => {
    const name = `No Ref ${randomUUID()}`;
    await expect(
      createBusinessWithLocation(SESSION, { ...BIZ, name, ownerEmail: mail("new") }, LOC),
    ).rejects.toBeInstanceOf(OwnerEmailReferenceNeeded);
    expect(await db.select().from(s.businesses).where(eq(s.businesses.name, name))).toEqual([]);

    const ownerEmail = mail("kept");
    const r = await create({ ownerEmail });
    const session = await signIn(r.locationId);
    await expect(
      updateBusiness(SESSION, r.businessId, { ...BIZ, name: "Not saved", ownerEmail: mail("other") }),
    ).rejects.toBeInstanceOf(OwnerEmailReferenceNeeded);
    expect(await getBusiness(r.businessId)).toMatchObject({ name: BIZ.name, ownerEmail });
    expect(await getOwnerSession(session)).not.toBeNull();
    expect(await audits(r.businessId, "updated")).toEqual([]);

    const none = await create();
    await expect(
      updateBusiness(SESSION, none.businessId, { ...BIZ, ownerEmail: mail("first") }),
    ).rejects.toBeInstanceOf(OwnerEmailReferenceNeeded);
  });

  it("stays with an unchanged address, is replaced with a new one, and goes when the address is cleared", async () => {
    const ownerEmail = mail("ref");
    const r = await create({ ownerEmail });
    const save = (over: Partial<BusinessInput>) => updateBusiness(SESSION, r.businessId, { ...BIZ, ...over });
    await save({ ownerEmail, name: "Renamed" });
    expect(await stored(r.businessId)).toEqual([ownerEmail, "DOC-1"]);
    await save({ ownerEmail, ownerEmailAuthorizationRef: "DOC-2" });
    expect(await stored(r.businessId)).toEqual([ownerEmail, "DOC-2"]);
    const next = mail("next");
    await save({ ownerEmail: next, ownerEmailAuthorizationRef: "DOC-3" });
    expect(await stored(r.businessId)).toEqual([next, "DOC-3"]);
    await save({ ownerEmail: null });
    expect(await stored(r.businessId)).toEqual([null, null]);
  });

  it("is not asked for when a self-serve sign-up's own address is saved unchanged", async () => {
    const ownerEmail = mail("signup");
    const r = await create();
    await db.update(s.businesses).set({ ownerEmail }).where(eq(s.businesses.id, r.businessId));
    expect(await updateBusiness(SESSION, r.businessId, { ...BIZ, name: "Renamed", ownerEmail })).toBe(true);
    expect(await stored(r.businessId)).toEqual([ownerEmail, null]);
  });
});

describe("changing the owner email", () => {
  it("moves owner emails to the new address and ends sessions and unused links sent to the old one", async () => {
    const r = await create({ ownerEmail: mail("old") });
    const other = await create({ ownerEmail: mail("other") });
    const oldSession = await signIn(r.locationId);
    const otherSession = await signIn(other.locationId);
    const unused = (await createSignInLink(r.locationId, { baseUrl: BASE })).url.split("/").pop()!;

    const ownerEmail = mail("new");
    expect(await updateBusiness(SESSION, r.businessId, { ...BIZ, ...REF, ownerEmail })).toBe(true);
    expect((await recipients(db, [r.locationId]))[0].ownerEmail).toBe(ownerEmail);
    expect(await getOwnerSession(oldSession)).toBeNull();
    expect(await redeemSignInToken(unused)).toBeNull();
    expect(await getOwnerSession(otherSession)).not.toBeNull(); // another business is untouched
    expect(await getOwnerSession(await signIn(r.locationId))).not.toBeNull(); // the new address works

    const revoked = (await db.select().from(s.auditLog).where(eq(s.auditLog.locationId, r.locationId))).filter(
      (a) => a.action === "revoked",
    );
    expect(revoked).toHaveLength(2);
    for (const a of revoked) {
      expect(a).toMatchObject({
        actor: `operator_session:${SESSION.sessionId}`,
        detail: "reason=owner_email_changed",
      });
      expect(JSON.stringify(a)).not.toContain("@");
    }
  });

  it("keeps sessions when the address is the same (any letter case) or the form had no owner fields", async () => {
    const ownerEmail = mail("same");
    const r = await create({ ownerEmail });
    await db
      .update(s.businesses)
      .set({ ownerEmail: ` ${ownerEmail.toUpperCase()} ` })
      .where(eq(s.businesses.id, r.businessId));
    const session = await signIn(r.locationId);
    await updateBusiness(SESSION, r.businessId, { ...BIZ, ownerEmail });
    expect(await getOwnerSession(session)).not.toBeNull();
    await updateBusiness(SESSION, r.businessId, { ...BIZ, name: "Renamed" });
    expect(await getOwnerSession(session)).not.toBeNull();
    expect(await getBusiness(r.businessId)).toMatchObject({ name: "Renamed", ownerEmail });
  });

  it("clearing it stops owner emails and ends emailed sessions, but not an inbox opened from a login", async () => {
    const r = await create({ ownerEmail: mail("clear") });
    const emailed = await signIn(r.locationId);
    const fromLogin = await signIn(r.locationId);
    const { sessionId } = (await getOwnerSession(fromLogin))!;
    await db.update(s.ownerSessions).set({ openedFromAccount: true }).where(eq(s.ownerSessions.id, sessionId));

    await updateBusiness(SESSION, r.businessId, { ...BIZ, ownerEmail: null });
    expect(await recipients(db, [r.locationId])).toEqual([]);
    expect(await getOwnerSession(emailed)).toBeNull();
    expect(await getOwnerSession(fromLogin)).not.toBeNull();
  });

  // Holds the business row as an operator's save does, lets a link request run into it, then commits the change.
  async function changeDuring(businessId: string, ownerEmail: string, request: () => Promise<unknown>) {
    let pending!: Promise<unknown>;
    let settled = false;
    await db.transaction(async (tx) => {
      await tx.update(s.businesses).set({ ownerEmail }).where(eq(s.businesses.id, businessId));
      pending = request().finally(() => (settled = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false); // it waits for the change
    });
    return pending;
  }

  it("a link made while the address changes goes to the new address", async () => {
    const r = await create({ ownerEmail: mail("before") });
    const after = mail("after");
    const link = await changeDuring(r.businessId, after, () => createSignInLink(r.locationId, { baseUrl: BASE }));
    expect(link).toMatchObject({ ownerEmail: after });
  });

  it("a request from the old address while it changes sends and creates nothing", async () => {
    const old = mail("racing");
    const r = await create({ ownerEmail: old });
    const sent: EmailMessage[] = [];
    await changeDuring(r.businessId, mail("winner"), () =>
      requestSignInLinks(old, `test-${randomUUID()}`, {
        baseUrl: BASE,
        email: { send: async (m) => void sent.push(m) },
      }),
    );
    expect(sent).toEqual([]);
    expect(await db.select().from(s.ownerSessions).where(eq(s.ownerSessions.locationId, r.locationId))).toEqual([]);
  });

  it("does nothing for an offboarded business", async () => {
    const ownerEmail = mail("gone");
    const r = await create({ ownerEmail });
    const session = await signIn(r.locationId);
    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, r.businessId));
    expect(await updateBusiness(SESSION, r.businessId, { ...BIZ, ownerEmail: mail("late") })).toBe(false);
    expect((await getBusiness(r.businessId))!.ownerEmail).toBe(ownerEmail);
    expect(await getOwnerSession(session)).not.toBeNull();
  });
});
