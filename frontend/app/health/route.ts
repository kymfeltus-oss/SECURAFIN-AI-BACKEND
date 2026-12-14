import type { NextRequest } from "next/server";
import { forwardBackend } from "../../lib/backend-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return forwardBackend(request, ["health"]);
}
