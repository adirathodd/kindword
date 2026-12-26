// End-to-end tests of deleting a waitlist entry on request (SPEC Retention, D-8) through the real route handlers,
// against the Postgres in DATABASE_URL. Fake data only.
import { and, eq, like } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../../accounts/password";
import { db, type Db } from "../../db/client";
import * as s from "../../db/schema";
import { TOTP_PERIOD_S, generateTotpSecret, totpCode } from "../../operator/totp";
import { deleteWaitlistEntry, findWaitlistEntry, shownEntry } from "../../operator/waitlistDeletion";
import { waitlistPage } from "../../operator/waitlistPage";
import { WAITLIST_PAGE_SIZE } from "../../operator/waitlist";
import { joinWaitlist } from "../../waitlist/waitlist";
import * as operator from "./route";
import * as signIn from "./sign-in/route";
import * as waitlist from "./waitlist/route";
import * as deletion from "./waitlist-deletion/route";

const BASE = "https://reviews.example.test";
const URL_PATH = "/operator/waitlist-deletion";
const EMAIL = "ops-waitlist@operator.example.test";
const PW = "operator waitlist deletion password";
const TOTP = generateTotpSecret();
const RUN = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
const NET = Math.floor(Math.random() * 250);
let ip = 0;
// Far from the other operator route tests' steps, so no two files share a one-time code.
let step = Math.floor(Date.now() / 1000 / TOTP_PERIOD_S) + 85000;

const post = (fields: Record<string, string>, extra: Record<string, string> = {}) =>
  new Request(`${BASE}${URL_PATH}`, {
    method: "POST",
    headers: {
      origin: BASE,
      "x-real-ip": `10.61.${NET}.${ip}`,
      "content-type": "application/x-www-form-urlencoded",
      ...extra,
    },
    body: new URLSearchParams(fields),
  });
const get = (cookie: string, path = URL_PATH) => new Request(`${BASE}${path}`, { headers: { cookie } });

async function signedIn() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(++step * TOTP_PERIOD_S * 1000 + 1000);
  const res = await signIn.POST(post({ email: EMAIL, password: PW, code: totpCode(TOTP, step) }));
  vi.useRealTimers();
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

let k = 0;
const newEmail = () => `wd-${RUN}-${++k}@example.test`;
// Through the real sign-up function, so the entry is stored exactly as the landing page stores it.
async function join(email = newEmail(), now = new Date(), business = "Acme Plumbing") {
  const input = {
    name: "<b>Pat</b>",
    business,
    email,
    maps: "https://maps.app.goo.gl/example",
    kind: "Plumbing",
  };
  const deps = { email: { send: vi.fn() } as never, baseUrl: BASE, now };
  expect(await joinWaitlist(input, `wd-${RUN}-${++k}`, deps)).toEqual({ ok: true });
  return (await findWaitlistEntry(email.trim().toLowerCase()))!;
}
const audit = (id: string) =>
  db
    .select()
    .from(s.auditLog)
    .where(and(eq(s.auditLog.entity, "waitlist_entry"), eq(s.auditLog.entityId, id)));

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
  await db.delete(s.waitlistEntries).where(like(s.waitlistEntries.normalizedEmail, `%wd-${RUN}-%`));
  await db.delete(s.operatorSessions);
});

