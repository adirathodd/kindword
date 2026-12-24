// Self-serve owner accounts (SPEC FR-24, Flow 0): sign-up, email verification, sign-in, password reset, sessions.
// Sign-up creates the business in onboarding status; nothing is sent to customers until the operator switches it to live.
// Sign-up, sign-in and reset answer the same way whether or not the email has an account, and are rate-limited.
// Tokens and session secrets are random, stored only as SHA-256 hashes. Audit rows carry IDs only.
import { createHash, randomBytes } from "node:crypto";
import {
  and,
  asc,
  count,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";
import { db as defaultDb, type Db } from "../db/client";
import {
  accountBusinesses,
  accountSessions,
  accountTokens,
  auditLog,
  authAttempts,
  businesses,
  locations,
  ownerAccounts,
  ownerSessions,
} from "../db/schema";
import type { EmailProvider } from "../email/provider";
import { looksLikeSecret, SESSION_TTL_MS } from "../inbox/auth";
import { escapeHtml } from "../ui/escape";
import { dummyHash, hashPassword, passwordProblem, verifyPassword, type BreachChecker } from "./password";

const MINUTE = 60 * 1000;
export const VERIFY_TTL_MS = 24 * 60 * MINUTE;
export const RESET_TTL_MS = 15 * MINUTE;
export const ACCOUNT_SESSION_TTL_MS = SESSION_TTL_MS; // 30 days, like inbox sessions
// Version of the terms and privacy policy shown on the sign-up page; bump when they change.
export const TERMS_VERSION = "2026-12-21-draft";

const newSecret = () => randomBytes(32).toString("base64url");
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
export const normalizeEmail = (s: string) => s.trim().toLowerCase();

// later: runs a task after the response is sent (Next.js after() in routes). Without it the task runs inline.
export type Later = (task: () => Promise<void>) => void;
export type Deps = {
  email: EmailProvider;
  breach: BreachChecker;
  baseUrl: string;
  operatorEmail?: string;
  now?: Date;
  later?: Later;
};
// businessId is the business the login signed up with; it is not the only one the session reaches (FR-25): use
// linkedBusinessIds / isLinked for access.
export type AccountSession = { sessionId: string; accountId: string; businessId: string };

// ---- rate limits ----------------------------------------------------------------------------------------------

export const LIMITS = {
  signUpIp: { max: 5, windowMs: 60 * MINUTE },
  signUpEmail: { max: 5, windowMs: 60 * MINUTE },
  signInIp: { max: 30, windowMs: 15 * MINUTE },
  signInEmail: { max: 10, windowMs: 15 * MINUTE },
  resetIp: { max: 10, windowMs: 60 * MINUTE },
  resetEmail: { max: 5, windowMs: 60 * MINUTE },
  waitlistIp: { max: 5, windowMs: 60 * MINUTE },
  smsOptInIp: { max: 10, windowMs: 60 * MINUTE },
  operatorSignInIp: { max: 10, windowMs: 15 * MINUTE }, // FR-1: per IP only, so no one can lock the operator out
} as const;
type Limit = keyof typeof LIMITS;

// Records one attempt and says whether it is within the limit. Old rows are cleared as a side effect.
// shortcut: count-then-insert can let a burst of parallel requests slightly overshoot; fine for abuse limits.
export async function allow(limit: Limit, value: string, now = new Date(), db: Db = defaultDb) {
  const { max, windowMs } = LIMITS[limit];
  const key = sha256(`${limit}:${value}`);
  const since = new Date(now.getTime() - windowMs);
  await db.delete(authAttempts).where(lt(authAttempts.at, new Date(now.getTime() - 24 * 60 * MINUTE)));
  const [{ n }] = await db
    .select({ n: count() })
    .from(authAttempts)
    .where(and(eq(authAttempts.key, key), gt(authAttempts.at, since)));
  await db.insert(authAttempts).values({ key, at: now });
  return n < max;
}

// FR-13/FR-24 (audit F-28-2, F-36-2): work only one path does (a new account, or a link for a known email) runs
// after the response, so both paths answer after the same work and response time does not reveal the email.
// The answer is already "check your email", so a failure is only logged, with no address or error text.
export async function afterResponse(deps: { later?: Later }, what: string, task: () => Promise<unknown>) {
  const safe = () =>
    task().then(
      () => {},
      () => console.warn(`${what} failed`),
    );
  if (deps.later) deps.later(safe);
  else await safe();
}

// ---- tokens, sessions, email ----------------------------------------------------------------------------------

async function newToken(accountId: string, purpose: "verify_email" | "reset_password", now: Date, db: Db) {
  const token = newSecret();
  const ttl = purpose === "verify_email" ? VERIFY_TTL_MS : RESET_TTL_MS;
  await db
    .insert(accountTokens)
    .values({ accountId, purpose, tokenHash: sha256(token), expiresAt: new Date(now.getTime() + ttl) });
  return token;
}

// Uses a token once, within its lifetime. Atomic, so two clicks cannot both succeed.
async function redeemToken(token: string, purpose: "verify_email" | "reset_password", now: Date, db: Db) {
  if (!looksLikeSecret(token)) return null;
  const [row] = await db
    .update(accountTokens)
    .set({ usedAt: now })
    .where(
      and(
        eq(accountTokens.tokenHash, sha256(token)),
        eq(accountTokens.purpose, purpose),
        isNull(accountTokens.usedAt),
        gt(accountTokens.expiresAt, now),
      ),
    )
    .returning({ accountId: accountTokens.accountId });
  return row?.accountId ?? null;
}

async function startSession(accountId: string, now: Date, db: Db) {
  const secret = newSecret();
  const expiresAt = new Date(now.getTime() + ACCOUNT_SESSION_TTL_MS);
  const [row] = await db
    .insert(accountSessions)
    .values({ accountId, sessionTokenHash: sha256(secret), expiresAt })
    .returning({ id: accountSessions.id });
  await audit(accountId, "signed_in", `owner_account:${accountId}`, db);
  return { secret, expiresAt, sessionId: row.id };
}

const audit = (accountId: string, action: string, actor: string, db: Pick<Db, "insert">) =>
  db.insert(auditLog).values({ entity: "owner_account", entityId: accountId, action, actor });

export async function mail(
  deps: Pick<Deps, "email">,
  to: string,
  subject: string,
  lines: string[],
  link?: { url: string; label: string },
) {
  const text = [...lines, ...(link ? ["", link.url] : []), "", "If you did not expect this email, you can ignore it."];
  const html = `${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}${
    link ? `<p><a href="${escapeHtml(link.url)}">${escapeHtml(link.label)}</a></p>` : ""
  }<p>If you did not expect this email, you can ignore it.</p>`;
  await deps.email.send({ to, fromName: "Kindword", subject, text: text.join("\n"), html, headers: {} });
}

const sendVerify = async (deps: Deps, accountId: string, to: string, now: Date, db: Db) =>
  mail(
    deps,
    to,
    "Confirm your email for Kindword",
    ["Confirm your email address to finish creating your Kindword account. The link works once, for 24 hours."],
    {
      url: `${deps.baseUrl}/account/verify/${await newToken(accountId, "verify_email", now, db)}`,
      label: "Confirm email",
    },
  );

// ---- sign-up --------------------------------------------------------------------------------------------------

export type SignUpInput = { name: string; businessName: string; email: string; password: string; terms: boolean };
export type SignUpResult = { ok: true } | { ok: false; error: string } | { ok: false; limited: true };

// ok:true means "check your email" whether the account is new or the email already had one (then that owner gets a
// note instead of a second account).
export async function signUp(input: SignUpInput, ip: string, deps: Deps, db: Db = defaultDb): Promise<SignUpResult> {
  const now = deps.now ?? new Date();
  const name = input.name.trim();
  const businessName = input.businessName.trim();
  const email = normalizeEmail(input.email);
  if (!name || name.length > 200) return { ok: false, error: "Enter your name." };
  if (!businessName || businessName.length > 200) return { ok: false, error: "Enter your business name." };
  if (email.length > 254 || !EMAIL_RE.test(email)) return { ok: false, error: "Enter a valid email address." };
  const weak = passwordProblem(input.password);
  if (weak) return { ok: false, error: weak };
  if (!input.terms) return { ok: false, error: "Accept the terms and privacy policy to continue." };
  // FR-24: per IP and per email. Each sign-up emails the address (a link, or "already has an account"), so without
  // the per-email limit sign-ups from many IPs could flood one owner's inbox. Both are counted on every attempt.
  const okIp = await allow("signUpIp", ip, now, db);
  const okEmail = await allow("signUpEmail", email, now, db);
  if (!okIp || !okEmail) return { ok: false, limited: true };
  if (await deps.breach.isBreached(input.password))
    return { ok: false, error: "That password has appeared in a data breach. Choose a different one." };

  const passwordHash = await hashPassword(input.password);
  await afterResponse(deps, "sign-up", () =>
    finishSignUp(name, businessName, email, input.email.trim(), passwordHash, deps, now, db),
  );
  return { ok: true };
}

// Creates the business and account and emails the link, or tells an existing owner someone tried their email.
async function finishSignUp(
  name: string,
  businessName: string,
  email: string,
  displayEmail: string,
  passwordHash: string,
  deps: Deps,
  now: Date,
  db: Db,
) {
  const created = await db
    .transaction(async (tx) => {
      const [taken] = await tx
        .select({ id: ownerAccounts.id })
        .from(ownerAccounts)
        .where(eq(ownerAccounts.normalizedEmail, email));
      if (taken) return null;
      const [b] = await tx
        .insert(businesses)
        .values({ name: businessName, vertical: "home_services", ownerName: name, ownerEmail: email })
        .returning({ id: businesses.id });
      const [a] = await tx
        .insert(ownerAccounts)
        .values({
          businessId: b.id,
          name,
          email: displayEmail,
          normalizedEmail: email,
          passwordHash,
          termsVersion: TERMS_VERSION,
          termsAcceptedAt: now,
        })
        .onConflictDoNothing({ target: ownerAccounts.normalizedEmail })
        .returning({ id: ownerAccounts.id });
      if (!a) {
        tx.rollback(); // lost a race with a parallel sign-up for the same email
        return null;
      }
      // FR-25: its own business. In a savepoint, so sign-up still works before migration 0021 creates the table (the
      // own business counts as linked without the row).
      await tx
        .transaction((sp) => sp.insert(accountBusinesses).values({ accountId: a.id, businessId: b.id }))
        .catch((e) => {
          if (!isMissingTable(e)) throw e;
        });
      await audit(a.id, "signed_up", `owner_account:${a.id}`, tx);
      return { accountId: a.id, businessId: b.id };
    })
    .catch((e) => {
      if (e instanceof TransactionRollbackError) return null;
      throw e;
    });

  if (!created) {
    await mail(
      deps,
      email,
      "Someone tried to create a Kindword account with your email",
      [
        "Someone tried to create a Kindword account with this email address, which already has one.",
        "If it was you, sign in, or reset your password if you have forgotten it.",
      ],
      { url: `${deps.baseUrl}/account/sign-in`, label: "Sign in" },
    );
    return;
  }
  await sendVerify(deps, created.accountId, email, now, db);
  if (deps.operatorEmail)
    await mail(deps, deps.operatorEmail, `New sign-up: ${businessName}`, [
      `A new business signed up and is waiting for onboarding (business ID ${created.businessId}).`,
    ]);
}

// ---- verification ---------------------------------------------------------------------------------------------

export async function verifyEmail(token: string, opts: { now?: Date } = {}, db: Db = defaultDb) {
  const now = opts.now ?? new Date();
  const accountId = await redeemToken(token, "verify_email", now, db);
  if (!accountId) return null;
  const [a] = await db
    .update(ownerAccounts)
    .set({ emailVerifiedAt: now })
    .where(and(eq(ownerAccounts.id, accountId), isNull(ownerAccounts.disabledAt)))
    .returning({ id: ownerAccounts.id });
  if (!a) return null;
  await audit(a.id, "email_verified", `owner_account:${a.id}`, db);
  return startSession(a.id, now, db);
}

// ---- sign-in --------------------------------------------------------------------------------------------------

export type SignInResult =
  { ok: true; secret: string; expiresAt: Date } | { ok: false; reason: "invalid" | "limited" | "unverified" };

export async function signIn(
  input: { email: string; password: string },
  ip: string,
  deps: Deps,
  db: Db = defaultDb,
): Promise<SignInResult> {
  const now = deps.now ?? new Date();
  const email = normalizeEmail(input.email);
  const okIp = await allow("signInIp", ip, now, db);
  const okEmail = await allow("signInEmail", email, now, db);
  if (!okIp || !okEmail) return { ok: false, reason: "limited" };
  const [a] = await db
    .select({ id: ownerAccounts.id, hash: ownerAccounts.passwordHash, verified: ownerAccounts.emailVerifiedAt })
    .from(ownerAccounts)
    .where(and(eq(ownerAccounts.normalizedEmail, email), isNull(ownerAccounts.disabledAt)));
  const good = await verifyPassword(input.password.slice(0, 1024), a?.hash ?? (await dummyHash()));
  if (!a || !good) return { ok: false, reason: "invalid" };
  // Only someone who knows the password learns the account is unverified; they get a fresh link.
  if (!a.verified) {
    await sendVerify(deps, a.id, email, now, db);
    return { ok: false, reason: "unverified" };
  }
  const s = await startSession(a.id, now, db);
  return { ok: true, secret: s.secret, expiresAt: s.expiresAt };
}

export async function getAccountSession(
  secret: string | undefined | null,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
) {
  if (!looksLikeSecret(secret)) return null;
  const now = opts.now ?? new Date();
  const [row] = await db
    .select({ sessionId: accountSessions.id, accountId: ownerAccounts.id, businessId: ownerAccounts.businessId })
    .from(accountSessions)
    .innerJoin(ownerAccounts, eq(ownerAccounts.id, accountSessions.accountId))
    .where(
      and(
        eq(accountSessions.sessionTokenHash, sha256(secret)),
        gt(accountSessions.expiresAt, now),
        isNull(accountSessions.revokedAt),
        isNull(ownerAccounts.disabledAt),
      ),
    );
  return (row ?? null) as AccountSession | null;
}

export async function signOutAccount(secret: string | undefined | null, db: Db = defaultDb) {
  if (!looksLikeSecret(secret)) return;
  const [row] = await db
    .update(accountSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(accountSessions.sessionTokenHash, sha256(secret)), isNull(accountSessions.revokedAt)))
    .returning({ accountId: accountSessions.accountId });
  if (row) await audit(row.accountId, "signed_out", `owner_account:${row.accountId}`, db);
}

