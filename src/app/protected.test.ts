// Every signed-in route refuses a visitor who is not signed in (no cookie, or a made-up one): the inbox answers with
// the branded signed-out card, the account and operator areas send to their sign-in pages. Nothing behind them runs.
// A new signed-in route belongs in this list. Against the Postgres in DATABASE_URL; fake data only.
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client";
import * as nickname from "./account/businesses/[businessId]/nickname/route";
import * as openInbox from "./account/inbox/[locationId]/route";
import * as account from "./account/route";
import * as settings from "./account/settings/route";
import * as draft from "./inbox/drafts/[id]/route";
import * as inbox from "./inbox/route";
import * as customerCopy from "./operator/businesses/[id]/customer-copy/route";
import * as customerCorrection from "./operator/businesses/[id]/customer-correction/route";
import * as waitlist from "./operator/waitlist/route";
import * as waitlistDeletion from "./operator/waitlist-deletion/route";
import * as location from "./operator/businesses/[id]/locations/[locationId]/route";
import * as textingRegistration from "./operator/businesses/[id]/locations/[locationId]/texting-registration/route";
import * as locations from "./operator/businesses/[id]/locations/route";
import * as logins from "./operator/businesses/[id]/logins/route";
import * as business from "./operator/businesses/[id]/route";
import * as newBusiness from "./operator/businesses/new/route";
import * as optOut from "./operator/opt-out/route";
import * as operator from "./operator/route";

const BASE = "https://reviews.example.test";
const ID = "00000000-0000-4000-8000-000000000001";
const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as unknown as RouteContext<never>;
type Handler = (req: Request, ctx: RouteContext<never>) => Promise<Response>;

// A made-up cookie for every session kind, shaped like a real secret so it reaches the database lookup.
const FAKE = ["owner_session", "account_session", "operator_session"].map((n) => `${n}=${"a".repeat(43)}`).join("; ");
const request = (method: string, cookie: string) =>
  new Request(`${BASE}/x`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(method === "POST"
        ? { origin: BASE, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }
        : { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" }),
    },
    body: method === "POST" ? new URLSearchParams({ action: "approve", name: "x", nickname: "x" }) : undefined,
  });

const params = { id: ID, locationId: ID, businessId: ID };
const INBOX: [string, string, Handler][] = [
  ["GET", "/inbox", inbox.GET as Handler],
  ["POST", "/inbox/drafts/[id]", draft.POST as Handler],
];
const ACCOUNT: [string, string, Handler][] = [
  ["GET", "/account", account.GET as Handler],
  ["GET", "/account/settings", settings.GET as Handler],
  ["POST", "/account/inbox/[locationId]", openInbox.POST as Handler],
  ["POST", "/account/businesses/[businessId]/nickname", nickname.POST as Handler],
];
const OPERATOR: [string, string, Handler][] = [
  ["GET", "/operator", operator.GET as Handler],
  ["GET", "/operator/waitlist", waitlist.GET as Handler],
  ["GET", "/operator/waitlist-deletion", waitlistDeletion.GET as Handler],
  ["POST", "/operator/waitlist-deletion", waitlistDeletion.POST as Handler],
  ["GET", "/operator/businesses/new", newBusiness.GET as Handler],
  ["POST", "/operator/businesses/new", newBusiness.POST as Handler],
  ["GET", "/operator/businesses/[id]", business.GET as Handler],
  ["GET", "/operator/businesses/[id]/customer-copy", customerCopy.GET as Handler],
  ["POST", "/operator/businesses/[id]/customer-copy", customerCopy.POST as Handler],
  ["GET", "/operator/businesses/[id]/customer-correction", customerCorrection.GET as Handler],
  ["POST", "/operator/businesses/[id]/customer-correction", customerCorrection.POST as Handler],
  ["POST", "/operator/businesses/[id]", business.POST as Handler],
  ["POST", "/operator/businesses/[id]/locations", locations.POST as Handler],
  ["POST", "/operator/businesses/[id]/locations/[locationId]", location.POST as Handler],
  ["GET", "/operator/businesses/[id]/locations/[locationId]/texting-registration", textingRegistration.GET as Handler],
  ["POST", "/operator/businesses/[id]/logins", logins.POST as Handler],
  ["GET", "/operator/opt-out", optOut.GET as Handler],
  ["POST", "/operator/opt-out", optOut.POST as Handler],
];

beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
beforeEach(() => vi.stubEnv("APP_BASE_URL", BASE));
afterEach(() => vi.unstubAllEnvs());

describe.each([
  ["no cookie", ""],
  ["a made-up cookie", FAKE],
])("signed-in routes with %s", (_, cookie) => {
  it.each(INBOX)("%s %s shows the branded signed-out card", async (method, _path, handler) => {
    const res = await handler(request(method, cookie), ctx(params));
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = await res.text();
    expect(body).toContain('<body class="auth">'); // the sign-in card layout (docs/BRAND.md)
    expect(body).toContain("Sign in to see your replies");
    expect(body).toContain('action="/account/sign-in"');
    expect(body).toContain('href="/account/sign-in/link"');
  });

  it.each(ACCOUNT)("%s %s sends to the account sign-in page", async (method, _path, handler) => {
    const res = await handler(request(method, cookie), ctx(params));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/account/sign-in");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it.each(OPERATOR)("%s %s sends to the operator sign-in page", async (method, _path, handler) => {
    const res = await handler(request(method, cookie), ctx(params));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/operator/sign-in");
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});
