import { create } from "zustand";
import type { PendingAttachment } from "./attachments";
import type { AgentSummary } from "@shared/ipc";
import { summarize } from "./agentInfo";
import { agentsLoadError, isNotSignedIn } from "./agentsLoadError";
import { isAlreadySignedIn, signInError } from "./signInError";
import type { Agent, Block, PeerEvent, Room } from "@shared/types";
import { isReplayGone } from "@shared/sessionGone";
import { ROOM_PREFIX, isRoomId } from "@shared/types";
import { recipientsFor, type RoomPolicy } from "@shared/addressing";
import { reconcile } from "@shared/sessionReplay";
import { isThreadBlock, newReports, placeThreadBlocks, readThreadView, recapOf, reportLabel, threadBlocks, type ThreadView } from "@shared/thread";
import { approvalIdOf, claudeActivity, claudeBlocks, type ClaudeThread, newClientId, pendingBlockId, readClaudeThread } from "@shared/claudeThread";

/**
 * Renderer state.
 *
 * Seeded from local fixtures so the shell is explorable before the transport
 * exists. Everything a real deployment would own — conversations, routines,
 * plugin state — is keyed by agent id, so swapping the fixture for the HTTP
 * client is a change of source, not of shape.
 */

/**
 * Stream listeners are registered ONCE, not per turn.
 *
 * Subscribing inside send() and unsubscribing in its finally() looks tidy and
 * is a race: IPC delivery to the renderer is asynchronous, so a message emitted
 * just before the turn resolved can arrive just after the listener is removed.
 * That is exactly how a question the agent asked — dispatched to a live window,
 * confirmed in the logs — vanished before anything rendered it, intermittently,
 * which is the worst way for it to fail.
 *
 * Instead each stream registers its owning agent here, and the listeners route
 * by that. Nothing is torn down mid-flight because nothing is scoped to a turn.
 */
const streamOwners = new Map<string, string>();
/**
 * Sessions whose replay runs before their live watch starts.
 *
 * Opening a thread clears its stream cursor, and a watch with no cursor reads
 * the session from event 0. Started before the replay set the cursor, it took
 * the whole history in as new turns, stamped with the time it arrived, so a
 * thread's first answer showed up at the bottom with no question above it.
 */
const replayFirst = new Set<string>();
// Per agent, the reads after a turn's end still running. Each restarts the
// watch from where it ends, so the cross-device refresh leaves that to them
// rather than restart it from an earlier cursor of its own (KYB-667).
const turnEndReads = new Map<string, number>();

/**
 * Which agent is behind a stream, when the conversation has more than one.
 *
 * The reply bubble is created by the first delta, before the turn returns — so
 * attributing it only when the turn finishes leaves the bubble anonymous for
 * the whole time it is being written, which in a room is exactly when you need
 * to know who is talking. Registered with the stream, read when the bubble is
 * created.
 */
const streamSpeakers = new Map<string, { id: string; name: string; accent: string }>();
let listenersReady = false;
let crossDeviceReady = false;

/**
 * Notice what was said on this account's other machines.
 *
 * Driven by ATTENTION rather than by a clock: the moment someone looks at this
 * window is the moment a stale transcript starts being wrong, and it is also
 * the only moment the freshness is worth anything. A window nobody is watching
 * can be as stale as it likes for free.
 *
 * The slow tick behind it exists for the case attention never changes — two
 * machines side by side, both focused-ish, one being typed into. Half a minute
 * is far below the threshold where a conversation feels broken and far above
 * the rate at which polling costs anything.
 */
function startCrossDeviceRefresh(get: () => State): void {
  const refresh = (): void => void get().refreshFromOthers();

  // The listeners once per window; the read every time someone signs in. A
  // second sign-in in the same window (after signing out) still has to learn
  // the account's threads, and returning early here is how it would not.
  if (!crossDeviceReady) {
    crossDeviceReady = true;
    window.addEventListener("focus", refresh);
    // The network coming back is the moment a list that failed to load can
    // succeed (KYB-669); the 30 s tick below would get there too, just later.
    // Gated like the tick: a window nobody is looking at stays stale until
    // it is looked at, when visibility or focus runs the same refresh.
    window.addEventListener("online", () => {
      if (document.visibilityState === "visible") refresh();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") refresh();
    });
    setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, 30_000);
  }

  refresh();
}

/**
 * One agent-list retry at a time (KYB-669). Focus, visibility, `online` and the
 * tick can all fire within the same moment, and each would otherwise start its
 * own `listAgents`, and on success its own profile carry-up and liveness pass.
 */
let agentsRetry: Promise<void> | null = null;
function retryAgents(get: () => State): Promise<void> {
  agentsRetry ??= get().refreshAgents().finally(() => {
    agentsRetry = null;
  });
  return agentsRetry;
}

/**
 * Whether the account's thread directory has been read, against a loaded agent
 * list, since this sign-in (KYB-643).
 *
 * Until it has, a first message to an agent this device has no thread with
 * would start a NEW thread while the directory may be about to name an
 * existing one. That new thread then becomes the account's newest, and every
 * other device moves onto it. So `send` waits for this, briefly.
 *
 * Settled by default: only `signedIn` opens it, so nothing that never signs in
 * (tests, a missing bridge) ever waits on it.
 */
let directorySettled = true;
/**
 * Which sign-in the directory gate belongs to. A message that was waiting when
 * its sign-in ended, or a directory pass that started under it, must not act on
 * the next one's gate.
 */
let signInGeneration = 0;
/**
 * Which sign-in attempt is the live one. Start again begins a new attempt
 * while the abandoned one is still unwinding, and that one's failure is not
 * news about the code now on screen (KYB-680).
 */
let signInAttempt = 0;
/**
 * Which sign-in the agent list in the store was loaded under. Sign-out keeps
 * the previous account's agents on screen, so "the list is not empty" does not
 * mean "this account's agents have loaded": a directory pass resolved against
 * the previous account's list matches nothing and would settle the new gate.
 */
let agentsGeneration = 0;
/**
 * The sign-in whose most recent agent-list load FAILED (KYB-669), or -1 when
 * the most recent load succeeded. The cross-device refresh asks again only for
 * this: a list still on its way from `signedIn` has not failed, so a focus
 * during sign-in does not start a second request and the sync still skips as
 * KYB-643 requires.
 */
let agentsFailedGeneration = -1;
let settleDirectory: () => void = () => {};
let directoryReady: Promise<void> = Promise.resolve();

/**
 * Also published as `directoryLoading`, so the conversation can say "Loading
 * messages…" instead of "No messages yet" while a thread may be about to
 * arrive. Without it a wiped config showed the empty state, then the history
 * popped in a moment later.
 */
function expectDirectory(set: (partial: Partial<State>) => void): void {
  // A new generation first, so anyone released below sees they are stale.
  signInGeneration += 1;
  settleDirectory(); // release anyone still waiting on a previous sign-in
  directorySettled = false;
  set({ directoryLoading: true });
  directoryReady = new Promise<void>((resolve) => {
    settleDirectory = () => {
      directorySettled = true;
      set({ directoryLoading: false });
      resolve();
    };
  });
}

/**
 * How long a first message waits for the directory before going out anyway.
 * A control plane that does not answer must not stop someone talking to an
 * agent.
 *
 * 15 s, the directory read's own timeout (`listSessions` in sessionIndex.ts),
 * chosen by the owner on 15 October 2026. Expiring sooner would start a new
 * thread on a read that was merely slow, and that thread then becomes the
 * account's newest on every device. At 15 s, a new thread is only started
 * when the read has actually failed, with nothing better to go on.
 */
export const DIRECTORY_WAIT_MS = 15_000;
let directoryWaitMs = DIRECTORY_WAIT_MS;
/** Tests only: shorten the bound so its exit can be driven without a 15 s wait. */
export function setDirectoryWaitForTests(ms: number): void {
  directoryWaitMs = ms;
}

/** Which way the wait ended; the timeout is logged, because it starts a new thread. */
function waitForDirectory(): Promise<"settled" | "timeout"> {
  return Promise.race([
    directoryReady.then(() => "settled" as const),
    new Promise<"timeout">((r) => setTimeout(() => r("timeout"), directoryWaitMs)),
  ]);
}

/** Set for the one synchronous re-entry of `send` after it has waited. */
let directoryWaited = false;

/**
 * Everything that follows a successful sign-in, for BOTH ways in (KYB-643).
 *
 * `bootstrap` (a stored session) and `signIn` (a fresh one: every first run and
 * every wiped config) used to repeat these steps by hand, and `signIn` left
 * out the last one. After a fresh sign-in the directory was read once, before
 * the agents had loaded, and never again until a relaunch, so the account's
 * threads were not picked up and the first message started a new one.
 */
async function signedIn(get: () => State, set: (partial: Partial<State>) => void): Promise<void> {
  expectDirectory(set);
  // Local state first, so reopening shows the conversation immediately.
  await get().restore();
  await get().refreshAgents();
  // Then the account's threads, which can only be matched against agents that
  // have loaded, and from then on on every focus and every 30 s.
  startCrossDeviceRefresh(get);
}

function ensureListeners(
  get: () => State,
  set: (partial: Partial<State> | ((s: State) => Partial<State>)) => void,
): void {
  if (listenersReady || !window.studio) return;
  listenersReady = true;

  window.studio.onDelta(({ streamId, text }) => {
    const agentId = streamOwners.get(streamId);
    if (!agentId) return;
    const next = (get().streaming[streamId] ?? "") + text;
    set((s) => ({ streaming: { ...s.streaming, [streamId]: next } }));
    upsertBlock(get, set, agentId, `a${streamId.slice(1)}`, next, streamSpeakers.get(streamId));
  });

  window.studio.onTurn(({ streamId, sessionId, turnId }) => {
    const agentId = streamOwners.get(streamId);
    if (!agentId) return;
    const first = get().inflight[agentId]?.sessionId !== sessionId;
    set((s) => ({
      inflight: { ...s.inflight, [agentId]: { streamId, sessionId, turnId } },
    }));
    // Our turn, our notifications: the phone stays quiet for it.
    if (first && sessionId) void window.studio?.claimDriver(sessionId);
    // A new thread exists from its first turn, not from when the reply ends;
    // a list on screen shows it now (KYB-649, AC9).
    if (first && sessionId) refreshListIfShown(get, agentId);
  });

  window.studio.onReset(({ streamId }) => {
    const agentId = streamOwners.get(streamId);
    if (!agentId) return;
    // The block that just ended was the agent saying what it was about to do.
    // Drop it from the transcript: it has already been shown as activity, and
    // keeping it would leave a paragraph of intentions above the answer.
    set((s) => ({ streaming: { ...s.streaming, [streamId]: "" } }));
    const bubbleId = `a${streamId.slice(1)}`;
    set((s) => ({
      conversations: {
        ...s.conversations,
        [agentId]: (s.conversations[agentId] ?? []).filter((b) => b.id !== bubbleId),
      },
    }));
  });

  window.studio.onActivity(({ streamId, label }) => {
    const agentId = streamOwners.get(streamId);
    if (!agentId) return;
    set((s) => ({ activity: { ...s.activity, [agentId]: label } }));
    if (get().inflight[agentId]) armDeadMan(get, set, agentId);
  });

  window.studio.onCursor(({ streamId, index }) => {
    const agentId = streamOwners.get(streamId);
    if (!agentId) return;
    // Saved continuously, not just on success: a stale cursor makes the next
    // turn replay old questions.
    set((s) => ({ streamIndexes: { ...s.streamIndexes, [agentId]: index } }));
  });

  /**
   * Agent-to-agent traffic, collapsed into one openable line per turn.
   *
   * The alternative — letting each hop through as ordinary tool activity — is
   * what happened before, and it reads as the agent using a tool named after a
   * colleague rather than as two agents talking. Grouping them keeps it about
   * the conversation the user is having, with the exchange one click away when
   * they want to see who said what.
   *
   * Merged into the block only while it is still the LAST thing in the
   * transcript. Once the agent has said something else, a later exchange is a
   * new event in the conversation, not more of the old one — folding it back in
   * would put it above a reply that came first.
   */
  window.studio.onPeer(({ streamId, event }) => {
    const agentId = streamOwners.get(streamId);
    if (!agentId) return;

    set((s) => {
      const conv = s.conversations[agentId] ?? [];
      // Peers that are also agents in this sidebar keep their own identity —
      // the same avatar and colour as their row above, so the exchange names a
      // recognisable agent rather than a generic peer.
      // Compared loosely on purpose. A discovered peer's name reaches us through
      // a TOOL NAME, where punctuation cannot survive — a hyphenated agent name
      // arrives with underscores. An exact match would leave that agent
      // unrecognised and paint the exchange in a stranger's colour, directly
      // beside its own row in the sidebar.
      const key = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "");
      const known = s.agents.find((a) => key(a.name) === key(event.peer));
      const peer = {
        id: known?.id ?? event.peer,
        name: known?.name ?? event.peer,
        accent: known?.accent ?? "#7c6cf0",
      };
      const entry: PeerEvent = {
        id: `pe${Date.now()}-${conv.length}`,
        direction: event.direction,
        peer,
        text: event.text,
        at: Date.now(),
      };

      const last = conv[conv.length - 1];
      if (last?.kind === "peer-activity" && last.id === `peer-${streamId}`) {
        return {
          conversations: {
            ...s.conversations,
            [agentId]: conv.map((b) =>
              b.id === last.id && b.kind === "peer-activity"
                ? { ...b, events: [...b.events, entry] }
                : b,
            ),
          },
        };
      }

      return {
        conversations: {
          ...s.conversations,
          [agentId]: [
            ...conv,
            { kind: "peer-activity", id: `peer-${streamId}`, at: Date.now(), events: [entry] },
          ],
        },
      };
    });
    get().persist();
  });

  /**
   * The turn's tool calls, one work block per turn, updated in place.
   *
   * Placed where the first call arrives, which is above the reply: the agent
   * narrates, acts, then answers, and the narration is cleared on reset. So the
   * transcript reads question, what it did, answer, with the cards under the
   * answer. Saved when a step settles rather than on every move.
   */
  window.studio.onStep(({ streamId, step }) => {
    const agentId = streamOwners.get(streamId);
    if (!agentId) return;
    const id = `w${streamId.slice(1)}`;
    set((s) => {
      const conv = s.conversations[agentId] ?? [];
      const existing = conv.find((b) => b.id === id);
      if (existing && existing.kind === "work") {
        const at = existing.steps.findIndex((x) => x.callId === step.callId);
        const steps = at >= 0 ? existing.steps.map((x, n) => (n === at ? step : x)) : [...existing.steps, step];
        return {
          conversations: {
            ...s.conversations,
            [agentId]: conv.map((b) => (b.id === id ? { ...existing, steps, turnId: existing.turnId ?? step.turnId } : b)),
          },
        };
      }
      return {
        conversations: {
          ...s.conversations,
          [agentId]: [
            ...conv,
            { kind: "work", id, at: Date.now(), turnId: step.turnId, speakerId: streamSpeakers.get(streamId)?.id, steps: [step] },
          ],
        },
      };
    });
    if (step.status !== "running") get().persist();
  });

  window.studio.onAuthorization(({ streamId, event }) => {
    const agentId = streamOwners.get(streamId);
    if (!agentId) return;
    // One card per connection, updated in place. The completed event carries the
    // outcome for the same connection, so a second card would be the same
    // question twice with different answers.
    const id = `auth-${event.name}`;
    set((s) => {
      const conv = s.conversations[agentId] ?? [];
      const existing = conv.find((b) => b.id === id);
      if (existing) {
        return {
          conversations: {
            ...s.conversations,
            [agentId]: conv.map((b) =>
              b.id === id && b.kind === "authorization" ? { ...b, ...event } : b,
            ),
          },
        };
      }
      return {
        conversations: {
          ...s.conversations,
          [agentId]: [...conv, { kind: "authorization", id, at: Date.now(), ...event }],
        },
      };
    });
    get().persist();
  });

  /**
   * The other device's message landed, or its turn ended. Re-read the thread
   * from the agent — the one copy that cannot drift — and, at a boundary,
   * start a fresh watch so the next reply gets a bubble of its own.
   */
  window.studio.onOpenAgent(({ agentId }) => {
    if (get().agents.some((a) => a.id === agentId)) get().select(agentId);
  });

  window.studio.onLive(({ streamId, kind }) => {
    const agentId = streamOwners.get(streamId);
    console.log(`[live] ${kind} on ${streamId} → ${agentId ?? "NO OWNER"}`);
    if (!agentId) return;
    if (kind === "gone") {
      // Not a stream to reopen: the agent no longer has the conversation.
      set((s) => ({ activity: { ...s.activity, [agentId]: null } }));
      const sessionId = watchedSessions.get(streamId);
      if (sessionId) conversationGone(get, set, agentId, sessionId, "watch");
      else get().stopWatching();
      return;
    }
    if (kind === "stranded") {
      // The agent cannot follow it any more, but still has its history
      // (KYB-657). Not gone: it is read once more below, and not watched again.
      const sessionId = watchedSessions.get(streamId);
      if (sessionId) markStranded(agentId, sessionId);
    }
    if (kind === "boundary" || kind === "ended" || kind === "stranded") {
      set((s) => ({ activity: { ...s.activity, [agentId]: null } }));
      // A watched turn was started elsewhere; that device owns its notification.
      get().stopWatching();
    }
    if (!get().inflight[agentId]) {
      turnEndReads.set(agentId, (turnEndReads.get(agentId) ?? 0) + 1);
      void get()
        .hydrate(agentId, "merge")
        .then(() => get().watchActive())
        .finally(() => {
          const left = (turnEndReads.get(agentId) ?? 1) - 1;
          if (left > 0) turnEndReads.set(agentId, left);
          else turnEndReads.delete(agentId);
        });
    }
  });

  window.studio.onQuestion(({ streamId, request }) => {
    const agentId = streamOwners.get(streamId);
    if (!agentId) return;
    const id = `q${request.requestId}`;
    // Only for a turn this desktop started. A question in a turn the phone is
    // driving is the phone's to raise; notifications never cross devices.
    if (streamId.startsWith("s") && !(get().conversations[agentId] ?? []).some((b) => b.id === id)) {
      alertIfAway(get, agentId, `${get().agents.find((a) => a.id === agentId)?.name ?? "An agent"} needs you`, request.prompt);
    }
    set((s) => {
      const conv = s.conversations[agentId] ?? [];
      // A resumed turn can re-emit a request it already asked; keep one card.
      if (conv.some((b) => b.id === id)) return {};
      return {
        conversations: {
          ...s.conversations,
          [agentId]: [
            ...conv,
            {
              kind: "question",
              id,
              at: Date.now(),
              requestId: request.requestId,
              prompt: request.prompt,
              options: request.options,
              allowFreeform: request.allowFreeform,
              ...(request.approval ? { approval: request.approval } : {}),
            },
          ],
        },
      };
    });
    get().persist();
  });
}

/** Send the next message that was waiting on this member. */
function flushRoomQueue(
  get: () => State,
  set: (partial: Partial<State> | ((s: State) => Partial<State>)) => void,
  room: Room,
  member: Agent,
): void {
  const key = `${room.id}::${member.id}`;
  const pending = get().roomQueue[key];
  if (!pending?.length) return;
  const [next, ...rest] = pending;
  set((s) => ({ roomQueue: { ...s.roomQueue, [key]: rest } }));
  if (next) {
    setTimeout(() => void deliverToMember(get, set, room, member, next.text, next.from, next.relayDepth), 0);
  }
}

/**
 * One member's turn inside a room.
 *
 * Deliberately a thin wrapper over the same transport a one-to-one chat uses:
 * a room is a routing decision, not a second way of talking to an agent, and
 * anything special-cased here would drift from the path that gets exercised
 * every day.
 */
type Speaker = { id: string; name: string; accent: string };

/** A pair that addresses each other every turn has to stop somewhere. */
const MAX_RELAY_DEPTH = 3;

/**
 * What an agent is told about the room, once per turn.
 *
 * Sent as text rather than as structured context because it has to work with
 * ANY agent — one we wrote, one a customer wrote, one running a different
 * framework. An agent that has never heard of this app still reads a line at
 * the top of the message it was sent.
 *
 * It is short on purpose. This is prepended to every turn, so anything wordy
 * here is paid for on every message in every room forever.
 */
