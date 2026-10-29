import { NextResponse } from "next/server";
import { getSession } from "@/server/auth/session";
import { getHistoryStatus } from "@/server/history/handlers/get-history-status";

export const dynamic = "force-dynamic";
export const revalidate = 0;

async function getObservedHandler(request: Request) {
  const session = await getSession();

  if (!session.isLoggedIn || !session.adminEmail) {
    return NextResponse.json(
      { message: "UNAUTHORIZED" },
      { status: 401 },
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const payload = await getHistoryStatus(searchParams, session.adminEmail,{includeAssistant:true,includeTools:true});

    return NextResponse.json(payload, {
      headers: {
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    logSafeError("history.status_failed", error);
    return NextResponse.json(
      { message: "INTERNAL_SERVER_ERROR" },
      { status: 500 },
    );
  }
}
import { logSafeError } from "@/server/observability/request-observability";

import { withRequestObservability } from "@/server/observability/request-observability";
export const GET = withRequestObservability("/api/history/status", getObservedHandler);
