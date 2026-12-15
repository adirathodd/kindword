// Audit F-156-2 (FR-14): public/owner/app.js built the POST body with new FormData(form, submitter). Browsers without the
// submitter argument (Safari before 16.4, so every iPhone stuck on iOS 15 or 16.0-16.3; Chrome and Edge before 112;
// Firefox before 111) ignore it, so the clicked button's name=action value is missing; Safari before 15.4 has no
// ev.submitter at all. The route then answers 400 "Something went wrong", which the script swaps in (it is HTML), so
// the owner can never approve or reject with the script on. Simulated here with a FormData that ignores its second
// argument, as those browsers do, feeding the script's request into the real route handler. Fake data only.
import { readFileSync } from "node:fs";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/client";
import * as s from "../../db/schema";
import { createSignInLink } from "../../inbox/auth";
import * as decision from "./drafts/[id]/route";
import * as signIn from "./sign-in/[token]/route";

const BASE = "https://reviews.example.test";
const ctx = <K extends string>(key: K, value: string) =>
  ({ params: Promise.resolve({ [key]: value }) }) as unknown as RouteContext<never>;
const SCRIPT = readFileSync("public/owner/app.js", "utf8");

const businessIds: string[] = [];
let L: string;
beforeAll(() => migrate(db, { migrationsFolder: "./drizzle" }));
beforeEach(async () => {
  vi.stubEnv("APP_BASE_URL", BASE);
  const [b] = await db
    .insert(s.businesses)
    .values({ name: "F156 Plumbing", vertical: "plumbing", ownerEmail: "owner@example.test" })
    .returning();
  businessIds.push(b.id);
  const [l] = await db
    .insert(s.locations)
    .values({ businessId: b.id, name: "Main", timezone: "America/New_York", reviewLink: "https://g.page/r/t" })
    .returning();
  L = l.id;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await db.delete(s.businesses).where(inArray(s.businesses.id, businessIds.splice(0)));
});
afterAll(() => db.$client.end());

async function pendingDraft() {
  const [r] = await db
    .insert(s.reviews)
    .values({
      locationId: L,
      googleReviewId: `f156-${crypto.randomUUID()}`,
      rating: 5,
      text: "Great",
      reviewerName: "Sam",
    })
    .returning();
  const [d] = await db
    .insert(s.replyDrafts)
    .values({
      reviewId: r.id,
      locationId: L,
      draftText: "Thanks, Sam. Glad it went well.",
      status: "awaiting_owner",
      model: "m",
      promptVersion: 1,
    })
    .returning();
  return d.id;
}
async function cookieFor(locationId: string) {
  const { url } = await createSignInLink(locationId, { baseUrl: BASE });
  const token = url.slice(url.lastIndexOf("/") + 1);
  const res = await signIn.POST(
    new Request(url, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" },
      body: "",
    }),
    ctx("token", token),
  );
  return res.headers.get("set-cookie")!.split(";")[0];
}
const statusOf = async (id: string) =>
  (await db.select({ s: s.replyDrafts.status }).from(s.replyDrafts).where(eq(s.replyDrafts.id, id)))[0].s;

// Loads app.js against a minimal page and returns its submit handler. FormData: the browser's, as given.
function loadScript(FormDataImpl: unknown, cookie: string, draftId: string, statuses: number[]) {
  const handlers: Record<string, (ev: unknown) => Promise<void>> = {};
  class HTMLFormElement {}
  vi.stubGlobal("HTMLFormElement", HTMLFormElement);
  vi.stubGlobal("Element", class {});
  vi.stubGlobal("FormData", FormDataImpl);
  vi.stubGlobal("location", new URL(`${BASE}/inbox`));
  vi.stubGlobal("history", { pushState() {}, replaceState() {} });
  vi.stubGlobal("window", { addEventListener() {}, scrollTo() {} });
  vi.stubGlobal(
    "DOMParser",
    class {
      parseFromString() {
        return { title: "Review replies", body: { className: "app", childNodes: [] } };
      }
    },
  );
  vi.stubGlobal("document", {
    title: "",
    body: { className: "", setAttribute() {}, removeAttribute() {}, replaceChildren() {} },
    addEventListener: (t: string, fn: (ev: unknown) => Promise<void>) => void (handlers[t] = fn),
    querySelector: () => null,
    contains: () => true,
  });
  // The browser's fetch, as far as the server sees it: a same-origin POST with the owner's cookie.
  vi.stubGlobal("fetch", async (url: URL, init: { method?: string; body?: URLSearchParams }) => {
    const res = await decision.POST(
      new Request(url.href, {
        method: init.method,
        body: init.body,
        headers: {
          cookie,
          origin: BASE,
          "sec-fetch-site": "same-origin",
          "content-type": "application/x-www-form-urlencoded",
        },
      }),
      ctx("id", draftId),
    );
    statuses.push(res.status);
    return { headers: new Headers({ "content-type": "text/html" }), url: `${BASE}/inbox`, text: async () => "" };
  });
  new Function(SCRIPT)();
  const form = Object.assign(Object.create(HTMLFormElement.prototype), {
    dataset: {},
    method: "post",
    getAttribute: (n: string) => (n === "action" ? `/inbox/drafts/${draftId}` : null),
    fields: [["text", "Thanks, Sam. Glad it went well."]] as [string, string][],
    requestSubmit() {},
  });
  return { submit: handlers.submit, form };
}

// A browser whose FormData constructor ignores the submitter argument (the form's own fields only).
class FormDataWithoutSubmitter extends URLSearchParams {
  constructor(form: { fields: [string, string][] }) {
    super(form.fields);
  }
}

describe("the page-swap script approves in browsers without FormData(form, submitter)", () => {
  it("Approve still approves when FormData ignores the submitter", async () => {
    const id = await pendingDraft();
    const cookie = await cookieFor(L);
    const statuses: number[] = [];
    const { submit, form } = loadScript(FormDataWithoutSubmitter, cookie, id, statuses);
    const approve = { name: "action", value: "approve", disabled: false };
    let prevented = false;
    await submit({
      target: form,
      submitter: approve,
      defaultPrevented: false,
      preventDefault: () => (prevented = true),
    });
    expect(prevented).toBe(true);
    expect(statuses).toEqual([303]);
    expect(await statusOf(id)).toBe("approved");
  });

  it("control: a browser whose FormData honours the submitter approves", async () => {
    class ModernFormData extends URLSearchParams {
      constructor(form: { fields: [string, string][] }, submitter?: { name: string; value: string }) {
        super(form.fields);
        if (submitter) this.append(submitter.name, submitter.value);
      }
    }
    const id = await pendingDraft();
    const statuses: number[] = [];
    const { submit, form } = loadScript(ModernFormData, await cookieFor(L), id, statuses);
    const approve = { name: "action", value: "approve", disabled: false };
    await submit({ target: form, submitter: approve, defaultPrevented: false, preventDefault() {} });
    expect(statuses).toEqual([303]);
    expect(await statusOf(id)).toBe("approved");
  });

  it("with no ev.submitter (Safari before 15.4) the script leaves the submit to the browser", async () => {
    const id = await pendingDraft();
    const cookie = await cookieFor(L);
    const statuses: number[] = [];
    const { submit, form } = loadScript(FormDataWithoutSubmitter, cookie, id, statuses);
    let prevented = false;
    await submit({
      target: form,
      submitter: undefined,
      defaultPrevented: false,
      preventDefault: () => (prevented = true),
    });
    expect(statuses).toEqual([]); // nothing posted without the button's action
    expect(prevented).toBe(false);
    expect(await statusOf(id)).toBe("awaiting_owner");
  });
});
