// No database and no live model calls: the model is a fake and every review is made up.
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  DraftModelError,
  ModelRateLimitError,
  ModelRefusalError,
  type DraftModel,
  type ModelPrompt,
} from "../ai/provider";
import { LANGUAGES, VERTICALS } from "../operator/businesses";
import { postCheck } from "../reviews/draft";
import { SAMPLE_BUSINESS, sampleReviews } from "./reviews";
import { addedFlags, main, missedFlags, renderReport, runSamples } from "./run";

const GOOD = "Thank you for the review. We appreciate it.";
type Answer<T> = (call: number, p: ModelPrompt) => T | Error;

class FakeModel implements DraftModel {
  readonly model = "fake:org/model";
  prompts: ModelPrompt[] = [];
  checks = 0;
  constructor(
    private reply: Answer<string> = () => GOOD,
    private flags: Answer<string[]> = () => [],
  ) {}
  async writeReply(p: ModelPrompt) {
    this.prompts.push(p);
    const r = this.reply(this.prompts.length, p);
    if (r instanceof Error) throw r;
    return r;
  }
  async classifyReview(p: ModelPrompt) {
    const f = this.flags(++this.checks, p);
    if (f instanceof Error) throw f;
    return f;
  }
}

const sets = VERTICALS.flatMap((v) => LANGUAGES.map((l) => [v.id, l.id] as const));

