// The "Owner sign-ins" part of a business's page (SPEC Security: the operator can revoke owner sessions; the action is
// in ./ownerSignIns.ts). Counts only, no scripts, a same-origin form post. Shown for an offboarded business too.
import { escapeHtml as e } from "../ui/escape";
import type { OwnerSignIns } from "./ownerSignIns";

const some = (n: number, one: string, many: string) => (n ? [`${n} ${n === 1 ? one : many}`] : []);

export function ownerSignInsSection(businessId: string, s: OwnerSignIns) {
  const open = [
    ...some(s.inboxes, "open inbox", "open inboxes"),
    ...some(s.accounts, "signed-in owner login", "signed-in owner logins"),
    ...some(s.links, "unused sign-in link", "unused sign-in links"),
  ];
  const heading = '<h2 id="owner-sign-ins">Owner sign-ins</h2>';
  if (!open.length) return `${heading}<p class="empty">No one is signed in for this business.</p>`;
  return `${heading}<p>Open now: ${e(
    open.join(", "),
  )}.</p><p id="owner-sign-ins-hint">If a sign-in link or a device may be in the wrong hands, sign everyone out. Every open inbox and unused sign-in link for this business stops working, and its owner logins are signed out on every device, also if they cover other businesses. The owner can sign in again at any time. If someone else may know the password, the owner must also reset it.</p><form method="post" action="/operator/businesses/${e(
    businessId,
  )}/sign-ins"><button type="submit" aria-describedby="owner-sign-ins-hint">Sign everyone out</button></form>`;
}
