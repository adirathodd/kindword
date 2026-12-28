// The operator pages for one customer's request to correct their details (SPEC FR-20, FR-23; the action is in
// ./customerCorrection.ts): the same search form as a deletion request, then the record to correct (when there is more
// than one), then the form. Same page rules as ./customerDeletionPage.ts. The phone number and email travel only in form
// bodies, never in a URL.
import { backLink, check, field, fieldError, formError, input, notice } from "../ui/components";
import { escapeHtml as e } from "../ui/escape";
import type { CorrectionErrors, CorrectionValues } from "./customerCorrection";
import {
  deletionValues,
  type CustomerMatch,
  type DeletionErrors,
  type DeletionInput,
  type DeletionValues,
} from "./customerDeletion";
import { customerCorrectionPath, findCustomerForm, page, toBusiness, type Biz } from "./customerDeletionPage";

const TITLE = "Correct one customer's details";
const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${e(value)}">`;
const request = (d: DeletionInput) =>
  hidden("phone", d.phone ?? "") +
  hidden("email", d.email ?? "") +
  hidden("receivedOn", d.receivedOn) +
  hidden("requestedBy", d.requestedBy);
const toSearch = (b: Biz) => backLink(customerCorrectionPath(b.id), "Back to the search");

export function findForCorrectionPage(
  b: Biz,
  o: { values?: DeletionValues; errors?: DeletionErrors; done?: boolean } = {},
) {
  const errors = o.errors ?? {};
  const invalid = Object.keys(errors).length > 0;
  return page(
    invalid ? 400 : 200,
    TITLE,
    `${
      o.done
        ? notice(
            "Done. The record is corrected, and this location no longer messages the details you replaced. Ask the business to correct its own list or Sheet too, or this customer's next visits can be refused or skipped.",
          )
        : ""
    }${formError(
      invalid ? "Fix the fields marked below." : null,
    )}<p>For a customer who says the details this business holds about them are wrong. Enter the phone number or email this business has now; you see what is stored before you change anything.</p>${findCustomerForm(
      customerCorrectionPath(b.id),
      o.values ?? deletionValues(),
      errors,
    )}`,
    toBusiness(b),
  );
}

const CHANGED = "Nothing was changed. The stored records changed since you looked, so check them again.";

// Which record to correct. Records that share an address can be two people, so none is chosen in advance.
export function pickRecordPage(b: Biz, d: DeletionInput, matches: CustomerMatch[], error?: "changed" | "unpicked") {
  const changed = formError(error === "changed" ? CHANGED : null);
  if (!matches.length)
    return page(
      error === "changed" ? 409 : 200,
      TITLE,
      `${changed}<p>There is no customer record for ${e(
        [d.phone, d.email].filter(Boolean).join(" or "),
      )} at this business, so there is nothing to correct.</p>`,
      toSearch(b),
    );
  const pickError = error === "unpicked" ? "Choose the record to correct." : null;
  return page(
    error === "changed" ? 409 : error ? 400 : 200,
    TITLE,
    `${changed}<p>These records match, or share a phone number or email with one that does. Two people can share one, so choose a record of the person who asked. You correct one record at a time.</p><form method="post" action="${e(
      customerCorrectionPath(b.id),
    )}">${hidden("step", "edit")}${request(d)}<fieldset${
      pickError ? ' aria-describedby="cr-record-error"' : ""
    }><legend>Record to correct</legend>${matches
      .map((m) =>
        check(
          `<input type="radio" name="record" value="${e(m.id)}" required>`,
          e(
            `${m.name || "No name"} · ${m.phone || "no phone"} · ${m.email || "no email"} · ${m.location} · ${m.visits === 1 ? "1 visit" : `${m.visits} visits`}`,
          ),
        ),
      )
      .join(
        "",
      )}${fieldError("cr-record-error", pickError)}</fieldset><button type="submit" class="primary">Continue</button></form>`,
    toSearch(b),
  );
}

export const correctionFor = (m: CustomerMatch): CorrectionValues => ({
  name: m.name ?? "",
  email: m.email ?? "",
  removePhone: false,
});

export function correctionPage(
  b: Biz,
  d: DeletionInput,
  m: CustomerMatch,
  o: { values?: CorrectionValues; errors?: CorrectionErrors; confirm?: string } = {},
) {
  const v = o.values ?? correctionFor(m);
  const errors = o.errors ?? {};
  const invalid = Object.keys(errors).length > 0;
  const phone = m.phone
    ? `<div class="field">${check(
        `<input type="checkbox" name="removePhone" value="yes"${v.removePhone ? " checked" : ""} aria-describedby="cr-phone-hint">`,
        `The phone number ${e(m.phone)} is wrong. Remove it.`,
      )}<p class="hint" id="cr-phone-hint">You can't enter a new number: texts need written consent that names the number. After this, they get email only.</p></div>`
    : "<p>No phone number is stored. You can't add one here: texts need written consent that names the number.</p>";
  return page(
    invalid || o.confirm ? 400 : 200,
    TITLE,
    `${formError(invalid ? "Fix the fields marked below." : null)}<p>Record at ${e(
      m.location,
    )}. Change only what the customer told you is wrong.</p><form method="post" action="${e(
      customerCorrectionPath(b.id),
    )}">${hidden("step", "save")}${request(d)}${hidden("record", m.id)}${field(
      "cr-name",
      "Name",
      input("newName", "text", v.name, ' maxlength="200" autocomplete="off"'),
      { error: errors.name },
    )}${field("cr-email", "Email", input("newEmail", "email", v.email, ' maxlength="254" autocomplete="off"'), {
      error: errors.email,
    })}${phone}<div class="field">${check(
      `<input type="checkbox" name="confirm" value="yes" required${
        o.confirm ? ' aria-invalid="true" aria-describedby="cr-confirm-error" autofocus' : ""
      }>`,
      "I checked that this record belongs to the person who asked, and that the new details are theirs.",
    )}${fieldError("cr-confirm-error", o.confirm)}</div><button type="submit" class="primary">Save the correction</button></form><p>Someone who opted out stays opted out. Messages already sent are not sent again. The visits and the audit log are kept.</p>`,
    toSearch(b),
  );
}
