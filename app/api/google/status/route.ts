import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { errorMessage, getSupabaseAdmin } from "@/lib/supabase";
import {
  GOOGLE_SCOPES,
  GoogleAuthError,
  getAuthorizedClientForUser,
  isGoogleAuthFailure,
  missingScopes,
} from "@/lib/google";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase
      .from("google_tokens")
      .select("user_id, scope")
      .eq("user_id", userId)
      .maybeSingle<{ user_id: string; scope: string | null }>();
    if (error) throw error;

    // The granted scopes ride along so "connected" can be checked
    // against what the connection can actually do. Without this the
    // only way to find out a permission was never granted was to try
    // the thing it gates and read the failure.
    // ?check=1 actually tries the grant instead of just finding a row.
    // A stored row with a dead refresh token (Google expires them after
    // 7 days while the app is in Testing) used to read as "connected",
    // and every card then failed on its own with its own reconnect link.
    // The dashboard's connection banner asks this once instead.
    let healthy: boolean | null = null;
    if (data && new URL(request.url).searchParams.get("check") === "1") {
      try {
        await getAuthorizedClientForUser(userId);
        healthy = true;
      } catch (err) {
        if (err instanceof GoogleAuthError || isGoogleAuthFailure(err)) {
          healthy = false;
        } else {
          // Google itself unreachable: not the user's to fix.
          healthy = null;
        }
      }
    }

    return NextResponse.json({
      connected: Boolean(data),
      healthy,
      granted: data?.scope ? data.scope.split(/\s+/).filter(Boolean) : [],
      missing: data ? missingScopes(data.scope) : GOOGLE_SCOPES,
    });
  } catch (err) {
    console.error("Gmail status check failed", errorMessage(err));
    return NextResponse.json(
      { error: "Failed to check Gmail status" },
      { status: 500 }
    );
  }
}