// ---- password reset -------------------------------------------------------------------------------------------

// Always "check your email" unless rate-limited; only an existing, enabled account gets a link.
export async function requestReset(emailInput: string, ip: string, deps: Deps, db: Db = defaultDb) {
  const now = deps.now ?? new Date();
  const email = normalizeEmail(emailInput);
  const okIp = await allow("resetIp", ip, now, db);
  const okEmail = await allow("resetEmail", email, now, db);
  if (!okIp || !okEmail) return { ok: false as const, limited: true as const };
  // FR-24: the same response whether or not the email has an account, including when the email provider fails.
  // The lookup and send run after the response (afterResponse). An unsent link is single use and expires in 15
  // minutes; the owner can ask again.
  await afterResponse(deps, "password reset email", async () => {
    const [a] = await db
      .select({ id: ownerAccounts.id })
      .from(ownerAccounts)
      .where(and(eq(ownerAccounts.normalizedEmail, email), isNull(ownerAccounts.disabledAt)));
    if (!a) return;
    await mail(
      deps,
      email,
      "Reset your Kindword password",
      ["Use this link to choose a new password. It works once, for 15 minutes."],
      {
        url: `${deps.baseUrl}/account/reset/${await newToken(a.id, "reset_password", now, db)}`,
        label: "Choose a new password",
      },
    );
  });
  return { ok: true as const };
}