function roomPreamble(room: Room, members: Agent[], me: Agent, speaker?: string): string {
  const others = members.filter((m) => m.id !== me.id).map((m) => m.name);
  const who = others.length ? others.join(", ") : "no one else yet";
  return [
    `[Group chat. You are "${me.name}". Also here: ${who}.`,
    `Address someone by writing @TheirName — that is what delivers a message to them.`,
    `Only reply to what was sent to you; do not repeat another agent's answer back to the room.`,
    speaker ? `This message is from ${speaker}, not from the user.]` : `]`,
  ].join(" ");
}

/** How a conversation's steps read, in order: chip, line and status of each. */
function stepsKey(blocks: Block[]): string {
  return blocks
    .flatMap((b) => (b.kind === "work" ? b.steps.map((s) => `${s.callId}|${s.chip}|${s.label}|${s.status}`) : []))
    .join("\n");
}

/**
 * What was said in the room while this member was not being spoken to.
 *
 * Without it a hand-off is incoherent: the engineer is tagged with "can you
 * build this?" and has never seen what "this" is, so it asks the room for
 * context the room already has. With it, being brought into a conversation
 * works the way it does for a person who has been listening.
 *
 * Bounded on purpose. This is prepended to a turn, so an unbounded transcript
 * is an unbounded bill; the last dozen messages is what a person would skim.
 */
function catchUp(blocks: Block[] | undefined, since: number, upToId: string): string | null {
  const missed = (blocks ?? [])
    .filter((b) => b.kind === "text" && b.at > since && b.id !== upToId)
    .slice(-12)
    .map((b) => {
      if (b.kind !== "text") return "";
      const who = b.role === "user" ? "User" : (b.speaker?.name ?? "Agent");
      const text = b.text.length > 400 ? `${b.text.slice(0, 400)}…` : b.text;
      return `${who}: ${text}`;
    })
    .filter(Boolean);
  if (missed.length === 0) return null;
  return `[Since you last spoke:\n${missed.join("\n")}]`;
}

async function deliverToMember(
  get: () => State,
  set: (partial: Partial<State> | ((s: State) => Partial<State>)) => void,
  room: Room,
  member: Agent,
  text: string,
  from: { id: string; name: string; accent: string } | undefined,
  relayDepth: number,
): Promise<void> {
  if (!window.studio || !member.url) return;
  const key = `${room.id}::${member.id}`;

  // One turn at a time per member. A second message arriving mid-turn waits
  // rather than being posted into a session that has not parked.
  if (get().inflight[key]) {
    set((s) => ({
      roomQueue: {
        ...s.roomQueue,
        [key]: [...(s.roomQueue[key] ?? []), { text, from, relayDepth }],
      },
    }));
    return;
  }
  const at = Date.now();
  const streamId = `s${at}-${member.id}`;
  const bubbleId = `a${at}-${member.id}`;
  const speaker = { id: member.id, name: member.name, accent: member.accent };

  ensureListeners(get, set);
  streamOwners.set(streamId, room.id);
  streamSpeakers.set(streamId, speaker);
  armDeadMan(get, set, key, room.id, speaker);
  set((s) => ({
    inflight: { ...s.inflight, [key]: { streamId } },
    streaming: { ...s.streaming, [streamId]: "" },
  }));

  const write = (body: string): void => {
    upsertBlock(get, set, room.id, bubbleId, body, speaker);
    set((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === room.id ? { ...r, lastMessageAt: Date.now(), lastMessagePreview: body } : r,
      ),
    }));
  };

  try {
    const members = room.memberIds
      .map((id) => get().agents.find((a) => a.id === id))
      .filter((a): a is Agent => Boolean(a));
    const missed = catchUp(get().conversations[room.id], get().roomSeen[key] ?? 0, bubbleId);
    const body = [
      roomPreamble(room, members, member, from?.name),
      missed,
      from ? `${from.name}: ${text}` : text,
    ]
      .filter(Boolean)
      .join("\n\n");

    const res = await window.studio.send({
      url: member.url,
      text: body,
      sessionId: get().sessions[key],
      streamIndex: get().streamIndexes[key],
      streamId,
    });
    set((s) => ({
      sessions: { ...s.sessions, [key]: res.sessionId },
      streamIndexes: { ...s.streamIndexes, [key]: res.streamIndex },
    }));
    // Filed under the room, by the member's registered name: the phone reads
    // the room's transcript from each member's own session.
    void window.studio.recordSession({
      agent: member.registeredName ?? member.id,
      sessionId: res.sessionId ?? "",
      label: room.id,
      lastMessageAt: Date.now(),
      lastMessagePreview: (res.reply ?? "").slice(0, 200),
    });
    const reply = res.reply?.trim();
    if (reply) {
      write(reply);
      // Carry it to anyone this agent addressed by name — and only them.
      get().sendToRoom(room.id, reply, speaker, relayDepth + 1);
    }
  } catch (error) {
    write(`(${member.name} could not be reached: ${(error as Error).message})`);
  } finally {
    disarmDeadMan(key);
    set((s) => {
      const inflight = { ...s.inflight };
      delete inflight[key];
      const streaming = { ...s.streaming };
      delete streaming[streamId];
      return {
        inflight,
        streaming,
        // Everything up to now has been put in front of this member.
        roomSeen: { ...s.roomSeen, [key]: Date.now() },
        activity: { ...s.activity, [room.id]: null },
      };
    });
    streamOwners.delete(streamId);
    streamSpeakers.delete(streamId);
    get().persist();
    flushRoomQueue(get, set, room, member);
  }
}

/**
 * Tell the person, if they are not already looking.
 *
 * Looking means the window has focus AND this agent's thread is the one on
 * screen; anything else — another agent open, the window behind something,
 * the person on their phone — gets a notification. Off per agent from its
 * Settings; on by default, because the question an agent asks while nobody
 * is watching is the one that stalls it for an hour.
 */
/** Reports each agent's thread held when this device last read it, so only new ones notify. */
const seenReports = new Map<string, Set<string>>();

/**
 * Blocks the thread added (reports, a routine's questions, Start fresh lines)
 * are not the conversation's own history: a chat holding only those has not
 * been read from the agent yet.
 */
function fromThread(b: Block): boolean {
  return b.kind === "report" || b.kind === "divider" || (b.kind === "question" && Boolean(b.runSessionId));
}

function alertIfAway(get: () => State, agentId: string, title: string, body: string): void {
  const s = get();
  const agent = s.agents.find((a) => a.id === agentId);
  const looking = document.hasFocus() && s.activeAgentId === agentId;
  const why = !agent ? "unknown agent" : agent.notifications === false ? "off for this agent" : looking ? "looking" : null;
  console.log(`[notify] ${agent?.name ?? agentId}: ${why ?? "shown"}`);
  if (why) return;
  void window.studio?.notify({ title, body: body.replace(/\s+/g, " ").trim().slice(0, 160), agentId });
}

function upsertBlock(
  get: () => State,
  set: (partial: Partial<State> | ((s: State) => Partial<State>)) => void,
  agentId: string,
  id: string,
  body: string,
  speaker?: { id: string; name: string; accent: string },
): void {
  set((s) => {
    const conv = s.conversations[agentId] ?? [];
    const exists = conv.some((b) => b.id === id);
    return {
      conversations: {
        ...s.conversations,
        [agentId]: exists
          ? conv.map((b) => (b.id === id && b.kind === "text" ? { ...b, text: body } : b))
          : [
              ...conv,
              { kind: "text", id, role: "agent", at: Date.now(), text: body, ...(speaker ? { speaker } : {}) },
            ],
      },
      agents: s.agents.map((a) =>
        a.id === agentId ? { ...a, lastMessageAt: Date.now(), lastMessagePreview: body } : a,
      ),
    };
  });
}

/**
 * Retire questions the agent has moved past.
 *
 * A turn that ends with a real answer and no new question means anything still
 * unanswered above it is moot — the agent is not waiting on it. Leaving those
 * cards live invites the user to answer a question that will never be read.
 */
function retireStaleQuestions(
  get: () => State,
  set: (partial: Partial<State> | ((s: State) => Partial<State>)) => void,
  agentId: string,
): void {
  set((s) => ({
    conversations: {
      ...s.conversations,
      [agentId]: (s.conversations[agentId] ?? []).map((b) =>
        b.kind === "question" && !b.answered ? { ...b, answered: "— no longer needed" } : b,
      ),
    },
  }));
}

/**
 * A turn cannot hold the composer hostage, whatever the transport does.
 *
 * Every fix so far has been a timeout somewhere in the send path, and each one
 * only covered the failure that had already happened. This is the layer that
 * does not care WHERE it broke: the window arms its own timer when it marks an
 * agent busy, and if nothing has come back by the time it fires, the user gets
 * their input back. A client whose usability depends on the transport being
 * correct is a client that will wedge in front of someone who is paying for it.
 *
 * Generous on purpose — a long tool run is normal, and any real activity
 * (a delta, a tool call, a question) rearms it.
 */
const DEAD_MAN_MS = 240_000;
const deadMan = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * How many times each agent's conversation has been retired.
 *
 * @remarks
 * A send that is already in flight cannot be recalled: the request is with the
 * agent, and the answer — or the timeout — arrives whenever it arrives. When
 * someone resets a stuck conversation and carries on, the old request is still
 * out there, and up to 150 seconds later it fails and reports itself.
 *
 * That report is worse than useless. It describes a turn the person has already
 * abandoned, it arrives after a NEW message has been answered successfully, and
 * it reads as though the agent that just replied is broken. This counter is how
 * a late answer knows it belongs to a conversation nobody is having any more.
 */
const generation = new Map<string, number>();

function currentGeneration(agentId: string): number {
  return generation.get(agentId) ?? 0;
}

/** Retire everything in flight for this agent, so late results stay quiet. */
function retireGeneration(agentId: string): void {
  generation.set(agentId, currentGeneration(agentId) + 1);
}

/** A thread the agent reports as ended or failed: readable, not continuable. */
export function isRetired(thread: Pick<AgentSession, "status"> | undefined): boolean {
  return thread?.status === "ended" || thread?.status === "failed";
}

/**
 * Fold a listing into what is known about an agent's threads (KYB-649).
 *
 * Retirement is terminal — eve has no route that brings a session back — so a
 * thread known ended here stays ended even when a listing still calls it
 * alive. That listing is the one asked for straight after this client's own
 * End, and an agent that has not caught up yet would otherwise reopen the
 * composer on the thread just ended.
 */
function mergeThreadIndex(
  known: Record<string, AgentSession> | undefined,
  listed: AgentSession[],
): Record<string, AgentSession> {
  const next = { ...known };
  for (const x of listed) {
    const before = known?.[x.id];
    next[x.id] = isRetired(before) && !isRetired(x) ? { ...x, status: before!.status } : x;
  }
  return next;
}

/**
 * Ask the agent for its thread list again, if one is on screen for it.
 *
 * Both the overview's "Show conversations" row and the drawer load their list
 * once, when they mount; without this a list left open never changed — a new
 * thread did not appear and the count did not move (KYB-649, AC9). Gated on
 * the panel, so a hidden list costs nothing.
 */
function refreshListIfShown(get: () => State, agentId: string): void {
  const { panel, activeAgentId } = get();
  if (activeAgentId !== agentId) return;
  if (panel !== "conversations" && panel !== "overview") return;
  void get().loadSessions(agentId);
}

/**
 * Put the agent's chat on a new, empty conversation. LOCAL ONLY: nothing is
 * sent to the agent, and the thread being left is untouched there.
 *
 * Records a fresh-start choice (`sessionId: null`) so neither adoption path —
 * the directory sync nor `loadAgentInfo` — fills the new conversation with
 * another thread before the person has said anything (KYB-649).
 *
 * `ended` names the conversation the person has just ended. On an agent that
 * keeps one thread, ending the thread's own conversation is what the agent
 * ending it is (KYB-662, AC1): the thread carries on, its transcript stays,
 * and one line says the agent has started afresh. Since eve 0.80 the agent
 * deletes what it ended, so emptying the chat here would lose the only copy.
 */
function leaveForNewConversation(
  get: () => State,
  set: (partial: Partial<State> | ((s: State) => Partial<State>)) => void,
  agentId: string,
  ended?: string,
): void {
  const agentName = get().agents.find((a) => a.id === agentId)?.name ?? "The agent";
  retireGeneration(agentId);
  if (get().watching?.agentId === agentId) get().stopWatching();
  // A turn stopped in the thread being left can still stream and settle: eve
  // settles a cancelled turn as "waiting", which the bridge reports as a
  // normal end. Its events must reach no one, or they land in the new chat.
  for (const [streamId, owner] of streamOwners) if (owner === agentId) streamOwners.delete(streamId);
  set((st) => {
    const streamIndexes = { ...st.streamIndexes };
    // The cursor belongs to the thread being left.
    delete streamIndexes[agentId];
    const leaving = {
      sessions: { ...st.sessions, [agentId]: undefined },
      streamIndexes,
      activity: { ...st.activity, [agentId]: null },
    };
    // A transcript put aside means the chat is on a drawer pick of an agent
    // that keeps one thread: ending that pick (End in the drawer or in
    // Settings), or asking for a new conversation before the thread has been
    // read this launch, goes back to the thread. Its transcript comes back on
    // screen: once the thread's conversation has ended it is the only copy,
    // and dropping it here would lose it for good (KYB-662). `takeThreadCopy`
    // keeps the screen too, unless it is a recorded pick.
    if (st.threadCopy[agentId]) {
      const sessionChoice = { ...st.sessionChoice };
      delete sessionChoice[agentId];
      return { ...leaving, ...takeThreadCopy(st, agentId), sessionChoice };
    }
    if (ended && keepsOneThread(st, agentId) && !isDrawerPick(st, agentId, ended)) {
      const sessionChoice = { ...st.sessionChoice };
      delete sessionChoice[agentId];
      const conv = st.conversations[agentId] ?? [];
      const line = afreshLine(agentName, ended);
      return {
        ...leaving,
        sessionChoice,
        conversations: { ...st.conversations, [agentId]: conv.some((b) => b.id === line.id) ? conv : [...conv, line] },
      };
    }
    return {
      ...leaving,
      conversations: { ...st.conversations, [agentId]: [] },
      sessionChoice: { ...st.sessionChoice, [agentId]: { sessionId: null, at: Date.now() } },
    };
  });
  get().persist();
}

/** How many gone conversations are remembered per agent. Only the recent ones can come back. */
const GONE_KEPT = 20;

function isGone(get: () => State, agentId: string, sessionId: string | undefined): boolean {
  return Boolean(sessionId) && (get().goneSessions[agentId] ?? []).includes(sessionId as string);
}

/** The session each live watch follows, so a refusal can name the conversation it was about. */
const watchedSessions = new Map<string, string>();

/** The state files the renderer saves, each a part of the save-failure notice (KYB-638). */
export type SavedFile = "conversations.json" | "workspaces.json";

/**
 * Save one state file, and keep `saveFailures` true to how that file's saves
 * are going (KYB-638).
 *
 * Not awaited by anyone, as before: a save must never hold up or break what the
 * person is doing. So a rejected bridge call is caught here and counted as a
 * failure, never left as an unhandled rejection. The store only changes when
 * the file moves between failing and saving, or the reason changes, so a save
 * that fails on every keystroke does not re-render on every keystroke.
 */
function saveFile(
  get: () => State,
  set: (partial: Partial<State> | ((s: State) => Partial<State>)) => void,
  name: SavedFile,
  value: unknown,
): void {
  const bridge = window.studio;
  if (!bridge) return;
  const record = (error: string | undefined): void => {
    if (get().saveFailures[name] === error) return;
    set((s) => {
      const next = { ...s.saveFailures };
      if (error === undefined) delete next[name];
      else next[name] = error;
      return { saveFailures: next };
    });
  };
  // Called now, not a microtask later: `invoke` sends at once, so the save
  // still reaches main ahead of any bridge call made after it in the same
  // tick, a quit or a send among them. A bridge that throws synchronously is
  // caught here and counted like a rejection.
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(bridge.saveState({ name, value }));
  } catch (error) {
    pending = Promise.reject(error);
  }
  void pending.then(
    // Only an explicit failure counts: an older bridge, or a test's, resolves
    // with nothing for a good save.
    (result) =>
      record(
        result && typeof result === "object" && (result as { ok?: unknown }).ok === false
          ? (result as { error?: string }).error || "unknown error"
          : undefined,
      ),
    (error: unknown) => record(error instanceof Error ? error.message : String(error)),
  );
}

/**
 * The agent no longer has this conversation (KYB-657). One handler, whichever
 * read found out: the history replay, the live watch, a launch or a switch of
 * agent all end up here.
 *
 * It stops the watch and remembers the id, so nothing asks for it again. What
 * is on screen stays: it is this device's own copy, and the agent has nothing
 * to replace it with. Not while a turn of ours is running: the send owns the
 * session then, and starts a fresh one itself when the agent refuses it.
 *
 * What the chat does next depends on what the conversation was to it
 * (KYB-662):
 *
 * - A conversation opened from the drawer to READ, on an agent that keeps one
 *   thread. The chat stays on it, says why it is empty or why it stops, and
 *   it is read-only: the way on is back to the thread. Said again each time it
 *   is opened, since `hydrate` comes here for an id already known gone.
 * - The person's THREAD, on such an agent, including one known to be such
 *   only from what was saved, before `/thread` answers this launch (KYB-668).
 *   The thread carries on: the next message goes to the thread's address and
 *   the agent starts afresh there. The dead id is dropped, the transcript
 *   stays, and one line says so.
 * - Anything else (an agent with many conversations, or one not yet known to
 *   keep a thread). The chat lets go of it: the saved choice becomes a new
 *   conversation, so a relaunch starts clean, and the chat says what happened.
 *   If the agent turns out to keep a thread, `loadThread` turns the notice
 *   into the thread's line.
 */
function conversationGone(
  get: () => State,
  set: (partial: Partial<State> | ((s: State) => Partial<State>)) => void,
  agentId: string,
  sessionId: string,
  via: "read" | "watch",
): void {
  const known = get().goneSessions[agentId] ?? [];
  const first = !known.includes(sessionId);
  if (first) console.log(`[gone] ${agentId} ${sessionId.slice(0, 18)}: the agent no longer has it (found by ${via})`);
  const watching = get().watching;
  if (watching?.agentId === agentId && watching.sessionId === sessionId) get().stopWatching();
  const onScreen = get().sessions[agentId] === sessionId && !get().inflight[agentId];
  if (!first && !onScreen) return;
  // Known to keep one thread from what was saved, before `/thread` answers
  // this launch, as well as from the thread once read (KYB-668, AC3). Judged
  // as `send` judges it: once `/thread` has said the agent keeps none, it
  // does not, whatever was saved.
  const view = get().threads[agentId];
  const oneThread = Boolean(view) || (view === undefined && keepsOneThread(get(), agentId));
  const reading = isDrawerPick(get(), agentId, sessionId);
  const agentName = get().agents.find((a) => a.id === agentId)?.name ?? "The agent";
  set((st) => {
    const next: Partial<State> = {};
    if (first) next.goneSessions = { ...st.goneSessions, [agentId]: [...known, sessionId].slice(-GONE_KEPT) };
    if (onScreen) {
      const streamIndexes = { ...st.streamIndexes };
      delete streamIndexes[agentId];
      next.streamIndexes = streamIndexes;
      next.activity = { ...st.activity, [agentId]: null };
      const conv = st.conversations[agentId] ?? [];
      const add = (block: Block): Block[] => (conv.some((b) => b.id === block.id) ? conv : [...conv, block]);
      const notice: Block = { kind: "gone", id: `gone-${sessionId}`, at: Date.now(), sessionId };
      if (reading) {
        // Opened from the drawer: stay on it, so the chat is explained.
        next.conversations = { ...st.conversations, [agentId]: add(notice) };
      } else if (oneThread) {
        // The thread's own conversation: the thread carries on (AC1).
        const sessionChoice = { ...st.sessionChoice };
        delete sessionChoice[agentId];
        next.sessions = { ...st.sessions, [agentId]: undefined };
        next.sessionChoice = sessionChoice;
        next.conversations = { ...st.conversations, [agentId]: add(afreshLine(agentName, sessionId)) };
      } else {
        next.sessions = { ...st.sessions, [agentId]: undefined };
        next.sessionChoice = { ...st.sessionChoice, [agentId]: { sessionId: null, at: Date.now() } };
        next.conversations = { ...st.conversations, [agentId]: add(notice) };
      }
    }
    return next;
  });
  get().persist();
}

