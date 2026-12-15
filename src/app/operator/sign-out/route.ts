// Ends the operator session.
import { inboxBaseUrl } from "../../../inbox/auth";
import { redirect } from "../../../ui/page";
import { sameOrigin } from "../../../web/request";
import { operatorSignOut } from "../../../operator/auth";
import { notAllowed } from "../../../accounts/http";
import { clearOperatorCookie, operatorSecret } from "../../../operator/http";

export async function POST(req: Request) {
  const baseUrl = inboxBaseUrl();
  if (!sameOrigin(req, baseUrl)) return notAllowed();
  await operatorSignOut(operatorSecret(req));
  return redirect("/operator/sign-in", { "Set-Cookie": clearOperatorCookie(baseUrl) });
}
