// Sets or clears the signed-in owner's nickname for one of the account's businesses (SPEC FR-25, D-16). The business
// must be linked to the account; otherwise 404. The nickname shows only on the owner's own pages.
import { accountOverview, getAccountSession, setNickname } from "../../../../../accounts/accounts";
import { accountSecret, businessNotFound, formFields, notAllowed, settingsPage } from "../../../../../accounts/http";
import { inboxBaseUrl } from "../../../../../inbox/auth";
import { UUID_RE, sameOrigin } from "../../../../../web/request";
import { redirect } from "../../../../../ui/page";

export async function POST(req: Request, ctx: RouteContext<"/account/businesses/[businessId]/nickname">) {
  if (!sameOrigin(req, inboxBaseUrl())) return notAllowed();
  const session = await getAccountSession(accountSecret(req));
  if (!session) return redirect("/account/sign-in");
  const businessId = (await ctx.params).businessId.toLowerCase();
  if (!UUID_RE.test(businessId)) return businessNotFound();
  const raw = (await formFields(req))("nickname");
  const result = await setNickname(session, businessId, raw.slice(0, 1000));
  if (!result) return businessNotFound();
  if (!result.ok) {
    const bs = await accountOverview(session);
    const b = bs.find((x) => x.id === businessId);
    if (!b) return businessNotFound();
    return settingsPage(b, bs, "business", { error: result.error, nicknameValue: raw.slice(0, 1000) });
  }
  const done = result.nickname ? "nickname" : "nickname_cleared";
  return redirect(`/account/settings?business=${businessId}&done=${done}`);
}