/** What the chat says when Start fresh did not happen (KYB-668, AC1). */
export const AFRESH_FAILED = "Starting afresh didn't work, so nothing has changed. Try again in a moment.";
/** The same, when the reason is a sign-in that expired and could not be renewed. */
export const AFRESH_FAILED_SIGN_IN = "Starting afresh didn't work, so nothing has changed: your sign-in expired. Sign out and back in, then try again.";

/**
 * The line a thread gets when its conversation ends on the agent (KYB-662,
 * AC1). It claims nothing about what is above it, which on a fresh device can
 * be nothing at all.
 */
export function afreshLine(agentName: string, sessionId: string, at = Date.now()): Block {
  return {
    kind: "divider",
    id: `afresh-${sessionId}`,
    at,
    label: `${agentName} has started afresh in your thread, and no longer has the conversation that came before`,
  };
}

/**
 * The agent keeps one thread per person, as far as this device can tell yet.
 * Read from the thread view once it has been read this launch. Before that,
 * from what was saved: that `/thread` answered with a view on an earlier
 * launch, or a transcript put aside for a drawer pick, which only such agents
 * have (KYB-662). Without this, a launch that adopts or opens a conversation
 * before `/thread` answers treats the agent as one with many: the thread's
 * transcript is wiped, though once its conversation has ended it is the only
 * copy, or a put-aside copy is stranded, overwritten or mixed with another.
 */
export function keepsOneThread(s: Pick<State, "threads" | "threadCopy" | "keepsThread">, agentId: string): boolean {
  return Boolean(s.threads[agentId]) || Boolean(s.threadCopy[agentId]) || (s.threads[agentId] === undefined && s.keepsThread[agentId] === true);
}

/**
 * The chat shows a conversation the person opened from the drawer to read,
 * on an agent that keeps one thread, rather than the thread itself.
 *
 * Recorded when it was opened (`fromDrawer`), not inferred from the thread
 * view now: once the thread's conversation has ended the thread names
 * nothing, and its own conversation would then look like any other.
 * `openSession` records it only on an agent whose thread is known, and not for
 * the conversation the thread names at that moment, so a drawer pick is never
 * the thread's own.
 */
export function isDrawerPick(
  s: Pick<State, "sessionChoice" | "threads">,
  agentId: string,
  sessionId: string | undefined,
): boolean {
  const choice = s.sessionChoice[agentId];
  return Boolean(sessionId) && choice?.sessionId === sessionId && choice?.fromDrawer === true && sessionId !== s.threads[agentId]?.current;
}

/**
 * Why the conversation on screen can only be read, or null when it can be
 * continued. One rule for the composer and for `send`, so they cannot drift.
 *
 * - "gone": a drawer pick the agent no longer has (KYB-657, KYB-662). Only a
 *   drawer pick is held once gone; anything else is let go of, or is mid-turn
 *   and left to the send.
 * - "ended": the agent's list reports it ended or failed (KYB-649). On an agent
 *   that keeps one thread this applies to drawer picks only: the thread's own
 *   conversation ending does not end the thread, whose next message goes to
 *   the thread's address.
 *
 * A drawer pick implies an agent that keeps one thread, even before the
 * thread has been read this launch: only those agents record one.
 */
export function readOnlyReason(
  s: Pick<State, "sessions" | "sessionChoice" | "threads" | "threadIndex" | "goneSessions" | "threadCopy" | "keepsThread">,
  agentId: string,
): "gone" | "ended" | null {
  const held = s.sessions[agentId];
  if (!held) return null;
  const pick = isDrawerPick(s, agentId, held);
  if (pick && (s.goneSessions[agentId] ?? []).includes(held)) return "gone";
  // Known before the thread is read this launch from what was saved, so the
  // thread's own conversation is not closed off then either (KYB-662).
  const oneThread = keepsOneThread(s, agentId) || pick;
  if (isRetired(s.threadIndex[agentId]?.[held]) && (!oneThread || pick)) return "ended";
  return null;
}

/**
 * The thread's put-aside transcript with `screen` added under it: every block
 * of the copy, then whatever of the screen the copy does not already hold.
 * Nothing either side had is dropped.
 */
function withScreen(copy: Block[], screen: Block[]): Block[] {
  const held = new Set(copy.map((b) => b.id));
  return [...copy, ...screen.filter((b) => !held.has(b.id))];
}

/**
 * Whether the screen is a drawer pick, judged one way both for what the
 * thread's view puts aside (`loadThread`, KYB-665) and for what Back puts
 * back (`takeThreadCopy`). With no session held (signed out, say) the saved
 * choice says what the screen is: one recorded from the drawer is a pick.
 */
function screenIsPick(st: Pick<State, "sessions" | "sessionChoice" | "threads">, agentId: string): boolean {
  const held = st.sessions[agentId];
  return held ? isDrawerPick(st, agentId, held) : st.sessionChoice[agentId]?.fromDrawer === true;
}

/**
 * The thread's transcript goes back on screen, and the copy is used once.
 *
 * Over a recorded drawer pick it REPLACES the screen: a pick is opened onto an
 * empty chat, so all it shows is what the agent sent back for it, or its gone
 * notice, and none of that belongs in the thread. Over anything else it is
 * MERGED with the screen, because then the screen is the thread's too: its
 * new conversation, reached before `/thread` answered, which may be the only
 * copy of that conversation once it ends (KYB-662). Merging when unsure can
 * only show too much; replacing when unsure can lose a transcript for good.
 *
 * Read from `st` as it is before the chat moves, so `st.sessions` is still the
 * screen being left.
 */
function takeThreadCopy(st: State, agentId: string): Pick<State, "conversations" | "threadCopy"> {
  const copy = st.threadCopy[agentId] ?? [];
  const screen = st.conversations[agentId] ?? [];
  const pick = screenIsPick(st, agentId);
  return {
    conversations: { ...st.conversations, [agentId]: pick ? copy : withScreen(copy, screen) },
    threadCopy: { ...st.threadCopy, [agentId]: undefined },
  };
}

/**
 * Conversations the agent refused to follow because they are stranded (409
 * `session_stranded`, KYB-657), per agent, for this launch. Their history
 * can still be read, so they are not gone: they are only not watched again.
 * Kept in memory: after a relaunch one watch is refused again and lands here.
 */
const strandedSessions = new Map<string, Set<string>>();

function markStranded(agentId: string, sessionId: string): void {
  const ids = strandedSessions.get(agentId) ?? new Set<string>();
  if (!ids.has(sessionId)) console.log(`[live] ${agentId} ${sessionId.slice(0, 18)}: stranded; reading its history, not watching it again`);
  ids.add(sessionId);
  strandedSessions.set(agentId, ids);
}

function isStranded(agentId: string, sessionId: string | undefined): boolean {
  return Boolean(sessionId) && Boolean(strandedSessions.get(agentId)?.has(sessionId as string));
}

function armDeadMan(
  get: () => State,
  set: (partial: Partial<State> | ((s: State) => Partial<State>)) => void,
  flightKey: string,
  // Where to write the notice, when that is not the same as the flight key: a
  // room's flight keys are per MEMBER, and the message belongs in the room.
  chatId: string = flightKey,
  speaker?: Speaker,
): void {
  clearTimeout(deadMan.get(flightKey));
  deadMan.set(
    flightKey,
    setTimeout(() => {
      if (!get().inflight[flightKey]) return;
      set((s) => {
        const flight = { ...s.inflight };
        delete flight[flightKey];
        return { inflight: flight, activity: { ...s.activity, [chatId]: null } };
      });
      upsertBlock(
        get,
        set,
        chatId,
        `a${Date.now()}`,
        speaker
          ? `${speaker.name} stopped responding, so I let that turn go. Nothing was lost — send it again.`
          : "That turn stopped responding, so I let it go. Nothing was lost — send it again.",
        speaker,
      );
      if (chatId === flightKey) flushQueue(get, flightKey);
    }, DEAD_MAN_MS),
  );
}

function disarmDeadMan(agentId: string): void {
  clearTimeout(deadMan.get(agentId));
  deadMan.delete(agentId);
}

/**
 * Send the next message that was typed while the agent was busy.
 *
 * One at a time, and only once the previous turn has actually settled — the
 * queue exists precisely because posting them together is what breaks ordering.
 */
function flushQueue(get: () => State, agentId: string): void {
  const pending = get().queued[agentId];
  if (!pending?.length) return;
  const [next, ...rest] = pending;
  useStore.setState((s) => ({ queued: { ...s.queued, [agentId]: rest } }));
  setTimeout(() => get().send(agentId, next, true), 0);
}

export type PanelView = "none" | "overview" | "routine" | "settings" | "vault" | "conversations" | "artifacts";

/**
 * Which of an agent's conversations the Conversations drawer asks for (KYB-646).
 *
 * "active" sends `?alive=1`, so the agent drops runs that have completed,
 * failed or been cancelled. "all" omits it. The agent sorts and truncates
 * server-side, so switching asks again rather than filtering what is held:
 * filtering the 60 newest of everything would hide live threads that fell
 * outside them.
 */
export type ThreadFilter = "active" | "all";

/** A person who has never chosen sees only the conversations still running. */
export const DEFAULT_THREAD_FILTER: ThreadFilter = "active";

/** The agent's choice of filter, or the default. */
export function threadFilterFor(prefs: Record<string, { threadFilter?: ThreadFilter } | undefined>, agentId: string): ThreadFilter {
  return prefs[agentId]?.threadFilter ?? DEFAULT_THREAD_FILTER;
}

/** The `/sessions` request for a filter. Exported so tests name the request rather than retype it. */
export function sessionsPath(filter: ThreadFilter): string {
  return filter === "active" ? "/sessions?limit=60&alive=1" : "/sessions?limit=60";
}

/**
 * How long a `/sessions` read may take before it counts as failed (KYB-647).
 * Every management call otherwise inherits the 420 s bound sized for installs,
 * which left the drawer on "Loading…" for seven minutes against an agent that
 * accepted the connection and never answered.
 */
export const SESSIONS_READ_TIMEOUT_MS = 15_000;

/**
 * Answers to `/sessions` are applied in the order their requests were SENT,
 * not the order they arrive (KYB-647). The list is asked for from the drawer's
 * mount, the Active / All switch, `loadAgentInfo`, and every refresh trigger,
 * and nothing orders the answers; without this an old answer that arrives last
 * replaces a newer list, and a slow old failure replaces a good list with
 * "couldn't be reached".
 *
 * One counter per agent numbers every request. Two watermarks record the
 * newest request whose answer has been applied:
 *
 * - per agent and FILTER, for the held list and the failed state, which are
 *   both tagged with a filter.
 * - per agent, for `threadIndex` and `routinesSessions`, which describe the
 *   agent whatever the filter.
 *
 * An answer only claims the list watermark while its filter is the drawer's
 * current one, so an answer under another filter (`loadAgentInfo`'s All under
 * an Active drawer) never claims it at all. That check, not the per-filter
 * key, is what keeps such an answer from making a pending Active answer stale.
 * The per-filter key matters in one sequence: an Active request in flight,
 * a switch to All whose answer lands, and a switch back to Active before the
 * first Active answer lands. Keyed per filter, that answer is stored (a newer
 * Active answer can still replace it); keyed per agent, the All answer's
 * claim would drop it and the drawer would wait on the next request.
 *
 * The counter never resets, so a watermark left from an earlier request can
 * only ever be lower than a later request's number.
 */
const sessionsSent = new Map<string, number>();
const sessionsListApplied = new Map<string, number>();
const sessionsIndexApplied = new Map<string, number>();
const listKey = (agentId: string, filter: ThreadFilter): string => `${agentId}\u0000${filter}`;

/** One conversation as the agent's management routes describe it (see @kybernesis/manage's /sessions). */
export interface AgentSession {
  id: string;
  title: string;
  surface: "chat" | "routines" | "imessage" | "buzz" | "api";
  trigger: string;
  routine?: string;
  channel?: string;
  status: "alive" | "ended" | "failed";
  createdAt: string;
  updatedAt: string;
}

/** What an agent reports about its own computer (see @kybernesis/manage's /computer route). */
export interface ComputerInfo {
  name: string;
  screen: { width: number; height: number };
}

interface State {
  agents: Agent[];
  conversations: Record<string, Block[]>;

  activeAgentId: string;
  panel: PanelView;
  activeRoutineId: string | null;
  pluginsOpen: boolean;
  paletteOpen: boolean;
  /** The agent's own computer, per agent: what its management routes report. undefined = not asked, null = none. */
  computers: Record<string, ComputerInfo | null | undefined>;
  /** The full-screen view of the active agent's computer. */
  computerOpen: boolean;

  authState: "loading" | "signed-in" | "signed-out";
  authError: string | null;
  issuer: string;
  account: { email?: string; orgName?: string } | null;
  /**
   * What the user decided about each agent, as opposed to what the control
   * plane says about it.
   *
   * The agent LIST belongs to the control plane — a revoked grant has to remove
   * an agent from the sidebar. But renaming one, pinning it, or hiding it are
   * decisions about this person's own workspace, and rebuilding the list on
   * every launch was quietly discarding all three. Kept apart so the two
   * cannot overwrite each other: the server owns the set, the user owns the
   * presentation.
   */
  prefs: Record<
    string,
    {
      name?: string;
      pinned?: boolean;
      hidden?: boolean;
      notifications?: boolean;
      accent?: string;
      /** The picture chosen for this agent, as a data URL. */
      avatar?: string;
      /** Spoken voice for this agent's voice orb. Account-wide, like the picture. */
      voice?: string;
      /**
       * Active or all conversations in the drawer. This machine's, not the
       * account's: `patchAgent` does not carry it and the profile has no field
       * for it.
       */
      threadFilter?: ThreadFilter;
      /**
       * Threads this person archived here (KYB-649). This machine's only, like
       * `threadFilter`: never sent to the agent or the account directory. The
       * directory has its own archive flag, but every write that omits it
       * clears it, and Studio's three write sites all omit it.
       */
      archived?: string[];
    }
  >;
  /**
   * Conversations with more than one agent in them.
   *
   * A room lives entirely in this app. Each member keeps its OWN session with
   * its own deployment — they are separate services and sharing a session
   * between them would mean one agent's context leaking into another's — and
   * this app is what puts a message in front of all of them.
   */
  rooms: Room[];
  /**
   * Deliveries waiting on a member that is mid-turn.
   *
   * Keyed by `<roomId>::<agentId>` like everything else per-member. A room
   * without this drops messages on the floor: a hand-off arriving while that
   * agent is still answering someone else simply never happens, and nothing
   * anywhere says so.
   */
  roomQueue: Record<string, { text: string; from?: Speaker; relayDepth: number }[]>;
  /** The last moment each member was shown the room, so catch-up has a floor. */
  roomSeen: Record<string, number>;
  /** Cancel every member still working in this room. */
  stopRoom: (roomId: string) => void;
  setRoomPolicy: (roomId: string, policy: "all" | "lead" | "silent") => void;
  /** The user's decisions about a room — pinned, renamed, read. */
  patchRoom: (roomId: string, patch: Partial<Room>) => void;
  sendToRoom: (
    roomId: string,
    text: string,
    from?: { id: string; name: string; accent: string },
    relayDepth?: number,
  ) => void;
  createRoom: (memberIds: string[]) => string;
  setRoomMembers: (roomId: string, memberIds: string[]) => void;
  deleteRoom: (roomId: string) => void;
  /**
   * The agent-to-agent exchange being read, if any.
   *
   * Its own view rather than an accordion in the transcript: the exchange is a
   * conversation between two agents, and inlining it makes the user's own
   * thread the container for someone else's. Opened from the summary line,
   * closed back to where you were.
   */
  exchange: { agentId: string; blockId: string } | null;
  openExchange: (agentId: string, blockId: string) => void;
  closeExchange: () => void;
  /**
   * The artifact being read, opened from its card. Over the conversation like
   * an exchange, and closed back to it.
   */
  artifact: { agentId: string; artifactId: string; title?: string; version?: number } | null;
  openArtifact: (agentId: string, artifactId: string, title?: string, version?: number) => void;
  closeArtifact: () => void;
  /** Per-agent eve session id, so a conversation keeps its thread across turns. */
  sessions: Record<string, string | undefined>;
  /**
   * Every conversation the agent itself knows about, from its management
   * routes — Studio's, the phone's, iMessage threads, Buzz rooms, the routines
   * feed. undefined = not asked yet.
   *
   * Tagged with the filter it was fetched under, so a list fetched as "all"
   * is never shown as "active", or the other way round.
   */
  agentSessions: Record<string, { filter: ThreadFilter; sessions: AgentSession[] } | undefined>;
  /**
   * The last `/sessions` request for this agent failed, under this filter
   * (KYB-647). Absent once a request under the held filter succeeds. Without
   * it a failure left nothing behind, and "no list held" read as "Loading…"
   * for as long as the agent stayed unreachable.
   */
  sessionsFailed: Record<string, { filter: ThreadFilter; at: number } | undefined>;
  /**
   * Every thread the agent has described in ANY answer, whatever the filter,
   * by id (KYB-649). What the chat knows about the thread it shows (is it
   * still alive?) and what the archived list names, neither of which may
   * depend on which filter the drawer last asked under.
   */
  threadIndex: Record<string, Record<string, AgentSession> | undefined>;
  /** The agent's routines conversation, when it has one. Shown as a feed, never adopted as the chat. */
  routinesSessions: Record<string, string | null | undefined>;
  /**
   * The person's thread on each agent (@kybernesis/manage 0.30+): one
   * conversation the desktop and the phone share, with what routines reported
   * in it. Null for an agent without threads; undefined before it was asked.
   */
  threads: Record<string, ThreadView | null | undefined>;
  /** Read the person's thread: follow its live session, and place its reports. */
  loadThread(agentId: string): Promise<void>;
  /**
   * A conversation the person picked on purpose, and when. Cross-device sync
   * may only replace it with a thread that moved AFTER the pick; otherwise
   * opening an older conversation flipped back within thirty seconds.
   *
   * `sessionId: null` is a NEW conversation the person asked for (KYB-649).
   * Nothing adopts a thread over it, however new: the directory stores no
   * surface, so its newest row can be a Buzz thread some Studio client
   * republished, and yielding would put the person's next message into it.
   * It stands until they send, pick a thread, or end the conversation.
   *
   * `fromDrawer`: the person opened it from the drawer to read, rather than
   * going to their thread, on an agent that keeps one (KYB-662).
   */
  sessionChoice: Record<string, { sessionId: string | null; at: number; fromDrawer?: true } | undefined>;
  /**
   * The thread's own transcript, put aside while a conversation opened from the
   * drawer is on screen, on an agent that keeps one thread (KYB-662). Once the
   * thread's conversation has ended on the agent this is the only copy there
   * is, so it is saved, and the way back to the thread puts it on screen again.
   */
  threadCopy: Record<string, Block[] | undefined>;
  /**
   * Agents whose `/thread` has answered with a view, saved so that the next
   * launch knows the agent keeps one thread before `/thread` answers again
   * (KYB-662). Cleared when it answers that the agent has none.
   */
  keepsThread: Record<string, true | undefined>;
  /**
   * Conversations each agent no longer has (KYB-657), newest last. Since eve
   * 0.80 a private conversation's history is deleted when its run ends, and
   * every read of it after that is refused. None of these is read, watched or
   * adopted again, and they are saved so that a relaunch does not ask either.
   */
  goneSessions: Record<string, string[] | undefined>;
  streamIndexes: Record<string, number | undefined>;
  /** Per-agent "what it is doing right now", or null when idle. */
  activity: Record<string, string | null>;
  /**
   * The turn each agent is running right now, if any.
   *
   * eve accepts one turn at a time per session and parks between them. A client
   * that posts a second message before the first has settled is racing the
   * runtime: the message is held, arrives out of order, or lands on a session
   * that is not waiting yet. So a turn in flight is state the UI has to know
   * about, not something to discover by failing.
   */
  inflight: Record<string, { streamId: string; sessionId?: string; turnId?: string } | undefined>;
  /** Messages typed while a turn was running, sent in order once it settles. */
  queued: Record<string, string[] | undefined>;
  /** Per-agent model id, read from the agent's own /eve/v1/info. */
  models: Record<string, string | undefined>;
  /**
   * What each agent reports about itself. Undefined means "not fetched yet";
   * a present-but-empty section means the agent genuinely has none. The panels
   * must not conflate those.
   */
  details: Record<string, AgentSummary | undefined>;
  /** The agent's install catalog: what can be added, and what already is. */
  catalog: Record<
    string,
    | {
        items: { name: string; title?: string; description?: string; dependencies?: string[] }[];
        installed: string[];
        writable: boolean;
        reason: string | null;
      }
    | undefined
  >;
  /** Item name currently installing, so the UI can show which row is working. */
  installing: string | null;
  manageError: string | null;
  /** Per-agent project folder on this machine, sent as context each turn. */
  workspaces: Record<string, string | undefined>;
  /**
   * Why each state file's saves are failing, while they are; absent once one
   * succeeds. What the sidebar's save-failure row shows (KYB-638).
   */
  saveFailures: Partial<Record<SavedFile, string>>;
  streaming: Record<string, string>;

