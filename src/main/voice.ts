/**
 * Realtime voice ("orb") — main-process half.
 *
 * The agent owns voice now, via the @kybernesis/voice channel: it holds its own
 * OpenAI key and mints the realtime session. This app only opens the orb window,
 * relays the browser's SDP offer to the agent's voice route (voiceSession in
 * controlPlane, authenticated with the same control-plane identity as every
 * other door), and bridges the model's client-delegation back to the agent's
 * own eve session via voiceAsk. No OpenAI key ever lives in this app.
 *
 * The WebRTC connection itself runs in the orb renderer (it needs a browser
 * context); this module is the window + the delegation bridge.
 */

import { join } from "node:path";
import { app, BrowserWindow, shell } from "electron";
import { is } from "@electron-toolkit/utils";
import { claudeCall } from "./claudeAgent";
import { sendTurn, voiceSession } from "./controlPlane";

export interface VoiceContext {
  agentId: string;
  agentUrl: string;
  agentName: string;
  sessionId?: string;
  /** The spoken voice for this agent (OpenAI Live voice name). */
  voice?: string;
  /** "claude" for an agent on Claude Code, whose voice routes live under /claude/v1. */
  kind?: "eve" | "claude";
}

let orbWindow: BrowserWindow | null = null;
let orbContext: VoiceContext | null = null;

/**
 * Complete the Live WebRTC handshake by relaying the offer to the agent's own
 * voice route, which mints the session with the agent's key and returns the
 * answer SDP.
 */
export async function createLiveSession(input: { sdp: string }): Promise<{ sdp: string }> {
  if (!orbContext) throw new Error("No active voice session.");
  if (orbContext.kind === "claude") {
    const r = await claudeCall({
      url: orbContext.agentUrl,
      path: "/voice/session",
      method: "POST",
      body: { sdp: input.sdp, ...(orbContext.voice ? { voice: orbContext.voice } : {}) },
      timeoutMs: 30_000,
    });
    const data = r.data as { ok?: boolean; sdp?: string; error?: string } | null;
    if (!r.ok || !data?.sdp) throw new Error(data?.error ?? `The agent's voice route answered ${r.status}.`);
    return { sdp: data.sdp };
  }
  return voiceSession({ url: orbContext.agentUrl, sdp: input.sdp, voice: orbContext.voice });
}

/** What agent/session the current orb session is bridged to. */
export function voiceContext(): VoiceContext | null {
  return orbContext;
}

/**
 * Run a delegated request on the bound agent session and return its reply, for
 * the orb to speak. Runs on the agent's own voice session; activity labels are
 * forwarded to the orb so it can narrate progress while the agent works.
 */
export async function voiceAsk(input: {
  text: string;
}): Promise<{ reply: string; sessionId?: string; askedQuestion: boolean }> {
  if (!orbContext) throw new Error("No active voice session.");
  console.log(`[orb] voiceAsk → ${orbContext.agentName}: ${input.text.slice(0, 160)}`);
  // An agent on Claude Code takes the request into its one conversation, marked as
  // spoken, and the call waits for its answer there.
  if (orbContext.kind === "claude") {
    const r = await claudeCall({ url: orbContext.agentUrl, path: "/ask", method: "POST", body: { text: input.text }, timeoutMs: 170_000 });
    const data = r.data as { reply?: string; done?: boolean; error?: string } | null;
    if (!r.ok) throw new Error(data?.error ?? `The agent did not take it (${r.status}).`);
    const reply = data?.done
      ? (data.reply ?? "")
      : `${data?.reply ? `${data.reply} ` : ""}I'm still working on that. The rest will be in our conversation.`;
    console.log(`[orb] voiceAsk ← reply ${reply.length} chars, done=${Boolean(data?.done)}`);
    return { reply, askedQuestion: false };
  }
  const forward = (label: string | null): void => {
    if (orbWindow && !orbWindow.isDestroyed()) orbWindow.webContents.send("studio:voice-activity", label);
  };
  const result = await sendTurn({
    url: orbContext.agentUrl,
    text: input.text,
    sessionId: orbContext.sessionId,
    onDelta: () => {},
    onActivity: forward,
    onCursor: () => {},
    onQuestion: (q) => forward(`asked: ${q.prompt}`),
    onAuthorization: (a) => forward(`sign-in needed: ${a.name}`),
  });
  // Guard the context still existing: a turn can outlast the orb, and spreading
  // a null context produced a truthy object with no agentUrl, which slipped past
  // the "No active voice session." check and failed later as a raw TypeError.
  if (result.sessionId && orbContext) orbContext = { ...orbContext, sessionId: result.sessionId };
  console.log(`[orb] voiceAsk ← reply ${result.reply.length} chars, askedQuestion=${result.askedQuestion}`);
  return {
    reply: result.askedQuestion
      ? "I need to ask a follow-up question. Please check the Studio window to answer it."
      : result.reply,
    sessionId: result.sessionId,
    askedQuestion: result.askedQuestion,
  };
}

