// Owner Settings (SPEC FR-24, FR-25) for one business on the signed-in account: ?business=<id> (or the only one) and
// ?section=login for the login's email and password. Only a business linked to the account; any other ID gets 404.
import { accountEmail, accountOverview, getAccountSession } from "../../../accounts/accounts";
import { accountSecret, businessNotFound, settingsPage } from "../../../accounts/http";
import { redirect } from "../../../ui/page";
import { UUID_RE } from "../../../web/request";

export async function GET(req: Request) {
  const session = await getAccountSession(accountSecret(req));
  if (!session) return redirect("/account/sign-in");
  const bs = await accountOverview(session);
  const params = new URL(req.url).searchParams;
  const chosen = params.get("business");
  if (chosen === null && bs.length !== 1) return redirect("/account"); // pick a business first
  const b =
    chosen === null
      ? bs[0]
      : UUID_RE.test(chosen)
        ? bs.find((x) => x.id.toLowerCase() === chosen.toLowerCase())
        : undefined;
  if (!b) return businessNotFound();
  if (params.get("section") === "login")
    return settingsPage(b, bs, "login", { email: await accountEmail(session.accountId) });
  return settingsPage(b, bs, "business", { notice: params.get("done") });
}