export type ResetResult = { ok: true; secret: string; expiresAt: Date } | { ok: false; error: string } | null;

// Sets a new password from a reset link. Ends every other session (account and inbox) and signs this device in.
// A reset also counts as email verification: the owner proved they read the inbox. null = link invalid.
export async function resetPassword(
  token: string,
  password: string,
  deps: Deps,
  db: Db = defaultDb,
): Promise<ResetResult> {
  const now = deps.now ?? new Date();
  if (!looksLikeSecret(token)) return null;
  const weak = passwordProblem(password);
  if (weak) return { ok: false, error: weak };
  if (await deps.breach.isBreached(password))
    return { ok: false, error: "That password has appeared in a data breach. Choose a different one." };
  const passwordHash = await hashPassword(password);
  const accountId = await redeemToken(token, "reset_password", now, db);
  if (!accountId) return null;
  await db
    .update(ownerAccounts)
    .set({ passwordHash, emailVerifiedAt: sql`coalesce(${ownerAccounts.emailVerifiedAt}, ${now})` })
    .where(eq(ownerAccounts.id, accountId));
  await db
    .update(accountSessions)
    .set({ revokedAt: now })
    .where(and(eq(accountSessions.accountId, accountId), isNull(accountSessions.revokedAt)));
  await db
    .update(ownerSessions)
    .set({ revokedAt: now })
    .where(and(eq(ownerSessions.accountId, accountId), isNull(ownerSessions.revokedAt)));
  await audit(accountId, "password_reset", `owner_account:${accountId}`, db);
  const s = await startSession(accountId, now, db);
  return { ok: true, secret: s.secret, expiresAt: s.expiresAt };
}

