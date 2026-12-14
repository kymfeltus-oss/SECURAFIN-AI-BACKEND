import type { NextRequest } from "next/server";
import { forwardBackend } from "../../../lib/backend-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Context = { params: Promise<{ path: string[] }> };

export async function GET(request: NextRequest, context: Context) {
  return forwardBackend(request, ["api", ...(await context.params).path]);
}

export async function HEAD(request: NextRequest, context: Context) {
  return forwardBackend(request, ["api", ...(await context.params).path]);
}

export async function POST(request: NextRequest, context: Context) {
  return forwardBackend(request, ["api", ...(await context.params).path]);
}

export async function PUT(request: NextRequest, context: Context) {
  return forwardBackend(request, ["api", ...(await context.params).path]);
}

export async function PATCH(request: NextRequest, context: Context) {
  return forwardBackend(request, ["api", ...(await context.params).path]);
}

export async function DELETE(request: NextRequest, context: Context) {
  return forwardBackend(request, ["api", ...(await context.params).path]);
}

export async function OPTIONS(request: NextRequest, context: Context) {
  return forwardBackend(request, ["api", ...(await context.params).path]);
}
