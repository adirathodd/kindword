// End-to-end tests of the operator Google Sheet page (SPEC FR-2a, FR-3) through the real route handlers, against the
// Postgres in DATABASE_URL. Fake data only; the sheet reader is a fake, so no call reaches Google.
import { randomBytes } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SheetReader } from "../../intake/pollSheet";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as attestations from "./businesses/[id]/attestations/route";
import * as sheet from "./businesses/[id]/locations/[locationId]/sheet/route";
import * as readNow from "./businesses/[id]/locations/[locationId]/sheet/read/route";
import * as business from "./businesses/[id]/route";
import * as newBusiness from "./businesses/new/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-sheet@operator.example.test";
const PW = "operator sheet test password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
// Far from routes.test.ts's steps, so the two files never share a one-time code.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 9000;

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const headers = (extra: Record<string, string>) => ({ origin: BASE, "x-real-ip": `10.9.${RUN}.${ip}`, ...extra });
const post = (fields: Record<string, string | string[]>, extra: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
  return new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: headers({ "content-type": "application/x-www-form-urlencoded", ...extra }),
    body,
  });
};
const get = (cookie = "", path = "/operator/x") => new Request(`${BASE}${path}`, { headers: cookie ? { cookie } : {} });

async function signedIn() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
  const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
  vi.useRealTimers();
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

async function created(cookie: string) {
  const res = await newBusiness.POST(
    post(
      {
        name: "Sheet Route Test Plumbing",
        vertical: "plumbing",
        languages: ["en"],
        toneNotes: "",
        approvedFacts: "",
        "location.name": "Jersey City",
        "location.reviewLink": "https://g.page/r/sheet-test/review",
        "location.timezone": "America/New_York",
      },
      { cookie },
    ),
  );
  const id = /\/operator\/businesses\/([0-9a-f-]{36})\?/.exec(res.headers.get("location")!)![1];
  const [loc] = await db.select().from(s.locations).where(eq(s.locations.businessId, id));
  return { id, locationId: loc.id };
}

const attForm = (over: Record<string, string> = {}) => ({
  signedAt: "2026-11-20",
  documentRef: "ATT-<7>",
  listDescription: "Signed estimates, 2026.",
  ...over,
});

// The route builds its reader from the environment; here it is a fake the tests swap (null: not set up).
const fake = vi.hoisted(() => ({ reader: null as SheetReader | null, email: null as string | null }));
vi.mock("../../operator/sheetReader", () => ({
  serviceAccountEmail: () => fake.email,
  sheetReaderFromEnv: () => fake.reader,
}));

const SHEET_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd";
const HEADER = ["row_id", "name", "phone", "email", "visit_time", "consent_method", "consent_date", "evidence_ref"];
const recent = () => new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString().slice(0, 10);

