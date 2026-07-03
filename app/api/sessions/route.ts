import { NextRequest, NextResponse } from "next/server";
import { listSessions, createSession, updateSession } from "@/lib/cockroach";

// GET /api/sessions?userId=
export async function GET(req: NextRequest) {
  const userId = req.nextUrl.searchParams.get("userId");
  if (!userId) return NextResponse.json({ error: "userId required" }, { status: 400 });

  try {
    const rows = await listSessions(userId, 50);
    const sessions = rows.map((s) => ({
      id: s.id,
      title: s.title || "Untitled session",
      date: s.startedAt,
      messageCount: s.messageCount,
      memoriesExtracted: s.memoriesExtracted,
      pinned: s.pinned,
    }));
    return NextResponse.json({ sessions });
  } catch (err) {
    console.error("GET /api/sessions error:", err);
    return NextResponse.json({ error: "Failed to fetch sessions" }, { status: 500 });
  }
}

// POST /api/sessions — record a new session (called by the Stop hook)
export async function POST(req: NextRequest) {
  const body = await req.json();
  const { userId, title, messageCount = 0, memoriesExtracted = 0 } = body;
  if (!userId) return NextResponse.json({ error: "userId required" }, { status: 400 });

  try {
    const s = await createSession(userId, title, messageCount, memoriesExtracted);
    return NextResponse.json({
      session: {
        id: s.id,
        title: s.title,
        date: s.startedAt,
        messageCount: s.messageCount,
        memoriesExtracted: s.memoriesExtracted,
        pinned: s.pinned,
      },
    });
  } catch (err) {
    console.error("POST /api/sessions error:", err);
    return NextResponse.json({ error: "Failed to save session" }, { status: 500 });
  }
}

// PATCH /api/sessions — update title or pin
export async function PATCH(req: NextRequest) {
  const body = await req.json();
  const { userId, sessionId, pinned, title } = body;
  if (!userId || !sessionId) return NextResponse.json({ error: "userId, sessionId required" }, { status: 400 });

  const updates: { pinned?: boolean; title?: string } = {};
  if (typeof pinned === "boolean") updates.pinned = pinned;
  if (title) updates.title = title;
  if (!Object.keys(updates).length) return NextResponse.json({ error: "Nothing to update" }, { status: 400 });

  try {
    await updateSession(userId, sessionId, updates);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("PATCH /api/sessions error:", err);
    return NextResponse.json({ error: "Failed to update session" }, { status: 500 });
  }
}
