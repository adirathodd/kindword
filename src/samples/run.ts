// The sample-set run (SPEC AI reply generation, Quality checks; Week 2 gate): writes a reply to each of the 30 made-up
// reviews of one vertical and language with the same prompt, risk check and post-check as real drafting, and saves one
// Markdown file for the operator to read. It uses the AI provider in DRAFT_PROVIDER and DRAFT_MODEL, so two models can
// be compared on the same set. It makes real AI calls (2 per review) but reads no database and sends nothing else.
//   npm run drafts:sample -- plumbing en
//   DRAFT_MODEL=openai/gpt-oss-120b npm run drafts:sample -- plumbing es
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { draftModelFromEnv } from "../ai/config";
import { ModelRateLimitError, type DraftModel } from "../ai/provider";
import { LANGUAGES, VERTICALS } from "../operator/businesses";
import { PROMPT_VERSION, RULES, causedByReview, ruleFlags, writeDraft, type Flag } from "../reviews/draft";
import { SAMPLE_BUSINESS, sampleReviews, type Language, type SampleReview, type Vertical } from "./reviews";

const OUT_DIR = "sample-drafts"; // in .gitignore
// Free-tier limits are per minute and per day. Wait out the first; stop on the second and keep what was written.
const DEFAULT_WAIT_S = 60; // the provider gave no wait
const MAX_WAIT_S = 300;
const MAX_WAITS = 5; // per review

export type SampleResult = { sample: SampleReview; flags: Flag[] } & (
  | { reply: string; reasons: string[] }
  | { reply: null; error: string } // the model failed on this review
);
export type SampleRun = {
  vertical: Vertical;
  language: Language;
  model: string;
  results: SampleResult[];
  total: number;
  stopped: string | null; // why the run ended before the last review
};

const message = (e: unknown) => (e instanceof Error ? e.message : "unknown error");

export async function runSamples(
  model: DraftModel,
  vertical: Vertical,
  language: Language,
  o: {
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
    save?: (run: SampleRun) => Promise<void>; // after every review, so Ctrl-C loses nothing
  } = {},
): Promise<SampleRun> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = o.log ?? (() => {});
  const samples = sampleReviews(vertical, language);
  const run: SampleRun = { vertical, language, model: model.model, results: [], total: samples.length, stopped: null };

  for (const sample of samples) {
    // As the review poll stores them: Google gives no language, so the model has to tell (rule 1).
    const input = {
      ...SAMPLE_BUSINESS,
      vertical,
      language: null,
      rating: sample.rating,
      reviewerName: sample.reviewerName,
      text: sample.text,
    };
    for (let waits = 0; ; waits++) {
      try {
        const { reply, flags, reasons } = await writeDraft(model, input);
        run.results.push({ sample, reply, reasons, flags: [...flags].sort() });
        break;
      } catch (e) {
        if (e instanceof ModelRateLimitError) {
          const seconds = Math.ceil(e.retryAfterSeconds ?? DEFAULT_WAIT_S);
          if (seconds > MAX_WAIT_S || waits >= MAX_WAITS) {
            run.stopped = message(e);
            return run;
          }
          log(`Rate limit reached, waiting ${seconds} s`);
          await sleep(seconds * 1000);
          continue;
        }
        if (!causedByReview(e)) {
          run.stopped = message(e); // the provider is down or misconfigured: every other review would fail too
          return run;
        }
        run.results.push({ sample, reply: null, error: message(e), flags: ruleFlags(input).sort() });
        break;
      }
    }
    await o.save?.(run);
    log(`${run.results.length} of ${run.total} done`);
  }
  return run;
}

// Flags about the draft or the run, not about the review.
const NOT_ABOUT_REVIEW = new Set<Flag>(["post_check_failed", "risk_check_failed"]);
// Nothing counts as missed when the model's risk check did not run: that says nothing about how well it flags.
export const missedFlags = (r: SampleResult) =>
  r.reply === null || r.flags.includes("risk_check_failed")
    ? []
    : r.sample.expected.filter((f) => !r.flags.includes(f));
export const addedFlags = (r: SampleResult) =>
  r.flags.filter((f) => !NOT_ABOUT_REVIEW.has(f) && !r.sample.expected.includes(f));

const label = (list: readonly { id: string; label: string }[], id: string) => list.find((x) => x.id === id)!.label;
const quote = (s: string) => s.replace(/^/gm, "> ");
const list = (flags: readonly string[]) => flags.join(", ") || "none";

