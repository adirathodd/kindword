// The operator deletes a waitlist entry when the person asks (SPEC Retention, D-8; see
// src/operator/waitlistDeletion.ts): find, check, confirm.
import { formFields, requireOperator } from "../../../operator/http";
import { deleteWaitlistEntry, findWaitlistEntry, parseWaitlistEmail } from "../../../operator/waitlistDeletion";
import {
  WAITLIST_DELETION_PATH,
  confirmWaitlistDeletionPage,
  findWaitlistEntryPage,
} from "../../../operator/waitlistDeletionPage";
import { redirect } from "../../../ui/page";

// Redirect after the delete, so a reload repeats nothing. The email stays out of the URL.
const done = () => redirect(`${WAITLIST_DELETION_PATH}?done=1`);

export async function GET(req: Request) {
  return requireOperator(req, async () =>
    findWaitlistEntryPage({ done: new URL(req.url).searchParams.get("done") === "1" }),
  );
}

export async function POST(req: Request) {
  return requireOperator(req, async (session) => {
    const f = await formFields(req);
    const typed = f.get("email");
    const email = parseWaitlistEmail(typed);
    if (!email) return findWaitlistEntryPage({ email: typed, error: "Enter a valid email address." });
    const deleting = f.get("step") === "delete";
    const confirmed = deleting && f.get("confirm") === "yes";
    const result = confirmed ? await deleteWaitlistEntry(session, email, f.get("shown")) : null;
    if (result === "deleted" || result === "already_gone") return done();
    const entry = await findWaitlistEntry(email);
    if (entry)
      return confirmWaitlistDeletionPage(entry, result ?? (deleting && !confirmed ? "needs_confirmation" : undefined));
    if (deleting) return done(); // gone since it was shown
    return findWaitlistEntryPage({
      email: typed,
      status: 404,
      error: "No waitlist entry has this email. Check the spelling, or ask which address they used.",
    });
  });
}
