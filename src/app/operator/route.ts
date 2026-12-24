// Operator home (SPEC FR-1): every business with its status and location count, including self-serve sign-ups, and a
// link to each location with approved replies to post by hand (FR-15 fallback).
import { listBusinesses } from "../../operator/businesses";
import { businessListPage, requireOperator } from "../../operator/http";
import { repliesWaiting } from "../../operator/manualPosts";

export async function GET(req: Request) {
  return requireOperator(req, async () => businessListPage(await listBusinesses(), await repliesWaiting()));
}
