// Request plumbing shared by every server-rendered route (owner inbox, owner account, operator): cookies, the
// same-origin check on form posts, and the id format. Nothing here renders HTML; that lives in src/ui.

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readCookie(req: Request, name: string) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

// Every session cookie (owner inbox, owner account, operator): HttpOnly, scoped to its own path, Secure on https.
// No value and no expiry clears it.
export const cookieHeader = (
  name: string,
  path: string,
  sameSite: "Lax" | "Strict",
  baseUrl: string,
  value = "",
  expiresAt = new Date(0),
) =>
  `${name}=${value}; Path=${path}; Expires=${expiresAt.toUTCString()}; HttpOnly; SameSite=${sameSite}${
    baseUrl.startsWith("https://") ? "; Secure" : ""
  }`;

// Form posts must come from our own pages. SameSite=Lax already keeps the cookie off cross-site posts; this also
// refuses them outright (and covers the sign-in forms, which have no cookie yet).
export function sameOrigin(req: Request, baseUrl: string) {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false; // cross-site or a sibling subdomain
  const origin = req.headers.get("origin");
  return !origin || origin === new URL(baseUrl).origin; // "null" (opaque origin) never matches
}
