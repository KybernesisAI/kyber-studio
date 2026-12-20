/**
 * Talking to an agent that runs on Claude Code (see `shared/claudeThread.ts`).
 *
 * Main-process side: every call carries the person's identity token and policy bundle,
 * exactly as eve calls do, and a refused credential is renewed once, silently.
 */
import { CLAUDE_KIND, isClaudeHealth } from "../shared/claudeThread";
import { activeSession, authHeaders, forceRefresh } from "./controlPlane";

export interface ClaudeCallInput {
  url: string;
  /** Under /claude/v1, e.g. "/thread" or "/approvals/abcde". */
  path: string;
  method?: "GET" | "POST";
  body?: unknown;
  timeoutMs?: number;
}

export interface ClaudeCallResult {
  ok: boolean;
  status: number;
  data: unknown;
}

const PATH = /^\/[A-Za-z0-9/_?=&.-]*$/;

export async function claudeCall(input: ClaudeCallInput): Promise<ClaudeCallResult> {
  if (!PATH.test(input.path) || input.path.includes("..")) return { ok: false, status: 400, data: { error: "bad path" } };
  const base = input.url.replace(/\/$/, "");
  const attempt = async (): Promise<Response> => {
    const s = await activeSession();
    if (!s) throw new Error("Not signed in.");
    return fetch(`${base}/claude/v1${input.path}`, {
      method: input.method ?? "GET",
      headers: authHeaders(s, { bundle: true, json: input.body !== undefined }),
      ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
      signal: AbortSignal.timeout(input.timeoutMs ?? 20_000),
    });
  };
  try {
    let res = await attempt();
    if ((res.status === 401 || res.status === 403) && (await forceRefresh())) res = await attempt();
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch (error) {
    return { ok: false, status: 0, data: { error: error instanceof Error ? error.message : String(error) } };
  }
}

/**
 * Whether the agent answers, and what serves it.
 *
 * eve first, as before. Only when that does not answer is the Claude Code health route
 * tried, so an eve agent costs exactly what it did, and an agent on neither is offline.
 * Both routes answer without a token.
 */
export async function agentProbe(url: string): Promise<{ live: boolean; kind?: "eve" | "claude" }> {
  const base = url.replace(/\/$/, "");
  try {
    const res = await fetch(`${base}/eve/v1/health`, { signal: AbortSignal.timeout(6_000) });
    if (res.ok) return { live: true, kind: "eve" };
  } catch {
    // not answering as eve; try the other kind
  }
  try {
    const res = await fetch(`${base}/claude/v1/health`, { signal: AbortSignal.timeout(6_000) });
    if (res.ok && isClaudeHealth(await res.json().catch(() => null))) return { live: true, kind: "claude" };
  } catch {
    // not answering at all
  }
  return { live: false };
}

export { CLAUDE_KIND };