// ---- businesses on an account (FR-25) ---------------------------------------------------------------------------

export const NICKNAME_MAX = 40; // D-16

// The businesses a login reaches: each account_businesses row, plus the login's own business (owner_accounts.
// business_id), which counts even without a row so code and data from before migration 0021 keep working.
const linkedWhere = (accountId: string, db: Db) =>
  or(
    isNotNull(accountBusinesses.accountId),
    inArray(
      businesses.id,
      db.select({ id: ownerAccounts.businessId }).from(ownerAccounts).where(eq(ownerAccounts.id, accountId)),
    ),
  );

// Postgres "undefined_table": this code went live before migration 0021 created account_businesses (migrations run
// after the deploy). Until it runs, a login reaches only its own business, with no nickname, as before FR-25.
export function isMissingTable(e: unknown) {
  for (let x: unknown = e, i = 0; x instanceof Error && i < 4; x = x.cause, i++)
    if ((x as { code?: unknown }).code === "42P01") return true;
  return false;
}

const ownBusinessOnly = (accountId: string, db: Db) =>
  db
    .select({
      id: businesses.id,
      name: businesses.name,
      status: businesses.status,
      nickname: sql<string | null>`null`,
    })
    .from(businesses)
    .innerJoin(ownerAccounts, eq(ownerAccounts.businessId, businesses.id))
    .where(eq(ownerAccounts.id, accountId));