  select(id: string): void;
  /**
   * Read a thread from the agent that holds it.
   *
   * "fill" builds a conversation this device has never seen; "merge" adds only
   * the turns that happened somewhere else.
   */
  hydrate(agentId: string, mode?: "fill" | "merge"): Promise<void>;
  /** Learn which threads this account has, from the control-plane directory. */
  syncSessions(): Promise<void>;
  /**
   * True from sign-in until the account's thread directory has been read
   * against a loaded agent list (KYB-643). While it is, a chat with no thread
   * may be about to receive one, so it shows "Loading messages…".
   */
  directoryLoading: boolean;
  /**
   * The conversation each agent's chat is reading for the first time, if any,
   * so an empty chat says it is loading rather than that it has no messages.
   */
  historyReading: Record<string, string | undefined>;
  /**
   * Ask the agent for its conversations, under the drawer's current filter
   * unless `filter` names one. A list fetched under any other filter than the
   * drawer's is returned but not stored, and so is an answer that arrives
   * after a newer request's. A failure is recorded in `sessionsFailed` and
   * returns the held list only if it was fetched under the same filter.
   */
  loadSessions(agentId: string, filter?: ThreadFilter): Promise<AgentSession[]>;
  /** Choose active or all conversations for one agent, remember it here, and ask again. */
  setThreadFilter(agentId: string, filter: ThreadFilter): void;
  /**
   * Switch the chat to one of the agent's conversations and read it.
   * `opts.thread`: going to the person's thread, not opening another
   * conversation from the drawer.
   */
  openSession(agentId: string, sessionId: string, opts?: { thread?: boolean }): Promise<void>;
  /** Back to the person's one thread, from a past conversation opened to read. */
  openThread(agentId: string): Promise<void>;
  /**
   * Run a routine now, in the background, as its schedule would. Its answer
   * arrives in the thread as a report. An agent without the route gets `say`
   * as a message instead, as before.
   */
  runRoutine(agentId: string, routine: string, say?: string): void;
  /**
   * Leave the current thread and start fresh, with an empty transcript.
   *
   * Local only: the thread being left is NOT retired and stays in the drawer.
   * This used to reset the selected session, which ended a live Buzz
   * conversation mid-turn (KYB-649).
   */
  startConversation(agentId: string): void;
  /** Pick up turns that happened on another device. Cheap; safe to call often. */
  refreshFromOthers(): Promise<void>;
  /** Rooms from the account: adopt what other devices made, publish what this one has. */
  refreshRooms(): Promise<void>;
  /** The thread being followed live, if this device is not the one talking in it. */
  watching: { agentId: string; sessionId: string; streamId: string } | null;
  /** Follow the active agent's thread while nothing of ours is in flight there; stop any other. */
  watchActive(): void;
  stopWatching(): void;
  setPanel(v: PanelView): void;
  openRoutine(id: string): void;
  setPluginsOpen(open: boolean): void;
  setPaletteOpen(open: boolean): void;
  setComputerOpen(open: boolean): void;
  /** Ask the agent whether it has a computer. Cheap; the panel asks on every open. */
  loadComputer(agentId: string): Promise<void>;

  send(agentId: string, text: string, fromQueue?: boolean, attachments?: PendingAttachment[]): void;
  /** Ask the agent to stop the turn it is running. */
  stopTurn(agentId: string): void;
  /**
   * Terminally retire ONE named session on the agent, after the person has
   * confirmed it.
   *
   * The target is passed in — the id the confirmation showed when it opened —
   * and never read from `sessions[agentId]` here: adoption can change the
   * selected thread while a confirmation is open, and the session ended must
   * be the one the person was shown (KYB-649). If it is still the selected
   * thread, the chat then starts fresh exactly as "New conversation" does.
   *
   * Also the escape hatch for a conversation that cannot move: a turn
   * interrupted by an agent restart never settles, so the session never parks
   * and every later message queues behind it forever.
   */
  endConversation(agentId: string, sessionId: string): void;
  /** Hide a thread from the drawer on this machine. Never calls the agent (KYB-649). */
  archiveThread(agentId: string, sessionId: string): void;
  /** Bring an archived thread back into the drawer. */
  unarchiveThread(agentId: string, sessionId: string): void;
  answerQuestion(agentId: string, blockId: string, answer: { optionId?: string; text?: string; label?: string }): void;
  patchAgent(id: string, patch: Partial<Agent>): void;

  bootstrap(): Promise<void>;
  restore(): Promise<void>;
  persist(): void;
  refreshAgents(): Promise<void>;
  /** Ask each agent whether it answers, and record it as their status. */
  refreshLiveness(): Promise<void>;
  loadAgentInfo(agentId: string): Promise<void>;
  loadCatalog(agentId: string): Promise<void>;
  install(agentId: string, item: string): Promise<void>;
  createSchedule(agentId: string, input: { name: string; cron: string; instruction: string }): Promise<boolean>;
  deleteSchedule(agentId: string, name: string): Promise<boolean>;
  setWorkspace(agentId: string, path: string | null): void;
  chooseWorkspace(agentId: string): Promise<void>;
  signIn(onCode: (code: string, verificationUri?: string) => void): Promise<boolean>;
  /** Abandon a sign-in that is still waiting, so a new code can be requested. */
  cancelSignIn(): Promise<void>;
  signOut(): Promise<void>;
}

/**
 * Re-read what an agent says about itself, shortly after a turn.
 *
 * An agent can change ITSELF during a conversation — "make me a routine that
 * does X" writes the routine and @kybernesis/manage restarts the agent about
 * twenty seconds later. The new routine only reaches /eve/v1/info once that
 * rebuild lands, so a single refresh when the turn ends always reads the old
 * manifest and the sidebar stays stale until the person switches agent, signs
 * out, or restarts the app. That is the bug this exists to end.
 *
 * So: look now, then a few times across the restart window, and stop the moment
 * anything actually changed. Bounded and cheap — at most four small GETs, and
 * usually one, because most turns change nothing.
 */
const infoWatches = new Map<string, ReturnType<typeof setTimeout>[]>();

function fingerprint(info: AgentSummary | undefined): string {
  if (!info) return "";
  return JSON.stringify([
    info.schedules?.map((x) => x.name).sort(),
    info.channels?.map((x) => x.name).sort(),
    info.skills?.map((x) => x.name).sort(),
    info.connections?.map((x) => x.name).sort(),
    info.tools?.length,
  ]);
}

function refreshAgentInfoAcrossRestart(get: () => State, agentId: string): void {
  for (const t of infoWatches.get(agentId) ?? []) clearTimeout(t);
  const before = fingerprint(get().details[agentId]);
  const timers: ReturnType<typeof setTimeout>[] = [];
  const look = async (): Promise<void> => {
    await get().loadAgentInfo(agentId);
    if (fingerprint(get().details[agentId]) !== before) {
      for (const t of infoWatches.get(agentId) ?? []) clearTimeout(t);
      infoWatches.delete(agentId);
    }
  };
  void look();
  // Across the restart @kybernesis/manage performs ~20s after a change.
  for (const delay of [10_000, 25_000, 45_000]) timers.push(setTimeout(() => void look(), delay));
  infoWatches.set(agentId, timers);
}

