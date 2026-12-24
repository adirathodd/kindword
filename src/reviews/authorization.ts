// The written authorization every posted reply needs (SPEC D-20, FR-15; hard constraint: "Replies on a client's behalf
// need the client's written authorization"). One rule for automatic posting (./post.ts) and for posting by hand
// (src/operator/manualPosts.ts): the business's own sign-up login (it accepted the terms, which authorize posting, and
// confirmed its email), or a login the operator linked with a reference to the signed document (D-18). A disabled
// login does not count.
import { and, eq, exists, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { accountBusinesses, businesses, ownerAccounts } from "../db/schema";

// Whether the business on the row has authorized us in writing to post its replies (D-20). For use in a query that reads businesses.
export const authorizedToPost = (db: Pick<Db, "select">) =>
  exists(
    db
      .select({ x: sql`1` })
      .from(ownerAccounts)
      .leftJoin(
        accountBusinesses,
        and(eq(accountBusinesses.accountId, ownerAccounts.id), eq(accountBusinesses.businessId, businesses.id)),
      )
      .where(
        and(
          isNull(ownerAccounts.disabledAt),
          or(
            and(eq(ownerAccounts.businessId, businesses.id), isNotNull(ownerAccounts.emailVerifiedAt)),
            isNotNull(accountBusinesses.authorizationRef),
          ),
        ),
      ),
  );
