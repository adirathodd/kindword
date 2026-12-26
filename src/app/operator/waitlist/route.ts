// The operator sees who is on the waitlist (SPEC D-8; see src/operator/waitlist.ts).
import { requireOperator } from "../../../operator/http";
import { listWaitlist } from "../../../operator/waitlist";
import { waitlistPage } from "../../../operator/waitlistPage";

export async function GET(req: Request) {
  return requireOperator(req, async () => waitlistPage(await listWaitlist(new URL(req.url).searchParams.get("page"))));
}
