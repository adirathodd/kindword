// SPEC Provider notes (Google OAuth): "a test fails the build if another Google method is called". The first block
// runs the guard over the whole repo; the rest prove the guard catches each way a new Google call could be added.
// No network. Fixture strings only.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkManifest, checkSourceFile, formatViolation, skipDir, type Violation } from "./endpointGuard";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|html|css|json|ya?ml|sh)$/;
// Test files hold fake URLs on purpose; the runtime tests next to each client check what it really requests.
const TEST_FILE = /\.test\.(?:ts|tsx|mts|js|mjs)$/;

const relTo = (root: string, full: string) => relative(root, full).split(sep).join("/");
function sourceFiles(root: string, dir = root, out: string[] = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st) continue; // a dangling symlink (a local tool's lock file) points at nothing to scan
    if (st.isDirectory()) {
      if (!skipDir(relTo(root, full))) sourceFiles(root, full, out);
    } else if (SOURCE.test(name) && !TEST_FILE.test(name) && name !== "package-lock.json") out.push(full);
  }
  return out;
}

const rel = (full: string) => relTo(ROOT, full);
const repoPath = (p: string) => join(ROOT, p);
const GUARD = "src/google/endpointGuard.ts";

describe("the repo calls no Google endpoint outside the allowlist", () => {
  it("finds no Google API host, OAuth host, SDK or endpoint path outside the allowed modules", () => {
    const files = sourceFiles(ROOT);
    expect(files.map(rel)).toEqual(expect.arrayContaining(["src/google/businessProfile.ts", "src/jobs/jobs.ts"]));
    const violations = files
      .filter((f) => rel(f) !== GUARD) // the rules themselves; checked below to call and import nothing
      .flatMap((f) => checkSourceFile({ path: rel(f), text: readFileSync(f, "utf8") }));
    expect(violations.map(formatViolation)).toEqual([]);
  });

  // Audit A-86-1: the walk skipped every directory named design, coverage, .next, .vercel or .claude at any depth, so a
  // Google call in, say, src/app/design/ (a plausible route) passed. Only the repo-root build and tool folders are
  // skipped now; node_modules and .git anywhere.
  it("scans source in nested folders that share a name with a skipped root folder", () => {
    const root = mkdtempSync(join(tmpdir(), "endpoint-guard-"));
    try {
      const files = [
        "src/app/design/page.tsx",
        "src/reports/coverage/x.ts",
        "src/lib/.next/x.ts",
        "src/lib/.vercel/x.ts",
        "src/lib/.claude/x.ts",
        "design/x.ts",
        "coverage/x.js",
        ".next/server/x.js",
        ".vercel/output/x.js",
        ".claude/worktrees/a/src/x.ts",
        "node_modules/a/x.js",
        "src/lib/node_modules/a/x.js",
        ".git/hooks/x.sh",
      ];
      for (const f of files) {
        mkdirSync(join(root, f, ".."), { recursive: true });
        writeFileSync(join(root, f), "");
      }
      expect(
        sourceFiles(root)
          .map((f) => relTo(root, f))
          .sort(),
      ).toEqual([
        "src/app/design/page.tsx",
        "src/lib/.claude/x.ts",
        "src/lib/.next/x.ts",
        "src/lib/.vercel/x.ts",
        "src/reports/coverage/x.ts",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the guard module, which names the allowed hosts, makes no calls and imports nothing", () => {
    const guard = readFileSync(repoPath(GUARD), "utf8");
    expect(guard).not.toMatch(/\bfetch\s*\(|^\s*import\s|=\s*(?:await\s+)?(?:import|require)\s*\(/m);
  });

  it("has no Google SDK in package.json or package-lock.json", () => {
    for (const p of ["package.json", "package-lock.json"])
      expect(checkManifest(p, readFileSync(repoPath(p), "utf8")).map(formatViolation)).toEqual([]);
  });

  it("still allows exactly the endpoints the clients use (guards against a stale allowlist)", () => {
    const bp = readFileSync(repoPath("src/google/businessProfile.ts"), "utf8");
    expect(bp).toContain('export const TOKEN_URL = "https://oauth2.googleapis.com/token";');
    expect(bp).toContain('export const REVIEWS_API = "https://mybusiness.googleapis.com/v4";');
    const sheets = readFileSync(repoPath("src/intake/googleSheets.ts"), "utf8");
    expect(sheets).toContain('export const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";');
    expect(sheets).toContain('export const SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";');
  });
});

const BP = "src/google/businessProfile.ts";
const SHEETS = "src/intake/googleSheets.ts";
const rules = (vs: Violation[]) => vs.map((v) => `${v.rule} ${v.detail}`);

const bpModule = (extra = "") => `
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const REVIEWS_API = "https://mybusiness.googleapis.com/v4";
const list = \`\${REVIEWS_API}/\${location.googleLocationId}/reviews?\${q}\`;
const reply = \`\${REVIEWS_API}/\${location.googleLocationId}/reviews/\${reviewId}/reply\`;
${extra}`;

describe("checkSourceFile", () => {
  it("allows the Business Profile module's token endpoint, list reviews and post reply", () => {
    expect(checkSourceFile({ path: BP, text: bpModule() })).toEqual([]);
  });

  it("allows the Sheets reader's token endpoint, read-only scope and values.get", () => {
    const text = `
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";
export const SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const url = \`\${SHEETS_API}/\${sheetId}/values/\${encodeURIComponent(RANGE)}\` + "?majorDimension=ROWS";`;
    expect(checkSourceFile({ path: SHEETS, text })).toEqual([]);
  });

  it("rejects another Business Profile method built on the allowed base", () => {
    const vs = checkSourceFile({
      path: BP,
      text: bpModule("const loc = `${REVIEWS_API}/${location.googleLocationId}`;"),
    });
    expect(rules(vs)).toEqual(["google_path_not_allowed REVIEWS_API/{}"]);
    expect(vs[0].line).toBe(6);
  });

  it("pins HTTP methods per module: DELETE, PATCH and computed methods fail (O-86-1)", () => {
    const call = (m: string) => `await this.call(url, auth, { method: ${m} });`;
    const ok = [
      call('"PUT"'),
      call('"POST"'),
      call('"GET"'),
      'const r = await fetch(url, { method: init.method ?? "GET" });',
    ];
    expect(checkSourceFile({ path: BP, text: bpModule(ok.join("\n")) })).toEqual([]);
    expect(rules(checkSourceFile({ path: BP, text: bpModule(call('"DELETE"')) }))).toEqual([
      "google_method_not_allowed DELETE",
    ]);
    expect(rules(checkSourceFile({ path: BP, text: bpModule(call("'patch'")) }))).toEqual([
      "google_method_not_allowed patch",
    ]);
    expect(rules(checkSourceFile({ path: BP, text: bpModule(call("verb")) }))).toEqual([
      "google_method_not_allowed dynamic",
    ]);
    // The Sheets reader only reads: a PUT there would write to the owner's sheet.
    const sheets = checkSourceFile({ path: SHEETS, text: call('"PUT"') }).filter((v) => v.rule.includes("method"));
    expect(rules(sheets)).toEqual(["google_method_not_allowed PUT"]);
    // Audit F-119-1: a quoted key or the shorthand `{ method }` is still a method sent.
    expect(
      rules(checkSourceFile({ path: BP, text: bpModule(`await this.call(url, auth, { "method": "DELETE" });`) })),
    ).toEqual(["google_method_not_allowed DELETE"]);
    expect(
      rules(checkSourceFile({ path: BP, text: bpModule(`await this.call(url, auth, { 'method': "GET" });`) })),
    ).toEqual([]);
    const shorthand = ['const method = "DELETE";', "await this.call(url, auth, { method });"].join("\n");
    expect(rules(checkSourceFile({ path: BP, text: bpModule(shorthand) }))).toEqual([
      "google_method_not_allowed dynamic",
    ]);
    const multiline = ["await this.call(url, auth, {", "  body,", "  method", "});"].join("\n");
    expect(rules(checkSourceFile({ path: BP, text: bpModule(multiline) }))).toEqual([
      "google_method_not_allowed dynamic",
    ]);
    expect(
      rules(checkSourceFile({ path: BP, text: bpModule("await this.call(url, auth, { body, method, });") })),
    ).toEqual(["google_method_not_allowed dynamic"]);
    // Reading a method (init.method) or declaring its type (method?: string) is not sending one.
    expect(
      checkSourceFile({ path: BP, text: bpModule("type I = { method?: string };\nconst m = init.method;") }),
    ).toEqual([]);
    // Audit F-123-1: setting the method after the object is built, or with a computed key, is still a method sent.
    const sent = (code: string) => rules(checkSourceFile({ path: BP, text: bpModule(code) }));
    expect(sent('const init = { body };\ninit.method = "DELETE";\nawait this.call(url, auth, init);')).toEqual([
      "google_method_not_allowed DELETE",
    ]);
    expect(sent('o["method"] = "DELETE";')).toEqual(["google_method_not_allowed DELETE"]);
    expect(sent("init.method ??= verb;")).toEqual(["google_method_not_allowed dynamic"]);
    expect(sent('await this.call(url, auth, { ["method"]: "DELETE" });')).toEqual(["google_method_not_allowed DELETE"]);
    expect(sent("await this.call(url, auth, { body, [ 'method' ]: 'PATCH' });")).toEqual([
      "google_method_not_allowed PATCH",
    ]);
    expect(
      sent('init.method = "POST";\no["method"] = "GET";\nawait this.call(url, auth, { ["method"]: "PUT" });'),
    ).toEqual([]);
    // Comparing or reading a method is not setting one.
    expect(
      sent('if (init.method === "GET" || init.method == "PUT") x = init.method;\nconst v = ok ? init.method : "GET";'),
    ).toEqual([]);
    // A method named in a whole-line comment is not a call.
    expect(checkSourceFile({ path: BP, text: bpModule('// e.g. { method: "DELETE" } is never sent') })).toEqual([]);
  });

  it("the real client modules send only their pinned methods", () => {
    for (const path of [BP, SHEETS]) {
      const vs = checkSourceFile({ path, text: readFileSync(repoPath(path), "utf8") });
      expect(vs.filter((v) => v.rule === "google_method_not_allowed")).toEqual([]);
    }
  });

  it("rejects an unlisted suffix on an allowed path", () => {
    const vs = checkSourceFile({
      path: BP,
      text: bpModule("const d = `${REVIEWS_API}/${l}/reviews/${r}/reply:delete`;"),
    });
    expect(rules(vs)).toEqual(["google_path_not_allowed REVIEWS_API/{}/reviews/{}/reply:delete"]);
  });

  it("rejects the base used any way other than a checked template literal", () => {
    for (const extra of [
      'const u = REVIEWS_API + "/accounts";',
      "const u = new URL(REVIEWS_API);",
      "send(REVIEWS_API);",
      "const u = `x${REVIEWS_API}/a`;",
    ])
      expect(rules(checkSourceFile({ path: BP, text: bpModule(extra) }))).toEqual(["google_base_misused REVIEWS_API"]);
  });

  it("rejects a second copy of an allowed URL in the allowed module", () => {
    for (const extra of [
      'const accounts = "https://mybusiness.googleapis.com/v4/accounts";',
      'const u = new URL("/v1/accounts", "https://mybusiness.googleapis.com/v4");',
      'const t = "https://oauth2.googleapis.com/token";',
    ])
      expect(checkSourceFile({ path: BP, text: bpModule(extra) }).map((v) => v.rule)).toContain(
        "google_api_not_allowed",
      );
  });

  it("rejects building another URL from the token endpoint", () => {
    for (const extra of [
      "const r = `${TOKEN_URL}/revoke`;",
      "const r = `${ TOKEN_URL }/revoke`;",
      'const r = TOKEN_URL + "info";',
      "new URL(TOKEN_URL)",
      'fetch(TOKEN_URL.replace("token", "revoke"));',
      'fetch(TOKEN_URL.concat("info"));',
      'fetch([TOKEN_URL, "x"].join("/"));',
      'fetch(String(TOKEN_URL).replace("token", "revoke"));',
      "const o = { u: TOKEN_URL };",
      '/* x */ const r = TOKEN_URL + "info";',
    ])
      expect(rules(checkSourceFile({ path: BP, text: bpModule(extra) }))).toEqual(["google_base_misused TOKEN_URL"]);
  });

  it("ignores constants named in whole-line comments but checks spaced templates", () => {
    expect(checkSourceFile({ path: BP, text: bpModule("// REVIEWS_API is the v4 base; TOKEN_URL the token") })).toEqual(
      [],
    );
    expect(rules(checkSourceFile({ path: BP, text: bpModule("const x = `${ REVIEWS_API }/${l}`;") }))).toEqual([
      "google_path_not_allowed REVIEWS_API/{}",
    ]);
  });

  it("rejects rewriting an allowed path after the template literal", () => {
    for (const extra of [
      'fetch(`${REVIEWS_API}/${l}/reviews?${q}`.replace("/reviews?", "/accounts?"));',
      'const u = `${REVIEWS_API}/${l}/reviews?${q}` + "/../accounts";',
    ])
      expect(rules(checkSourceFile({ path: BP, text: bpModule(extra) }))).toEqual(["google_base_misused REVIEWS_API"]);
  });

  it("rejects a changed base URL in the allowed module", () => {
    const text = bpModule().replace("mybusiness.googleapis.com/v4", "mybusinessaccountmanagement.googleapis.com/v1");
    expect(rules(checkSourceFile({ path: BP, text }))).toContain(
      "google_api_not_allowed mybusinessaccountmanagement.googleapis.com",
    );
  });

  it("rejects a Google API host in any other module, however it is written", () => {
    for (const text of [
      'await fetch("https://mybusinessbusinessinformation.googleapis.com/v1/locations/1");',
      "const u = `https://oauth2.googleapis.com/revoke?token=${t}`;",
      'const host = "googleapis" + ".com";',
      'const host = "https://mybusiness.google" + "apis.com/v4/accounts";',
      "// call https://www.googleapis.com/oauth2/v3/tokeninfo",
    ])
      expect(checkSourceFile({ path: "src/reviews/new.ts", text }).map((v) => v.rule)).toContain(
        "google_api_not_allowed",
      );
  });

  it("rejects the allowed token URL outside the two client modules", () => {
    const vs = checkSourceFile({ path: "src/jobs/jobs.ts", text: 'const t = "https://oauth2.googleapis.com/token";' });
    expect(rules(vs)).toEqual(["google_api_not_allowed oauth2.googleapis.com"]);
  });

  it("rejects the OAuth consent and revoke hosts until the connect step adds them", () => {
    for (const text of [
      'redirect("https://accounts.google.com/o/oauth2/v2/auth?scope=x");',
      'fetch("https://oauth2.google.com/revoke");',
    ])
      expect(checkSourceFile({ path: "src/app/connect/route.ts", text }).map((v) => v.rule)).toEqual([
        "google_oauth_not_allowed",
      ]);
  });

  it("rejects Google SDK imports, requires and dynamic imports", () => {
    for (const [text, sdk] of [
      ['import { google } from "googleapis";', "googleapis"],
      ["import { OAuth2Client } from 'google-auth-library';", "google-auth-library"],
      ['const m = await import("@googleapis/mybusinessaccountmanagement");', "@googleapis/mybusinessaccountmanagement"],
      ['const s = require("@google-cloud/storage");', "@google-cloud/storage"],
    ])
      expect(rules(checkSourceFile({ path: "src/x.ts", text }))).toContain(`google_sdk ${sdk}`);
  });

  it("rejects importing the endpoint constants or the whole client module elsewhere", () => {
    for (const [text, name] of [
      ['import { REVIEWS_API } from "../google/businessProfile";', "REVIEWS_API"],
      ['import { TOKEN_URL as T, BusinessProfileClient } from "@/google/businessProfile";', "TOKEN_URL"],
      ['import { SCOPE } from "../intake/googleSheets";', "SCOPE"],
      ['import * as bp from "./businessProfile";', "*"],
      ['export { SHEETS_API } from "./googleSheets";', "SHEETS_API"],
      ['import { TOKEN_URL } from "../google/businessProfile.js";', "TOKEN_URL"],
      ['import { TOKEN_URL } from "../businessProfile";', "TOKEN_URL"],
      ['const bp = await import("../google/businessProfile"); fetch(bp.TOKEN_URL);', "dynamic"],
      ['const { TOKEN_URL } = require("../google/businessProfile");', "dynamic"],
      ['/* x */ import { TOKEN_URL } from "../google/businessProfile";', "TOKEN_URL"],
    ])
      expect(rules(checkSourceFile({ path: "src/google/other.ts", text }))).toContain(
        `google_endpoint_imported ${name}`,
      );
  });

  it("allows importing the clients themselves and types", () => {
    const text = `import { BusinessProfileClient, googleOAuthConfigFromEnv } from "../google/businessProfile";
import { GoogleReviewsError, type GoogleReview, type ReviewSource } from "../google/businessProfile";
import { GoogleSheetsReader } from "../intake/googleSheets";`;
    expect(checkSourceFile({ path: "src/jobs/jobs.ts", text })).toEqual([]);
  });

  it("allows Google review links and Maps, which are pages for customers, not API calls", () => {
    const text =
      'const ok = ["https://search.google.com/local/writereview?placeid=x", "https://www.google.com/maps/x"];';
    expect(checkSourceFile({ path: "src/app/operator/locations.ts", text })).toEqual([]);
  });

  it("allows Google Fonts on the landing page only", () => {
    const html = `<link rel="preconnect" href="https://fonts.googleapis.com" />
<link href="https://fonts.googleapis.com/css2?family=Host+Grotesk:wght@400..700&display=swap" rel="stylesheet" />`;
    expect(checkSourceFile({ path: "public/landing/index.html", text: html })).toEqual([]);
    expect(checkSourceFile({ path: "src/inbox/http.ts", text: html }).map((v) => v.rule)).toEqual([
      "google_api_not_allowed",
      "google_api_not_allowed",
    ]);
  });

  it("reports the line of each violation and no other file content", () => {
    const vs = checkSourceFile({
      path: "src/a.ts",
      text: 'const secret = "s3cr3t";\nfetch("https://x.googleapis.com/y");',
    });
    expect(vs).toEqual([{ path: "src/a.ts", line: 2, rule: "google_api_not_allowed", detail: "x.googleapis.com" }]);
    expect(formatViolation(vs[0])).not.toContain("s3cr3t");
    const phone = checkSourceFile({ path: "src/a.ts", text: 'const u = "Call+15551234567now.googleapis.com";' });
    expect(phone.map((v) => v.detail)).toEqual(["now.googleapis.com"]);
  });
});

describe("checkManifest", () => {
  it("rejects a Google SDK in any dependency field", () => {
    const pkg = JSON.stringify({
      dependencies: { next: "16", googleapis: "1" },
      devDependencies: { "@google-cloud/local-auth": "1", gtoken: "1" },
    });
    expect(rules(checkManifest("package.json", pkg))).toEqual([
      "google_sdk googleapis",
      "google_sdk @google-cloud/local-auth",
      "google_sdk gtoken",
    ]);
  });

  it("rejects a Google SDK pulled in transitively through the lockfile", () => {
    const lock = JSON.stringify({
      packages: { "": {}, "node_modules/next": {}, "node_modules/foo/node_modules/google-auth-library": {} },
    });
    expect(rules(checkManifest("package-lock.json", lock))).toEqual(["google_sdk google-auth-library"]);
  });

  it("accepts the current kind of dependencies", () => {
    const pkg = JSON.stringify({ dependencies: { "@anthropic-ai/sdk": "1", "@vercel/queue": "0", zod: "4" } });
    expect(checkManifest("package.json", pkg)).toEqual([]);
  });
});