async function linkedBusinesses(accountId: string, db: Db) {
  return db
    .select({
      id: businesses.id,
      name: businesses.name,
      status: businesses.status,
      nickname: accountBusinesses.nickname,
    })
    .from(businesses)
    .leftJoin(
      accountBusinesses,
      and(eq(accountBusinesses.businessId, businesses.id), eq(accountBusinesses.accountId, accountId)),
    )
    .where(linkedWhere(accountId, db))
    .catch((e) => {
      if (isMissingTable(e)) return ownBusinessOnly(accountId, db);
      throw e;
    });
}

export async function linkedBusinessIds(accountId: string, db: Db = defaultDb) {
  return new Set((await linkedBusinesses(accountId, db)).map((b) => b.id));
}

export async function isLinked(accountId: string, businessId: string, db: Db = defaultDb) {
  return (await linkedBusinessIds(accountId, db)).has(businessId);
}

// The name the owner sees for a business: their nickname for it, else the official name (D-16). Only for the owner's
// own pages; anything customer-facing or Google-facing uses businesses.name.
export const ownerLabel = (b: { name: string; nickname: string | null }) => b.nickname ?? b.name;

export type AccountBusiness = {
  id: string;
  name: string;
  nickname: string | null;
  label: string;
  status: string;
  locations: { id: string; name: string }[];
};