let passwordHash: string;
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
  passwordHash = await hashPassword(PW);
});
beforeEach(() => {
  ip++;
  fake.reader = null;
  fake.email = "intake@kindword-test.iam.gserviceaccount.com";
  vi.stubEnv("APP_BASE_URL", BASE);
  vi.stubEnv("OPERATOR_EMAIL", EMAIL);
  vi.stubEnv("OPERATOR_PASSWORD_HASH", passwordHash);
  vi.stubEnv("OPERATOR_TOTP_SECRET", TOTP);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
afterAll(async () => {
  await db.delete(s.businesses).where(like(s.businesses.name, "Sheet Route Test%"));
  await db.delete(s.operatorSessions);
});

async function withAttestation(cookie: string) {
  const c = await created(cookie);
  expect((await attestations.POST(post(attForm(), { cookie }), ctx({ id: c.id }))).status).toBe(303);
  const [att] = await db.select().from(s.consentAttestations).where(eq(s.consentAttestations.businessId, c.id));
  return { ...c, attestationId: att.id };
}
const sheetForm = (attestationId: string, over: Record<string, string> = {}) => ({
  sheet: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=0`,
  attestationId,
  consentWordingVersion: "estimate-v2",
  ...over,
});

describe("access control", () => {
  it("sends the sheet routes to sign-in without an operator session", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    for (const r of [
      await sheet.GET(get(), ctx({ id, locationId: id })),
      await sheet.POST(post(sheetForm(id)), ctx({ id, locationId: id })),
      await readNow.POST(post({}), ctx({ id, locationId: id })),
    ]) {
      expect(r.status).toBe(303);
      expect(r.headers.get("location")).toBe("/operator/sign-in");
    }
  });

  it("refuses cross-site posts and another business's location", async () => {
    const cookie = await signedIn();
    const a = await withAttestation(cookie);
    const b = await created(cookie);
    const evil = { cookie, origin: "https://evil.example" };
    expect(
      (await sheet.POST(post(sheetForm(a.attestationId), evil), ctx({ id: a.id, locationId: a.locationId }))).status,
    ).toBe(403);
    expect((await readNow.POST(post({}, evil), ctx({ id: a.id, locationId: a.locationId }))).status).toBe(403);
    expect((await sheet.GET(get(cookie), ctx({ id: a.id, locationId: b.locationId }))).status).toBe(404);
    expect(
      (await sheet.POST(post(sheetForm(a.attestationId), { cookie }), ctx({ id: a.id, locationId: b.locationId })))
        .status,
    ).toBe(404);
    expect((await readNow.POST(post({}, { cookie }), ctx({ id: a.id, locationId: b.locationId }))).status).toBe(404);
    expect(await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, b.locationId))).toHaveLength(0);
  });
});

describe("Google Sheet setup and read now", () => {
  it("asks for an attestation first, then saves the sheet, reads it and shows row numbers and reasons only", async () => {
    const cookie = await signedIn();
    const { id, locationId } = await created(cookie);
    const p = { id, locationId };

    // The business page links to the sheet page.
    const bizPage = await (await business.GET(get(cookie), ctx({ id }))).text();
    expect(bizPage).toContain(`/operator/businesses/${id}/locations/${locationId}/sheet"`);

    const empty = await (await sheet.GET(get(cookie), ctx(p))).text();
    expect(empty).toContain("consent attestation on the business page first");
    expect(empty).not.toContain('name="sheet"');
    expect(empty).toContain("<code>intake@kindword-test.iam.gserviceaccount.com</code>");
    expect(empty).toContain("<code>row_id</code>");

    expect((await attestations.POST(post(attForm(), { cookie }), ctx({ id }))).status).toBe(303);
    const [att] = await db.select().from(s.consentAttestations).where(eq(s.consentAttestations.businessId, id));

    const form = await (await sheet.GET(get(cookie), ctx(p))).text();
    expect(form).toContain('name="sheet"');
    expect(form).toContain("No sheet yet.");
    expect(form).toContain("Nothing is sent until the business is live.");
    expect(form).not.toContain("Read the sheet now");

    const bad = await sheet.POST(
      post(sheetForm(att.id, { sheet: "not a sheet", consentWordingVersion: "" }), { cookie }),
      ctx(p),
    );
    expect(bad.status).toBe(400);
    const badBody = await bad.text();
    expect(badBody).toContain('id="sh-sheet-error"');
    expect(badBody).toContain('id="sh-consentWordingVersion-error"');
    expect(badBody).toContain('value="not a sheet"');

    const ok = await sheet.POST(post(sheetForm(att.id), { cookie }), ctx(p));
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe(`/operator/businesses/${id}/locations/${locationId}/sheet?saved=created`);
    const [src] = await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, locationId));
    expect(src).toMatchObject({ sheetId: SHEET_ID, attestationId: att.id, consentWordingVersion: "estimate-v2" });

    const saved = await (await sheet.GET(get(cookie, `/x?saved=created`), ctx(p))).text();
    expect(saved).toContain("Sheet saved. It is read every 15 minutes from now on.");
    expect(saved).toContain(`value="${SHEET_ID}"`);
    expect(saved).toContain("Not read yet.");
    expect(saved).toContain(`action="/operator/businesses/${id}/locations/${locationId}/sheet/read"`);

    // Saving the same values again changes nothing.
    const same = await sheet.POST(post(sheetForm(att.id), { cookie }), ctx(p));
    expect(same.headers.get("location")).toContain("saved=unchanged");

    // Not set up on this server: the confirmation and the read say so, and nothing is imported.
    fake.email = null;
    const notSetUp = await (await sheet.GET(get(cookie, `/x?saved=created`), ctx(p))).text();
    expect(notSetUp).toContain("It is read once reading sheets is set up on this server.");
    expect(notSetUp).not.toContain("read every 15 minutes from now on");
    const off = await readNow.POST(post({}, { cookie }), ctx(p));
    expect(off.status).toBe(502);
    expect(await off.text()).toContain("Reading sheets is not set up on this server yet.");

    const day = recent();
    fake.reader = {
      readRows: async () => [
        HEADER,
        ["r1", "Ana Example", "201-555-0121", "", day, "signed estimate", "2026-01-05", "EST-1"],
        ["r2", "Ben Example", "201-555-0122", "ben@example.test", day, "", "", ""],
        ["r3", "Cal Example", "201-555-0123", "", day, "", "", ""],
      ],
    };
    const res = await readNow.POST(post({}, { cookie }), ctx(p));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("3 rows read: 2 added, 0 skipped, 1 rejected.");
    expect(body).toContain("the phone number has no consent record and there is no email");
    expect(body).toContain("1 row: 4");
    for (const secret of ["555-0121", "555-0122", "ben@example.test", "Ana Example", "EST-1"])
      expect(body).not.toContain(secret);
    expect(await db.select().from(s.customers).where(eq(s.customers.locationId, locationId))).toHaveLength(2);

    const after = await (await sheet.GET(get(cookie), ctx(p))).text();
    expect(after).toContain("Last read ");

    // Google refuses: a plain message, nothing imported.
    fake.reader = {
      readRows: async () => {
        const { GoogleSheetsError } = await import("../../intake/googleSheets");
        throw new GoogleSheetsError(403, "no_access", false);
      },
    };
    const denied = await readNow.POST(post({}, { cookie }), ctx(p));
    expect(denied.status).toBe(502);
    expect(await denied.text()).toContain("not shared with our service account as a viewer");
  });

  it("reports a sheet with missing columns", async () => {
    const cookie = await signedIn();
    const a = await withAttestation(cookie);
    const p = { id: a.id, locationId: a.locationId };
    expect((await sheet.POST(post(sheetForm(a.attestationId), { cookie }), ctx(p))).status).toBe(303);
    fake.reader = { readRows: async () => [["name", "phone"]] };
    const r = await readNow.POST(post({}, { cookie }), ctx(p));
    expect(r.status).toBe(409);
    expect(await r.text()).toContain("missing these columns:");
  });

  it("makes an offboarded business read-only", async () => {
    const cookie = await signedIn();
    const a = await withAttestation(cookie);
    const p = { id: a.id, locationId: a.locationId };
    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, a.id));
    expect((await sheet.GET(get(cookie), ctx(p))).status).toBe(409);
    expect((await sheet.POST(post(sheetForm(a.attestationId), { cookie }), ctx(p))).status).toBe(409);
    fake.reader = { readRows: vi.fn(async () => [HEADER]) };
    expect((await readNow.POST(post({}, { cookie }), ctx(p))).status).toBe(409);
    expect(fake.reader.readRows).not.toHaveBeenCalled();
    expect(await db.select().from(s.sheetSources).where(eq(s.sheetSources.locationId, a.locationId))).toHaveLength(0);
  });

  it("says to save a sheet first, and labels a repeated row ID", async () => {
    const cookie = await signedIn();
    const a = await withAttestation(cookie);
    const p = { id: a.id, locationId: a.locationId };
    const first = await readNow.POST(post({}, { cookie }), ctx(p));
    expect(first.status).toBe(409);
    expect(await first.text()).toContain("Save the sheet first.");

    expect((await sheet.POST(post(sheetForm(a.attestationId), { cookie }), ctx(p))).status).toBe(303);
    const day = recent();
    fake.reader = {
      readRows: async () => [
        HEADER,
        ["r1", "Dee Example", "", "dee@example.test", day, "", "", ""],
        ["r1", "Eve Example", "", "eve@example.test", day, "", "", ""],
      ],
    };
    const body = await (await readNow.POST(post({}, { cookie }), ctx(p))).text();
    expect(body).toContain("Skipped: the same row ID, phone number or email is on an earlier row of this sheet");
    expect(body).toContain("1 row: 3");
  });
  // Audit F-169-1: a bad row ID cell is a rejected row with a reason, not a read that stops at it every time.
  it("rejects a row ID too long to store and reads the rows after it", async () => {
    const cookie = await signedIn();
    const a = await withAttestation(cookie);
    const p = { id: a.id, locationId: a.locationId };
    expect((await sheet.POST(post(sheetForm(a.attestationId), { cookie }), ctx(p))).status).toBe(303);
    const day = recent();
    fake.reader = {
      readRows: async () => [
        HEADER,
        [randomBytes(3000).toString("base64url"), "Dee Example", "", "dee@example.test", day, "", "", ""],
        ["r2\0", "Eve Example", "", "eve@example.test", day, "", "", ""],
      ],
    };
    const r = await readNow.POST(post({}, { cookie }), ctx(p));
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(body).toContain("2 rows read: 1 added, 0 skipped, 1 rejected.");
    expect(body).toContain("Rejected: the row ID is longer than 500 characters");
  });
});
