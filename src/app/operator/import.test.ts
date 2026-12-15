// End-to-end tests of the operator consent attestation and CSV upload pages (SPEC FR-2, FR-3, Flow 1 steps 2 and 4)
// through the real route handlers, against the Postgres in DATABASE_URL. Fake data only.
import { eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import * as attestations from "./businesses/[id]/attestations/route";
import * as upload from "./businesses/[id]/locations/[locationId]/import/route";
import * as business from "./businesses/[id]/route";
import * as newBusiness from "./businesses/new/route";
import * as signIn from "./sign-in/route";

const BASE = "https://reviews.example.test";
const EMAIL = "ops-import@operator.example.test";
const PW = "operator import test password";
const TOTP = generateTotpSecret();
const RUN = Math.floor(Math.random() * 250);
let ip = 0;
// Far from routes.test.ts's steps, so the two files never share a one-time code.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 5000;

const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
const headers = (extra: Record<string, string>) => ({ origin: BASE, "x-real-ip": `10.8.${RUN}.${ip}`, ...extra });
const post = (fields: Record<string, string | string[]>, extra: Record<string, string> = {}) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
  return new Request(`${BASE}/operator/x`, {
    method: "POST",
    headers: headers({ "content-type": "application/x-www-form-urlencoded", ...extra }),
    body,
  });
};
const multipart = (fd: FormData, extra: Record<string, string> = {}) =>
  new Request(`${BASE}/operator/x`, { method: "POST", headers: headers(extra), body: fd });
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
        name: "Import Route Test Plumbing",
        vertical: "plumbing",
        languages: ["en"],
        toneNotes: "",
        approvedFacts: "",
        "location.name": "Jersey City",
        "location.reviewLink": "https://g.page/r/import-test/review",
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
const recent = () => new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString().slice(0, 10);
const HEADER = "name,phone,email,visit_time,consent_method,consent_date,evidence_ref";
const uploadForm = (attestationId: string, csv: string | null, wording = "estimate-v2") => {
  const fd = new FormData();
  fd.set("attestationId", attestationId);
  fd.set("consentWordingVersion", wording);
  if (csv !== null) fd.set("file", new File([csv], "customers.csv", { type: "text/csv" }));
  return fd;
};

let passwordHash: string;
beforeAll(async () => {
  await migrate(db, { migrationsFolder: "./drizzle" });
  passwordHash = await hashPassword(PW);
});
beforeEach(() => {
  ip++;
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
  await db.delete(s.businesses).where(like(s.businesses.name, "Import Route Test%"));
  await db.delete(s.operatorSessions);
});

describe("access control", () => {
  it("sends the attestation and upload routes to sign-in without an operator session", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    for (const r of [
      await attestations.POST(post(attForm()), ctx({ id })),
      await upload.GET(get(), ctx({ id, locationId: id })),
      await upload.POST(multipart(uploadForm(id, HEADER)), ctx({ id, locationId: id })),
    ]) {
      expect(r.status).toBe(303);
      expect(r.headers.get("location")).toBe("/operator/sign-in");
    }
  });

  it("refuses cross-site posts even with a valid session", async () => {
    const cookie = await signedIn();
    const { id, locationId } = await created(cookie);
    expect(
      (await attestations.POST(post(attForm(), { cookie, origin: "https://evil.example" }), ctx({ id }))).status,
    ).toBe(403);
    const r = await upload.POST(
      multipart(uploadForm(id, HEADER), { cookie, origin: "https://evil.example" }),
      ctx({ id, locationId }),
    );
    expect(r.status).toBe(403);
  });
});

