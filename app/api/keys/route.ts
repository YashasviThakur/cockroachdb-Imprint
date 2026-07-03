import { NextRequest, NextResponse } from "next/server";
import { getApiKey, setApiKey, revokeApiKey, getUserIdFromApiKey } from "@/lib/cockroach";
import crypto from "crypto";

// Re-export so existing importers (/api/v1/memories) keep resolving it here.
export { getUserIdFromApiKey };

// GET — fetch current key (masked)
export async function GET(req: NextRequest) {
  const userId = req.nextUrl.searchParams.get("userId");
  if (!userId) return NextResponse.json({ error: "userId required" }, { status: 400 });
  const key = await getApiKey(userId);
  if (!key) return NextResponse.json({ key: null, hasKey: false });
  const masked = key.slice(0, 12) + "•".repeat(20) + key.slice(-6);
  return NextResponse.json({ key: masked, hasKey: true });
}

// POST — generate (or regenerate) API key
export async function POST(req: NextRequest) {
  const { userId } = await req.json();
  if (!userId) return NextResponse.json({ error: "userId required" }, { status: 400 });
  const raw = crypto.randomBytes(24).toString("hex");
  const key = `imp_live_${raw}`;
  await setApiKey(userId, key);
  return NextResponse.json({ key }); // full key returned only once
}

// DELETE — revoke key
export async function DELETE(req: NextRequest) {
  const { userId } = await req.json();
  if (!userId) return NextResponse.json({ error: "userId required" }, { status: 400 });
  await revokeApiKey(userId);
  return NextResponse.json({ success: true });
}