describe("the waitlist page (D-8)", () => {
  const FUTURE = Date.UTC(2090, 0, 1, 17); // ahead of any other entry in the database, so the order is known
  const page = async (cookie: string, query = "") =>
    (await waitlist.GET(get(cookie, `/operator/waitlist${query}`))).text();

  it("sends a visitor to sign in", async () => {
    const res = await waitlist.GET(get("", "/operator/waitlist"));
    expect(res.headers.get("location")).toBe("/operator/sign-in");
  });

  it("shows each entry, escaped, latest request first, and leads to the deletion check", async () => {
    const cookie = await signedIn();
    const first = await join(newEmail(), new Date(FUTURE));
    const second = await join(newEmail(), new Date(FUTURE + 1000), "Second Plumbing");
    expect(await (await operator.GET(get(cookie, "/operator"))).text()).toContain('href="/operator/waitlist"');

    const res = await waitlist.GET(get(cookie, "/operator/waitlist"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    for (const shown of [second.email, "Second Plumbing", "https://maps.app.goo.gl/example", "Jan 1, 2090"])
      expect(text).toContain(shown);
    expect(text).toContain("&lt;b&gt;Pat&lt;/b&gt;");
    expect(text).not.toContain("<b>Pat");
    expect(text).not.toMatch(/(href|action)="[^"]*@/); // no address in a URL
    expect(text.indexOf(second.email)).toBeLessThan(text.indexOf(first.email));

    // A repeat request moves the entry up.
    await join(first.email, new Date(FUTURE + 2000));
    const again = await page(cookie);
    expect(again.indexOf(first.email)).toBeLessThan(again.indexOf(second.email));

    // The button's form shows the confirmation and deletes nothing.
    expect(text).toContain(`name="email" value="${second.normalizedEmail}"`);
    const confirm = await deletion.POST(post({ step: "find", email: second.normalizedEmail }, { cookie }));
    expect(confirm.status).toBe(200);
    expect(await findWaitlistEntry(second.normalizedEmail)).not.toBeNull();
  });

  it("splits a long list into pages", async () => {
    const cookie = await signedIn();
    const rows = Array.from({ length: WAITLIST_PAGE_SIZE + 1 }, (_, i) => {
      const email = `page${String(i).padStart(3, "0")}.wd-${RUN}-p@example.test`;
      const at = new Date(FUTURE + 100_000 - i * 1000);
      const row = { name: "Pat", businessName: "Acme", mapsUrl: "https://g.page/acme", businessKind: "Plumbing" };
      return { ...row, email, normalizedEmail: email, createdAt: at, updatedAt: at };
    });
    await db.insert(s.waitlistEntries).values(rows);
    const last = rows[WAITLIST_PAGE_SIZE].email;
    const one = await page(cookie);
    expect(one).toContain(rows[0].email);
    expect(one).not.toContain(last);
    expect(one).toContain('href="/operator/waitlist?page=2"');
    expect(one).not.toContain("Newer requests");
    const two = await page(cookie, "?page=2");
    expect(two).toContain(last);
    expect(two).toContain('href="/operator/waitlist?page=1"');
    // Not a page number: the first page. Past the end: the last page.
    for (const bad of ["0", "-1", "x", "99999999"]) expect(await page(cookie, `?page=${bad}`)).toBe(one);
    const end = await page(cookie, "?page=999999");
    expect(end).toContain("Newer requests");
    expect(end).not.toContain("Older requests");
  });

  it("says when nobody is on it", async () => {
    const res = waitlistPage({ entries: [], total: 0, page: 1, pages: 1 });
    expect(await res.text()).toContain("Nobody is on the waitlist.");
  });
});

describe("deleting a waitlist entry on request (D-8)", () => {
  it("refuses a visitor and a cross-site post", async () => {
    const w = await join();
    const submit = { step: "delete", email: w.normalizedEmail, shown: shownEntry(w), confirm: "yes" };
    expect((await deletion.POST(post(submit))).headers.get("location")).toBe("/operator/sign-in");
    const cookie = await signedIn();
    expect((await deletion.POST(post(submit, { cookie, origin: "https://evil.example" }))).status).toBe(403);
    expect(await findWaitlistEntry(w.normalizedEmail)).not.toBeNull();
  });

  it("finds, shows and, once confirmed, deletes only that entry", async () => {
    const cookie = await signedIn();
    const w = await join();
    const other = await join();
    expect(await (await operator.GET(get(cookie, "/operator"))).text()).toContain(`href="${URL_PATH}"`);
    expect(await (await deletion.GET(get(cookie))).text()).toContain("Find entry");

    // Capitals and spaces around the address do not matter.
    const found = await deletion.POST(post({ step: "find", email: ` ${w.email.toUpperCase()} ` }, { cookie }));
    expect(found.status).toBe(200);
    expect(found.headers.get("cache-control")).toBe("no-store");
    const text = await found.text();
    expect(text).toContain("&lt;b&gt;Pat&lt;/b&gt;");
    expect(text).toContain(`name="shown" value="${shownEntry(w)}"`);

    const submit = { step: "delete", email: w.normalizedEmail, shown: shownEntry(w) };
    const unticked = await deletion.POST(post(submit, { cookie }));
    expect(unticked.status).toBe(400);
    expect(await unticked.text()).toContain('id="wd-confirm-error"');
    expect(await findWaitlistEntry(w.normalizedEmail)).not.toBeNull(); // nothing deleted before the confirmation

    // Submitted twice: the second one lands on the same page and writes nothing.
    for (let i = 0; i < 2; i++) {
      const res = await deletion.POST(post({ ...submit, confirm: "yes" }, { cookie }));
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`${URL_PATH}?done=1`); // no address in the URL
    }
    expect(await findWaitlistEntry(w.normalizedEmail)).toBeNull();
    expect(await findWaitlistEntry(other.normalizedEmail)).not.toBeNull();
    const rows = await audit(w.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "deleted", detail: "reason=request", locationId: null });
    expect(rows[0].actor).toMatch(/^operator_session:/);
    expect(await (await deletion.GET(get(cookie, `${URL_PATH}?done=1`))).text()).toContain('role="status"');
  });

  it("does not delete an entry the person sent again after the operator looked", async () => {
    const cookie = await signedIn();
    const w = await join(newEmail(), new Date(Date.now() - 60_000));
    const submit = { step: "delete", email: w.normalizedEmail, shown: shownEntry(w), confirm: "yes" };
    // The same row, updated by a repeat request.
    const again = await join(w.email, new Date(), "Acme Heating");
    expect(again.id).toBe(w.id);
    const updated = await deletion.POST(post(submit, { cookie }));
    expect(updated.status).toBe(409);
    const text = await updated.text();
    expect(text).toContain("Nothing was deleted");
    expect(text).toContain("Acme Heating");
    // A new row for the same address, after the old one was deleted.
    await db.delete(s.waitlistEntries).where(eq(s.waitlistEntries.id, w.id));
    await join(w.email);
    expect((await deletion.POST(post(submit, { cookie }))).status).toBe(409);
    // A form without a valid entry on it deletes nothing either.
    for (const shown of ["", "x/1", `${w.id}/`, `${w.id}/99999999999999999999`, `${w.id}/999999999999999`])
      expect((await deletion.POST(post({ ...submit, shown }, { cookie }))).status).toBe(409);
    expect(await findWaitlistEntry(w.normalizedEmail)).not.toBeNull();
    expect(await audit(w.id)).toHaveLength(0);
  });

  it("marks a bad address and an unknown one, and keeps what was typed", async () => {
    const cookie = await signedIn();
    const bad = await deletion.POST(post({ step: "find", email: "not an email" }, { cookie }));
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('value="not an email"');
    const none = await deletion.POST(post({ step: "find", email: "nobody@example.test" }, { cookie }));
    expect(none.status).toBe(404);
    const text = await none.text();
    expect(text).toContain("No waitlist entry has this email");
    expect(text).toContain('id="wd-email-error"');
  });

  it("finds an address only the waitlist's own check accepts", async () => {
    const cookie = await signedIn();
    const w = await join(`pät.wd-${RUN}-${++k}@example.test`);
    expect((await deletion.POST(post({ step: "find", email: w.email }, { cookie }))).status).toBe(200);
  });

  it("keeps the address out of a database error", async () => {
    const fail = () => {
      throw Object.assign(new Error("query failed: params: pat@example.test"), { cause: { code: "57014" } });
    };
    const broken = { select: fail, transaction: async () => fail() } as unknown as Db;
    await expect(findWaitlistEntry("pat@example.test", broken)).rejects.toThrow(
      /^finding a waitlist entry failed \(57014\)$/,
    );
    await expect(deleteWaitlistEntry({ sessionId: "x" } as never, "pat@example.test", "", broken)).rejects.toThrow(
      /^deleting a waitlist entry failed \(57014\)$/,
    );
  });
});