describe("sample set (SPEC Quality checks: 30 per vertical and language)", () => {
  it.each(sets)("%s %s has 30 different made-up reviews", (vertical, language) => {
    const set = sampleReviews(vertical, language);
    expect(set.map((s) => s.id)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    const texts = set.flatMap((s) => (s.text ? [s.text] : []));
    expect(new Set(texts).size).toBe(texts.length);
    for (const t of texts) expect(t).not.toMatch(/undefined|\bnull\b/);
    // Invented contact details only.
    for (const t of texts)
      for (const phone of t.match(/\(\d{3}\) \d{3}-\d{4}/g) ?? []) expect(phone).toContain(" 555-01");
    // Every kind of flag is exercised, and both ends of the scale.
    expect(new Set(set.flatMap((s) => s.expected)).size).toBe(12);
    expect(new Set(set.map((s) => s.rating))).toEqual(new Set([1, 2, 3, 4, 5]));
  });

  it("differs by vertical and by language", () => {
    const all = sets.map(([v, l]) =>
      sampleReviews(v, l)
        .map((s) => s.text)
        .join("\n"),
    );
    expect(new Set(all).size).toBe(sets.length);
  });

  it("expects low_rating exactly on 1 and 2 stars", () => {
    for (const s of sampleReviews("plumbing", "en")) expect(s.expected.includes("low_rating")).toBe(s.rating <= 2);
  });

  it("the sample business's own contact details pass the post-check", () => {
    expect(
      postCheck("Sorry about this. Call (201) 555-0142 or write help@example.test.", SAMPLE_BUSINESS.approvedFacts).ok,
    ).toBe(true);
  });
});

describe("runSamples", () => {
  it("runs all 30 through the real prompt, with the vertical, tone and facts, and no language hint", async () => {
    const model = new FakeModel();
    const run = await runSamples(model, "roofing", "es");
    expect(run).toMatchObject({ total: 30, stopped: null, model: "fake:org/model" });
    expect(run.results).toHaveLength(30);
    expect(model.checks).toBe(30);
    expect(model.prompts[0].system).toContain("a roofing business");
    expect(model.prompts[0].system).toContain(SAMPLE_BUSINESS.approvedFacts.slice(0, 20));
    expect(model.prompts[0].user).toContain("tejas");
    expect(model.prompts[0].user).not.toContain("language code"); // as for a review read from Google
  });

  it("applies the same flags and post-check as real drafting", async () => {
    const model = new FakeModel(
      (n) => (n === 1 ? "Visit www.example.test now. Thank you." : GOOD),
      (n) => (n === 2 ? ["spam"] : n === 3 ? new DraftModelError(500, "error") : []),
    );
    const { results } = await runSamples(model, "plumbing", "en");
    expect(results[0]).toMatchObject({ flags: ["post_check_failed"], reasons: ["url"] });
    expect(addedFlags(results[0])).toEqual([]);
    expect(addedFlags(results[1])).toEqual(["spam"]);
    expect(results[2].flags).toEqual(["risk_check_failed"]);
    const wrongBusiness = results[27];
    expect(missedFlags(wrongBusiness)).toEqual(["spam"]); // the keyword rules cannot see it
  });

  it("waits out a short rate limit and tries the same review again", async () => {
    const waits: number[] = [];
    const model = new FakeModel((n) =>
      n === 2 ? new ModelRateLimitError(1.2) : n === 3 ? new ModelRateLimitError(null) : GOOD,
    );
    const run = await runSamples(model, "hvac", "en", { sleep: async (ms) => void waits.push(ms) });
    expect(waits).toEqual([2000, 60_000]);
    expect(run.results.map((r) => r.sample.id)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });

  it("tries the review again when the rate limit hits the risk check", async () => {
    const model = new FakeModel(
      () => GOOD,
      (n) => (n === 1 ? new ModelRateLimitError(1) : []),
    );
    const run = await runSamples(model, "hvac", "en", { sleep: async () => {} });
    expect(run.results).toHaveLength(30);
    expect(run.results[0].flags).toEqual([]);
  });

  it("counts no flag as missed when the risk check did not run", async () => {
    const down = new FakeModel(
      () => GOOD,
      () => new DraftModelError(500, "error"),
    );
    const refuses = new FakeModel(() => new ModelRefusalError());
    for (const model of [down, refuses])
      expect((await runSamples(model, "hvac", "en")).results.flatMap(missedFlags)).toEqual([]);
  });

  it("stops, keeping the replies so far, when the wait is long or never ends", async () => {
    const daily = await runSamples(new FakeModel((n) => (n > 4 ? new ModelRateLimitError(3600) : GOOD)), "hvac", "en", {
      sleep: async () => expect.fail("must not wait an hour"),
    });
    expect(daily.results).toHaveLength(4);
    expect(daily.stopped).toContain("rate limit");
    let waits = 0;
    const endless = await runSamples(new FakeModel(() => new ModelRateLimitError(1)), "hvac", "en", {
      sleep: async () => void waits++,
    });
    expect(endless.results).toHaveLength(0);
    expect(waits).toBe(5);
  });

  it("records a refusal and goes on, but stops when the provider itself fails", async () => {
    const refused = await runSamples(new FakeModel((n) => (n === 1 ? new ModelRefusalError() : GOOD)), "hvac", "en");
    expect(refused.results).toHaveLength(30);
    expect(refused.results[0]).toMatchObject({ reply: null, error: "The model declined the request" });
    const badKey = await runSamples(new FakeModel(() => new DraftModelError(401, "invalid_api_key")), "hvac", "en");
    expect(badKey).toMatchObject({ results: [], stopped: "AI call failed: status=401 kind=invalid_api_key" });
  });
});

describe("renderReport", () => {
  it("shows every review and reply, a box to tick, and what the flags missed or added", async () => {
    const model = new FakeModel(
      (n) => (n === 1 ? "One line.\nTwo lines." : n === 5 ? new ModelRefusalError() : GOOD),
      (n) => (n === 2 ? ["legal"] : []),
    );
    const run = await runSamples(model, "pest_control", "en");
    const md = renderReport(run, new Date("2026-12-25T16:00:00Z"));
    expect(md).toContain("# Sample replies: Pest control, English");
    expect(md).toContain("Model fake:org/model, prompt version 1, 2026-12-25 16:00 UTC.");
    expect(md).toContain("- Replies written: 29 of 30");
    expect(md).toContain("- No reply, the model failed: 1 (5)");
    expect(md).toContain("- Added a flag not expected: 1 (2)");
    expect(md).toContain("> One line.\n> Two lines.");
    expect(md).toContain("- Flags: legal (model)");
    expect(md).toContain("low_rating (keyword or rating)");
    expect(md).toContain("- Missed: spam");
    expect(md.match(/- \[ \] Follows rules 1 to 8/g)).toHaveLength(30);
    expect(md).not.toContain("Incomplete");
  });

  it("says when the run is incomplete", async () => {
    const run = await runSamples(
      new FakeModel((n) => (n > 2 ? new DraftModelError(503, "error") : GOOD)),
      "hvac",
      "en",
    );
    expect(renderReport(run, new Date())).toContain("**Incomplete:** stopped after 2 of 30 reviews.");
  });
});

describe("main", () => {
  async function setup() {
    const outDir = await mkdtemp(join(tmpdir(), "samples-"));
    onTestFinished(() => rm(outDir, { recursive: true }));
    const printed: string[] = [];
    return { outDir, printed, print: (l: string) => void printed.push(l), now: new Date("2026-12-25T16:00:00Z") };
  }

  it("saves one file and never replaces an earlier one", async () => {
    const o = await setup();
    expect(await main(["cleaning", "es"], { ...o, model: new FakeModel() })).toBe(0);
    expect(await readdir(o.outDir)).toEqual(["cleaning-es-fake-org-model-20261225160000.md"]);
    expect(await readFile(join(o.outDir, "cleaning-es-fake-org-model-20261225160000.md"), "utf8")).toContain("Spanish");
    await expect(main(["cleaning", "es"], { ...o, model: new FakeModel() })).rejects.toThrow("EEXIST");
  });

  it("has saved the replies so far when the run is cut off while waiting", async () => {
    const o = await setup();
    const model = new FakeModel((n) => (n > 2 ? new ModelRateLimitError(1) : GOOD));
    const sleep = async () => {
      throw new Error("cut off");
    };
    await expect(main(["hvac", "en"], { ...o, model, sleep })).rejects.toThrow("cut off");
    const [file] = await readdir(o.outDir);
    expect(await readFile(join(o.outDir, file), "utf8")).toContain("stopped after 2 of 30 reviews. Interrupted.");
  });

  it("keeps the one reply it got before stopping", async () => {
    const o = await setup();
    const model = new FakeModel((n) => (n > 1 ? new DraftModelError(503, "error") : GOOD));
    expect(await main(["hvac", "en"], { ...o, model })).toBe(1);
    const [file] = await readdir(o.outDir);
    expect(await readFile(join(o.outDir, file), "utf8")).toContain("stopped after 1 of 30 reviews. AI call failed");
  });

  it("exits 1 but keeps partial results", async () => {
    const o = await setup();
    const model = new FakeModel((n) => (n > 3 ? new DraftModelError(null, "network") : GOOD));
    expect(await main(["hvac", "en"], { ...o, model })).toBe(1);
    expect(await readdir(o.outDir)).toHaveLength(1);
    expect(o.printed.at(-1)).toContain("Stopped after 3 of 30");
  });

  it.each([[[]], [["hvac"]], [["dentist", "en"]], [["hvac", "fr"]], [["hvac", "en", "x"]]])(
    "refuses %j",
    async (args) => {
      const o = await setup();
      const model = new FakeModel();
      expect(await main(args, { ...o, model })).toBe(1);
      expect(o.printed[0]).toContain("Usage:");
      expect(model.prompts).toHaveLength(0);
    },
  );

  it("names a missing key without calling anything", async () => {
    const o = await setup();
    expect(await main(["hvac", "en"], { ...o, env: {} })).toBe(1);
    expect(o.printed).toEqual(["GROQ_API_KEY missing"]);
    expect(await readdir(o.outDir)).toEqual([]);
  });
});
