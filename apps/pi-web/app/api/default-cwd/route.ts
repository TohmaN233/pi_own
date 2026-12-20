import { NextResponse } from "next/server";
import { mkdirSync } from "fs";
import { runtimeHomeDirectory } from "@/lib/runtime-home";
import { defaultCwdPath } from "@/lib/default-cwd";

// POST /api/default-cwd
// Creates ~/pi-cwd/<YYYYMMDD> (local date) if it doesn't exist and returns the path.
// The client then selects it through /api/cwd/validate like any other directory.
export async function POST() {
  try {
    const dir = defaultCwdPath(new Date(), runtimeHomeDirectory());
    mkdirSync(dir, { recursive: true });
    return NextResponse.json({ cwd: dir });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
