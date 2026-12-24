// The email provider and settings for the operator's test request, the same ones the review-request job uses
// (src/jobs/jobs.ts). null when any is missing or malformed; the setting names are not shown.
import type { EmailProvider } from "../email/provider";
import { ResendEmail, resendConfigFromEnv } from "../email/resend";
import { sendConfigFromEnv, type SendConfig } from "../requests/requests";

export function testRequestSenderFromEnv(): { email: EmailProvider; config: SendConfig } | null {
  try {
    return { email: new ResendEmail(resendConfigFromEnv()), config: sendConfigFromEnv() };
  } catch {
    return null;
  }
}