export const useStore = create<State>((set, get) => ({
  agents: [],
  directoryLoading: false,
  historyReading: {},
  conversations: {},

  activeAgentId: "",
  panel: "none",
  activeRoutineId: null,
  pluginsOpen: false,
  computers: {},
  computerOpen: false,
  paletteOpen: false,

  authState: "loading",
  authError: null,
  issuer: "agent.kybernesis.ai",
  account: null,
  sessions: {},
  agentSessions: {},
  sessionsFailed: {},
  threadIndex: {},
  routinesSessions: {},
  threads: {},
  sessionChoice: {},
  goneSessions: {},
  threadCopy: {},
  keepsThread: {},
  streamIndexes: {},
  rooms: [],
  roomQueue: {},
  roomSeen: {},
  exchange: null,
  artifact: null,
  prefs: {},
  activity: {},
  inflight: {},
  queued: {},
  models: {},
  details: {},
  catalog: {},
  installing: null,
  manageError: null,
  workspaces: {},
  saveFailures: {},
  streaming: {},

  select: (id) => {
    set((s) => ({
      activeAgentId: id,
      agents: s.agents.map((a) => (a.id === id ? { ...a, unread: false } : a)),
    }));
    // Opening is when a conversation is worth fetching, not launch: a person
    // with thirty agents would otherwise pay for thirty replays to read one.
    if (isClaude(get, id)) {
      watchClaude(get, set, id);
      return;
    }
    void get().hydrate(id);
    if (!isRoomId(id)) void get().loadThread(id);
  },
  /**
   * Learn which conversations this account has, wherever they were started.
   *
   * Only fills in what this device is missing. A local transcript is the richer
   * copy — it holds the cards, the questions, the local-execution blocks that
   * the agent's own stream does not describe — so the directory is treated as
   * news about threads this machine has never met, never as a correction of
   * one it has.
   */
  syncSessions: async () => {
    if (!window.studio) return;
    // KYB-643: a row resolved against an agent list that has not loaded, for
    // THIS sign-in, matches nothing and is skipped. That is not an answer, so it
    // is not treated as one: no rows are judged, and the directory is not
    // marked as read. The list being non-empty is not enough, because sign-out
    // leaves the previous account's agents in place.
    if (agentsGeneration !== signInGeneration) {
      console.log("[index] sync skipped — agents not loaded yet");
      return;
    }
    const generation = signInGeneration;
    // Loaded, and empty: there is no agent a thread could be adopted for, so
    // the directory has nothing to say and the gate opens without a read.
    if (get().agents.length === 0) {
      console.log("[index] sync skipped — no agents granted to this account");
      settleDirectory();
      return;
    }
    try {
      const indexed = await window.studio.listSessions();
      // Signed out (or in again) while the directory was read: these rows are
      // the previous sign-in's, and acting on them would adopt threads into an
      // account they may not belong to.
      if (generation !== signInGeneration) {
        console.log("[index] sync dropped — the sign-in changed while it read");
        return;
      }
      /** One summary line per pass; counts only, never message text (KYB-637). */
      const count = { room: 0, noAgent: 0, resolved: 0, same: 0, chosen: 0, fresh: 0, published: 0, adopted: 0, gone: 0 };

      // Directory rows name the agent by its registered name; older rows from
      // this app carry its id. Resolve either to the local agent, and skip what
      // is not one of ours (a room, an agent no longer granted).
      // An agent on Claude Code keeps one conversation of its own and is read from it,
      // so directory rows (an eve agent it replaced may have left some) never apply.
      const resolve = (name: string): Agent | undefined =>
        get().agents.find((a) => (a.registeredName === name || a.id === name || a.name === name) && a.kind !== "claude");
      const localLastAt = (agentId: string): number => {
        const local = get().conversations[agentId] ?? [];
        return local.length ? Math.max(...local.map((b) => b.at)) : 0;
      };

      // Only the NEWEST row per agent is a candidate. The directory keeps every
      // thread a person has had with an agent; walking all of them adopted one,
      // then the next, on every tick — a conversation that emptied and refilled
      // itself every thirty seconds.
      /**
       * A member's session in a room is filed under the room id as its label.
       * It is adopted only where this machine has none — a room's transcript is
       * assembled here from what each member said, so replacing a member's
       * session would orphan the part of the transcript that came from it.
       */
      for (const entry of indexed) {
        if (!entry.label || !isRoomId(entry.label)) continue;
        count.room += 1;
        const roomHere = get().rooms.find((r) => r.id === entry.label);
        const agent = resolve(entry.agent);
        if (!roomHere || !agent) continue;
        const key = `${roomHere.id}::${agent.id}`;
        if (!get().sessions[key]) set((s) => ({ sessions: { ...s.sessions, [key]: entry.sessionId } }));
      }

      const newest = new Map<string, (typeof indexed)[number]>();
      for (const entry of indexed) {
        if (entry.label && isRoomId(entry.label)) continue;
        const agent = resolve(entry.agent);
        if (!agent) {
          count.noAgent += 1;
          continue;
        }
        count.resolved += 1;
        const at = entry.lastMessageAt ? Date.parse(entry.lastMessageAt) : 0;
        const held = newest.get(agent.id);
        const heldAt = held?.lastMessageAt ? Date.parse(held.lastMessageAt) : 0;
        if (!held || at > heldAt) newest.set(agent.id, entry);
      }

      const seen = new Set<string>();
      for (const entry of newest.values()) {
        const agent = resolve(entry.agent);
        if (!agent) continue;
        seen.add(agent.id);
        // The agent keeps this person's thread itself; there is nothing to pick.
        // Known before `/thread` is read when a transcript is put aside
        // (KYB-662).
        if (keepsOneThread(get(), agent.id)) continue;
        const localSession = get().sessions[agent.id];
        const localAt = localLastAt(agent.id);
        const remoteAt = entry.lastMessageAt ? Date.parse(entry.lastMessageAt) : 0;
        if (localSession === entry.sessionId) {
          count.same += 1;
          continue;
        }
        // The account's newest row can name a conversation the agent has since
        // lost; adopting it would only be refused (KYB-657).
        if (isGone(get, agent.id, entry.sessionId)) {
          count.gone += 1;
          continue;
        }
        const choice = get().sessionChoice[agent.id];
        // A new conversation the person started stays new, whatever the
        // directory says, until they send or pick a thread (KYB-649).
        if (choice && choice.sessionId === null && !localSession) {
          count.fresh += 1;
          continue;
        }
        // A thread the person opened on purpose stays unless the directory's
        // newest moved AFTER they picked (someone really did talk elsewhere).
        if (choice && choice.sessionId === localSession && remoteAt <= choice.at) {
          count.chosen += 1;
          continue;
        }

        /**
         * Two-way. The account's thread is adopted when it is the newer one;
         * when THIS machine's is newer, it is published so the other devices
         * adopt it instead. Without the second half a desktop that had been
         * talking all afternoon lost to a phone that said one thing later, and
         * a thread this app had never recorded under the shared name was
         * invisible everywhere else.
         *
         * Adopting replaces this device's view of the older thread. Nothing is
         * destroyed — that session is still durable on the agent — but it is no
         * longer what this agent's chat shows.
         */
        if (localSession && localAt >= remoteAt) {
          count.published += 1;
          void window.studio.recordSession({
            agent: agent.registeredName ?? agent.id,
            sessionId: localSession,
            label: agent.id,
            lastMessageAt: localAt || Date.now(),
            lastMessagePreview: [...(get().conversations[agent.id] ?? [])].reverse().find((b) => b.kind === "text")?.["text" as never] ?? undefined,
          });
          continue;
        }

        count.adopted += 1;
        set((s) => {
          const streamIndexes = { ...s.streamIndexes };
          // The cursor belongs to the session being replaced; carrying it over
          // would post the next message into a thread this device is no longer on.
          delete streamIndexes[agent.id];
          return {
            sessions: { ...s.sessions, [agent.id]: entry.sessionId },
            conversations: { ...s.conversations, [agent.id]: [] },
            streamIndexes,
          };
        });
        await get().hydrate(agent.id);
      }

      // Threads this machine holds that the directory has never heard of.
      for (const agent of get().agents) {
        const localSession = get().sessions[agent.id];
        if (!localSession || seen.has(agent.id) || isRoomId(agent.id)) continue;
        const localAt = localLastAt(agent.id);
        if (!localAt) continue;
        void window.studio.recordSession({
          agent: agent.registeredName ?? agent.id,
          sessionId: localSession,
          label: agent.id,
          lastMessageAt: localAt,
        });
      }
      get().persist();

      console.log(
        `[index] sync: ${indexed.length} row(s); ${count.resolved} for an agent here (${newest.size} newest), ` +
          `${count.adopted} adopted, ${count.published} published (local newer), ${count.same} already current, ` +
          `${count.chosen} kept (chosen), ${count.fresh} kept (new conversation), ${count.gone} gone, ${count.resolved - newest.size} older; skipped ${count.room} room, ${count.noAgent} no agent`,
      );
    } catch (error) {
      // A failed pass still settles the gate: waiting the full bound on every
      // first message would not make the directory any more readable.
      console.log(`[index] sync failed: ${(error as Error)?.message ?? String(error)}`);
    } finally {
      // After the adopted threads have been replayed, not before: a first
      // message released earlier would land in a chat that the replay then
      // declines to fill, because it only fills an empty one. And only for the
      // sign-in this pass started under.
      if (generation === signInGeneration) settleDirectory();
    }
  },

  /**
   * Rebuild a conversation from the agent that has been holding it.
   *
   * Runs only when this device has a session id and no transcript for it —
   * the case that used to look like a brand-new chat with an agent you have
   * been talking to for a month. Anything already here is left alone, because
   * replacing a live transcript with a reconstruction can only lose detail.
   */
  hydrate: async (agentId, mode = "fill") => {
    if (!window.studio || isClaude(get, agentId)) return;
    const sessionId = get().sessions[agentId];
    if (!sessionId) return;
    if (isGone(get, agentId, sessionId)) {
      // Known gone: not asked again, but the chat still says why it is empty,
      // the same way every time it is opened (KYB-662, AC2).
      conversationGone(get, set, agentId, sessionId, "read");
      return;
    }
    if (mode === "fill" && (get().conversations[agentId] ?? []).some((b) => !fromThread(b))) return;
    const agent = get().agents.find((a) => a.id === agentId);
    if (!agent?.url) return;

    // While it is read for the first time the chat is empty, and is not yet a
    // conversation with no messages (KYB-662, AC2).
    const first = (get().conversations[agentId] ?? []).length === 0;
    if (first) set((st) => ({ historyReading: { ...st.historyReading, [agentId]: sessionId } }));
    let replayed: Awaited<ReturnType<NonNullable<typeof window.studio>["replaySession"]>>;
    try {
      replayed = await window.studio.replaySession({ url: agent.url, sessionId });
    } finally {
      if (first && get().historyReading[agentId] === sessionId) {
        set((st) => ({ historyReading: { ...st.historyReading, [agentId]: undefined } }));
      }
    }
    if (isReplayGone(replayed)) {
      conversationGone(get, set, agentId, sessionId, "read");
      return;
    }
    if (!replayed) return;
    if (replayed.blocks.length === 0) {
      // Nothing to draw, but the read still says where it ended: a watch that
      // follows must start there, not at the first event.
      if (get().sessions[agentId] === sessionId && get().streamIndexes[agentId] === undefined) {
        set((s) => ({ streamIndexes: { ...s.streamIndexes, [agentId]: replayed.streamIndex } }));
      }
      return;
    }
    // The chat moved on while this was being read — a new conversation, or
    // another thread. Writing now would put this thread's history into it.
    if (get().sessions[agentId] !== sessionId) return;
    if (mode === "fill" && (get().conversations[agentId] ?? []).some((b) => !fromThread(b))) return;

    /**
     * "merge" adds what this device has not seen; "fill" builds from nothing.
     *
     * The difference matters because a local transcript holds things the
     * agent's stream never described — the question cards, the connection
     * prompts, the peer exchanges. Replacing it on every refresh would quietly
     * strip those out, so a refresh only ever APPENDS turns that happened
     * elsewhere, keyed on the durable event id so the same turn cannot arrive
     * twice.
     */
    const existing = get().conversations[agentId] ?? [];

    // Peers keep their own identity for the same reason they do live: the
    // exchange should name a recognisable colleague, in that colleague's own
    // colour, rather than a generic peer.
    const key = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const identify = (name: string): { id: string; name: string; accent: string } => {
      const known = get().agents.find((a) => key(a.name) === key(name));
      return { id: known?.id ?? name, name: known?.name ?? name, accent: known?.accent ?? "#7c6cf0" };
    };

    const fromAgent: Block[] = [
      ...replayed.blocks.map(
        (b): Block => ({ kind: "text", id: b.eventId, role: b.role, text: b.text, at: b.at }),
      ),
      ...(replayed.workBlocks ?? []).map(
        (w): Block => ({
          kind: "work",
          // Keyed on the turn, like the peer exchanges.
          id: `work-${sessionId}-${w.turnId}`,
          at: w.at,
          turnId: w.turnId,
          steps: w.steps,
        }),
      ),
      ...(replayed.peerBlocks ?? []).map(
        (p): Block => ({
          kind: "peer-activity",
          // Keyed on the TURN: event ids differ per read, the turn does not.
          id: `peer-${sessionId}-${p.turnId}`,
          at: p.at,
          events: p.events.map((e, n) => ({
            id: `pe-${p.turnId}-${n}`,
            direction: e.direction,
            peer: identify(e.peer),
            text: e.text,
            at: p.at,
          })),
        }),
      ),
    ];

    /**
     * Reconciled by CONTENT, not by id.
     *
     * The same message carries two names — the client's when this device wrote
     * it, the durable event's when the agent hands it back — so an id
     * comparison matches nothing and re-adds the whole conversation on every
     * refresh. With both devices refreshing, that compounds until a greeting
     * appears four times.
     */
    const next = reconcile(existing, fromAgent);
    // Nothing new to add, unless a turn's steps read differently now: a newer
    // steps reader can rename a chip or a label on a reply already on screen.
    // The cursor is kept either way: a later watch must start after this read.
    if (mode === "merge" && next.length === existing.length && stepsKey(next) === stepsKey(existing)) {
      if (get().streamIndexes[agentId] === undefined) {
        set((s) => ({ streamIndexes: { ...s.streamIndexes, [agentId]: replayed.streamIndex } }));
      }
      return;
    }


    set((s) => ({
      conversations: { ...s.conversations, [agentId]: next },
      // Taken from the stream rather than stored anywhere: the token is a live
      // Resume streaming after what was just read, so the next turn does not
      // replay the history it already has.
      streamIndexes: { ...s.streamIndexes, [agentId]: replayed.streamIndex },
    }));
    get().persist();
  },

  /**
   * Pick up what was said on another device.
   *
   * Launch-only sync meant a machine sitting open all evening showed a stale
   * conversation until it was quit and reopened, which is not synchronised in
   * any sense a person would recognise.
   *
   * Two layers, and neither needs a push service. The AGENT already holds the
   * conversation and streams it, and since both devices now share one session,
   * re-reading the open thread is the whole of "live". The control plane is
   * only asked about threads that are NEW to this device, which is rare — so
   * it is checked on the same beat rather than on its own.
   *
   * Only while the window is focused. A background window polling every half
   * minute is a battery cost paid for nothing: nobody is reading it, and the
   * moment they look, focus fires.
   */
  watching: null,

  refreshRooms: async () => {
    if (!window.studio) return;
    const remote = await window.studio.listRooms();
    const agents = get().agents;
    const byName = (name: string): Agent | undefined =>
      agents.find((a) => a.registeredName === name || a.name === name || a.id === name);
    const nameOf = (id: string): string => agents.find((a) => a.id === id)?.registeredName ?? id;

    set((s) => {
      const local = new Map(s.rooms.map((r) => [r.id, r]));
      const merged: Room[] = s.rooms.map((r) => {
        const rr = remote.find((x) => x.id === r.id);
        if (!rr) return r;
        // The account's arrangement wins: name, members, policy, pinned.
        const memberIds = rr.members.map((m) => byName(m)?.id).filter((id): id is string => Boolean(id));
        return { ...r, name: rr.name ?? undefined, memberIds: memberIds.length ? memberIds : r.memberIds, policy: rr.policy, pinned: rr.pinned ?? r.pinned };
      });
      for (const rr of remote) {
        if (local.has(rr.id)) continue;
        const memberIds = rr.members.map((m) => byName(m)?.id).filter((id): id is string => Boolean(id));
        if (memberIds.length === 0) continue;
        merged.push({ id: rr.id, memberIds, createdAt: Date.parse(rr.createdAt) || Date.now(), name: rr.name ?? undefined, policy: rr.policy, pinned: rr.pinned ?? undefined });
      }
      return { rooms: merged };
    });

    // Rooms this machine made before the account held them are carried up once.
    for (const r of get().rooms) {
      if (remote.some((x) => x.id === r.id)) continue;
      void window.studio.saveRoom({ id: r.id, name: r.name ?? null, members: r.memberIds.map(nameOf), policy: r.policy ?? "lead", pinned: r.pinned ?? null });
    }
    get().persist();
  },

  watchActive: () => {
    const { activeAgentId, watching, agents, sessions, inflight, streamIndexes } = get();
    const agent = activeAgentId && !isRoomId(activeAgentId) ? agents.find((a) => a.id === activeAgentId) : undefined;
    const sessionId = agent ? sessions[agent.id] : undefined;
    // Not one the agent no longer has, and not one it refused to follow as
    // stranded (KYB-657).
    const followable = agent && sessionId && !isGone(get, agent.id, sessionId) && !isStranded(agent.id, sessionId);
    const wanted = agent && agent.url && sessionId && followable && !inflight[agent.id] ? { agentId: agent.id, sessionId } : null;
    if (watching && wanted && watching.agentId === wanted.agentId && watching.sessionId === wanted.sessionId) return;
    get().stopWatching();
    if (!wanted || !agent?.url || !window.studio) return;
    // Something already on screen: a transcript brought back for the thread
    // (KYB-662), or one restored at launch.
    const shown = (get().conversations[agent.id] ?? []).length > 0;
    if (streamIndexes[agent.id] === undefined && !replayFirst.has(wanted.sessionId)) {
      // No cursor yet: read what the agent holds first, then watch from where
      // that read ended. Over a transcript already on screen the read merges,
      // so it still ends with a cursor: "fill" would skip the read, and the
      // watch would then follow from the first event and draw every reply
      // again, once per return to the thread.
      replayFirst.add(wanted.sessionId);
      void get()
        .hydrate(agent.id, shown ? "merge" : "fill")
        .finally(() => {
          get().watchActive();
          replayFirst.delete(wanted.sessionId);
        });
      return;
    }
    if (streamIndexes[agent.id] === undefined) {
      // The read found no cursor (it failed, or the chat moved meanwhile).
      // Following from the first event would draw the agent's side again over
      // a transcript on screen, and over an empty chat would show replies
      // without the messages they answer (KYB-667). The cross-device refresh
      // re-reads it, and once that read leaves a cursor it starts the watch.
      console.log(
        `[live] not watching ${agent.name} ${wanted.sessionId.slice(0, 18)}: no cursor, and the chat is ${shown ? "not empty" : "empty"}`,
      );
      return;
    }
    const streamId = `w${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
    // The stream listeners were registered lazily by the first SEND from this
    // window. A watch started before any send had nobody listening, so a turn
    // driven from the phone arrived in main and went nowhere.
    ensureListeners(get, set);
    streamOwners.set(streamId, agent.id);
    watchedSessions.set(streamId, wanted.sessionId);
    console.log(`[live] watching ${agent.name} ${wanted.sessionId.slice(0, 18)} as ${streamId} from ${streamIndexes[agent.id] ?? 0}`);
    set({ watching: { agentId: agent.id, sessionId: wanted.sessionId, streamId } });
    void window.studio.watch({ url: agent.url, sessionId: wanted.sessionId, streamIndex: streamIndexes[agent.id] ?? 0, streamId });
  },

  stopWatching: () => {
    const { watching } = get();
    if (!watching) return;
    streamOwners.delete(watching.streamId);
    watchedSessions.delete(watching.streamId);
    set((s) => {
      const streaming = { ...s.streaming };
      delete streaming[watching.streamId];
      return { watching: null, streaming };
    });
    void window.studio?.unwatch(watching.streamId);
  },

  refreshFromOthers: async () => {
    if (!window.studio) return;
    ensureListeners(get, set);
    // KYB-669: when the last agent-list load for this sign-in FAILED (Studio
    // opened offline, or a Refresh agents that could not reach the network),
    // it is asked for again here, on the same focus, visibility, online and
    // 30 s ticks, so it comes back on its own once the network does and the
    // "Retrying…" the sidebar shows is true. Without this, `syncSessions`
    // below returned early on every tick, for ever. A load still in flight
    // from `signedIn` has not failed, and is left to finish.
    if (agentsFailedGeneration === signInGeneration) await retryAgents(get);
    await get().refreshRooms();
    await get().syncSessions();
    const active = get().activeAgentId;
    if (active && !isRoomId(active)) await get().loadThread(active);
    // The open conversation only. Refreshing every thread would multiply the
    // cost by the size of the sidebar to update something nobody is looking at.
    if (active && !isRoomId(active) && !get().inflight[active]) {
      await get().hydrate(active, "merge");
      // A conversation left unwatched for want of a cursor is followed once
      // a read has supplied one, without waiting for a send or a switch
      // (KYB-667). Not with no cursor, where `watchActive` would start a read
      // of its own; not while a read after a turn's end is running, which
      // restarts the watch from where it ends; and not for an agent left
      // meanwhile. A conversation already followed is left as it is.
      if ((turnEndReads.get(active) ?? 0) === 0 && get().activeAgentId === active && get().streamIndexes[active] !== undefined) get().watchActive();
    }
    // Threads started on another surface, and lifecycle changes, reach a list
    // on screen within one tick (KYB-649, AC9).
    if (active && !isRoomId(active)) refreshListIfShown(get, active);
  },

  setPanel: (panel) => set({ panel, activeRoutineId: null }),
  loadSessions: async (agentId, requested) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!window.studio || !agent?.url || agent.kind === "claude") return [];
    const filter = requested ?? threadFilterFor(get().prefs, agentId);
    const seq = (sessionsSent.get(agentId) ?? 0) + 1;
    sessionsSent.set(agentId, seq);
    const key = listKey(agentId, filter);
    // Whether this answer is still the newest word on the list for its
    // filter, and on the agent as a whole. Asked when the answer lands, and
    // claimed in the same breath, so a later request's answer always wins.
    const claimList = (): boolean => {
      if (seq <= (sessionsListApplied.get(key) ?? 0)) return false;
      sessionsListApplied.set(key, seq);
      return true;
    };
    const claimIndex = (): boolean => {
      if (seq <= (sessionsIndexApplied.get(agentId) ?? 0)) return false;
      sessionsIndexApplied.set(agentId, seq);
      return true;
    };
    // Stored only under the drawer's filter as it is NOW. The switch may have
    // moved while this was in flight, and a late "active" answer would
    // otherwise land on top of "all" and look like the toggle had done
    // nothing; a caller that named its own filter is not the drawer's.
    const isCurrent = (): boolean => threadFilterFor(get().prefs, agentId) === filter;
    const failed = (): AgentSession[] => {
      if (isCurrent() && claimList()) {
        set((st) => ({ sessionsFailed: { ...st.sessionsFailed, [agentId]: { filter, at: Date.now() } } }));
      }
      // Only a list fetched under the filter that was asked for. Whatever else
      // is held may be the drawer's Active list, and `loadAgentInfo` adopts a
      // thread from what this returns: an Active list there could offer a
      // thread All never would.
      const held = get().agentSessions[agentId];
      return held?.filter === filter ? held.sessions : [];
    };
    let res: { ok: boolean; status: number; data: unknown };
    try {
      res = await window.studio.manage({ url: agent.url, path: sessionsPath(filter), timeoutMs: SESSIONS_READ_TIMEOUT_MS });
    } catch {
      return failed();
    }
    // An answer with no readable body is as good as none: storing it would
    // show "No conversations" for an agent that has them.
    if (!res.ok || !res.data || typeof res.data !== "object") return failed();
    const data = res.data as { sessions?: AgentSession[]; routines?: string | null };
    const sessions = data.sessions ?? [];
    const list = isCurrent() && claimList();
    const index = claimIndex();
    if (list || index) {
      set((st) => {
        const next: Partial<State> = {};
        if (list) {
          next.agentSessions = { ...st.agentSessions, [agentId]: { filter, sessions } };
          next.sessionsFailed = { ...st.sessionsFailed, [agentId]: undefined };
        }
        if (index) {
          next.threadIndex = { ...st.threadIndex, [agentId]: mergeThreadIndex(st.threadIndex[agentId], sessions) };
          next.routinesSessions = { ...st.routinesSessions, [agentId]: data.routines ?? null };
        }
        return next;
      });
    }
    // Returned to its own caller even when it arrived too late to be stored:
    // `loadAgentInfo` asked for All and gets All.
    return sessions;
  },
  loadThread: async (agentId) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!window.studio || !agent?.url || isRoomId(agentId) || agent.kind === "claude") return;
    let res: { ok: boolean; status: number; data: unknown };
    try {
      res = await window.studio.manage({ url: agent.url, path: "/thread" });
    } catch {
      return;
    }
    // 404 is an agent whose manage predates threads: it keeps the directory.
    // Anything else (offline, a sign-in to renew) says nothing new.
    const view = res.ok ? readThreadView(res.data) : null;
    if (!view) {
      if (res.ok || res.status === 404) {
        const known = get().keepsThread[agentId];
        set((s) => ({ threads: { ...s.threads, [agentId]: null }, keepsThread: { ...s.keepsThread, [agentId]: undefined } }));
        if (known) get().persist();
      }
      return;
    }

    // A report this device has not seen rings, as a reply would. The first
    // read only learns what is there: a launch is not news.
    const seen = seenReports.get(agentId);
    if (seen) {
      for (const r of newReports(view, seen)) {
        alertIfAway(get, agentId, `${agent.name} · ${reportLabel(r.routine)}`, r.text);
      }
    }
    seenReports.set(agentId, new Set(view.reports.map((r) => r.id)));
    const known = get().keepsThread[agentId];
    set((s) => ({ threads: { ...s.threads, [agentId]: view }, keepsThread: { ...s.keepsThread, [agentId]: true } }));
    if (!known) get().persist();

    /**
     * Follow the thread to the session it holds now. The desktop and the phone
     * send to the same address, so whichever started a new session (after a
     * long quiet, or an upgrade), the other moves onto it here. What this
     * device already shows stays; the new session's turns are added below.
     *
     * Not while a turn runs, and not over a conversation the person opened
     * from the drawer on purpose: that is theirs to read until they send.
     */
    // A conversation recorded as a pick that the thread names now is the
    // thread. It was opened before `/thread` answered this launch (say, the
    // newest row of the list shown then), when which conversation the thread
    // names was not known. It stops being a pick, and a transcript put aside
    // goes back on screen under it, nothing of either dropped (KYB-662).
    if (view.current && get().sessions[agentId] === view.current && get().sessionChoice[agentId]?.fromDrawer) {
      console.log(`[thread] ${agentId}: the conversation on screen is the thread's own; it is not a pick`);
      set((st) => ({
        sessionChoice: { ...st.sessionChoice, [agentId]: { sessionId: view.current, at: st.sessionChoice[agentId]?.at ?? Date.now() } },
        ...(st.threadCopy[agentId] ? takeThreadCopy(st, agentId) : {}),
      }));
      get().persist();
      // A first read of it may still be in flight, and it only fills an empty
      // chat: what is new is added here instead.
      await get().hydrate(agentId, "merge");
    }
    const held = get().sessions[agentId];
    // A drawer pick is the person's to read until they leave it, even one of
    // the thread's own earlier conversations (KYB-662).
    const picked =
      (Boolean(held) && get().sessionChoice[agentId]?.sessionId === held && !view.sessions.some((x) => x.id === held)) ||
      isDrawerPick(get(), agentId, held);
    if (view.current && held !== view.current && isGone(get, agentId, view.current)) {
      // The thread still names a conversation the agent no longer has.
      // Following it would only be refused again (KYB-657).
      console.log(`[thread] ${agentId}: not following the thread to ${view.current.slice(0, 18)}, which has gone`);
    } else if (view.current && held !== view.current && !get().inflight[agentId] && !picked) {
      console.log(`[thread] ${agentId}: following the thread to ${view.current.slice(0, 18)}`);
      set((st) => {
        const streamIndexes = { ...st.streamIndexes };
        delete streamIndexes[agentId];
        // Back on the thread: a transcript put aside for a pick comes back
        // first, and the new session's turns are added below it (KYB-662).
        const copy = st.threadCopy[agentId] ? takeThreadCopy(st, agentId) : {};
        return { sessions: { ...st.sessions, [agentId]: view.current ?? undefined }, streamIndexes, ...copy };
      });
      await get().hydrate(agentId, "merge");
    } else if (get().threadCopy[agentId] && !picked && !isDrawerPick(get(), agentId, get().sessions[agentId]) && !get().inflight[agentId]) {
      // A transcript is put aside, yet the chat is not on a pick: it reached
      // the thread some other way before this read (the directory adopted the
      // thread's new conversation at launch, say). The screen is the thread,
      // so its transcript comes back, with what is new added below (KYB-662).
      console.log(`[thread] ${agentId}: putting the thread's transcript back on screen`);
      set((st) => {
        // With nothing held, a pick the choice still names has been left (a
        // sign-out keeps the choice): it is the thread on screen now.
        if (st.sessions[agentId] || !st.sessionChoice[agentId]?.fromDrawer) return takeThreadCopy(st, agentId);
        const sessionChoice = { ...st.sessionChoice };
        delete sessionChoice[agentId];
        return { ...takeThreadCopy(st, agentId), sessionChoice };
      });
      await get().hydrate(agentId, "merge");
    }

    set((s) => {
      // The thread carries on past a conversation that ended in it, so a
      // notice saying it is no longer available is wrong here: it becomes the
      // thread's own line, where it stood (KYB-662, AC1). A notice stays only
      // over the drawer pick on screen. One can be left from before the
      // thread was first read this launch.
      const held = s.sessions[agentId];
      const conv = s.conversations[agentId] ?? [];
      const name = agent.name;
      let turned = false;
      const kept = conv.flatMap((b): Block[] => {
        if (b.kind !== "gone" || b.sessionId === held) return [b];
        turned = true;
        const line = afreshLine(name, b.sessionId, b.at);
        return conv.some((x) => x.id === line.id) ? [] : [line];
      });
      // That notice came with "a new conversation" as the saved choice, which
      // is not what an agent with a thread does: the chat is on the thread.
      const sessionChoice = { ...s.sessionChoice };
      if (turned && sessionChoice[agentId]?.sessionId === null) delete sessionChoice[agentId];
      // The thread's reports, questions and Started fresh dividers belong to
      // the thread, not to a conversation opened from the drawer: over a pick
      // they go into the thread's transcript put aside, which Back to your
      // thread restores, and any drawn into the pick by an earlier build move
      // there too (KYB-665). Judged by `screenIsPick`, as `takeThreadCopy`
      // judges it, so what goes aside here is what Back puts back.
      if (screenIsPick(s, agentId)) {
        const strayed = kept.filter(isThreadBlock);
        const copy = placeThreadBlocks(placeThreadBlocks(s.threadCopy[agentId] ?? [], strayed), threadBlocks(view));
        return {
          conversations: { ...s.conversations, [agentId]: strayed.length ? kept.filter((b) => !isThreadBlock(b)) : kept },
          threadCopy: { ...s.threadCopy, [agentId]: copy },
          sessionChoice,
        };
      }
      return { conversations: { ...s.conversations, [agentId]: placeThreadBlocks(kept, threadBlocks(view)) }, sessionChoice };
    });
    get().persist();
  },
  setThreadFilter: (agentId, filter) => {
    if (threadFilterFor(get().prefs, agentId) === filter) return;
    set((st) => ({ prefs: { ...st.prefs, [agentId]: { ...st.prefs[agentId], threadFilter: filter } } }));
    get().persist();
    void get().loadSessions(agentId);
  },
  openSession: async (agentId, sessionId, opts) => {
    if (isClaude(get, agentId)) return;
    if (get().sessions[agentId] === sessionId) return;
    if (get().inflight[agentId]) return; // a turn is running in the current thread; let it finish
    // On an agent that keeps one thread, anything but the conversation the
    // thread names now is a drawer pick, opened to read (KYB-662).
    // Before the thread is read this launch, a transcript put aside says the
    // agent keeps one, and which conversation the thread names is not known:
    // anything opened then, other than by Back, is a pick, and the copy stays
    // aside rather than being merged with it.
    const thread = get().threads[agentId];
    const fromDrawer = !opts?.thread && keepsOneThread(get(), agentId) && sessionId !== thread?.current;
    const returning = !fromDrawer && Boolean(get().threadCopy[agentId]);
    retireGeneration(agentId);
    set((st) => {
      const streamIndexes = { ...st.streamIndexes };
      // The cursor belongs to the thread being left.
      delete streamIndexes[agentId];
      // Leaving the thread for a pick puts its transcript aside rather than
      // wiping it: once its conversation has ended it is the only copy. From
      // one pick to another, what is aside is still the thread's, and stays.
      // A copy already held is never overwritten. Should the screen being
      // left not be a recorded pick while one is held, it is the thread's
      // too, and is added under the copy rather than dropped (KYB-662).
      const leavingThread = fromDrawer && !isDrawerPick(st, agentId, st.sessions[agentId]);
      const held = st.threadCopy[agentId];
      const aside = leavingThread ? (held ? withScreen(held, st.conversations[agentId] ?? []) : st.conversations[agentId] ?? []) : held;
      const screen: Partial<State> = returning
        ? takeThreadCopy(st, agentId)
        : {
            conversations: { ...st.conversations, [agentId]: [] },
            ...(leavingThread ? { threadCopy: { ...st.threadCopy, [agentId]: aside } } : {}),
          };
      return {
        sessions: { ...st.sessions, [agentId]: sessionId },
        streamIndexes,
        sessionChoice: { ...st.sessionChoice, [agentId]: { sessionId, at: Date.now(), ...(fromDrawer ? { fromDrawer: true as const } : {}) } },
        activity: { ...st.activity, [agentId]: null },
        ...screen,
      };
    });
    get().persist();
    // What was put aside is added to, not rebuilt: it holds what the agent's
    // stream never described.
    await get().hydrate(agentId, returning ? "merge" : "fill");
  },
  openThread: async (agentId) => {
    if (isClaude(get, agentId)) return;
    const thread = get().threads[agentId];
    if (!thread || get().inflight[agentId]) return;
    // A thread that still names a conversation the agent no longer has is
    // gone back to as empty: the next message starts it again (KYB-657).
    if (thread.current && !isGone(get, agentId, thread.current)) {
      await get().openSession(agentId, thread.current, { thread: true });
    } else if (get().sessions[agentId]) {
      // No conversation in the thread yet: it starts with the next message.
      // With nothing held, what is on screen is the thread's own copy, which
      // may be the only one left once its conversation has gone (KYB-657).
      // Held, and a drawer pick: the thread's transcript, put aside when the
      // pick was opened, goes back on screen (KYB-662, AC5). Held, and not a
      // pick: it is the thread's own conversation (or one saved before picks
      // were recorded), so what is on screen is the thread's copy, and stays.
      const held = get().sessions[agentId];
      const pick = isDrawerPick(get(), agentId, held);
      retireGeneration(agentId);
      set((st) => {
        const streamIndexes = { ...st.streamIndexes };
        delete streamIndexes[agentId];
        const sessionChoice = { ...st.sessionChoice };
        delete sessionChoice[agentId];
        return {
          sessions: { ...st.sessions, [agentId]: undefined },
          ...(pick ? takeThreadCopy(st, agentId) : {}),
          sessionChoice,
          streamIndexes,
          activity: { ...st.activity, [agentId]: null },
        };
      });
      get().persist();
    }
    await get().loadThread(agentId);
  },
  runRoutine: (agentId, routine, say) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!window.studio || !agent?.url) return;
    const fallback = (): void => {
      if (say) void get().send(agentId, say);
    };
    if (!get().threads[agentId]) return fallback();
    const note = (label: string): void =>
      set((st) => ({
        conversations: {
          ...st.conversations,
          [agentId]: [...(st.conversations[agentId] ?? []), { kind: "divider", id: `run:${routine}:${Date.now()}`, at: Date.now(), label }],
        },
      }));
    void window.studio
      .manage({ url: agent.url, path: "/thread/run", body: { routine } })
      .then((res) => {
        if (res.status === 404 && !res.ok) {
          // An agent that predates the route, or a routine it no longer has.
          const missing = (res.data as { error?: unknown } | undefined)?.error === "No such routine.";
          if (missing) note(`${routine} isn't a routine on this agent any more`);
          else fallback();
          return;
        }
        if (!res.ok) {
          const error = (res.data as { error?: unknown } | undefined)?.error;
          note(typeof error === "string" ? error : `${routine} could not start`);
          return;
        }
        note(`Running ${routine} in the background. Its answer will appear here.`);
        // Look for the report sooner than the usual beat, for a few minutes.
        for (const after of [10_000, 20_000, 40_000, 60_000, 90_000, 120_000, 180_000]) {
          setTimeout(() => void get().loadThread(agentId), after);
        }
      })
      .catch(() => note(`${routine} could not start`));
  },
  startConversation: (agentId) => {
    // An agent on Claude Code keeps one conversation of its own: nothing to start.
    if (isClaude(get, agentId)) return;
    // A turn is running in the current thread; let it finish (as openSession).
    if (get().inflight[agentId]) return;
    const agent = get().agents.find((a) => a.id === agentId);
    // Known to keep one thread from what was saved, before `/thread` answers
    // this launch. Not with a transcript put aside: then the chat is on a pick,
    // and leaving it goes back to the thread (KYB-662).
    const unread = get().threads[agentId] === undefined && get().keepsThread[agentId] === true && !get().threadCopy[agentId];
    if ((get().threads[agentId] || unread) && window.studio && agent?.url) {
      /**
       * Start fresh. There is one thread, so nothing is left behind: the agent
       * lets go of what it was holding in mind, everything said stays on
       * screen, and a line marks where the fresh start began.
       */
      // Starting afresh that did not happen is said in the chat, where the
      // person pressed for it, and the screen is otherwise left as it was
      // (KYB-668, AC1). Not placed as a thread block (`isThreadBlock`): over a
      // drawer pick it stays where it was drawn.
      const failed = (why: string, signIn = false): void => {
        console.log(`[thread] ${agentId}: starting afresh failed: ${why}`);
        const at = Date.now();
        const label = signIn ? AFRESH_FAILED_SIGN_IN : AFRESH_FAILED;
        set((st) => ({
          conversations: {
            ...st.conversations,
            [agentId]: [...(st.conversations[agentId] ?? []), { kind: "divider", id: `afresh-failed:${at}`, at, label }],
          },
        }));
        get().persist();
      };
      void window.studio
        .manage({ url: agent.url, path: "/thread/fresh", body: {} })
        .then(async (res) => {
          await get().loadThread(agentId);
          // Asked before the thread was read, and refused as unknown. Only
          // `/thread` itself saying the agent has no thread makes it one with
          // many conversations, which gets a new one: anything else (a proxy
          // answering 404 while the agent restarts, `/thread` not answering)
          // leaves the screen as it is, since it may be the only copy.
          if (unread && !res.ok && res.status === 404 && get().threads[agentId] === null && !get().inflight[agentId]) {
            leaveForNewConversation(get, set, agentId);
          } else if (!res.ok) {
            failed(`${res.status} ${JSON.stringify(res.data)?.slice(0, 200)}`, res.status === 440);
          }
        })
        .catch((error: unknown) => failed(String(error)));
      return;
    }
    leaveForNewConversation(get, set, agentId);
  },
  openRoutine: (id) => set({ panel: "routine", activeRoutineId: id }),
  setPluginsOpen: (pluginsOpen) => set({ pluginsOpen }),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  setComputerOpen: (computerOpen) => set({ computerOpen }),
  loadComputer: async (agentId) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!window.studio || !agent?.url) return;
    // An agent without the management routes answers 404; an agent with them
    // and no computer answers { computer: null }. Both are "no card".
    const res =
      agent.kind === "claude"
        ? await window.studio.claude({ url: agent.url, path: "/computer" })
        : await window.studio.manage({ url: agent.url, path: "/computer" });
    const computer = res.ok ? ((res.data as { computer?: ComputerInfo | null }).computer ?? null) : null;
    set((s) => ({ computers: { ...s.computers, [agentId]: computer } }));
  },
  createRoom: (memberIds) => {
    const id = `${ROOM_PREFIX}${Date.now().toString(36)}`;
    set((s) => ({
      rooms: [...s.rooms, { id, memberIds, createdAt: Date.now(), policy: "lead" }],
      activeAgentId: id,
    }));
    get().persist();
    void window.studio?.saveRoom({ id, members: memberIds.map((m) => get().agents.find((a) => a.id === m)?.registeredName ?? m), policy: "lead" });
    return id;
  },
  setRoomMembers: (roomId, memberIds) => {
    set((s) => ({
      rooms: s.rooms.map((r) => (r.id === roomId ? { ...r, memberIds } : r)),
    }));
    get().persist();
    void window.studio?.saveRoom({ id: roomId, members: memberIds.map((m) => get().agents.find((a) => a.id === m)?.registeredName ?? m) });
  },
  deleteRoom: (roomId) => {
    set((s) => {
      const conversations = { ...s.conversations };
      delete conversations[roomId];
      return {
        rooms: s.rooms.filter((r) => r.id !== roomId),
        conversations,
        activeAgentId: s.activeAgentId === roomId ? (s.agents[0]?.id ?? "") : s.activeAgentId,
      };
    });
    get().persist();
    void window.studio?.saveRoom({ id: roomId, archived: true });
  },
  openExchange: (agentId, blockId) => set({ exchange: { agentId, blockId } }),
  openArtifact: (agentId, artifactId, title, version) => set({ artifact: { agentId, artifactId, title, version } }),
  closeArtifact: () => set({ artifact: null }),
  closeExchange: () => set({ exchange: null }),

  /**
   * Put a message in front of every member of a room, and carry what they say
   * back to each other.
   *
   * The app is the router. Each member is a separate deployment with its own
   * session — `<roomId>::<agentId>` — so a room never contaminates the
   * one-to-one conversation with the same agent, and two agents in a room never
   * share a context.
   *
   * Relay is driven by ADDRESSING, not by chatter. When an agent's reply names
   * another member, that member hears it; when it does not, the round ends.
   * Without that rule two agents politely acknowledging each other is an
   * infinite loop, billed per turn. `relayDepth` is the backstop for a pair
   * that addresses each other every time.
   */
  sendToRoom: (roomId, text, from, relayDepth = 0) => {
    const room = get().rooms.find((r) => r.id === roomId);
    if (!room) return;
    const at = Date.now();

    if (!from) {
      set((s) => ({
        conversations: {
          ...s.conversations,
          [roomId]: [
            ...(s.conversations[roomId] ?? []),
            { kind: "text", id: `u${at}`, role: "user", text, at },
          ],
        },
        rooms: s.rooms.map((r) =>
          r.id === roomId ? { ...r, lastMessageAt: at, lastMessagePreview: text } : r,
        ),
      }));
      get().persist();
    }

    const members = room.memberIds
      .map((id) => get().agents.find((a) => a.id === id))
      .filter((a): a is Agent => Boolean(a?.url));
    if (members.length === 0) return;

    /**
     * An agent's message reaches another agent ONLY when it names them.
     *
     * A person's unaddressed message can fall back to the room's policy —
     * they are in the room and expect to be heard. An agent's cannot: with a
     * fallback, one reply becomes a reply from everyone, each of which is
     * another message that could trigger another round. That is not a
     * conversation, it is a fork bomb with a billing account.
     */
    const policy: RoomPolicy = from ? "silent" : (room.policy ?? "lead");
    const recipients = recipientsFor(text, members, policy).filter((id) => id !== from?.id);

    // A hand-off chain is fine; a pair addressing each other forever is not.
    if (from && relayDepth >= MAX_RELAY_DEPTH) return;
    if (recipients.length === 0) return;

    for (const id of recipients) {
      const member = members.find((m) => m.id === id);
      if (member) void deliverToMember(get, set, room, member, text, from, relayDepth);
    }
  },

  send: (agentId, text, fromQueue, attachments) => {
    if (isClaude(get, agentId)) {
      sendClaude(get, set, agentId, text);
      return;
    }
    // A retired thread cannot be continued (KYB-649). The composer is already
    // closed on one; this is for every other way in — voice, a queued message.
    // Nor a drawer pick the agent no longer has (KYB-662). One rule with the
    // composer: `readOnlyReason`.
    if (readOnlyReason(get(), agentId)) {
      console.log(`[send] refused: ${agentId}'s open thread has ended`);
      return;
    }
    const at = Date.now();
    // A queued message was already shown when the user typed it. Adding it again
    // on flush is how one message becomes two identical bubbles.
    if (!fromQueue) {
      set((s) => ({
        conversations: {
          ...s.conversations,
          [agentId]: [
            ...(s.conversations[agentId] ?? []),
            {
              kind: "text",
              id: `u${at}`,
              role: "user",
              // The bubble records the handover: a message that attached three
              // files and said "have a look" reads as blank without it.
              text: attachments?.length
                ? [text, attachments.map((a) => `📎 ${a.name}`).join("\n")].filter(Boolean).join("\n\n")
                : text,
              at,
            },
          ],
        },
        agents: s.agents.map((a) =>
          a.id === agentId ? { ...a, lastMessageAt: at, lastMessagePreview: text } : a,
        ),
      }));
    }
    // Save the question immediately. If the app dies mid-turn, losing the answer
    // is annoying; losing what you asked is worse.
    get().persist();

    /**
     * KYB-643: no thread with this agent yet, and the account's directory is
     * still being read. Sending now would start a new thread that every other
     * device then moves onto, while the directory may be about to name the one
     * the person has been using. So wait for it (bounded), then go out on
     * whatever thread it found.
     *
     * The bubble stays on screen meanwhile. If the directory adopts a thread,
     * adopting replaces this chat with that thread's history, bubble included,
     * so it is put back after the history rather than lost.
     */
    if (!directorySettled && !directoryWaited && !get().sessions[agentId]) {
      const shown = `u${at}`;
      const generation = signInGeneration;
      console.log(`[send] waiting for the thread directory before the first message to ${agentId}`);
      void waitForDirectory().then((how) => {
        if (generation !== signInGeneration) {
          // Signed out (or in again) while it waited. Sending now would go out
          // under whatever account and gate are current, not the one it was
          // written under. It stays on screen, unsent.
          console.log(`[send] not sent: the sign-in ended while the first message to ${agentId} waited`);
          return;
        }
        if (how === "timeout") {
          console.log(
            `[send] thread directory not read after ${directoryWaitMs / 1000} s; the first message to ${agentId} starts a new thread`,
          );
        }
        const stillShown = (get().conversations[agentId] ?? []).some((b) => b.id === shown);
        directoryWaited = true;
        try {
          get().send(agentId, text, fromQueue || stillShown, attachments);
        } finally {
          directoryWaited = false;
        }
      });
      return;
    }

    const agent = get().agents.find((a) => a.id === agentId);

    // Create the reply bubble on first content rather than up front. An empty
    // "…" bubble alongside the activity line says the same thing twice, and it
    // claims the agent is composing a message before it has written a word.
    const upsert = (id: string, body: string): void => {
      set((s) => {
        const conv = s.conversations[agentId] ?? [];
        const exists = conv.some((b) => b.id === id);
        return {
          conversations: {
            ...s.conversations,
            [agentId]: exists
              ? conv.map((b) => (b.id === id && b.kind === "text" ? { ...b, text: body } : b))
              : [...conv, { kind: "text", id, role: "agent", at: Date.now(), text: body }],
          },
          agents: s.agents.map((a) =>
            a.id === agentId ? { ...a, lastMessageAt: Date.now(), lastMessagePreview: body } : a,
          ),
        };
      });
    };

    if (!window.studio || !agent?.url) {
      const id = `a${Date.now()}`;
      set((s) => ({
        conversations: {
          ...s.conversations,
          [agentId]: [
            ...(s.conversations[agentId] ?? []),
            {
              kind: "text",
              id,
              role: "agent",
              at: Date.now(),
              text: "This agent has no URL on file in the control plane, so there is nowhere to send it.",
            },
          ],
        },
      }));
      return;
    }

    // A turn is already running: hold this one rather than post it into a
    // session that has not parked. It goes out, in order, the moment the
    // current turn settles.
    if (get().inflight[agentId]) {
      set((s) => ({
        queued: { ...s.queued, [agentId]: [...(s.queued[agentId] ?? []), text] },
      }));
      return;
    }

    /**
     * The person's thread on the agent, when it keeps one. A message always
     * goes into the thread, so a conversation opened from the drawer to read
     * is left first, and the thread's own session comes back on screen.
     */
    const thread = get().threads[agentId];
    let recap: string | undefined;
    if (thread) {
      const held = get().sessions[agentId];
      // A drawer pick is left even when the thread names no conversation: the
      // message goes to the thread, so the thread comes back on screen with
      // its transcript, and the message under it (KYB-662).
      const pick = isDrawerPick(get(), agentId, held);
      let restored: Block[] = [];
      if (pick || (thread.current && held && held !== thread.current && !thread.sessions.some((x) => x.id === held))) {
        const bubble = (get().conversations[agentId] ?? []).filter((b) => b.kind === "text" && b.role === "user" && b.text === text).at(-1);
        retireGeneration(agentId);
        set((st) => {
          const streamIndexes = { ...st.streamIndexes };
          delete streamIndexes[agentId];
          const sessionChoice = { ...st.sessionChoice };
          if (thread.current) sessionChoice[agentId] = { sessionId: thread.current, at: Date.now() };
          else delete sessionChoice[agentId];
          // Not a pick: what is on screen is the thread's own copy, held after
          // the thread moved on (an upgrade, the phone), and it stays.
          const back = pick ? takeThreadCopy(st, agentId) : null;
          const before = back?.conversations[agentId] ?? [];
          restored = before;
          return {
            sessions: { ...st.sessions, [agentId]: thread.current ?? undefined },
            ...(back
              ? { conversations: { ...st.conversations, [agentId]: bubble ? [...before, bubble] : before }, threadCopy: back.threadCopy }
              : {}),
            sessionChoice,
            streamIndexes,
          };
        });
        if (thread.current) void get().hydrate(agentId, "merge").then(() => get().loadThread(agentId));
        // Into a thread with no conversation yet, the agent is told how the
        // thread's transcript ended, as it is when sent from the thread itself.
        else if (pick && thread.sessions.length === 0) recap = recapOf(restored);
      } else if (thread.sessions.length === 0) {
        // The first message into the thread: the agent starts a new session for
        // it, so it is told how the conversation on this screen ended.
        const before = [...(get().conversations[agentId] ?? [])];
        const last = before.map((b) => b.kind === "text" && b.role === "user" && b.text === text).lastIndexOf(true);
        if (last >= 0) before.splice(last, 1);
        recap = recapOf(before);
      }
    }
    // Before `/thread` answers this launch, an agent known from what was saved
    // to keep one thread still gets the message at the thread's address, as
    // it would a moment later (KYB-668, AC2). Not from a drawer pick: what to
    // leave it for is not known until the thread is read, so it goes where
    // it did before.
    const toThread =
      Boolean(thread) ||
      (thread === undefined && keepsOneThread(get(), agentId) && !isDrawerPick(get(), agentId, get().sessions[agentId]));

    const streamId = `s${at}`;
    const bubbleId = `a${at}`;
    set((s) => ({ streaming: { ...s.streaming, [streamId]: "" } }));
    ensureListeners(get, set);
    streamOwners.set(streamId, agentId);
    set((s) => ({ inflight: { ...s.inflight, [agentId]: { streamId } } }));
    armDeadMan(get, set, agentId);

    const workingFolder = get().workspaces[agentId];
    const sentAtGeneration = currentGeneration(agentId);
    void window.studio
      .send({
        url: agent.url,
        text,
        // Stripped of the id the UI needed: it is a renderer concern and has no
        // meaning to the agent.
        attachments: attachments?.map(({ name, mediaType, size, bytes }) => ({
          name,
          mediaType,
          size,
          bytes,
        })),
        sessionId: get().sessions[agentId],
        streamIndex: get().streamIndexes[agentId],
        clientContext:
          workingFolder || recap
            ? {
                ...(workingFolder
                  ? {
                      workingFolder,
                      note: "Default working directory on the user's own computer. Other paths are still fine when they ask.",
                    }
                  : {}),
                ...(recap ? { earlierConversation: recap } : {}),
              }
            : undefined,
        ...(toThread ? { thread: true } : {}),
        streamId,
      })
      .then((res) => {
        // The chat left this thread while the turn ran — Stop, then New
        // conversation, End, or another thread picked. Writing now would put
        // the chat back on the thread it left and turn a new conversation's
        // hold into a pick of that thread (KYB-649). The reply is kept by the
        // agent; opening that thread again shows it.
        if (sentAtGeneration !== currentGeneration(agentId)) return;
        set((s) => ({
          sessions: { ...s.sessions, [agentId]: res.sessionId },
          streamIndexes: { ...s.streamIndexes, [agentId]: res.streamIndex },
          // The first message of a new conversation makes it a thread like any
          // other: the fresh-start hold gives way to an ordinary choice.
          // A pick the agent answered on a new conversation (it had ended it)
          // is still the pick: the choice follows it, so the thread's read
          // does not take it for the thread (KYB-662).
          sessionChoice:
            s.sessionChoice[agentId]?.sessionId === null && res.sessionId
              ? { ...s.sessionChoice, [agentId]: { sessionId: res.sessionId, at: Date.now() } }
              : s.sessionChoice[agentId]?.fromDrawer && res.sessionId && s.sessionChoice[agentId]?.sessionId === s.sessions[agentId] && res.sessionId !== s.sessions[agentId]
                ? { ...s.sessionChoice, [agentId]: { ...s.sessionChoice[agentId]!, sessionId: res.sessionId } }
                : s.sessionChoice,
        }));
        /**
         * Tell the account where this conversation lives.
         *
         * Fire and forget, never awaited: this machine already has the thread,
         * and the only thing at stake is whether the person's OTHER devices can
         * find it. A directory that is briefly stale is a much smaller problem
         * than a reply that waits on a call to a third service.
         */
        void window.studio?.recordSession({
          // The agent's REGISTERED name, not this app's id for it: the directory
          // is shared with the phone and the terminal client, which know the
          // agent by name. Recording the id here meant each device only ever
          // saw its own rows and "continue on your phone" silently never did.
          agent: get().agents.find((a) => a.id === agentId)?.registeredName ?? agentId,
          sessionId: res.sessionId ?? "",
          label: agentId,
          lastMessageAt: Date.now(),
          lastMessagePreview: (res.reply ?? "").slice(0, 200),
        });
        refreshListIfShown(get, agentId);
        if (thread) void get().loadThread(agentId);
        if (res.reply) {
          if (!res.askedQuestion) retireStaleQuestions(get, set, agentId);
          upsertBlock(get, set, agentId, bubbleId, res.reply);
          alertIfAway(get, agentId, get().agents.find((a) => a.id === agentId)?.name ?? "An agent", res.reply);
        } else if (!res.askedQuestion) {
          upsertBlock(get, set, agentId, bubbleId, "(the agent returned no text for this turn)");
        }
      })
      .catch((e: unknown) => {
        // The conversation this belonged to has been retired. Saying anything
        // now would blame the current conversation for a failure that happened
        // in one the person already walked away from.
        if (sentAtGeneration !== currentGeneration(agentId)) return;
        upsertBlock(get, set, agentId, bubbleId, e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        // Only THIS turn's flight is released. A turn that settles after Stop
        // must not release, or disarm, a newer turn running in its place.
        const mine = (get().inflight[agentId]?.streamId ?? streamId) === streamId;
        set((s) => {
          const rest = { ...s.streaming };
          delete rest[streamId];
          if (!mine) return { streaming: rest };
          const flight = { ...s.inflight };
          delete flight[agentId];
          return { streaming: rest, inflight: flight, activity: { ...s.activity, [agentId]: null } };
        });
        // Keep the owner mapping briefly: a late event that arrives after the
        // response is exactly what this whole change is about.
        if (mine) disarmDeadMan(agentId);
        setTimeout(() => streamOwners.delete(streamId), 30_000);
        get().persist();
        flushQueue(get, agentId);
        // The agent may have just changed itself — a new routine, a channel, a
        // skill. Notice it without the person having to refresh.
        refreshAgentInfoAcrossRestart(get, agentId);
      });
  },

  patchRoom: (roomId, patch) => {
    set((s) => ({ rooms: s.rooms.map((r) => (r.id === roomId ? { ...r, ...patch } : r)) }));
    if ("name" in patch || "pinned" in patch || "policy" in patch) {
      void window.studio?.saveRoom({
        id: roomId,
        ...("name" in patch ? { name: patch.name ?? null } : {}),
        ...("pinned" in patch ? { pinned: patch.pinned ?? null } : {}),
        ...("policy" in patch ? { policy: patch.policy } : {}),
      });
    }
    get().persist();
  },

  setRoomPolicy: (roomId, policy) => {
    set((s) => ({ rooms: s.rooms.map((r) => (r.id === roomId ? { ...r, policy } : r)) }));
    void window.studio?.saveRoom({ id: roomId, policy });
    get().persist();
  },

  stopRoom: (roomId) => {
    const room = get().rooms.find((r) => r.id === roomId);
    if (!room) return;
    for (const memberId of room.memberIds) {
      const key = `${roomId}::${memberId}`;
      const live = get().inflight[key];
      const agent = get().agents.find((a) => a.id === memberId);
      if (live?.sessionId && agent?.url && window.studio) {
        void window.studio
          .cancelTurn({ url: agent.url, sessionId: live.sessionId, turnId: live.turnId })
          .catch(() => undefined);
      }
      disarmDeadMan(key);
      set((s) => {
        const flight = { ...s.inflight };
        delete flight[key];
        // Anything still waiting on this member is dropped too: stop means
        // stop, not "stop this one and start the next".
        const queue = { ...s.roomQueue };
        delete queue[key];
        return { inflight: flight, roomQueue: queue };
      });
    }
    set((s) => ({ activity: { ...s.activity, [roomId]: null } }));
  },

  stopTurn: (agentId) => {
    const live = get().inflight[agentId];
    const agent = get().agents.find((a) => a.id === agentId);
    if (!live || !window.studio) return;

    if (live.sessionId && agent?.url) {
      void window.studio
        .cancelTurn({ url: agent.url, sessionId: live.sessionId, turnId: live.turnId })
        .catch(() => undefined);
    }

    // Release the composer here, without waiting to hear back. Cancellation is a
    // request to a runtime that may be gone, and pressing stop must always give
    // the user their input back — a stop button that can itself hang is not a
    // stop button. The stream's own cleanup is idempotent when it arrives.
    disarmDeadMan(agentId);
    set((s) => {
      const flight = { ...s.inflight };
      delete flight[agentId];
      return { inflight: flight, activity: { ...s.activity, [agentId]: null } };
    });
    flushQueue(get, agentId);
  },

  endConversation: (agentId, sessionId) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!agent?.url || !window.studio || !sessionId) return;
    const url = agent.url;
    // Drop the local handles first, when it is the thread on screen. Even if
    // the agent cannot retire the session (its owner may already be gone), the
    // next message must not be posted into the session that was stuck — that
    // is the whole point of ending it.
    if (get().sessions[agentId] === sessionId) {
      disarmDeadMan(agentId);
      set((s) => ({ inflight: { ...s.inflight, [agentId]: undefined } }));
      leaveForNewConversation(get, set, agentId, sessionId);
    }
    console.log(`[sessions] ending ${agentId} ${sessionId.slice(0, 18)} (confirmed)`);
    // Nothing is destroyed if this fails — the thread stays alive on the agent
    // — but it must not fail silently.
    void window.studio
      .resetSession({ url, sessionId })
      .then(() => {
        // Known ended from here, before the agent is asked again: a thread
        // reopened in the meantime must already be read-only.
        set((st) => {
          const known = st.threadIndex[agentId]?.[sessionId];
          if (!known) return {};
          return {
            threadIndex: { ...st.threadIndex, [agentId]: { ...st.threadIndex[agentId], [sessionId]: { ...known, status: "ended" } } },
          };
        });
        refreshListIfShown(get, agentId);
      })
      .catch((error: unknown) =>
        console.log(`[sessions] ending ${agentId} ${sessionId.slice(0, 18)} failed: ${(error as Error)?.message ?? String(error)}`),
      );
  },

  archiveThread: (agentId, sessionId) => {
    const archived = get().prefs[agentId]?.archived ?? [];
    if (archived.includes(sessionId)) return;
    set((st) => ({ prefs: { ...st.prefs, [agentId]: { ...st.prefs[agentId], archived: [...archived, sessionId] } } }));
    get().persist();
  },
  unarchiveThread: (agentId, sessionId) => {
    const archived = get().prefs[agentId]?.archived ?? [];
    if (!archived.includes(sessionId)) return;
    set((st) => ({
      prefs: { ...st.prefs, [agentId]: { ...st.prefs[agentId], archived: archived.filter((id) => id !== sessionId) } },
    }));
    get().persist();
  },

  answerQuestion: (agentId, blockId, answer) => {
    const block = (get().conversations[agentId] ?? []).find((b) => b.id === blockId);
    if (!block || block.kind !== "question") return;

    // A card may name what was chosen in its own words; a vault answer in
    // particular carries an item id the person should never see as "their answer".
    const label =
      answer.label ??
      answer.text ??
      block.options?.find((o) => o.id === answer.optionId)?.label ??
      answer.optionId ??
      "";

    set((s) => ({
      conversations: {
        ...s.conversations,
        [agentId]: (s.conversations[agentId] ?? []).map((b) =>
          b.id === blockId && b.kind === "question"
            ? { ...b, answered: label, ...(answer.optionId ? { answeredOption: answer.optionId } : {}) }
            : b,
        ),
      },
    }));
    get().persist();

    const agent = get().agents.find((a) => a.id === agentId);
    if (!window.studio || !agent?.url) return;

    // A permission prompt on an agent that runs on Claude Code. 404 means it was
    // answered somewhere else first; the next read takes the card away either way.
    const approvalId = agent.kind === "claude" ? approvalIdOf(blockId) : null;
    if (approvalId) {
      void window.studio
        .claude({ url: agent.url, path: `/approvals/${approvalId}`, method: "POST", body: { allow: answer.optionId === "allow" } })
        .then((res) => {
          if (!res.ok) console.log(`[claude] approval ${approvalId}: ${res.status}`);
        });
      return;
    }

    /**
     * A routine's question. Its run is a background session of its own, so
     * the answer goes there, through the thread route that checks it reported
     * to this person. The run carries on out of sight, and what it finally
     * says arrives in the thread as a report.
     */
    if (block.runSessionId) {
      const runSessionId = block.runSessionId;
      void window.studio
        .manage({
          url: agent.url,
          path: "/thread/respond",
          body: { sessionId: runSessionId, inputResponses: [{ requestId: block.requestId, optionId: answer.optionId, text: answer.text }] },
        })
        .then((res) => {
          if (res.ok) {
            // The run usually answers within seconds; the regular tick covers the rest.
            setTimeout(() => void get().loadThread(agentId), 8_000);
            return;
          }
          set((s) => ({
            conversations: {
              ...s.conversations,
              [agentId]: (s.conversations[agentId] ?? []).map((b) => (b.id === blockId && b.kind === "question" ? { ...b, answered: undefined, answeredOption: undefined } : b)),
            },
          }));
          upsertBlock(get, set, agentId, `a${Date.now()}`, "That answer did not reach the routine. Try again in a moment.");
        });
      return;
    }

    const at = Date.now();
    const streamId = `s${at}`;
    const bubbleId = `a${at}`;
    ensureListeners(get, set);
    streamOwners.set(streamId, agentId);
    set((s) => ({ inflight: { ...s.inflight, [agentId]: { streamId } } }));
    armDeadMan(get, set, agentId);

    const sentAtGeneration = currentGeneration(agentId);
    void window.studio
      .send({
        url: agent.url,
        // No new message: this turn resumes on the answer alone.
        text: "",
        sessionId: get().sessions[agentId],
        streamIndex: get().streamIndexes[agentId],
        inputResponses: [
          { requestId: block.requestId, optionId: answer.optionId, text: answer.text },
        ],
        streamId,
      })
      .then((res) => {
        // As in send: the chat has left this thread (KYB-649).
        if (sentAtGeneration !== currentGeneration(agentId)) return;
        set((s) => ({
          sessions: { ...s.sessions, [agentId]: res.sessionId },
          streamIndexes: { ...s.streamIndexes, [agentId]: res.streamIndex },
        }));
        if (res.reply) {
          if (!res.askedQuestion) retireStaleQuestions(get, set, agentId);
          upsertBlock(get, set, agentId, bubbleId, res.reply);
        } else if (!res.askedQuestion) {
          upsertBlock(get, set, agentId, bubbleId, "(the agent returned no text for this turn)");
        }
      })
      .catch((e: unknown) => {
        if (sentAtGeneration !== currentGeneration(agentId)) return;
        upsertBlock(get, set, agentId, bubbleId, e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        const mine = (get().inflight[agentId]?.streamId ?? streamId) === streamId;
        if (mine) {
          set((s) => {
            const flight = { ...s.inflight };
            delete flight[agentId];
            return { activity: { ...s.activity, [agentId]: null }, inflight: flight };
          });
          disarmDeadMan(agentId);
        }
        setTimeout(() => streamOwners.delete(streamId), 30_000);
        get().persist();
        flushQueue(get, agentId);
      });
  },

  patchAgent: (id, patch) => {
    set((s) => ({
      agents: s.agents.map((a) => (a.id === id ? { ...a, ...patch } : a)),
      // Only the fields a person chooses. Status, previews, and unread counts
      // are observations about the world and must not survive a relaunch.
      prefs: {
        ...s.prefs,
        [id]: {
          ...s.prefs[id],
          ...("name" in patch ? { name: patch.name } : {}),
          ...("pinned" in patch ? { pinned: patch.pinned } : {}),
          ...("hidden" in patch ? { hidden: patch.hidden } : {}),
          ...("notifications" in patch ? { notifications: patch.notifications } : {}),
          ...("accent" in patch ? { accent: patch.accent } : {}),
          ...("avatar" in patch ? { avatar: patch.avatar } : {}),
          ...("voice" in patch ? { voice: patch.voice } : {}),
        },
      },
    }));
    get().persist();

    // The picture, the name, the colour, the arrangement and the voice are the
    // account's, not this machine's: the phone draws the same list and speaks in
    // the same voice. Sent as a patch — absent leaves a field alone, null clears
    // it — so changing one never clobbers another chosen elsewhere.
    //
    // Every field sent below must also appear in this condition. "voice" was
    // added to the payload but not to the gate, so a voice-only change never
    // entered this block and never left the Mac at all.
    if ("name" in patch || "accent" in patch || "avatar" in patch || "pinned" in patch || "hidden" in patch || "voice" in patch) {
      const agent = get().agents.find((a) => a.id === id);
      if (agent) {
        void window.studio?.saveAgentProfile({
          agent: agent.registeredName ?? agent.name,
          ...("name" in patch ? { displayName: patch.name?.trim() || null } : {}),
          ...("accent" in patch ? { accent: patch.accent ?? null } : {}),
          ...("avatar" in patch ? { avatar: patch.avatar ?? null } : {}),
          ...("pinned" in patch ? { pinned: patch.pinned ?? null } : {}),
          ...("hidden" in patch ? { hidden: patch.hidden ?? null } : {}),
          ...("voice" in patch ? { voice: patch.voice ?? null } : {}),
        });
      }
    }
  },

  loadCatalog: async (agentId) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!window.studio || !agent?.url) return;
    set({ manageError: null });
    const res = await window.studio.manage({ url: agent.url, path: "/catalog" });
    if (!res.ok) {
      set({
        manageError:
          res.status === 440
            ? "Your sign-in expired and could not be renewed. Sign out and back in."
            : res.status === 401
              ? "This agent did not accept your sign-in. You may not have a grant for it."
              : `The agent's management routes answered ${res.status}.`,
      });
      return;
    }
    const data = res.data as {
      catalog?: { items?: { name: string; title?: string; description?: string }[] };
      installed?: string[];
      writable?: boolean;
      reason?: string | null;
    };
    set((s) => ({
      catalog: {
        ...s.catalog,
        [agentId]: {
          items: data.catalog?.items ?? [],
          installed: data.installed ?? [],
          writable: Boolean(data.writable),
          reason: data.reason ?? null,
        },
      },
    }));
  },

  install: async (agentId, item) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!window.studio || !agent?.url) return;
    set({ installing: item, manageError: null });
    try {
      const res = await window.studio.manage({
        url: agent.url,
        path: "/install",
        body: { item },
      });
      const data = (res.data ?? {}) as { ok?: boolean; error?: string; output?: string; note?: string };
      if (!res.ok || !data.ok) {
        // Show the agent's own output. An install failure is usually npm saying
        // something specific, and hiding it behind "install failed" wastes the
        // one piece of information that would fix it.
        set({
          manageError:
            data.error ??
            `Install failed${data.output ? `: ${data.output.slice(-400)}` : "."}`,
        });
        return;
      }
      // The agent is restarting; give it a moment before asking what it has now.
      await new Promise((r) => setTimeout(r, 6000));
      await get().loadCatalog(agentId);
      await get().loadAgentInfo(agentId);
    } finally {
      set({ installing: null });
    }
  },

  createSchedule: async (agentId, input) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!window.studio || !agent?.url) return false;
    set({ manageError: null });
    const res = await window.studio.manage({
      url: agent.url,
      path: "/schedule",
      body: input,
    });
    const data = (res.data ?? {}) as { ok?: boolean; error?: string; output?: string };
    if (!res.ok || !data.ok) {
      set({ manageError: data.error ?? `Could not create the routine (${res.status}).` });
      return false;
    }
    await new Promise((r) => setTimeout(r, 6000));
    await get().loadAgentInfo(agentId);
    return true;
  },

  deleteSchedule: async (agentId, name) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!window.studio || !agent?.url) return false;
    set({ manageError: null });
    const res = await window.studio.manage({
      url: agent.url,
      path: "/schedule/delete",
      body: { name },
    });
    const data = (res.data ?? {}) as { ok?: boolean; error?: string };
    if (!res.ok || !data.ok) {
      set({ manageError: data.error ?? `Could not remove the routine (${res.status}).` });
      return false;
    }
    // The agent restarts after a schedule change; wait before asking again.
    await new Promise((r) => setTimeout(r, 6000));
    await get().loadAgentInfo(agentId);
    return true;
  },

  setWorkspace: (agentId, path) => {
    set((s) => ({ workspaces: { ...s.workspaces, [agentId]: path ?? undefined } }));
    saveFile(get, set, "workspaces.json", get().workspaces);
  },

  chooseWorkspace: async (agentId) => {
    const path = await window.studio?.pickFolder();
    if (path) get().setWorkspace(agentId, path);
  },

  /**
   * Rehydrate from disk. Called on launch AND after signing in — signing in
   * used to skip it, so a fresh login started empty and the next completed turn
   * saved that emptiness over the real history.
   */
  restore: async () => {
    if (!window.studio) return;
    const saved = await window.studio.loadState<{
      conversations: Record<string, Block[]>;
      sessions: Record<string, string | undefined>;
      streamIndexes: Record<string, number | undefined>;
      prefs: State["prefs"];
      rooms: Room[];
      sessionChoice?: State["sessionChoice"];
      goneSessions?: State["goneSessions"];
      threadCopy?: State["threadCopy"];
      keepsThread?: State["keepsThread"];
    }>("conversations.json");
    if (saved?.rooms) set({ rooms: saved.rooms });
    if (saved?.prefs && !saved?.conversations) set({ prefs: saved.prefs });
    if (saved?.conversations) {
      set({
        conversations: saved.conversations,
        sessions: saved.sessions ?? {},
        sessionChoice: saved.sessionChoice ?? {},
        goneSessions: saved.goneSessions ?? {},
        threadCopy: saved.threadCopy ?? {},
        keepsThread: saved.keepsThread ?? {},
        streamIndexes: saved.streamIndexes ?? {},
        prefs: saved.prefs ?? {},
        rooms: saved.rooms ?? [],
      });
    }
    const ws = await window.studio.loadState<Record<string, string>>("workspaces.json");
    if (ws) set({ workspaces: ws });
    // The directory is NOT read here. Here is before the agents have loaded,
    // and a row matched against no agents is silently skipped (KYB-643);
    // `signedIn` reads it once they have.
  },

  /** Write the transcript now. Cheap, and called at every point worth surviving. */
  persist: () => {
    saveFile(get, set, "conversations.json", {
      conversations: get().conversations,
      sessions: get().sessions,
      streamIndexes: get().streamIndexes,
      prefs: get().prefs,
      rooms: get().rooms,
      sessionChoice: get().sessionChoice,
      goneSessions: get().goneSessions,
      threadCopy: get().threadCopy,
      keepsThread: get().keepsThread,
    });
  },

  bootstrap: async () => {
    if (!window.studio) {
      // The bridge is missing. Do NOT quietly show fixtures — that renders a
      // fully populated app backed by nothing, which is indistinguishable from
      // a working one until the user tries to send a message.
      set({
        authState: "signed-out",
        authError:
          "The app bridge did not load, so Studio cannot reach the control plane. This is a packaging fault, not a sign-in problem.",
      });
      return;
    }
    try {
      const session = await window.studio.session();
      if (!session) {
        set({ authState: "signed-out" });
        return;
      }
      set({
        authState: "signed-in",
        account: { email: session.email, orgName: session.orgName },
      });

      // Restore before touching the network, so reopening shows the
      // conversation immediately rather than an empty window that fills in later.
      await signedIn(get, set);
    } catch (e) {
      set({ authState: "signed-out", authError: e instanceof Error ? e.message : String(e) });
    }
  },

  refreshAgents: async () => {
    if (!window.studio) return;
    // Which control plane this actually is. Held as a constant, the account menu
    // went on naming ours after the app had been pointed somewhere else.
    void window.studio.controlPlane().then((cp) => set({ issuer: cp.url.replace(/^https?:\/\//, "") }));
    // KYB-643: which sign-in this list belongs to, recorded only if that
    // sign-in is still current when it lands. KYB-644 drops a stale list
    // before it is written, so the check in `loadedFor` is a second guard,
    // kept for any await later added between the list and the tag.
    const generation = signInGeneration;
    const loadedFor = (): void => {
      if (generation !== signInGeneration) return;
      agentsGeneration = generation;
      // KYB-669: the last load for this sign-in succeeded, so nothing retries.
      agentsFailedGeneration = -1;
    };
    try {
      const remote = await window.studio.listAgents();
      // KYB-644: a list asked for under a sign-in that has since ended belongs
      // to that account. Written here, it would replace the next account's
      // agents, carry the old account's profile choices up under the new
      // sign-in, and keep the new sign-in's tag, so nothing would correct it.
      // Every write below comes after this; an await added before one of them
      // needs the same check after it.
      if (generation !== signInGeneration) {
        console.log("[agents] stale agent list dropped: the sign-in changed while it loaded");
        return;
      }
      if (remote.length === 0) {
        // An honest empty state. Keeping the fixtures here would show a
        // customer three agents they do not have.
        set({
          agents: [],
          authError:
            "No agents are granted to your account yet. Register one in the control plane, or ask an admin for a grant.",
        });
        loadedFor();
        return;
      }
      // Keep local presentation (accent, pin) but let the control plane own the
      // set: an agent whose grant was revoked must disappear from the sidebar.
      const palette = ["#2ec4a6", "#f0883e", "#7c6cf0", "#4f9cf0", "#e0609a"];
      const existing = new Map(get().agents.map((a) => [a.id, a]));
      set({
        // A list that loaded after a failure (KYB-669) must not leave the
        // failure's sentence behind for the next empty state to show.
        authError: null,
        agents: remote.map((r, i) => {
          const prior = existing.get(r.id);
          const chosen = get().prefs[r.id] ?? {};
          // The account's choice — picture, name, colour — wins over this
          // machine's, because it is the one the phone also sees. A null in
          // it means "cleared somewhere", and this machine follows. Only when
          // the account has never chosen do the local prefs apply.
          const profile = r.profile ?? null;
          return {
            id: r.id,
            registeredName: r.name,
            // The user's name for it, if they gave one. The control plane's
            // name is the default, not the authority.
            name: (profile ? profile.displayName : chosen.name) ?? r.name,
            url: r.url ?? "",
            peers: r.peers ?? [],
            accent:
              (profile ? profile.accent : chosen.accent) ??
              prior?.accent ??
              palette[i % palette.length] ??
              "#2ec4a6",
            // Restored on every refresh, like the name and the accent. Left out,
            // a picture would survive a relaunch and then vanish the next time
            // the agent list synced — which reads as the app losing it at
            // random rather than as a missing line here.
            avatar: (profile ? profile.avatar : chosen.avatar ?? prior?.avatar) ?? undefined,
            pinned: (profile ? profile.pinned : chosen.pinned) ?? prior?.pinned ?? undefined,
            hidden: (profile ? profile.hidden : chosen.hidden) ?? prior?.hidden ?? undefined,
            unread: prior?.unread,
            notifications: chosen.notifications ?? prior?.notifications ?? true,
            voice: (profile ? profile.voice : chosen.voice ?? prior?.voice) ?? undefined,
            // "unknown" until something asks the agent itself. Holding an
            // address is not being alive, and calling it "online" here is what
            // made a registration whose machine was long gone look healthy.
            status: (r.hasUrl ?? r.reachable) ? (prior?.status ?? "unknown") : "offline",
            kind: prior?.kind,
            title: prior?.title,
            description: prior?.description,
            lastMessageAt: prior?.lastMessageAt,
            lastMessagePreview: (r.hasUrl ?? r.reachable)
              ? prior?.lastMessagePreview
              : "Registered, but no URL on file in the control plane.",
          };
        }),
        // Stay where the person is. This used to be `remote[0]?.id ?? current`,
        // which ran on EVERY refresh — including the explicit "Refresh agents"
        // menu item — and threw you into the first agent in the control plane's
        // list, out of whatever conversation or room you were reading.
        activeAgentId: (() => {
          const current = get().activeAgentId;
          if (current && (isRoomId(current) || remote.some((r) => r.id === current))) return current;
          return remote[0]?.id ?? current;
        })(),
      });

      // Choices made on this machine before the account could hold them are
      // carried up once, so a picture chosen last month is on the phone today.
      for (const r of remote) {
        const chosen = get().prefs[r.id] ?? {};
        const carry: Parameters<NonNullable<typeof window.studio>["saveAgentProfile"]>[0] = { agent: r.name };
        let send = false;

        // An agent with no profile at all is seeded from this machine.
        if (!r.profile) {
          if (chosen.name) { carry.displayName = chosen.name; send = true; }
          if (chosen.accent) { carry.accent = chosen.accent; send = true; }
          if (chosen.avatar) { carry.avatar = chosen.avatar; send = true; }
          if (chosen.pinned != null) { carry.pinned = chosen.pinned; send = true; }
          if (chosen.hidden != null) { carry.hidden = chosen.hidden; send = true; }
        }

        // Voice is newer than the profile itself, so an agent that already HAS a
        // profile can still be missing it — which is every agent, since names and
        // pictures synced long ago. Gating the whole carry-up on "no profile yet"
        // meant a voice chosen on this Mac could never reach the account, and the
        // phone went on speaking in the default.
        if (!r.profile?.voice && chosen.voice) { carry.voice = chosen.voice; send = true; }

        if (send) void window.studio.saveAgentProfile(carry);
      }

      loadedFor();

      // Rooms need the agent list to map names to ids, so they come after it.
      void get().refreshRooms();

      // Then ask the agents themselves. Deliberately after the list is already
      // on screen and deliberately not awaited into it: liveness is worth
      // showing, never worth making someone wait for, and one unreachable host
      // must not hold up the whole sidebar behind its timeout.
      void get().refreshLiveness();
    } catch (e) {
      // KYB-669: in words, not Electron's IPC wrapping of the exception. The
      // raw message goes to the log. Nothing here retries: the cross-device
      // refresh does, until a load for this sign-in succeeds.
      console.warn("[agents] could not load the agent list:", e instanceof Error ? e.message : String(e));
      // A failure that lands after its sign-in ended says nothing about the
      // next one, and must not put "Retrying…" on the sign-in screen.
      if (generation !== signInGeneration) return;
      agentsFailedGeneration = generation;
      // "Not signed in." is usually an expired token whose refresh could not
      // reach the network. Only a session the main process has dropped is a
      // sign-in that has really ended (see agentsLoadError).
      const sessionStored = isNotSignedIn(e) ? Boolean(await window.studio.session().catch(() => null)) : true;
      if (generation !== signInGeneration) return;
      set({ authError: agentsLoadError(e, { sessionStored }) });
    }
  },

  /**
   * Ask every agent with an address whether it is answering.
   *
   * The control plane can only say whether it holds a URL, and this app used to
   * render that as "online" — so an agent whose machine had been deleted looked
   * exactly like a healthy one. Only a client sitting where the user sits can
   * tell the difference, so it asks.
   */
  refreshLiveness: async () => {
    if (!window.studio) return;
    const targets = get()
      .agents.filter((a) => a.url)
      .map((a) => ({ id: a.id, url: a.url as string }));
    await Promise.all(
      targets.map(async ({ id, url }) => {
        // A main process without the probe (or one that answers nothing) is asked the old way.
        const probed = await window.studio!.agentProbe?.(url).catch(() => undefined);
        const { live, kind } = probed ?? { live: await window.studio!.agentHealth(url), kind: undefined };
        set((s) => ({
          agents: s.agents.map((a) =>
            a.id === id ? { ...a, status: live ? "online" : "offline", ...(kind ? { kind } : {}) } : a,
          ),
        }));
        // Learned only now that it runs on Claude Code: if it is the one on screen, read
        // its conversation in place of the eve path select() took.
        if (kind === "claude" && get().activeAgentId === id) watchClaude(get, set, id);
      }),
    );
  },

  loadAgentInfo: async (agentId) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!window.studio || !agent?.url || agent.kind === "claude") return;
    const raw = await window.studio.agentInfo(agent.url);
    if (!raw) return;
    // Flatten eve's nested payload once, here, so no component has to know its
    // shape — and so a change in that shape breaks one function, not five views.
    const info = summarize(raw);
    // The bridges beside the agent that eve does not know about. A workspace
    // surface is as much a channel as Slack is, and without this the panel
    // called an agent answering in a workspace all day "reachable only
    // through this app". Read from the management routes; absent when the
    // agent has none.
    const surfaces = await window.studio.manage({ url: agent.url, path: "/surfaces" });
    const extra = (surfaces.ok ? (surfaces.data as { surfaces?: { name: string; detail: string; live: boolean; conversations?: number }[] }).surfaces ?? [] : []).map((x) => ({
      name: x.name,
      urlPath: `${x.detail}${x.conversations ? ` · ${x.conversations} conversation${x.conversations === 1 ? "" : "s"}` : ""}${x.live ? "" : " · not answering"}`,
      live: x.live,
    }));
    info.channels = [...info.channels, ...extra];
    void get().loadComputer(agentId);

    /**
     * The agent's conversations, and which one this chat shows.
     *
     * Routines deliver into the agent's own canonical thread. This side used to
     * ADOPT that thread as the chat, so the person's conversation was replaced
     * by a feed of reminders on every refresh, and everything they had said
     * before was still on disk but nowhere on screen. Now the canonical thread
     * is listed as the routines feed, and the chat only picks a thread when it
     * has none: the newest live conversation a person actually had.
     */
    // Always All, as before KYB-646: which thread the chat adopts must not
    // depend on how the drawer happens to be filtered. Under Active, `alive=1`
    // reaches past the 60 newest and could adopt an older live thread that
    // All would never have offered.
    const listed = await get().loadSessions(agentId, "all");
    // Not over a new conversation the person started (KYB-649): with nothing
    // held, this would otherwise fill it with the newest live thread — which,
    // while KYB-645 stands, can be a Buzz conversation labelled "chat".
    const fresh = get().sessionChoice[agentId]?.sessionId === null;
    // An agent that keeps the person's thread names the session itself.
    await get().loadThread(agentId);
    // Not on an agent known to keep one thread, even when `/thread` has not
    // answered this launch: its chat is the thread, which names its own
    // session, and with nothing held the screen is the thread's transcript,
    // the only copy once its conversation has ended (KYB-662). The same rule
    // as the directory sync.
    if (!keepsOneThread(get(), agentId) && !get().sessions[agentId] && !fresh) {
      const newest = listed.find((x) => x.surface === "chat" && x.status === "alive");
      if (newest) {
        console.log(`[sessions] ${agentId}: no thread held; adopted the newest live chat thread ${newest.id.slice(0, 18)}`);
        set((st) => {
          const streamIndexes = { ...st.streamIndexes };
          delete streamIndexes[agentId];
          return { sessions: { ...st.sessions, [agentId]: newest.id }, conversations: { ...st.conversations, [agentId]: [] }, streamIndexes };
        });
        await get().hydrate(agentId);
      }
    }
    set((s) => ({
      details: { ...s.details, [agentId]: info },
      models: info.model ? { ...s.models, [agentId]: info.model } : s.models,
    }));
  },

  cancelSignIn: async () => {
    // Clears the error too: abandoning a wait is a choice, not a fault, and
    // leaving "sign-in cancelled" on screen reads as something going wrong.
    await window.studio?.cancelSignIn();
    set({ authError: null });
  },

  signIn: async (onCode) => {
    if (!window.studio) return false;
    const attempt = ++signInAttempt;
    set({ authError: null });
    try {
      const { userCode, verificationUri } = await window.studio.signIn();
      onCode(userCode, verificationUri);
      const session = await window.studio.awaitSignIn();
      const was = get().authState;
      set({
        authState: "signed-in",
        account: { email: session.email, orgName: session.orgName },
        authError: null,
      });
      // Once per sign-in: a refusal below may already have adopted it.
      if (was !== "signed-in") await signedIn(get, set);
      return true;
    } catch (e) {
      // Main holds a session, so this attempt has nothing to do (KYB-681).
      // Usually another attempt has already signed the screen in; if not, the
      // session main holds is the truth, and the screen adopts it rather than
      // showing a sign-in that cannot proceed.
      if (isAlreadySignedIn(e)) {
        if (get().authState === "signed-in") return false;
        const held = await window.studio.session();
        if (held && get().authState !== "signed-in") {
          set({
            authState: "signed-in",
            account: { email: held.email, orgName: held.orgName },
            authError: null,
          });
          await signedIn(get, set);
          return true;
        }
        return false;
      }
      // In words, not Electron's IPC wrapping of the exception (KYB-679). A
      // cancellation travels as an error because that is how an abandoned
      // await unwinds; it is not one, so it is neither shown nor logged. The
      // raw message goes to the log, with a leading `[` so the main process
      // forwards it to the terminal.
      const shown = signInError(e);
      if (shown !== null) console.warn("[auth] sign-in failed:", e instanceof Error ? e.message : String(e));
      if (attempt === signInAttempt) set({ authError: shown });
      return false;
    }
  },

  signOut: async () => {
    // Persist first, and keep the transcript. Signing out ends a SESSION, not a
    // history — the eve session ids are dropped because they will not resume,
    // but what was said stays and reappears on the next sign-in.
    get().persist();
    // End this sign-in's directory gate: a first message still waiting on it
    // is not sent, and a pass still running does not settle the next one.
    signInGeneration += 1;
    settleDirectory();
    await window.studio?.signOut();
    // `authError` is also what the sign-in screen shows. A sentence about this
    // sign-in's agent list ("Retrying…") is not true of the next one.
    set({ authState: "signed-out", account: null, sessions: {}, streamIndexes: {}, directoryLoading: false, authError: null });
  },
}));

