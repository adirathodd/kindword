// Resend webhook (SPEC FR-17, Flow 4: the monthly report counts messages delivered; FR-18 and Compliance, CAN-SPAM: the
// dashboard counts bounces and spam complaints). Subscribe the endpoint to email.delivered, email.bounced and
// email.complained in Resend and put its signing secret in RESEND_WEBHOOK_SECRET. Each of those signed events for a
// review request or reminder is recorded once (src/requests/delivery.ts); every other event, and every email that is
// not a review request (owner emails), is acknowledged and ignored. A hard bounce and a complaint also
// stop later review emails to that address at the business that sent it (FR-8). Nothing is ever sent from here.
// Logs carry outcome codes only, never addresses, subjects or email IDs.
import { parseResendEvent, resendWebhookSecretFromEnv } from "../../../../email/resendWebhook";
import { handleReceipt } from "../../../../requests/requests";

const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

export async function POST(req: Request) {
  let key: Buffer;
  try {
    key = resendWebhookSecretFromEnv();
  } catch (e) {
    console.error("email_events: not configured:", (e as Error).message); // names the setting, never its value
    return new Response("Not configured", { status: 503, headers });
  }

  try {
    const event = await parseResendEvent(req, key);
    if (!event) return new Response("Forbidden", { status: 403, headers });
    if (event.emailId) {
      // Each can arrive before the send has recorded the email's ID, so handleReceipt keeps it until it has.
      if (event.type === "email.delivered") await handleReceipt("email", event.emailId, "delivered", null);
      if (event.type === "email.bounced")
        await handleReceipt("email", event.emailId, event.hardBounce ? "bounced" : "failed", null, event.recipient);
      if (event.type === "email.complained")
        await handleReceipt("email", event.emailId, "complained", null, event.recipient);
    }
    return new Response(null, { status: 204, headers });
  } catch (e) {
    // Resend retries a failed delivery of the event with backoff, and a repeat is recorded once.
    console.error("email_events: failed:", e instanceof Error ? e.name : "unknown");
    return new Response("Error", { status: 500, headers });
  }
}