/**
 * Toggle the orb from the composer button: open it when closed, close it when
 * open. Main owns the window, so this stays correct however it was closed
 * (the × button, Esc, or a previous toggle).
 */
export function toggleOrbWindow(context: VoiceContext): boolean {
  if (orbWindow && !orbWindow.isDestroyed()) {
    closeOrbWindow();
    return false;
  }
  openOrbWindow(context);
  return true;
}

/** Open (or focus) the floating transparent orb window and bind it to an agent. */
export function openOrbWindow(context: VoiceContext): void {
  // The voice runs on the agent's OWN session, not the text chat's: reusing the
  // session the main window is actively watching left the delegated turn queued
  // behind the watch and it never started (150s timeout).
  orbContext = { ...context, sessionId: undefined };
  if (orbWindow && !orbWindow.isDestroyed()) {
    orbWindow.show();
    orbWindow.focus();
    return;
  }
  orbWindow = new BrowserWindow({
    width: 240,
    height: 240,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: "#00000000",
    webPreferences: {
      // .cjs because the renderer is sandboxed and a sandboxed preload has no
      // ESM context, and no `sandbox: false` — the orb loads the same preload as
      // the main window and fails the same silent way. src/main/index.ts has the
      // whole of it.
      preload: join(__dirname, "../preload/index.cjs"),
    },
  });
  orbWindow.setAlwaysOnTop(true, "floating");
  orbWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // setVisibleOnAllWorkspaces turns this into an ACCESSORY app on macOS: the
  // Dock icon and the menu bar vanish, and the main window can never be focused
  // again — quitting and relaunching was the only way back. Showing the dock
  // puts the activation policy back to regular, and the window keeps its
  // all-spaces, over-fullscreen behaviour (both verified together).
  if (process.platform === "darwin") app.dock?.show().catch(() => undefined);

  orbWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });
  orbWindow.webContents.on("console-message", (_e, _level, message) => {
    if (message.startsWith("[")) console.log(`[orb] ${message}`);
  });
  orbWindow.on("ready-to-show", () => orbWindow?.show());
  // Only clear state if the window that closed is still the current one.
  // close() is async: closing and reopening quickly (a double tap on the
  // composer button) let the OLD window's closed event fire after the NEW one
  // was created, blanking its context — the new orb then failed to connect and
  // the next toggle opened a third, undismissable window.
  const mine = orbWindow;
  orbWindow.on("closed", () => {
    if (orbWindow !== mine) return;
    orbWindow = null;
    orbContext = null;
  });

  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    void orbWindow.loadURL(`${process.env["ELECTRON_RENDERER_URL"]}/orb.html`);
  } else {
    void orbWindow.loadFile(join(__dirname, "../renderer/orb.html"));
  }
}

/**
 * Move the orb window by a screen-space delta. Driven from the renderer's
 * click-vs-drag handler so the orb itself can be grabbed to move the window,
 * while a click with no movement stays a mute toggle.
 */
export function moveOrbWindow(dx: number, dy: number): void {
  if (!orbWindow || orbWindow.isDestroyed()) return;
  const [x, y] = orbWindow.getPosition();
  orbWindow.setPosition(Math.round(x + dx), Math.round(y + dy));
}

export function closeOrbWindow(): void {
  if (orbWindow && !orbWindow.isDestroyed()) orbWindow.close();
  orbWindow = null;
  orbContext = null;
}
