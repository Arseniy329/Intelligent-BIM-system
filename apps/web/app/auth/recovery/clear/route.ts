import { NextResponse } from "next/server";
import { clearRecoveryCookie } from "@/lib/supabase/recovery-cookie";

export async function POST() {
  const response = NextResponse.json(
    { cleared: true },
    { headers: { "Cache-Control": "private, no-store" } },
  );
  clearRecoveryCookie(response);
  return response;
}