// Every business on the account with its locations, by the name the owner sees.
export const accountOverview = (session: AccountSession, db: Db = defaultDb) =>
  businessesForAccount(session.accountId, db);

// The same, by login id: the inbox's business switcher uses the login its session was opened from.
export async function businessesForAccount(accountId: string, db: Db = defaultDb): Promise<AccountBusiness[]> {
  const bs = await linkedBusinesses(accountId, db);
  const locs = bs.length
    ? await db
        .select({ id: locations.id, name: locations.name, businessId: locations.businessId })
        .from(locations)
        .where(
          inArray(
            locations.businessId,
            bs.map((b) => b.id),
          ),
        )
        .orderBy(asc(locations.name), asc(locations.id))
    : [];
  return bs
    .map((b) => ({
      ...b,
      label: ownerLabel(b),
      locations: locs.filter((l) => l.businessId === b.id).map(({ id, name }) => ({ id, name })),
    }))
    .sort((a, b) => a.label.localeCompare(b.label, "en") || a.id.localeCompare(b.id));
}

export type NicknameResult = { ok: true; nickname: string | null } | { ok: false; error: string } | null;

// Sets (or, when blank, clears) the login's nickname for one of its businesses (FR-25, D-16): plain text, trimmed, at
// most 40 characters. null = the business is not on this account. The audit row has IDs only, never the nickname.
export async function setNickname(
  session: AccountSession,
  businessId: string,
  raw: string,
  db: Db = defaultDb,
): Promise<NicknameResult> {
  if (!(await isLinked(session.accountId, businessId, db))) return null;
  const value = raw.trim();
  // Control characters and invisible format characters (bidi overrides, zero-width) could make a nickname look
  // like another business's name.
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value))
    return { ok: false, error: "Use letters, numbers and punctuation only." };
  if ([...value].length > NICKNAME_MAX) return { ok: false, error: `Use ${NICKNAME_MAX} characters or fewer.` };
  const nickname = value || null;
  await db
    .insert(accountBusinesses)
    .values({ accountId: session.accountId, businessId, nickname })
    .onConflictDoUpdate({ target: [accountBusinesses.accountId, accountBusinesses.businessId], set: { nickname } });
  await db.insert(auditLog).values({
    entity: "owner_account",
    entityId: session.accountId,
    action: nickname ? "nickname_set" : "nickname_cleared",
    actor: `owner_account:${session.accountId}`,
    detail: `business=${businessId}`,
  });
  return { ok: true, nickname };
}

export type LinkResult =
  | { ok: true; alreadyLinked: boolean }
  | { ok: false; reason: "no_account" | "no_business" | "not_onboarding" | "bad_authorization_ref" };

export const AUTHORIZATION_REF_MAX = 200;

// The authorization reference for a link (D-18): trimmed plain text, 1 to 200 characters, no control or invisible
// format characters. null = not acceptable. A database check also enforces the length, the trimming and no control
// characters (not the invisible format characters, which only the app refuses).
export function cleanAuthorizationRef(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || [...value].length > AUTHORIZATION_REF_MAX) return null;
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) return null;
  return value;
}

