// Kindword privacy policy, linked from the sign-up page (FR-24 records the version accepted).
import { TERMS_VERSION } from "../../accounts/accounts";
import { kindwordPrivacyBody } from "../../compliance/compliance";
import { html } from "../../ui/page";

export function GET() {
  return html(200, "Kindword privacy policy", kindwordPrivacyBody(TERMS_VERSION));
}