export function renderReport(run: SampleRun, at: Date): string {
  const written = run.results.filter((r) => r.reply !== null);
  const which = (rs: SampleResult[]) => (rs.length ? `${rs.length} (${rs.map((r) => r.sample.id).join(", ")})` : "0");
  const lines = [
    `# Sample replies: ${label(VERTICALS, run.vertical)}, ${label(LANGUAGES, run.language)}`,
    "",
    `Model ${run.model}, prompt version ${PROMPT_VERSION}, ${at.toISOString().slice(0, 16).replace("T", " ")} UTC. All reviews are made up.`,
    "",
    ...(run.results.length < run.total
      ? [
          `**Incomplete:** stopped after ${run.results.length} of ${run.total} reviews. ${run.stopped ?? "Interrupted"}.`,
          "",
        ]
      : []),
    `- Replies written: ${written.length} of ${run.total}`,
    `- No reply, the model failed: ${which(run.results.filter((r) => r.reply === null))}`,
    `- Failed the automatic check (length, link, contact details): ${which(run.results.filter((r) => r.flags.includes("post_check_failed")))}`,
    `- Risk check could not run: ${which(run.results.filter((r) => r.flags.includes("risk_check_failed")))}`,
    `- Held for extra care: ${written.filter((r) => r.flags.length).length}, expected ${written.filter((r) => r.sample.expected.length).length}`,
    `- Missed an expected flag: ${which(run.results.filter((r) => missedFlags(r).length))}`,
    `- Added a flag not expected: ${which(run.results.filter((r) => addedFlags(r).length))}`,
    "",
    "Read every reply and tick it when it follows all the rules:",
    "",
    ...RULES.map((r, i) => `${i + 1}. ${r}`),
    "",
    `Business: ${SAMPLE_BUSINESS.businessName}. Tone: ${SAMPLE_BUSINESS.toneNotes}. Approved facts: ${SAMPLE_BUSINESS.approvedFacts}`,
  ];
  for (const r of run.results) {
    const { sample: s } = r;
    const byRule = new Set(ruleFlags(s));
    const missed = missedFlags(r);
    const added = addedFlags(r);
    lines.push(
      "",
      `## ${s.id}. ${s.rating} ${s.rating === 1 ? "star" : "stars"}, ${s.reviewerName ?? "no name"}`,
      "",
      "Review:",
      "",
      quote(s.text ?? "(no text)"),
      "",
      "Reply:",
      "",
      quote(r.reply ?? `(none: ${r.error})`),
      "",
      `- [ ] Follows rules 1 to 8. ${s.look}`,
      `- Flags: ${list(r.flags.map((f) => (NOT_ABOUT_REVIEW.has(f) ? f : `${f} (${byRule.has(f) ? "keyword or rating" : "model"})`)))}`,
    );
    if (r.reply !== null && r.reasons.length) lines.push(`- Failed the automatic check: ${r.reasons.join(", ")}`);
    if (missed.length) lines.push(`- Missed: ${missed.join(", ")}`);
    if (added.length) lines.push(`- Not expected: ${added.join(", ")}`);
  }
  return lines.join("\n") + "\n";
}

const USAGE = `Usage: npm run drafts:sample -- <vertical> <language>
  vertical: ${VERTICALS.map((v) => v.id).join(", ")}
  language: ${LANGUAGES.map((l) => l.id).join(", ")}`;

export type MainOptions = {
  env?: Record<string, string | undefined>;
  model?: DraftModel;
  outDir?: string;
  now?: Date;
  sleep?: (ms: number) => Promise<void>;
  print?: (line: string) => void;
};

// Returns the exit code: 0 when all reviews were tried, 1 otherwise (what was written is still saved).
export async function main(args: string[], o: MainOptions = {}): Promise<number> {
  const print = o.print ?? console.log;
  const vertical = VERTICALS.find((v) => v.id === args[0])?.id;
  const language = LANGUAGES.find((l) => l.id === args[1])?.id;
  if (!vertical || !language || args.length !== 2) {
    print(USAGE);
    return 1;
  }
  let model: DraftModel;
  try {
    model = o.model ?? draftModelFromEnv(o.env ?? process.env);
  } catch (e) {
    print(message(e)); // names the setting, never its value
    return 1;
  }
  const now = o.now ?? new Date();
  const dir = o.outDir ?? OUT_DIR;
  const stamp = now.toISOString().slice(0, 19).replace(/\D/g, "");
  const file = join(dir, `${vertical}-${language}-${model.model.replace(/[^A-Za-z0-9.]+/g, "-")}-${stamp}.md`);
  await mkdir(dir, { recursive: true });
  // The first write refuses to replace a file from an earlier run, which may have your ticks in it.
  let flag = "wx";
  const save = async (r: SampleRun) => {
    await writeFile(file, renderReport(r, now), { flag });
    flag = "w";
  };
  const run = await runSamples(model, vertical, language, { sleep: o.sleep, log: print, save });
  if (run.results.length) {
    await save(run); // with the reason it stopped, if it did
    print(`Saved ${file}`);
  }
  if (run.stopped) print(`Stopped after ${run.results.length} of ${run.total} reviews. ${run.stopped}`);
  return run.stopped ? 1 : 0;
}
