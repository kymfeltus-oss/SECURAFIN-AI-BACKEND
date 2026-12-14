import type { NextRequest } from "next/server";
import { forwardBackend } from "../../../lib/backend-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path: string[] }> };

export async function GET(request: NextRequest, context: Context) {
  return forwardBackend(request, ["health", ...(await context.params).path]);
}