describe("consent attestation and CSV upload", () => {
  it("records an attestation, uploads a CSV and shows row numbers and reasons only", async () => {
    const cookie = await signedIn();
    const { id, locationId } = await created(cookie);

    // Before any attestation, the upload page says to record one and has no form.
    const empty = await (await upload.GET(get(cookie), ctx({ id, locationId }))).text();
    expect(empty).toContain("consent attestation on the business page first");
    expect(empty).not.toContain('type="file"');
    // A stale or scripted post with no attestation on file is refused (400), and nothing is imported.
    const stale = await upload.POST(
      multipart(uploadForm("00000000-0000-4000-8000-000000000abc", HEADER), { cookie }),
      ctx({ id, locationId }),
    );
    expect(stale.status).toBe(400);

    // The business page links to the upload page and has the attestation form.
    const bizPage = await (await business.GET(get(cookie), ctx({ id }))).text();
    expect(bizPage).toContain(`/operator/businesses/${id}/locations/${locationId}/import`);
    expect(bizPage).toContain(`action="/operator/businesses/${id}/attestations"`);

    const bad = await attestations.POST(
      post(attForm({ signedAt: "2999-01-01", documentRef: "" }), { cookie }),
      ctx({ id }),
    );
    expect(bad.status).toBe(400);
    const badBody = await bad.text();
    expect(badBody).toContain("can&#39;t be in the future");
    expect(badBody).toContain('id="att-documentRef-error"');

    const ok = await attestations.POST(post(attForm(), { cookie }), ctx({ id }));
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe(`/operator/businesses/${id}?saved=attestation`);
    const [att] = await db.select().from(s.consentAttestations).where(eq(s.consentAttestations.businessId, id));
    const shown = await (
      await business.GET(get(cookie, `/operator/businesses/${id}?saved=attestation`), ctx({ id }))
    ).text();
    expect(shown).toContain("Consent attestation recorded.");
    expect(shown).toContain("ATT-&lt;7&gt;");
    expect(shown).not.toContain("ATT-<7>");

    const form = await (await upload.GET(get(cookie), ctx({ id, locationId }))).text();
    expect(form).toContain('enctype="multipart/form-data"');
    expect(form).toContain(
      `<option value="">Choose…</option><option value="${att.id}">2026-11-20 · ATT-&lt;7&gt;</option>`,
    );
    expect(form).toContain("Nothing is sent until the business is live.");

    const day = recent();
    const csv = [
      HEADER,
      `Ana Example,201-555-0111,,${day},signed_estimate,2026-01-05,EST-1`,
      `Ben Example,201-555-0112,ben@example.test,${day},,,`,
      `Cal Example,201-555-0113,,${day},,,`,
    ].join("\n");
    const res = await upload.POST(multipart(uploadForm(att.id, csv), { cookie }), ctx({ id, locationId }));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("3 rows read: 2 added, 0 skipped, 1 rejected.");
    expect(body).toContain("the phone number has no consent record and there is no email");
    expect(body).toContain("1 row: 4");
    for (const secret of ["555-0111", "555-0112", "ben@example.test", "Ana Example", "EST-1"])
      expect(body).not.toContain(secret);
    expect(await db.select().from(s.customers).where(eq(s.customers.locationId, locationId))).toHaveLength(2);

    // The same file again adds nothing.
    const again = await (
      await upload.POST(multipart(uploadForm(att.id, csv), { cookie }), ctx({ id, locationId }))
    ).text();
    expect(again).toContain("3 rows read: 0 added, 2 skipped, 1 rejected.");
    expect(await db.select().from(s.visits).where(eq(s.visits.locationId, locationId))).toHaveLength(2);
  });

  it("shows form and file errors and imports nothing", async () => {
    const cookie = await signedIn();
    const { id, locationId } = await created(cookie);
    await attestations.POST(post(attForm(), { cookie }), ctx({ id }));
    const [att] = await db.select().from(s.consentAttestations).where(eq(s.consentAttestations.businessId, id));

    const noFile = await upload.POST(multipart(uploadForm(att.id, null, "<v1>"), { cookie }), ctx({ id, locationId }));
    expect(noFile.status).toBe(400);
    const noFileBody = await noFile.text();
    expect(noFileBody).toContain('id="up-file-error"');
    expect(noFileBody).toContain('value="&lt;v1&gt;"');

    const otherAtt = await upload.POST(
      multipart(uploadForm("00000000-0000-4000-8000-000000000abc", HEADER), { cookie }),
      ctx({ id, locationId }),
    );
    expect(otherAtt.status).toBe(400);
    expect(await otherAtt.text()).toContain('id="up-attestationId-error"');

    const cols = await upload.POST(
      multipart(uploadForm(att.id, "name,phone\nA,1"), { cookie }),
      ctx({ id, locationId }),
    );
    expect(cols.status).toBe(400);
    expect(await cols.text()).toContain("missing these columns: email, visit_time");

    expect(await db.select().from(s.customers).where(eq(s.customers.locationId, locationId))).toHaveLength(0);
  });

  it("404s for a location of another business or an unknown one, and is read-only once offboarded", async () => {
    const cookie = await signedIn();
    const a = await created(cookie);
    const b = await created(cookie);
    expect((await upload.GET(get(cookie), ctx({ id: a.id, locationId: b.locationId }))).status).toBe(404);
    expect((await upload.GET(get(cookie), ctx({ id: "nope", locationId: "nope" }))).status).toBe(404);

    await db.update(s.businesses).set({ status: "offboarded" }).where(eq(s.businesses.id, a.id));
    expect((await upload.GET(get(cookie), ctx({ id: a.id, locationId: a.locationId }))).status).toBe(409);
    const r = await upload.POST(
      multipart(uploadForm(a.id, HEADER), { cookie }),
      ctx({ id: a.id, locationId: a.locationId }),
    );
    expect(r.status).toBe(409);
    expect((await attestations.POST(post(attForm(), { cookie }), ctx({ id: a.id }))).status).toBe(409);
    expect(await db.select().from(s.consentAttestations).where(eq(s.consentAttestations.businessId, a.id))).toEqual([]);
  });
});