// Operator only (D-14): links a further business to an existing login, during that business's onboarding. There is
// no owner-facing way to add a business; the operator surface (FR-1) will call this. Each business keeps its own
// agreement and authorization (D-18), so the link needs authorizationRef, the operator's reference to the signed
// authorization (for example the document's ID), stored with the link; a missing or malformed one is refused before
// anything else. Linking an already linked business is a no-op, at any status, and keeps the stored reference. The
// audit row has IDs only: it notes that a reference was recorded, never its text.
export async function linkBusinessToAccount(
  accountId: string,
  businessId: string,
  opts: { authorizationRef: string; actor?: string },
  db: Db = defaultDb,
): Promise<LinkResult> {
  const authorizationRef = cleanAuthorizationRef(opts.authorizationRef);
  if (!authorizationRef) return { ok: false, reason: "bad_authorization_ref" };
  const [a] = await db
    .select({ id: ownerAccounts.id })
    .from(ownerAccounts)
    .where(and(eq(ownerAccounts.id, accountId), isNull(ownerAccounts.disabledAt)));
  if (!a) return { ok: false, reason: "no_account" };
  const [b] = await db.select({ id: businesses.id }).from(businesses).where(eq(businesses.id, businessId));
  if (!b) return { ok: false, reason: "no_business" };
  if (await isLinked(accountId, businessId, db)) return { ok: true, alreadyLinked: true };
  // Atomic with the status check, so a business switched to live meanwhile is not linked.
  const added = await db
    .insert(accountBusinesses)
    .select(
      db
        .select({
          accountId: sql<string>`${accountId}::uuid`.as("account_id"),
          businessId: businesses.id,
          nickname: sql<string | null>`null`.as("nickname"),
          authorizationRef: sql<string>`${authorizationRef}::text`.as("authorization_ref"),
          createdAt: sql<Date>`now()`.as("created_at"),
        })
        .from(businesses)
        .where(and(eq(businesses.id, businessId), eq(businesses.status, "onboarding"))),
    )
    .onConflictDoNothing()
    .returning({ businessId: accountBusinesses.businessId });
  if (!added.length) {
    if (await isLinked(accountId, businessId, db)) return { ok: true, alreadyLinked: true }; // a parallel link won
    return { ok: false, reason: "not_onboarding" };
  }
  await db.insert(auditLog).values({
    entity: "owner_account",
    entityId: accountId,
    action: "business_linked",
    actor: opts.actor ?? "operator",
    detail: `business=${businessId} authorization_ref=recorded`,
  });
  return { ok: true, alreadyLinked: false };
}

// ---- account page and inbox hand-off ----------------------------------------------------------------------------

// Opens the approval inbox for one of the account's locations: a normal 30-day inbox session (FR-13), tied to the
// account so a password reset ends it (D-17) and marked as opened from the account, so its Sign out also ends the
// account session on this device (A-78-1). The location's business must be linked to the account (FR-25).
export async function openInbox(
  session: AccountSession,
  locationId: string,
  opts: { now?: Date } = {},
  db: Db = defaultDb,
) {
  const now = opts.now ?? new Date();
  const [loc] = await db
    .select({ businessId: locations.businessId })
    .from(locations)
    .where(eq(locations.id, locationId));
  if (!loc || !(await isLinked(session.accountId, loc.businessId, db))) return null;
  const [acct] = await db
    .select({ email: ownerAccounts.normalizedEmail })
    .from(ownerAccounts)
    .where(eq(ownerAccounts.id, session.accountId));
  if (!acct) return null;
  const secret = newSecret();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  // The account session is locked and checked again with the insert: one ended meanwhile by the operator
  // (src/operator/ownerSignIns.ts) opens nothing, and an operator who comes second waits and then ends this inbox too.
  const row = await db.transaction(async (tx) => {
    const [still] = await tx
      .select({ id: accountSessions.id })
      .from(accountSessions)
      .where(and(eq(accountSessions.id, session.sessionId), isNull(accountSessions.revokedAt)))
      .for("share");
    if (!still) return null;
    const [created] = await tx
      .insert(ownerSessions)
      .values({
        locationId,
        ownerEmail: acct.email,
        // No emailed link for this session: the login token is a random value that is never sent and already expired.
        loginTokenHash: sha256(newSecret()),
        tokenExpiresAt: now,
        sessionTokenHash: sha256(secret),
        sessionExpiresAt: expiresAt,
        accountId: session.accountId,
        // Opened from /account: signing out of this inbox also ends the account session on this device (A-78-1).
        openedFromAccount: true,
      })
      .returning({ id: ownerSessions.id });
    return created;
  });
  if (!row) return null;
  await db.insert(auditLog).values({
    locationId,
    entity: "owner_session",
    entityId: row.id,
    action: "signed_in",
    actor: `owner_account:${session.accountId}`,
  });
  return { secret, expiresAt };
}

// The login's email, for the owner's own Settings page.
export async function accountEmail(accountId: string, db: Db = defaultDb) {
  const [row] = await db
    .select({ email: ownerAccounts.email })
    .from(ownerAccounts)
    .where(eq(ownerAccounts.id, accountId));
  return row?.email ?? null;
}