// ---------------------------------------------------------------------------
// Agents that run on Claude Code (shared/claudeThread.ts).
//
// The agent keeps one conversation of its own, and this app is a window onto it: the
// conversation shown is whatever the agent's latest read says, plus this device's own
// messages it has not recorded yet. One long-poll loop runs while the agent is on screen.

type StoreGet = () => State;
type StoreSet = (partial: Partial<State> | ((s: State) => Partial<State>)) => void;

function isClaude(get: StoreGet, agentId: string): boolean {
  return get().agents.find((a) => a.id === agentId)?.kind === "claude";
}

/** The generation of each agent's loop; a newer one (or leaving the agent) ends the older. */
const claudeLoops = new Map<string, number>();

function applyClaude(get: StoreGet, set: StoreSet, agentId: string, thread: ClaudeThread): void {
  set((s) => {
    const blocks = claudeBlocks(thread, s.conversations[agentId] ?? []);
    const last = [...blocks].reverse().find((b): b is Extract<Block, { kind: "text" }> => b.kind === "text");
    return {
      conversations: { ...s.conversations, [agentId]: blocks },
      activity: { ...s.activity, [agentId]: claudeActivity(thread) },
      agents: s.agents.map((a) =>
        a.id === agentId && last ? { ...a, lastMessageAt: last.at, lastMessagePreview: last.text.slice(0, 200) } : a,
      ),
    };
  });
  get().persist();
}

