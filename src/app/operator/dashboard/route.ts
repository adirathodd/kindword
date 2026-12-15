// Operator dashboard (SPEC FR-18): problems, scheduled jobs, and each business's queue and send counts.
import { loadDashboard } from "../../../operator/dashboard";
import { dashboardPage } from "../../../operator/dashboardPage";
import { requireOperator } from "../../../operator/http";

export async function GET(req: Request) {
  return requireOperator(req, async () => dashboardPage(await loadDashboard()));
}
