// The operator pages for one customer's request for a copy of their data (SPEC FR-20, FR-23; the action is in
// ./customerCopy.ts): the same search form as a deletion request, then what is stored, with a box per record. Same page
// rules as ./customerDeletionPage.ts. The phone number and email travel only in form bodies, never in a URL.
import { backLink, check, fieldError, formError } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import type { CopyView } from "./customerCopy";
import { deletionValues, type DeletionErrors, type DeletionInput, type DeletionValues } from "./customerDeletion";
import { customerCopyPath, findCustomerForm, page, toBusiness, type Biz } from "./customerDeletionPage";

const TITLE = "Copy one customer's data";

export function findForCopyPage(b: Biz, o: { values?: DeletionValues; errors?: DeletionErrors } = {}) {
  const errors = o.errors ?? {};
  const invalid = Object.keys(errors).length > 0;
  return page(
    invalid ? 400 : 200,
    TITLE,
    `${formError(
      invalid ? "Fix the fields marked below." : null,
    )}<p>For a customer who asked for a copy of the details this business holds about them. Enter what they gave you; you see what is stored before you download anything.</p>${findCustomerForm(
      customerCopyPath(b.id),
      o.values ?? deletionValues(),
      errors,
    )}`,
    toBusiness(b),
  );
}

export const COPY_ERRORS = {
  needs_confirmation: "Tick the box to confirm.",
  unticked: "Tick the records that belong to this person, or only the last box if none does.",
  empty: "Nothing was downloaded. If none of these records is theirs, there is nothing to put in the file.",
  changed: "Nothing was downloaded. The stored records changed since you looked, so check them again.",
} as const;

export function copyPage(
  b: Biz,
  d: DeletionInput,
  v: CopyView,
  error?: keyof typeof COPY_ERRORS,
  include: string[] = [],
) {
  const back = backLink(customerCopyPath(b.id), "Back to the search");
  const asked = [d.phone, d.email].filter(Boolean).join(" or ");
  const status = error === "changed" ? 409 : error ? 400 : 200;
  // Nothing to put in a file, so there is no form.
  if (!v.matches.length && !v.other)
    return page(
      error === "changed" ? 409 : 200,
      TITLE,
      `${formError(error === "changed" ? COPY_ERRORS.changed : null)}<p>Nothing is stored for ${e(asked)} at this business. Tell the customer so.</p>`,
      back,
    );

  const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${e(value)}">`;
  const boxError = error === "needs_confirmation" ? COPY_ERRORS.needs_confirmation : null;
  const listError = error === "unticked" ? COPY_ERRORS.unticked : null;
  const records = v.matches.length
    ? `<fieldset${listError ? ' aria-describedby="cc-include-error"' : ""}><legend>Records that belong to this person</legend>${v.matches
        .map((m) =>
          check(
            `<input type="checkbox" name="include" value="${e(m.id)}"${include.includes(m.id) ? " checked" : ""}>`,
            e(
              `${m.name || "No name"} · ${m.phone || "no phone"} · ${m.email || "no email"} · ${m.location} · ${m.visits === 1 ? "1 visit" : `${m.visits} visits`}`,
            ),
          ),
        )
        .join(
          "",
        )}${check('<input type="checkbox" name="none" value="yes">', "None of these records is theirs")}${fieldError("cc-include-error", listError)}</fieldset>`
    : "";
  const intro = v.matches.length
    ? "<p>These records match, or share a phone number or email with one that does. Two people can share one, so tick only the records of the person who asked.</p>"
    : `<p>There is no customer record for ${e(asked)} at this business.</p>`;
  // Said before any box is ticked, so it holds either way: what is kept at an unticked record's location for its phone
  // or email is left out as that person's (addressLines in ./customerCopy.ts, audit O-221-1).
  const other = v.other
    ? `<p>An opt-in page sign-up, proof of consent for texts or an opt-out is also kept for the phone number or email they gave. The file includes it${
        v.matches.length
          ? ", except what a location keeps for a phone number or email that is also on a record there you leave unticked. That counts as the other person's, and the file says at most “Do not contact” for it"
          : ""
      }.</p>`
    : "";
  return page(
    status,
    TITLE,
    `${formError(error === "changed" || error === "empty" ? COPY_ERRORS[error] : null)}${intro}${other}<form method="post" action="${e(
      customerCopyPath(b.id),
    )}">${hidden("step", "download")}${hidden("phone", d.phone ?? "")}${hidden("email", d.email ?? "")}${hidden(
      "receivedOn",
      d.receivedOn,
    )}${hidden("requestedBy", d.requestedBy)}${v.matches.map((m) => hidden("shown", m.id)).join("")}${records}<div class="field">${check(
      `<input type="checkbox" name="confirm" value="yes" required${
        boxError ? ' aria-invalid="true" aria-describedby="cc-confirm-error" autofocus' : ""
      }>`,
      `I checked that ${e([d.phone, d.email].filter(Boolean).join(" and "))} and the ticked records belong to the person who asked.`,
    )}${fieldError("cc-confirm-error", boxError)}</div><button type="submit" class="primary">Download the copy</button></form><p>The file has their contact details, consent, visits, the requests we sent, link clicks and opt-outs at this business. It leaves out reviews, which are not matched to customers. Kindword doesn't keep or send the file: send it to the customer yourself, then delete it.</p>`,
    back,
  );
}
