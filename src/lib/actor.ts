import os from "node:os";
import { authEnabled } from "@/lib/auth/session";
import { currentSession, userById } from "@/lib/auth/users";

/** Who is acting: the signed-in member (their name if set), or the Windows user in single-user mode. */
export async function currentActor(): Promise<string> {
  if (authEnabled()) {
    const s = await currentSession();
    if (s) return userById(s.uid)?.name || s.login;
  }
  return os.userInfo().username || "local user";
}
