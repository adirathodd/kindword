# Onboarding a client

Checked in a local practice run on 2026-12-25 with made-up data. Email, texting and AI were stand-ins, so the first real client is also the first live test of those services.

## Before the first client (once)

1. In Vercel, set every variable in `.env.example` that you use. Leave all three Google profile values (`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_TOKEN_SECRET`) blank until Google is connected, or set all three. Setting only some makes the review check and the monthly report fail.
2. Point an outside uptime monitor at `/api/status/jobs`. It answers 503 when a scheduled job stops running.
3. Get the opt-in, SMS terms, privacy and sign-up wording checked by a lawyer.

## Set up the client (about 1 hour)

1. **Business.** The owner signs up at `/account/register` and confirms their email, or you create the business at `/operator/businesses/new`. If you create it, link the owner's login with the written authorization reference before going live. It can't be linked afterwards, and without it no reply can be posted.
2. **Details.** Add the type of service, languages, tone notes and approved facts (such as the phone number for complaints).
3. **Location.** Add the name, Google review link and time zone.
4. **Consent.** Record the owner's signed attestation: date, document reference, and how the list collected consent.
5. **Texting.** Submit the client's 10DLC brand and campaign. "Texting registration and opt-in page" on the location has the addresses, consent wording and sample texts to copy. Add the texting number only once it is approved. Until then, requests go by email.
6. **Test request.** Use "Send a test request" on the location and check that the owner received it.
7. **Customer list.** Upload a CSV with these columns:

   `name, phone, email, visit_time, consent_method, consent_date, evidence_ref`

   - Write times as `2026-12-28 14:30`, in the location's time zone. AM/PM is not accepted.
   - A phone number needs all three consent columns. Without them the row is kept for email only, or rejected if it has no email.
   - Upload recent jobs only. A request that can't go out within 72 hours of the visit is skipped.
   - Read the result page: it lists each skipped or rejected row and why.

8. **Owner sign-in.** Check that the owner can open their inbox.
9. **Go live.** Press "Switch to live". Requests go out about 2 hours after a visit, between 9 a.m. and 8 p.m., with one reminder 3 days later if the link wasn't clicked.

## Each day, while Google is not connected

1. Look at the client's Google profile. Paste each new, unanswered review using "Add a review by hand" on the location.
2. The draft is written on the next hourly run. The owner gets a digest at 8 a.m., and an immediate email for 1 or 2 stars.
3. When the "to post by hand" email arrives, open the location's replies page, copy the approved text exactly, post it on Google, and record it as posted.
4. Look at `/operator/dashboard`. Check the **Scheduled jobs** table as well as Problems: a job that fails because of a missing setting shows only in the table.

## Requests from customers and clients

- **Customer texts STOP or unsubscribes:** nothing to do. They are blocked at once, including on later lists.
- **Customer opts out by email or phone:** use "Record an opt-out" on the businesses page.
- **Customer asks for deletion:** use "delete that customer" under "One customer's request" on the business page. Later lists can't add them back.
- **Customer says their details are wrong:** use "correct that customer's details" in the same place. Ask the client to fix their own list or Sheet too, or that customer's next visits can be refused or skipped. A new phone number can't be entered: it needs its own written consent.
- **Client wants a break:** press "Pause business". Nothing goes to customers until you resume.

## When a client leaves

1. On the business page, type the business name and press "Offboard business". This can't be undone.
2. Remove Kindword from their Google Business Profile by hand.
3. If they want their data, enter the date and who asked, and download it. Do this before deleting anything.
4. If they want it deleted sooner, use "Delete customer data now". Otherwise the business is deleted automatically within 30 days. Opt-outs are kept.