function watchClaude(get: StoreGet, set: StoreSet, agentId: string): void {
  const generation = (claudeLoops.get(agentId) ?? 0) + 1;
  claudeLoops.set(agentId, generation);
  const current = (): boolean => claudeLoops.get(agentId) === generation && get().activeAgentId === agentId;
  void (async () => {
    let version = -1;
    let failures = 0;
    while (current()) {
      const agent = get().agents.find((a) => a.id === agentId);
      if (!agent?.url || !window.studio) break;
      const path = version < 0 ? "/thread?limit=150" : `/thread/wait?version=${version}&limit=150`;
      const res = await window.studio.claude({ url: agent.url, path, timeoutMs: 40_000 });
      if (!current()) break;
      const thread = res.ok ? readClaudeThread(res.data) : null;
      if (!thread) {
        failures += 1;
        const why = (res.data as { error?: unknown } | null)?.error;
        console.log(`[claude] ${agent.name}: read failed (${res.status}${typeof why === "string" ? `: ${why}` : ""})`);
        set((s) => ({ activity: { ...s.activity, [agentId]: null } }));
        if (failures >= 3) {
          set((s) => ({ agents: s.agents.map((a) => (a.id === agentId ? { ...a, status: "offline" } : a)) }));
        }
        version = -1;
        await new Promise((r) => setTimeout(r, Math.min(30_000, 2_000 * failures)));
        continue;
      }
      if (failures) set((s) => ({ agents: s.agents.map((a) => (a.id === agentId ? { ...a, status: "online" } : a)) }));
      failures = 0;
      version = thread.version;
      applyClaude(get, set, agentId, thread);
    }
    if (claudeLoops.get(agentId) === generation) claudeLoops.delete(agentId);
  })();
}

function sendClaude(get: StoreGet, set: StoreSet, agentId: string, text: string): void {
  const agent = get().agents.find((a) => a.id === agentId);
  if (!agent?.url || !window.studio || !text.trim()) return;
  const clientId = newClientId();
  const at = Date.now();
  set((s) => ({
    conversations: {
      ...s.conversations,
      [agentId]: [...(s.conversations[agentId] ?? []), { kind: "text", id: pendingBlockId(clientId), role: "user", text, at }],
    },
    activity: { ...s.activity, [agentId]: "Sending…" },
    agents: s.agents.map((a) => (a.id === agentId ? { ...a, lastMessageAt: at, lastMessagePreview: text.slice(0, 200) } : a)),
  }));
  get().persist();
  void window.studio
    .claude({ url: agent.url, path: "/messages", method: "POST", body: { text, clientId } })
    .then((res) => {
      if (res.ok) {
        if (!claudeLoops.has(agentId) && get().activeAgentId === agentId) watchClaude(get, set, agentId);
        return;
      }
      const why = (res.data as { error?: unknown } | null)?.error;
      const reason = typeof why === "string" ? why : `the agent answered ${res.status || "nothing"}`;
      set((s) => ({
        activity: { ...s.activity, [agentId]: null },
        conversations: {
          ...s.conversations,
          [agentId]: (s.conversations[agentId] ?? []).map((b) =>
            b.id === pendingBlockId(clientId) && b.kind === "text" ? { ...b, text: `${text}\n\n_Not sent: ${reason}_` } : b,
          ),
        },
      }));
    });
}
