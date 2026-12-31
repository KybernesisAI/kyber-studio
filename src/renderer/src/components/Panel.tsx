import type { ReactNode } from "react";
import { ComputerCard } from "./Computer";
import { VaultView } from "./Vault";
import { isImage, toAvatarDataUrl } from "../lib/avatarImage";
import { useEffect, useState, useRef } from "react";
import {
  DEFAULT_SPEC,
  FREQUENCIES,
  type ScheduleSpec,
  WEEKDAYS,
  describeCron,
  timeOptions,
  toCron,
} from "@/lib/schedule";
import {
  isDrawerPick,
  isRetired,
  keepsOneThread,
  threadFilterFor,
  useStore,
  type AgentSession,
  type PanelView,
  type ThreadFilter,
} from "@/lib/store";
import type { ArtifactSummary } from "@shared/artifacts";
import type { ThreadView } from "@shared/thread";
import type { LocalAction, LocalGrantView, LocalPermission } from "@shared/ipc";
import { Avatar, Icon, Toggle } from "./primitives";

/**
 * The agent panel: everything about THIS agent that is not the conversation.
 *
 * Every section here is read from the agent's own /eve/v1/info — its real
 * schedules, connections, channels, skills, tools, and subagents. Nothing is
 * seeded. Where the agent reports nothing, the panel says so; where we have not
 * asked yet, it says that instead. Those are different states and showing one
 * as the other is how a console starts lying to its operator.
 *
 * Editing is deliberately absent: eve exposes this information read-only, and a
 * Save button with nowhere to POST would be worse than no button.
 */

/**
 * Never throws.
 *
 * `new URL()` rejects anything that is not an absolute URL, and a control-plane
 * record can legitimately hold a bare host or a daemon endpoint. A panel must
 * not be able to take the whole renderer down because an agent was registered
 * with an odd URL — showing the raw value is a fine answer; a white window is
 * not.
 */
function hostOf(url?: string): string {
  if (!url) return "—";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function Head({
  title,
  onBack,
  onClose,
}: {
  title: string;
  onBack?: () => void;
  onClose(): void;
}): ReactNode {
  return (
    <div className="panel__head">
      {onBack ? (
        <button className="topbar__btn" onClick={onBack} style={{ WebkitAppRegion: "no-drag" } as never}>
          <Icon name="chevronLeft" />
        </button>
      ) : (
        <span style={{ width: 28 }} />
      )}
      <span className="panel__title">{title}</span>
      <button className="topbar__btn" onClick={onClose} style={{ WebkitAppRegion: "no-drag" } as never}>
        <Icon name="close" />
      </button>
    </div>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}): ReactNode {
  return (
    <>
      <div className="panel__section-head" style={{ marginTop: 20 }}>
        <span className="panel__section-title">{title}</span>
        {count != null ? <span className="muted">{count}</span> : null}
      </div>
      {children}
    </>
  );
}

function Row({
  icon,
  title,
  detail,
  onClick,
  active,
}: {
  icon: ReactNode;
  title: string;
  detail?: string;
  onClick?: () => void;
  active?: boolean;
}): ReactNode {
  const body = (
    <>
      <span className="routine-row__dot">{icon}</span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <div className="routine-row__name">{title}</div>
        {detail ? <div className="routine-row__when">{detail}</div> : null}
      </span>
    </>
  );
  const cls = `routine-row${active ? " routine-row--active" : ""}`;
  return onClick ? (
    <button className={cls} onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className={cls}>{body}</div>
  );
}

const SURFACE_LABEL: Record<string, string> = { chat: "Chat", routines: "Routines", imessage: "iMessage", buzz: "Buzz", api: "API" };

function whenShort(iso: string): string {
  const t = Date.parse(iso);
  if (!t) return "";
  const diff = Date.now() - t;
  const m = Math.round(diff / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} d ago`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * The compact entry in the drawer: the routines feed (one tap, it is the thing
 * people look for most) and a door to the full list. The list itself lives in
 * its own drawer so the overview stays an overview.
 */
function ConversationsEntry(): ReactNode {
  const { activeAgentId, sessions, agentSessions, sessionsFailed, threadIndex, routinesSessions, openSession, loadSessions, setPanel, prefs, threads } = useStore();
  const filter = threadFilterFor(prefs, activeAgentId);
  const list = asKnown(heldUnder(agentSessions[activeAgentId], filter), threadIndex[activeAgentId], filter);
  const failed = failedUnder(sessionsFailed[activeAgentId], filter);
  const current = sessions[activeAgentId];
  const routinesId = routinesSessions[activeAgentId];
  useEffect(() => {
    void loadSessions(activeAgentId);
  }, [activeAgentId, loadSessions]);
  const routines = list?.find((s) => s.id === routinesId || s.surface === "routines");
  const archived = new Set(prefs[activeAgentId]?.archived ?? []);
  const others = (list ?? []).filter((s) => s.id !== routines?.id && !archived.has(s.id));
  const thread = threads[activeAgentId];
  if (thread) return <ThreadEntry thread={thread} current={current} pastCount={list ? others.length : undefined} failed={failed} />;
  return (
    <Section title="Conversations">
      {routines ? (
        <Row
          icon={<Icon name="clock" size={14} />}
          title="Routines feed"
          detail={`${routines.routine ? `Last: ${routines.routine} · ` : ""}${whenShort(routines.updatedAt)}`}
          active={current === routines.id}
          onClick={() => {
            void openSession(activeAgentId, routines.id);
            setPanel("none");
          }}
        />
      ) : null}
      <Row
        icon={<Icon name="chevronRight" size={14} />}
        title="Show conversations"
        detail={
          list
            ? withStale(`${others.length} ${filter === "active" ? "active " : ""}thread${others.length === 1 ? "" : "s"} across this app, your phone and iMessage`, failed)
            : failed
              ? UNREACHABLE_ROW
              : "Loading…"
        }
        onClick={() => setPanel("conversations")}
      />
    </Section>
  );
}

/**
 * The door to the Artifacts drawer, under Conversations. It asks the agent
 * nothing until opened: the list is per person and fetched fresh there.
 */
function ArtifactsEntry(): ReactNode {
  const setPanel = useStore((s) => s.setPanel);
  return (
    <Section title="Artifacts">
      <Row
        icon={<Icon name="page" size={14} />}
        title="Show artifacts"
        detail="Pages and documents this agent made for you"
        onClick={() => setPanel("artifacts")}
      />
    </Section>
  );
}

/**
 * Every artifact this agent made for the signed-in person, newest first.
 *
 * The agent answers only with that person's own (and, for someone who manages
 * it, what its routines made), so this drawer shows exactly what its routes
 * return. Opening one uses the same viewer as a card in the conversation, at
 * its latest version.
 */
function ArtifactsView(): ReactNode {
  const { activeAgentId, agents, setPanel, openArtifact } = useStore();
  const agent = agents.find((a) => a.id === activeAgentId);
  const [state, setState] = useState<{ list?: ArtifactSummary[]; error?: string } | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    setState(null);
    if (!agent?.url) {
      setState({ error: "This agent has no address yet." });
      return;
    }
    void window.studio?.agentArtifacts({ url: agent.url }).then((r) => {
      if (live) setState(r.ok ? { list: r.artifacts ?? [] } : { error: r.error });
    });
    return () => {
      live = false;
    };
  }, [agent?.url, round]);

  return (
    <>
      <Head title="Artifacts" onBack={() => setPanel("overview")} onClose={() => setPanel("none")} />
      <div className="panel__body">
        <div className="panel__section-head">
          <span className="panel__section-title">Made for you</span>
          {state?.list ? <span className="muted" style={{ marginRight: 8 }}>{state.list.length}</span> : null}
          <button className="btn btn--small" disabled={!state} onClick={() => setRound((n) => n + 1)}>
            Refresh
          </button>
        </div>
        {!state ? <Empty loaded={false} none="" /> : null}
        {state?.error ? <div className="muted" style={{ padding: "2px 8px 6px" }}>{state.error}</div> : null}
        {state?.list && state.list.length === 0 ? (
          <Empty loaded none="Nothing yet. Ask for a report, a dashboard or a plan, and it lands here." />
        ) : null}
        {state?.list?.map((a) => (
          <Row
            key={a.id}
            icon={<Icon name="page" size={14} />}
            title={a.title}
            detail={[a.format === "markdown" ? "Document" : "Page", a.version > 1 ? `v${a.version}` : null, whenShort(a.updatedAt)]
              .filter(Boolean)
              .join(" · ")}
            onClick={() => {
              // The page opens over the conversation, which is under the drawer.
              openArtifact(activeAgentId, a.id, a.title);
              setPanel("none");
            }}
          />
        ))}
      </div>
    </>
  );
}

/** Whether the conversation on screen is the person's thread, not a past one opened to read. */
function onThread(thread: ThreadView, current: string | undefined): boolean {
  return !current || current === thread.current || thread.sessions.some((x) => x.id === current);
}

/**
 * The agent keeps one thread for this person: it is the conversation, on this
 * app and the phone, and routines report into it. Everything else (earlier
 * conversations, iMessage, Buzz) is there to read.
 */
function ThreadEntry({
  thread,
  current,
  pastCount,
  failed,
}: {
  thread: ThreadView;
  current: string | undefined;
  pastCount: number | undefined;
  failed: boolean;
}): ReactNode {
  const { activeAgentId, agents, openThread, startConversation, inflight, setPanel } = useStore();
  const name = agents.find((a) => a.id === activeAgentId)?.name ?? "this agent";
  const here = onThread(thread, current);
  const busy = Boolean(inflight[activeAgentId]);
  return (
    <Section title="Conversation">
      <Row
        icon={<Icon name="pin" size={14} />}
        title={`Your thread with ${name}`}
        detail={here ? "Open now. The same conversation on your phone; routines report here." : "Go back to it. Your next message goes there anyway."}
        active={here}
        onClick={() => {
          if (!here) void openThread(activeAgentId);
          setPanel("none");
        }}
      />
      <Row
        icon={<Icon name="plus" size={14} />}
        title="Start fresh"
        detail={busy ? "Wait for the current turn to finish" : "The agent sets aside what it was holding in mind. Everything said stays in your thread."}
        onClick={
          busy
            ? undefined
            : () => {
                startConversation(activeAgentId);
                setPanel("none");
              }
        }
      />
      <Row
        icon={<Icon name="chevronRight" size={14} />}
        title="Other conversations"
        detail={
          pastCount !== undefined
            ? withStale(`${pastCount} from before the thread, plus iMessage and Buzz, to read`, failed)
            : failed
              ? UNREACHABLE_ROW
              : "Loading…"
        }
        onClick={() => setPanel("conversations")}
      />
    </Section>
  );
}

/**
 * Every conversation this agent has had — this app's, the phone's, iMessage,
 * Buzz — in its own drawer. The chat shows one at a time; this is how you get
 * to the others, which until now sat on the agent's disk with no door.
 */
function ConversationsView(): ReactNode {
  const {
    agents,
    activeAgentId,
    sessions,
    agentSessions,
    sessionsFailed,
    threadIndex,
    routinesSessions,
    openSession,
    startConversation,
    loadSessions,
    inflight,
    setPanel,
    prefs,
    setThreadFilter,
    archiveThread,
    unarchiveThread,
    threads,
    openThread,
  } = useStore();
  // The agent keeps one thread for this person: there is no new one to start,
  // only a fresh start inside it.
  const oneThread = Boolean(threads[activeAgentId]);
  const filter = threadFilterFor(prefs, activeAgentId);
  const list = asKnown(heldUnder(agentSessions[activeAgentId], filter), threadIndex[activeAgentId], filter);
  const failed = failedUnder(sessionsFailed[activeAgentId], filter);
  const current = sessions[activeAgentId];
  const routinesId = routinesSessions[activeAgentId];
  const [showArchived, setShowArchived] = useState(false);
  // The thread an End confirmation was opened for, described as it was then.
  const [ending, setEnding] = useState<EndTarget | null>(null);
  useEffect(() => {
    void loadSessions(activeAgentId);
    setShowArchived(false);
    setEnding(null);
  }, [activeAgentId, loadSessions]);
  const archivedIds = prefs[activeAgentId]?.archived ?? [];
  const archived = new Set(archivedIds);
  // Archived is the person's choice, held here; ended is the agent's report.
  // Archiving hides a thread whatever its status, and ending never archives.
  const threadIds = new Set(threads[activeAgentId]?.sessions.map((x) => x.id) ?? []);
  const others = (list ?? []).filter((s) => s.id !== routinesId && s.surface !== "routines" && !archived.has(s.id) && !threadIds.has(s.id));
  const known = threadIndex[activeAgentId] ?? {};
  const toggleArchived = (): void => {
    // The archived list must name threads the current filter does not fetch —
    // an ended thread under Active — so it asks for all of them once.
    if (!showArchived) void loadSessions(activeAgentId, "all");
    setShowArchived(!showArchived);
  };
  const askEnd = (s: AgentSession): void => {
    const agentName = agents.find((a) => a.id === activeAgentId)?.name ?? "this agent";
    setEnding({
      agentId: activeAgentId,
      sessionId: s.id,
      agentName,
      thread: describeThread(useStore.getState(), activeAgentId, s.id),
      keepsScreen: endKeepsScreen(useStore.getState(), activeAgentId, s.id),
    });
  };
  const busy = Boolean(inflight[activeAgentId]);
  // The drawer lies over the conversation, so it gets out of the way of the
  // thread just picked rather than stepping back to the overview on top of it.
  const pick = (id: string) => {
    void openSession(activeAgentId, id);
    setPanel("none");
  };
  return (
    <>
      <Head title={oneThread ? "Other conversations" : "Conversations"} onBack={() => setPanel("overview")} onClose={() => setPanel("none")} />
      <div className="panel__body">
        {oneThread ? (
          <Row
            icon={<Icon name="pin" size={14} />}
            title="Back to your thread"
            detail="Reading one of these leaves your thread as it is. Your next message goes to your thread."
            active={onThread(threads[activeAgentId]!, current)}
            onClick={() => {
              void openThread(activeAgentId);
              setPanel("none");
            }}
          />
        ) : (
          <Row
            icon={<Icon name="plus" size={14} />}
            title="New conversation"
            detail={busy ? "Wait for the current turn to finish" : "Leaves this thread where it is; the next message starts a fresh one."}
            onClick={
              busy
                ? undefined
                : () => {
                    startConversation(activeAgentId);
                    setPanel("none");
                  }
            }
          />
        )}
        <div className="panel__section-head" style={{ marginTop: 16 }}>
          <span className="panel__section-title">{oneThread ? "Conversations" : "Threads"}</span>
          {list ? <span className="muted" style={{ marginRight: 8 }}>{others.length}</span> : null}
          <div className="thread-filter" role="group" aria-label="Which threads to show">
            {THREAD_FILTERS.map(([value, label]) => (
              <button
                key={value}
                className={`tab${filter === value ? " tab--on" : ""}`}
                aria-pressed={filter === value}
                onClick={() => setThreadFilter(activeAgentId, value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {failed ? <LoadFailed key={activeAgentId} agentId={activeAgentId} stale={list !== undefined} /> : null}
        {list === undefined && !failed ? <Empty loaded={false} none="" /> : null}
        {list && others.length === 0 && filter === "all" ? <Empty loaded none="No conversations yet." /> : null}
        {list && others.length === 0 && filter === "active" ? (
          <>
            <Empty loaded none="No active conversations. Finished ones are under All." />
            <button className="btn" style={{ width: "100%", marginTop: 4 }} onClick={() => setThreadFilter(activeAgentId, "all")}>
              Show all conversations
            </button>
          </>
        ) : null}
        {others.map((s) =>
          ending?.sessionId === s.id && ending.agentId === activeAgentId ? (
            <EndConversationConfirm key={s.id} target={ending} onDone={() => setEnding(null)} />
          ) : (
            <ThreadRow
              key={s.id}
              thread={s}
              active={current === s.id}
              onPick={() => pick(s.id)}
              actions={
                <>
                  {s.status === "alive" ? (
                    <button className="btn btn--small" onClick={() => askEnd(s)} aria-label={`End ${s.title}`}>
                      End…
                    </button>
                  ) : null}
                  <button className="btn btn--small" onClick={() => archiveThread(activeAgentId, s.id)} aria-label={`Archive ${s.title}`}>
                    Archive
                  </button>
                </>
              }
            />
          ),
        )}

        <div className="panel__section-head" style={{ marginTop: 16 }}>
          <span className="panel__section-title">Archived</span>
          <span className="muted" style={{ marginRight: 8 }}>{archivedIds.length}</span>
          <button className="btn btn--small" onClick={toggleArchived} aria-pressed={showArchived}>
            {showArchived ? "Hide archived" : "Show archived"}
          </button>
        </div>
        {showArchived && archivedIds.length === 0 ? <Empty loaded none="Nothing archived. Archiving hides a thread here and leaves it untouched on the agent." /> : null}
        {showArchived
          ? archivedIds.map((id) => {
              const s: AgentSession = known[id] ?? {
                id,
                title: "A conversation not listed by the agent right now",
                surface: "chat",
                trigger: "",
                status: "alive",
                createdAt: "",
                updatedAt: "",
              };
              return (
                <ThreadRow
                  key={id}
                  thread={s}
                  unknown={!known[id]}
                  active={current === id}
                  onPick={() => pick(id)}
                  actions={
                    <button className="btn btn--small" onClick={() => unarchiveThread(activeAgentId, id)} aria-label={`Unarchive ${s.title}`}>
                      Unarchive
                    </button>
                  }
                />
              );
            })
          : null}
      </div>
    </>
  );
}

const THREAD_FILTERS: ReadonlyArray<readonly [ThreadFilter, string]> = [
  ["active", "Active"],
  ["all", "All"],
];

/**
 * The held list, if it was fetched under the filter now chosen. Otherwise
 * undefined, which reads as "Loading…" until the new request answers: a list
 * fetched as All must not be shown under Active (KYB-646).
 */
function heldUnder<T>(held: { filter: ThreadFilter; sessions: T[] } | undefined, filter: ThreadFilter): T[] | undefined {
  return held?.filter === filter ? held.sessions : undefined;
}

/**
 * A listing as this client knows it (KYB-649, AC9). A thread ended from here
 * stays ended even when the agent's list has not caught up yet — retirement
 * is terminal — and the Active list drops it. Without this an End stayed
 * invisible, and End… stayed offered, until the next refresh found the agent
 * current.
 */
function asKnown(
  list: AgentSession[] | undefined,
  known: Record<string, AgentSession> | undefined,
  filter: ThreadFilter,
): AgentSession[] | undefined {
  if (!list) return list;
  const out = list.map((s) => {
    const k = known?.[s.id];
    return isRetired(k) && !isRetired(s) ? { ...s, status: k!.status } : s;
  });
  return filter === "active" ? out.filter((s) => !isRetired(s)) : out;
}

/** What a row that summarises the thread list says when no list is held and the last request failed (KYB-647). */
const UNREACHABLE_ROW = "Couldn't reach this agent. Open to try again.";

/**
 * A row's count, with word that it may be out of date when the last request
 * under this filter failed (KYB-647). The count is from the held list, which
 * stays on screen; without this the row read as current while the drawer said
 * it might not be.
 */
function withStale(count: string, failed: boolean): string {
  return failed ? `${count}. Couldn't reach this agent just now, so this may be out of date.` : count;
}

/** Whether the last `/sessions` request under this filter failed (KYB-647). */
function failedUnder(failed: { filter: ThreadFilter } | undefined, filter: ThreadFilter): boolean {
  return failed?.filter === filter;
}

/**
 * The thread list could not be fetched (KYB-647). Said in so many words, with
 * a way to ask again: before this, a failure and a request still in flight
 * both read "Loading…", and nothing on screen could retry. `stale` when an
 * older list is still shown under it.
 */
function LoadFailed({ agentId, stale }: { agentId: string; stale: boolean }): ReactNode {
  const loadSessions = useStore((s) => s.loadSessions);
  const [trying, setTrying] = useState(false);
  const retry = async (): Promise<void> => {
    setTrying(true);
    try {
      await loadSessions(agentId);
    } finally {
      setTrying(false);
    }
  };
  return (
    <div className="muted" role="status" style={{ padding: "2px 8px 6px" }}>
      <div>
        {stale
          ? "Couldn't reach this agent just now, so this list may be out of date."
          : "Couldn't reach this agent to list its conversations."}
      </div>
      <button className="btn btn--small" style={{ marginTop: 6 }} disabled={trying} onClick={() => void retry()}>
        {trying ? "Trying…" : "Try again"}
      </button>
    </div>
  );
}

/** Distinguishes "not asked yet" from "the agent has none". */
function Empty({ loaded, none }: { loaded: boolean; none: string }): ReactNode {
  return <div className="muted" style={{ padding: "2px 8px 6px" }}>{loaded ? none : "Loading…"}</div>;
}

/** One thread in the drawer: pick it to read it, with its own actions beside it. */
function ThreadRow({
  thread: s,
  active,
  unknown,
  onPick,
  actions,
}: {
  thread: AgentSession;
  active: boolean;
  unknown?: boolean;
  onPick: () => void;
  actions: ReactNode;
}): ReactNode {
  // A retired thread says so on its row, and never as an error: most of an
  // owner's history was ended by a routine upgrade, not by anything they did.
  const detail = unknown
    ? "Not in the agent's current list"
    : `${SURFACE_LABEL[s.surface] ?? s.surface}${s.channel ? ` · ${s.channel}` : ""} · ${whenShort(s.updatedAt)}${s.status === "alive" ? "" : " · ended"}`;
  return (
    <div className="thread-row" style={{ display: "flex", alignItems: "center", gap: 4 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <Row icon={<Icon name="monitor" size={14} />} title={s.title} detail={detail} active={active} onClick={onPick} />
      </div>
      {actions}
    </div>
  );
}

/** A confirmation's target: the thread, described once, when it opened. */
type EndTarget = {
  agentId: string;
  sessionId: string;
  agentName: string;
  thread: ReturnType<typeof describeThread>;
  /** Whether what is on screen stays on this device once it is ended (`endKeepsScreen`). */
  keepsScreen: boolean;
};

/**
 * Whether ending this conversation leaves its transcript on this device. Only
 * the thread's own conversation, on screen, on an agent that keeps one thread:
 * the chat stays, with the "started afresh" line (`leaveForNewConversation`,
 * KYB-662). Ending anything else keeps no copy of it here, and since eve 0.80
 * the agent normally deletes its history once it has ended (KYB-666).
 */
export function endKeepsScreen(
  state: Pick<ReturnType<typeof useStore.getState>, "sessions" | "sessionChoice" | "threads" | "threadCopy" | "keepsThread">,
  agentId: string,
  sessionId: string,
): boolean {
  return state.sessions[agentId] === sessionId && keepsOneThread(state, agentId) && !isDrawerPick(state, agentId, sessionId);
}

/**
 * What the End confirmation says about a thread: its title (or its last
 * message), when it was last active, and whether the agent still lists it as
 * alive. A thread the agent has not listed yet is treated as alive, so the
 * cross-surface warning is shown rather than silently left out.
 */
export function describeThread(
  state: Pick<ReturnType<typeof useStore.getState>, "agentSessions" | "threadIndex" | "conversations" | "sessions">,
  agentId: string,
  sessionId: string,
): { name: string; lastActive: string; alive: boolean } {
  const listed =
    state.threadIndex[agentId]?.[sessionId] ?? state.agentSessions[agentId]?.sessions.find((s) => s.id === sessionId);
  // Only the transcript on screen belongs to this thread; another one's would misname it.
  const blocks = state.sessions[agentId] === sessionId ? (state.conversations[agentId] ?? []) : [];
  const last = [...blocks]
    .reverse()
    .find((b) => b.kind === "text" && typeof (b as { text?: unknown }).text === "string" && (b as { text: string }).text.trim()) as
    | { text: string; at?: number }
    | undefined;
  const fromTranscript = last ? (last.text.length > 80 ? `${last.text.slice(0, 80)}…` : last.text) : "This conversation";
  if (listed) {
    return { name: listed.title?.trim() || fromTranscript, lastActive: whenShort(listed.updatedAt), alive: listed.status === "alive" };
  }
  const lastActive = last?.at ? whenShort(new Date(last.at).toISOString()) : "";
  return { name: fromTranscript, lastActive, alive: true };
}

/** Fixed until the agent reports which surface a thread belongs to (KYB-645). */
export const END_CROSS_SURFACE_LINE = "If this conversation is also open in Buzz, iMessage or on your phone, it ends there too.";

/**
 * Confirm ending ONE named conversation. It ends `target.sessionId`, the
 * thread shown when this opened, and nothing else. It never says the
 * conversation stays stored or can still be read: since eve 0.80 the agent
 * normally deletes an ended conversation's history (KYB-666). It says what is
 * left: the transcript on screen, for the thread's own conversation on an agent
 * that keeps one thread, and otherwise nothing.
 */
function EndConversationConfirm({
  target,
  onDone,
}: {
  target: EndTarget;
  onDone: () => void;
}): ReactNode {
  const endConversation = useStore((s) => s.endConversation);
  // Described when the confirmation OPENED and never again: if the chat moves
  // to another thread meanwhile, this must still name the one it will end,
  // and say what ending that one leaves.
  const { thread } = target;
  return (
    <div className="card" role="alertdialog" aria-label="End this conversation?">
      <div style={{ marginBottom: 6 }}>End this conversation with {target.agentName}?</div>
      <div style={{ marginBottom: 6 }}>
        <strong>{thread.name}</strong>
        {thread.lastActive ? <span className="muted"> · last active {thread.lastActive}</span> : null}
      </div>
      <div className="muted" style={{ marginBottom: 6 }}>
        {target.keepsScreen
          ? "It cannot be continued, and the agent loses its working memory of it and may delete its copy. The agent starts afresh in your thread, and what is on screen stays on this device."
          : "It cannot be continued, and the agent loses its working memory of it. The agent may also delete its history of it, after which it cannot be read again."}
      </div>
      {thread.alive ? (
        <div className="muted" style={{ marginBottom: 10 }}>
          {END_CROSS_SURFACE_LINE}
        </div>
      ) : null}
      <div className="stack-row">
        <button className="btn" onClick={onDone}>
          Cancel
        </button>
        <div style={{ flex: 1 }} />
        <button
          className="btn btn--primary"
          onClick={() => {
            endConversation(target.agentId, target.sessionId);
            onDone();
          }}
        >
          End conversation
        </button>
      </div>
    </div>
  );
}

/** Create a routine that is actually written into the agent's repository. */
function NewRoutine(): ReactNode {
  const { activeAgentId, createSchedule, manageError } = useStore();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [instruction, setInstruction] = useState("");
  const [spec, setSpec] = useState<ScheduleSpec>(DEFAULT_SPEC);
  const [busy, setBusy] = useState(false);

  if (!open) {
    return (
      <button className="btn" style={{ width: "100%", marginBottom: 8 }} onClick={() => setOpen(true)}>
        New routine
      </button>
    );
  }

  const cron = toCron(spec);
  const set = (patch: Partial<ScheduleSpec>): void => setSpec({ ...spec, ...patch });
  const needsTime = ["daily", "weekdays", "weekly", "monthly"].includes(spec.frequency);

  const submit = async (): Promise<void> => {
    if (!name.trim() || !instruction.trim() || !cron) return;
    setBusy(true);
    const ok = await createSchedule(activeAgentId, {
      name: name.trim(),
      cron,
      instruction: instruction.trim(),
    });
    setBusy(false);
    if (ok) {
      setOpen(false);
      setName("");
      setInstruction("");
    }
  };

  return (
    <div className="card" style={{ marginBottom: 10 }}>
      <div className="field" style={{ marginBottom: 10 }}>
        <div className="field__label">Name</div>
        <input
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Morning digest"
        />
      </div>

      <div className="field" style={{ marginBottom: 10 }}>
        <div className="field__label">What should it do each time it runs?</div>
        <textarea
          className="textarea"
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder="Skim my inbox and calendar and send me one short update."
        />
      </div>

      <div className="field" style={{ marginBottom: 8 }}>
        <div className="field__label">When to run</div>
        <div className="sched">
          <select
            className="input sched__freq"
            value={spec.frequency}
            onChange={(e) => set({ frequency: e.target.value as ScheduleSpec["frequency"] })}
          >
            {FREQUENCIES.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>

          {spec.frequency === "hourly" ? (
            <select
              className="input"
              value={spec.minute}
              onChange={(e) => set({ minute: Number(e.target.value) })}
            >
              {[0, 15, 30, 45].map((m) => (
                <option key={m} value={m}>
                  at :{String(m).padStart(2, "0")}
                </option>
              ))}
            </select>
          ) : null}

          {spec.frequency === "weekly" ? (
            <select
              className="input"
              value={spec.weekday}
              onChange={(e) => set({ weekday: Number(e.target.value) })}
            >
              {WEEKDAYS.map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </select>
          ) : null}

          {spec.frequency === "monthly" ? (
            <select
              className="input"
              value={spec.day}
              onChange={(e) => set({ day: Number(e.target.value) })}
            >
              {/* 28 days, so the routine exists in February too. */}
              {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
                <option key={d} value={d}>
                  day {d}
                </option>
              ))}
            </select>
          ) : null}

          {needsTime ? (
            <select
              className="input"
              value={`${spec.hour}:${spec.minute}`}
              onChange={(e) => {
                const [h, m] = e.target.value.split(":");
                set({ hour: Number(h), minute: Number(m) });
              }}
            >
              {timeOptions().map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          ) : null}

          {spec.frequency === "interval" ? (
            <select
              className="input"
              value={spec.everyMinutes}
              onChange={(e) => set({ everyMinutes: Number(e.target.value) })}
            >
              {[5, 10, 15, 30, 60, 120, 240, 360, 720].map((m) => (
                <option key={m} value={m}>
                  every {m < 60 ? `${m} minutes` : `${m / 60} hour${m === 60 ? "" : "s"}`}
                </option>
              ))}
            </select>
          ) : null}

          {spec.frequency === "custom" ? (
            <input
              className="input"
              value={spec.cron}
              onChange={(e) => set({ cron: e.target.value })}
              placeholder="0 9 * * 1-5"
              style={{ fontFamily: "var(--font-mono)" }}
            />
          ) : null}
        </div>

        {/* Show what was built, in words and in cron. The sentence is what the
            user is agreeing to; the expression is what lands in their repo, and
            hiding it would make a reviewed file a surprise. */}
        <div className="muted" style={{ marginTop: 7 }}>
          {describeCron(cron)} <span style={{ fontFamily: "var(--font-mono)" }}>· {cron}</span>
        </div>
      </div>

      {manageError ? (
        <div className="muted" style={{ color: "var(--danger)", marginBottom: 8 }}>{manageError}</div>
      ) : null}

      <div className="stack-row">
        <button className="btn" onClick={() => setOpen(false)} disabled={busy}>
          Cancel
        </button>
        <div style={{ flex: 1 }} />
        <button className="btn btn--primary" onClick={() => void submit()} disabled={busy}>
          {busy ? "Writing…" : "Create"}
        </button>
      </div>
      <div className="muted" style={{ marginTop: 8 }}>
        Writes agent/schedules/&lt;name&gt;.ts in the agent&apos;s repo, rebuilds, and restarts it.
      </div>
    </div>
  );
}

function Overview(): ReactNode {
  const { agents, activeAgentId, details, models, setPanel, openRoutine, setPluginsOpen } = useStore();
  const agent = agents.find((a) => a.id === activeAgentId);
  const info = details[activeAgentId];
  const loaded = Boolean(info);
  if (!agent) return null;

  const schedules = info?.schedules ?? [];
  const channels = info?.channels ?? [];
  const subagents = info?.subagents ?? [];
  // From the control plane, not from the agent's own /info: an agent listing
  // its own permissions would be the agent grading its own homework.
  const peers = agent.peers ?? [];

  // An agent on Claude Code: one conversation of its own, its tools and routines kept on
  // its own machine. Its computer, routines and channels come from its own /claude/v1/info.
  if (agent.kind === "claude") return <ClaudeOverview />;

  return (
    <>
      <Head title={agent.name} onClose={() => setPanel("none")} />
      <div className="panel__body">
        <div style={{ marginBottom: 12, display: "flex", gap: 8 }}>
          <button className="btn" style={{ flex: 1 }} onClick={() => setPluginsOpen(true)}>
            Plugins
          </button>
          <button className="btn" style={{ flex: 1 }} onClick={() => setPanel("settings")}>
            Settings
          </button>
        </div>
        <div className="card" style={{ marginBottom: 4 }}>
          <div className="stack-row" style={{ marginBottom: 6 }}>
            <span style={{ flex: 1 }} className="muted">Host</span>
            <span style={{ fontSize: 12.5 }}>{hostOf(agent.url)}</span>
          </div>
          <div className="stack-row">
            <span style={{ flex: 1 }} className="muted">Model</span>
            <span style={{ fontSize: 12.5, fontFamily: "var(--font-mono)" }}>
              {models[activeAgentId] ?? "—"}
            </span>
          </div>
        </div>

        <ComputerCard />

        <ConversationsEntry />

        <ArtifactsEntry />

        <Section title="Routines" count={loaded ? schedules.length : undefined}>
          <NewRoutine />
          {schedules.length === 0 ? (
            <Empty loaded={loaded} none="This agent runs nothing on a schedule." />
          ) : (
            schedules.map((s) => (
              <Row
                key={s.name}
                icon={<Icon name="clock" size={14} />}
                title={s.name}
                detail={`${describeCron(s.cron)}${s.hasRun ? "" : " · never run"}`}
                onClick={() => openRoutine(s.name)}
              />
            ))
          )}
        </Section>

        <Section title="Channels" count={loaded ? channels.length : undefined}>
          {channels.length === 0 ? (
            <Empty loaded={loaded} none="Reachable only through this app." />
          ) : (
            channels.map((c) => (
              <Row
                key={c.name + (c.urlPath ?? "")}
                icon={<Icon name="monitor" size={14} />}
                title={c.name}
                detail={c.urlPath}
              />
            ))
          )}
        </Section>

        {/*
          Who this agent may call, straight from the control plane.

          Read-only on purpose. Granting an edge is a governance decision and it
          belongs in the admin, next to who may talk to the agent at all — a
          desktop app that could quietly widen an agent's reach would make the
          admin a place you consult rather than the place that decides. Showing
          it here still matters: when a delegation fails, the first question is
          whether the edge exists, and the answer should not require a browser.
        */}
        {peers.length > 0 ? (
          <Section title="Peers" count={peers.length}>
            {peers.map((p) => {
              const known = agents.find((a) => a.id === p.id || a.name === p.name);
              return (
                <Row
                  key={p.id}
                  icon={<Avatar name={p.name} accent={known?.accent ?? "#7c6cf0"} size={16} />}
                  title={p.name}
                  detail={p.purpose ?? "granted"}
                />
              );
            })}
          </Section>
        ) : null}

        {subagents.length > 0 ? (
          <Section title="Subagents" count={subagents.length}>
            {subagents.map((s) => (
              <Row
                key={s.name}
                icon={<Icon name="package" size={14} />}
                title={s.name}
                detail={s.description}
              />
            ))}
          </Section>
        ) : null}
      </div>
    </>
  );
}

interface ClaudeInfo {
  computer?: boolean;
  voice?: boolean;
  channels?: string[];
  routines?: { name: string; schedule: string; paused: boolean; lastRun: string | null }[];
}

/** The drawer for an agent on Claude Code: its computer, routines and channels, read-only. */
function ClaudeOverview(): ReactNode {
  const { agents, activeAgentId, setPanel, loadComputer } = useStore();
  const agent = agents.find((a) => a.id === activeAgentId);
  const [info, setInfo] = useState<ClaudeInfo | null>(null);
  useEffect(() => {
    let cancelled = false;
    setInfo(null);
    if (!agent?.url || !window.studio) return;
    void loadComputer(agent.id);
    void window.studio.claude({ url: agent.url, path: "/info" }).then((r) => {
      if (!cancelled) setInfo(r.ok ? (r.data as ClaudeInfo) : {});
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent?.id, agent?.url]);
  if (!agent) return null;
  const loaded = info !== null;
  const routines = info?.routines ?? [];
  const channels = info?.channels ?? [];

  return (
    <>
      <Head title={agent.name} onClose={() => setPanel("none")} />
      <div className="panel__body">
        <div style={{ marginBottom: 12, display: "flex", gap: 8 }}>
          <button className="btn" style={{ flex: 1 }} onClick={() => setPanel("settings")}>
            Settings
          </button>
        </div>
        <div className="card" style={{ marginBottom: 4 }}>
          <div className="stack-row" style={{ marginBottom: 6 }}>
            <span style={{ flex: 1 }} className="muted">Host</span>
            <span style={{ fontSize: 12.5 }}>{hostOf(agent.url)}</span>
          </div>
          <div className="stack-row" style={{ marginBottom: 6 }}>
            <span style={{ flex: 1 }} className="muted">Runs on</span>
            <span style={{ fontSize: 12.5, fontFamily: "var(--font-mono)" }}>Claude Code</span>
          </div>
          <div className="stack-row">
            <span style={{ flex: 1 }} className="muted">Voice</span>
            <span style={{ fontSize: 12.5 }}>{!loaded ? "…" : info?.voice ? "On" : "Off"}</span>
          </div>
        </div>

        <ComputerCard />

        <Section title="Routines" count={loaded ? routines.length : undefined}>
          {routines.length === 0 ? (
            <Empty loaded={loaded} none="This agent runs nothing on a schedule." />
          ) : (
            routines.map((r) => (
              <Row
                key={r.name}
                icon={<Icon name="clock" size={14} />}
                title={r.name}
                detail={`${describeCron(r.schedule)}${r.paused ? " · paused" : r.lastRun ? "" : " · never run"}`}
              />
            ))
          )}
        </Section>

        <Section title="Channels" count={loaded ? channels.length : undefined}>
          {channels.length === 0 ? (
            <Empty loaded={loaded} none="Reachable only through this app." />
          ) : (
            channels.map((c) => <Row key={c} icon={<Icon name="monitor" size={14} />} title={c} />)
          )}
        </Section>

        <div className="muted" style={{ fontSize: 12.5, lineHeight: 1.5, padding: "8px 2px" }}>
          {agent.name} keeps one conversation. What you say here, and anywhere else you talk to {agent.name}, shows in it. Its routines are set by asking {agent.name}.
        </div>
      </div>
    </>
  );
}

/** A routine, with what it does and a way to stop it. */
function RoutineView(): ReactNode {
  const { details, activeAgentId, activeRoutineId, setPanel, deleteSchedule, manageError } =
    useStore();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const schedule = (details[activeAgentId]?.schedules ?? []).find((s) => s.name === activeRoutineId);
  if (!schedule) return null;

  const remove = async (): Promise<void> => {
    setBusy(true);
    const ok = await deleteSchedule(activeAgentId, schedule.name);
    setBusy(false);
    if (ok) setPanel("overview");
  };

  return (
    <>
      <Head title="Routine" onBack={() => setPanel("overview")} onClose={() => setPanel("none")} />
      <div className="panel__body">
        <div className="field">
          <div className="field__label">Name</div>
          <div className="card">{schedule.name}</div>
        </div>

        <div className="field">
          <div className="field__label">What it does</div>
          <div className="card" style={{ whiteSpace: "pre-wrap" }}>
            {schedule.markdown?.trim() ? (
              schedule.markdown
            ) : (
              // Distinguish 'no instruction' from 'eve did not report one'.
              // Schedules authored as source may keep their prompt in a form the
              // info route does not surface, and saying nothing at all reads as
              // an empty routine.
              <span className="muted">
                The agent does not report an instruction for this routine. It is defined in{" "}
                <span style={{ fontFamily: "var(--font-mono)" }}>
                  agent/schedules/{schedule.name}.ts
                </span>
                .
              </span>
            )}
          </div>
        </div>

        <div className="field">
          <div className="field__label">When it runs</div>
          <div className="card">
            {describeCron(schedule.cron)}
            <div className="muted" style={{ fontFamily: "var(--font-mono)", marginTop: 4 }}>
              {schedule.cron ?? "—"}
            </div>
          </div>
        </div>

        <div className="field">
          <div className="field__label">Status</div>
          <div className="card">{schedule.hasRun ? "Has run before" : "Has never run"}</div>
        </div>

        {manageError ? (
          <div className="muted" style={{ color: "var(--danger)", marginBottom: 10 }}>{manageError}</div>
        ) : null}

        {confirming ? (
          <div className="card">
            <div style={{ marginBottom: 10 }}>
              Remove this routine? The file is kept as{" "}
              <span style={{ fontFamily: "var(--font-mono)" }}>
                {schedule.name}.ts.disabled
              </span>{" "}
              so it can be restored.
            </div>
            <div className="stack-row">
              <button className="btn" onClick={() => setConfirming(false)} disabled={busy}>
                Cancel
              </button>
              <div style={{ flex: 1 }} />
              <button className="btn btn--primary" onClick={() => void remove()} disabled={busy}>
                {busy ? "Removing…" : "Remove routine"}
              </button>
            </div>
          </div>
        ) : (
          <button className="btn" style={{ width: "100%" }} onClick={() => setConfirming(true)}>
            Remove routine
          </button>
        )}

        <div className="muted" style={{ marginTop: 12 }}>
          Editing happens where the routine lives — ask the agent to change it, or edit{" "}
          <span style={{ fontFamily: "var(--font-mono)" }}>agent/schedules/{schedule.name}.ts</span>{" "}
          in its repository.
        </div>
      </div>
    </>
  );
}

/**
 * The standing answers already given to permission cards, and a way to change them.
 *
 * "Always allow" and "Never" are written to disk the moment they are chosen on
 * a card. The enforcement side has always been able to read and rewrite them;
 * only this screen was missing, so a person who clicked "always" once could
 * never see that they had, let alone take it back. These are per-computer, not
 * per-agent: the permission is about what may happen HERE.
 *
 * The three effects that name a location are approved per location (KYB-721):
 * their row is Ask or Never, and each location granted from a card is listed
 * beneath it with its own Revoke. They promise no working folder, because
 * there is none: the agent names the path.
 */
const LOCAL_ACTIONS: { action: LocalAction; label: string; detail: string; perLocation?: boolean }[] = [
  { action: "run-command", label: "Run commands", detail: "Shell commands in the working folder." },
  {
    action: "read-file",
    label: "Read files",
    detail: "Read or search files. Always is given per location, from the card that names it.",
    perLocation: true,
  },
  {
    action: "write-file",
    label: "Write files",
    detail: "Create or change files. Always is given per location, from the card that names it.",
    perLocation: true,
  },
  {
    action: "list-directory",
    label: "List folders",
    detail: "See what a folder contains. Always is given per location, from the card that names it.",
    perLocation: true,
  },
  { action: "local-mcp", label: "Use local services", detail: "Call an MCP server running on this computer." },
];

/** How Settings describes what one location grant covers (KYB-721). */
export function grantScopeText(grant: Pick<LocalGrantView, "kind" | "protected">): string {
  const scope = grant.kind === "dir" ? "This folder and everything inside it, except protected locations" : "This file only";
  return grant.protected ? `${scope}. A protected location, granted by name.` : `${scope}.`;
}

/**
 * What the permissions card says when a save is refused. Not the error itself,
 * which names the user's profile path and an IPC channel (KYB-641); that goes
 * to the log.
 */
export const PERMISSION_SAVE_FAILED_MESSAGE = "Couldn’t save that setting. Please try again.";

/**
 * What the permissions card says when the approved locations cannot be read
 * (KYB-721). Some may exist, so the card must not claim that everything asks
 * first. The error itself goes to the log, as for a refused save.
 */
export const GRANTS_READ_FAILED_MESSAGE =
  "Couldn’t read the approved files and folders, so some may not ask first. Reopen Settings to try again.";

/**
 * What a row set to Never says under its location grants (KYB-721). Never is
 * checked before any grant, so the grants are kept but not used.
 */
export const NEVER_OVERRIDES_GRANTS_TEXT =
  "Never is set for this, so these locations are not used until it is set back to Ask.";

/**
 * What the local services row asks before Always overrides servers set to
 * Never (KYB-710). Always sets every stored server to Always, so a refusal a
 * person gave one server on a card would be undone without their seeing it.
 */
export function localServicesConfirmText(atNever: number): string {
  return atNever === 1
    ? "1 server is set to Never. Choosing Always will set it to Always too."
    : `${atNever} servers are set to Never. Choosing Always will set them to Always too.`;
}

/** Exported so a test can mount it and drive a refused save (KYB-621). */
export function LocalPermissions(): ReactNode {
  const [perms, setPerms] = useState<Record<LocalAction, LocalPermission> | null>(null);
  const [grants, setGrants] = useState<LocalGrantView[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Whether the location grants could not be read, so the header must not
  // claim that nothing is approved (KYB-721).
  const [grantsUnread, setGrantsUnread] = useState(false);
  // How many servers are at Never while Always on the local services row
  // waits to be confirmed; null when nothing is waiting (KYB-710).
  const [confirmAlways, setConfirmAlways] = useState<number | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void window.studio?.localPermissions().then((p) => live && setPerms(p));
    void window.studio
      ?.localGrants?.()
      .then((g) => live && setGrants(g))
      .catch((error: unknown) => {
        console.error(`[permissions] could not read grants: ${error instanceof Error ? error.message : String(error)}`);
        if (live) setGrantsUnread(true);
      });
    return () => {
      live = false;
    };
  }, []);

  const set = async (action: LocalAction, value: LocalPermission): Promise<void> => {
    // A save can fail (KYB-621: on Windows, whenever another process holds the
    // file). Unhandled, the select silently snapped back; say so instead, in
    // words a person can act on, and log the detail (KYB-641).
    try {
      const next = await window.studio?.setLocalPermission({ action, value });
      setSaveError(null);
      if (next) setPerms(next);
    } catch (error) {
      console.error(
        `[permissions] could not save ${action}: ${error instanceof Error ? error.message : String(error)}`,
      );
      setSaveError(PERMISSION_SAVE_FAILED_MESSAGE);
    }
  };

  /**
   * A choice from a select. Always on the local services row sets every server
   * to Always, so when any server is at Never it is not saved until the person
   * confirms (KYB-710). If the grants cannot be read, nothing is changed:
   * main would refuse Always then too, because which servers exist is unknown.
   */
  const choose = async (action: LocalAction, value: LocalPermission): Promise<void> => {
    setConfirmAlways(null);
    if (action === "local-mcp" && value === "always") {
      let atNever: number;
      try {
        const read = await window.studio?.mcpServerGrants();
        if (!read?.ok) throw new Error(read ? `server grants not read (${read.reason})` : "no bridge");
        atNever = read.grants.filter((g) => g.value === "never").length;
      } catch (error) {
        console.error(
          `[permissions] could not save ${action}: ${error instanceof Error ? error.message : String(error)}`,
        );
        setSaveError(PERMISSION_SAVE_FAILED_MESSAGE);
        return;
      }
      if (atNever > 0) {
        setConfirmAlways(atNever);
        return;
      }
    }
    await set(action, value);
  };

  /** Revoke one location grant (KYB-721). The next request for it draws a card. */
  const revoke = async (grant: LocalGrantView): Promise<void> => {
    try {
      const next = await window.studio?.revokeLocalGrant({ action: grant.action, path: grant.path });
      setSaveError(null);
      if (next) setGrants(next);
    } catch (error) {
      console.error(
        `[permissions] could not revoke ${grant.action}: ${error instanceof Error ? error.message : String(error)}`,
      );
      setSaveError(PERMISSION_SAVE_FAILED_MESSAGE);
    }
  };

  const confirmLocalServicesAlways = async (): Promise<void> => {
    setConfirmBusy(true);
    try {
      await set("local-mcp", "always");
    } finally {
      setConfirmBusy(false);
      setConfirmAlways(null);
    }
  };

  if (!perms) return null;
  const standing = LOCAL_ACTIONS.filter((a) => perms[a.action] !== "ask").length;
  const locations = grants.length;

  return (
    <div className="card">
      <div className="stack-row">
        <div style={{ flex: 1 }}>
          <div>What agents may do on this computer</div>
          <div className="muted">
            {standing === 0 && locations === 0 && grantsUnread
              ? "Some files and folders may be approved."
              : standing === 0 && locations === 0
              ? "Every one of these asks first. Answering “always” or “never” on a card is remembered here, except for local services, where each server keeps its own answer. For files and folders, “always” approves only the location the card named."
              : `${standing} of these no longer ask${
                  locations ? `, and ${locations} ${locations === 1 ? "location is" : "locations are"} approved` : ""
                }. Set a row back to “Ask”, or revoke a location, to be prompted again.`}
          </div>
          {/* A successful save clears saveError; the grants are still unread, so that alert stays. */}
          {saveError || grantsUnread ? (
            <div className="muted" role="alert">
              {saveError ?? GRANTS_READ_FAILED_MESSAGE}
            </div>
          ) : null}
        </div>
      </div>
      {LOCAL_ACTIONS.map((a) => (
        <div key={a.action}>
          <div className="stack-row" style={{ marginTop: 10 }}>
            <div style={{ flex: 1 }}>
              <div>{a.label}</div>
              <div className="muted">{a.detail}</div>
            </div>
            <select
              className="input"
              style={{ maxWidth: 110 }}
              value={perms[a.action]}
              onChange={(e) => void choose(a.action, e.target.value as LocalPermission)}
            >
              <option value="ask">Ask</option>
              {a.perLocation ? null : <option value="always">Always</option>}
              <option value="never">Never</option>
            </select>
          </div>
          {a.perLocation
            ? grants
                .filter((g) => g.action === a.action)
                .map((g) => (
                  <div
                    key={`${g.action}:${g.path}`}
                    className="stack-row local-grant"
                    data-grant-action={g.action}
                    data-grant-path={g.path}
                    style={{ marginTop: 6, paddingLeft: 12 }}
                  >
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="local-grant__path" style={{ overflowWrap: "anywhere" }}>{g.path}</div>
                      <div className="muted">{grantScopeText(g)}</div>
                    </div>
                    <button className="btn" onClick={() => void revoke(g)}>
                      Revoke
                    </button>
                  </div>
                ))
            : null}
          {a.perLocation && perms[a.action] === "never" && grants.some((g) => g.action === a.action) ? (
            <div className="muted local-grant__never" data-grant-action={a.action} style={{ marginTop: 6, paddingLeft: 12 }}>
              {NEVER_OVERRIDES_GRANTS_TEXT}
            </div>
          ) : null}
          {a.action === "local-mcp" && confirmAlways !== null ? (
            <div className="card" style={{ marginTop: 10 }}>
              <div style={{ marginBottom: 10 }}>{localServicesConfirmText(confirmAlways)}</div>
              <div className="stack-row">
                <button className="btn" onClick={() => setConfirmAlways(null)} disabled={confirmBusy}>
                  Cancel
                </button>
                <div style={{ flex: 1 }} />
                <button
                  className="btn btn--primary"
                  onClick={() => void confirmLocalServicesAlways()}
                  disabled={confirmBusy}
                >
                  Set to Always
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** Where the "Work on this computer" row is after an agent said it would restart (KYB-705). */
type RestartState = "restarting" | "back" | "expired" | null;
/** How often the row asks a restarting agent whether it is back. */
const RESTART_POLL_MS = 5_000;
/** How long it keeps asking: a restart was measured at about two minutes. */
const RESTART_BOUND_MS = 3 * 60_000;
/** What the row says when setting up fails without a reason of its own. */
const PROVISION_FAILED = "Could not connect it to this computer.";
/**
 * What the row says when withdrawing the permission was refused or did not
 * answer (KYB-715). "May": a revoke that timed out may still have been applied.
 */
const REVOKE_FAILED = "Could not turn this off. The agent may still be allowed on this computer.";
/** What the row says while it asks the control plane (KYB-715). */
const CHECKING = "Checking whether this agent is allowed on this computer…";
/**
 * What the row says when it could not ask (KYB-715): no session, a non-2xx, or
 * a request that failed. One sentence for all three, though reopening Settings
 * cannot help the first.
 */
const CHECK_FAILED = "Could not check whether this agent is allowed on this computer. Close and reopen Settings to try again.";

/**
 * One switch for "this agent may work on this computer".
 *
 * Everything underneath it — minting the agent's credential, installing it,
 * recording the standing permission — happens between the control plane, this
 * app, and the agent. None of it is a step for the person, and the credential
 * is never shown, because a setup that asks someone to carry a secret between
 * two screens is a setup that will be done wrong or not at all.
 */
function LocalAccess({ id, agent, url }: { id: string; agent: string; url?: string }): ReactNode {
  // Whether the agent is allowed here, as the control plane last answered:
  // "checking" until it does, and null when it could not be asked or did not
  // answer (KYB-715). Neither is "not allowed", and the switch is disabled for
  // both, because pressing a switch whose state is unknown either restarts the
  // agent for a setup it may not need or withdraws a permission nobody can see.
  const [on, setOn] = useState<boolean | null | "checking">("checking");
  const [error, setError] = useState<string | null>(null);
  const [restart, setRestart] = useState<RestartState>(null);
  // The agents, by id, with a call from this row still in flight (KYB-705).
  // Per agent, because the row is not keyed by agent: it stays mounted when
  // the person switches agent, and an agent left mid-setup is still setting up
  // when they come back. A ref, so a second click cannot start a second setup
  // (and a second restart) before the disabled switch has rendered.
  const inFlight = useRef(new Set<string>());
  const [, rerender] = useState(0);
  const busy = inFlight.current.has(id);
  // The agent the row shows, by id, or null once it has closed. A call's
  // answer is the row's to show only while this is the agent the call was
  // for. By id, not name: the name can change under the row (it is edited in
  // this same panel, and the agent's own name arrives after the row mounts).
  const shown = useRef<string | null>(id);
  // The restart watch in progress, if any: bumping `generation` ends it, and
  // the timers are cleared so nothing fires for a watch that has ended.
  const watch = useRef<{ generation: number; timers: ReturnType<typeof setTimeout>[] }>({ generation: 0, timers: [] });

  const stopWatching = (): void => {
    watch.current.generation += 1;
    for (const timer of watch.current.timers) clearTimeout(timer);
    watch.current.timers = [];
  };

  useEffect(() => {
    let live = true;
    setOn("checking");
    void Promise.resolve(window.studio?.localAccess(agent) ?? null).then(
      (v) => live && setOn(v),
      () => live && setOn(null),
    );
    return () => {
      live = false;
    };
  }, [agent]);

  useEffect(() => {
    shown.current = id;
    return () => {
      // Another agent, or the panel closing: what this row was watching or
      // saying about that agent is no longer on screen.
      shown.current = null;
      stopWatching();
      setRestart(null);
      setError(null);
    };
  }, [id]);

  /**
   * Watch an agent that said it is restarting until it is back (KYB-705).
   *
   * The agent answers the install BEFORE it restarts (published
   * `@kybernesis/manage` waits 20 seconds), so a health check that passes
   * straight away proves nothing: "back" needs at least one failed check and
   * then a passing one. Bounded: after `RESTART_BOUND_MS` the polling stops and
   * the row says the permission is granted and the agent has not answered,
   * unless the last check passed, when it simply reads "Allowed".
   */
  const watchRestart = (target: string): void => {
    stopWatching();
    const generation = watch.current.generation;
    const current = (): boolean => watch.current.generation === generation;
    let down = false;
    let last = false;
    setRestart("restarting");

    const finish = (state: RestartState): void => {
      stopWatching();
      setRestart(state);
    };
    const later = (fn: () => void, ms: number): void => {
      watch.current.timers.push(setTimeout(fn, ms));
    };
    const check = async (): Promise<void> => {
      if (!current()) return;
      let answered = false;
      try {
        answered = (await window.studio?.agentHealth(target)) === true;
      } catch {
        answered = false;
      }
      if (!current()) return;
      last = answered;
      if (!answered) down = true;
      else if (down) return finish("back");
      later(() => void check(), RESTART_POLL_MS);
    };

    later(() => {
      if (current()) finish(last ? null : "expired");
    }, RESTART_BOUND_MS);
    later(() => void check(), RESTART_POLL_MS);
  };

  const toggle = async (next: boolean): Promise<void> => {
    if (!url || inFlight.current.has(id)) return;
    const mine = id;
    const stale = (): boolean => shown.current !== mine;
    inFlight.current.add(mine);
    rerender((n) => n + 1);
    setError(null);
    try {
      if (next) {
        let res: Awaited<ReturnType<NonNullable<typeof window.studio>["provisionLocal"]>>;
        try {
          res = await window.studio!.provisionLocal({ url, agent });
        } catch {
          // A network failure or the install's timeout rejects rather than
          // answering; it is a failure all the same, and the switch stays off.
          if (!stale()) setError(PROVISION_FAILED);
          return;
        }
        if (stale()) return;
        if (!res.ok) {
          setError(res.error ?? PROVISION_FAILED);
          return;
        }
        setOn(true);
        if (res.restarted === true) watchRestart(url);
        else setRestart(null);
      } else {
        // Withdrawing the permission restarts nothing, so whatever restart was
        // being watched is no longer this switch's to report.
        stopWatching();
        setRestart(null);
        // A refusal answers false and a network failure or timeout rejects.
        // Either way the permission may still stand, so the switch stays on
        // and says so (KYB-715).
        let ok: boolean;
        try {
          ok = await window.studio!.revokeLocal(agent);
        } catch {
          ok = false;
        }
        if (stale()) return;
        if (!ok) {
          setError(REVOKE_FAILED);
          return;
        }
        setOn(false);
      }
    } finally {
      inFlight.current.delete(mine);
      rerender((n) => n + 1);
    }
  };

  const allowed =
    restart === "restarting"
      ? "Allowed. The agent is restarting to pick this up, which takes a couple of minutes."
      : restart === "back"
        ? "Allowed on this computer. The agent has restarted and is answering again."
        : restart === "expired"
          ? "Allowed on this computer, but the agent has not answered since its restart. It may still be starting."
          : "Allowed on this computer. It stays allowed until you turn this off.";

  return (
    <div className="card stack-row">
      <div style={{ flex: 1 }}>
        <div>Work on this computer</div>
        <div className="muted">
          {error
            ? error
            : busy
              ? "Setting it up…"
              : on === "checking"
                ? CHECKING
                : on === null
                  ? CHECK_FAILED
                  : on
                    ? allowed
                    : "Let this agent read and change files here, and run commands. Turning this on restarts the agent, which takes a couple of minutes."}
        </div>
      </div>
      <Toggle
        on={on === true}
        disabled={busy || on === "checking" || on === null}
        onChange={(v) => void toggle(v)}
      />
    </div>
  );
}

function Settings(): ReactNode {
  const { agents, activeAgentId, patchAgent, setPanel, details, models, sessions } =
    useStore();
  const agent = agents.find((a) => a.id === activeAgentId);
  const info = details[activeAgentId];
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  // The thread the confirmation names, captured when it OPENS. Ending reads
  // this, never `sessions[…]` at the moment of confirming: adoption can change
  // the selected thread while the confirmation is open (KYB-649).
  const [ending, setEnding] = useState<EndTarget | null>(null);
  // Settings is not keyed by agent: a confirmation left open across an agent
  // switch would sit under the other agent's settings. It closes instead.
  useEffect(() => {
    setEnding((e) => (e && e.agentId !== activeAgentId ? null : e));
  }, [activeAgentId]);
  if (!agent) return null;

  return (
    <>
      <Head title="Settings" onBack={() => setPanel("overview")} onClose={() => setPanel("none")} />
      <div className="panel__body">
        <div className="agent-portrait">
          <Avatar name={agent.name} accent={agent.accent} src={agent.avatar} size={62} />
          <input
            ref={avatarInputRef}
            type="file"
            accept="image/*"
            style={{ display: "none" }}
            onChange={async (e) => {
              const file = e.target.files?.[0];
              // Cleared immediately so choosing the same file twice still fires.
              e.target.value = "";
              if (!file) return;
              if (!isImage(file)) {
                setAvatarError("That file is not an image.");
                return;
              }
              try {
                const dataUrl = await toAvatarDataUrl(file);
                patchAgent(agent.id, { avatar: dataUrl });
                setAvatarError(null);
              } catch (error) {
                setAvatarError((error as Error).message);
              }
            }}
          />
          <div className="agent-portrait__actions">
            <button className="btn btn--small" onClick={() => avatarInputRef.current?.click()}>
              {agent.avatar ? "Change picture" : "Upload picture"}
            </button>
            {agent.avatar ? (
              <button
                className="btn btn--small"
                // Back to the lettered mark rather than to nothing: an agent
                // always has an avatar, and this only chooses which kind.
                onClick={() => patchAgent(agent.id, { avatar: undefined })}
              >
                Remove
              </button>
            ) : null}
          </div>
          {avatarError ? <div className="agent-portrait__error">{avatarError}</div> : null}
        </div>

        <div className="field">
          <div className="field__label">Display name</div>
          <input
            className="input"
            value={agent.name}
            onChange={(e) => patchAgent(agent.id, { name: e.target.value })}
          />
        </div>

        {/* Keyed on the control plane's name for the agent (KYB-716). The
            nickname is edited just above and can change from another device,
            and the agent's own name only arrives once it has answered; a key
            that moves asks the plane about a name the grant was never
            recorded under. `registeredName` is always set: the agent list
            (store.ts) is the only place an agent is built, and it copies the
            plane's own name. The fallback is defensive, and is the nickname,
            as saveAgentProfile uses, not the id: grants are recorded under a
            name. */}
        <LocalAccess id={agent.id} agent={agent.registeredName ?? agent.name} url={agent.url} />

        <LocalPermissions />

        <div className="card stack-row">
          <div style={{ flex: 1 }}>
            <div>Vault</div>
            <div className="muted">
              This agent's own logins, cards and addresses, kept apart from every other agent's. It types them into pages on its computer without ever seeing them.
            </div>
          </div>
          <button className="btn" onClick={() => setPanel("vault")}>
            Open
          </button>
        </div>

        {ending && ending.agentId === activeAgentId ? (
          <EndConversationConfirm target={ending} onDone={() => setEnding(null)} />
        ) : (
          <div className="card stack-row">
            <div style={{ flex: 1 }}>
              <div>Current conversation</div>
              <div className="muted">
                {sessions[activeAgentId]
                  ? "Use this if replies stopped arriving — an agent that restarted mid-turn leaves a conversation that can never finish. You will be asked to confirm."
                  : "No conversation yet; the next message starts one."}
              </div>
            </div>
            <button
              className="btn"
              disabled={!sessions[activeAgentId]}
              onClick={() => {
                const sessionId = sessions[activeAgentId];
                if (!sessionId) return;
                setEnding({
                  agentId: activeAgentId,
                  sessionId,
                  agentName: agent.name,
                  thread: describeThread(useStore.getState(), activeAgentId, sessionId),
                  keepsScreen: endKeepsScreen(useStore.getState(), activeAgentId, sessionId),
                });
              }}
            >
              End this conversation
            </button>
          </div>
        )}

        <div className="card stack-row">
          <div style={{ flex: 1 }}>
            <div>Notifications</div>
            <div className="muted">When it needs your answer, or finishes while you are elsewhere.</div>
          </div>
          <Toggle
            on={agent.notifications ?? false}
            onChange={(on) => patchAgent(agent.id, { notifications: on })}
          />
        </div>

        <div className="card stack-row">
          <div style={{ flex: 1 }}>
            <div>Voice</div>
            <div className="muted">The spoken voice for this agent's floating voice orb.</div>
          </div>
          <select
            className="input"
            style={{ maxWidth: 220 }}
            value={agent.voice ?? "marin"}
            onChange={(e) => patchAgent(agent.id, { voice: e.target.value })}
          >
            {/* Every voice the Live API accepts, in OpenAI's order of preference;
                marin and cedar are the two it recommends for quality. There is no
                endpoint that reports them, so this list is held here and on the phone. */}
            {["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"].map((v) => (
              <option key={v} value={v}>
                {v === "marin" || v === "cedar" ? `${v} — recommended` : v}
              </option>
            ))}
          </select>
        </div>

        <div className="field" style={{ marginTop: 18 }}>
          <div className="field__label">Reported by the agent</div>
          <div className="card">
            <div className="stack-row" style={{ marginBottom: 6 }}>
              <span style={{ flex: 1 }} className="muted">Name</span>
              <span style={{ fontSize: 12.5 }}>{info?.name ?? "—"}</span>
            </div>
            <div className="stack-row" style={{ marginBottom: 6 }}>
              <span style={{ flex: 1 }} className="muted">Model</span>
              <span style={{ fontSize: 12.5, fontFamily: "var(--font-mono)" }}>
                {models[activeAgentId] ?? "—"}
              </span>
            </div>
            <div className="stack-row">
              <span style={{ flex: 1 }} className="muted">Host</span>
              <span style={{ fontSize: 12.5 }}>{hostOf(agent.url)}</span>
            </div>
          </div>
        </div>

        <div className="muted" style={{ marginTop: 14 }}>
          An agent&apos;s identity, instructions, and capabilities live in its own repository. This
          panel reports them; it does not change them.
        </div>
      </div>
    </>
  );
}

export function Panel(): ReactNode {
  const panel = useStore((s) => s.panel);
  const setPanel = useStore((s) => s.setPanel);
  /**
   * The view being shown, which lags the store while the drawer closes.
   *
   * A component that unmounts cannot animate: the moment `panel` becomes
   * "none" the element is gone, and any exit animation is attached to
   * something that no longer exists. So the last real view is held for the
   * length of the animation, and only then released.
   */
  const [shown, setShown] = useState<PanelView>(panel);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (panel !== "none") {
      setClosing(false);
      setShown(panel);
      return;
    }
    if (shown === "none") return;
    setClosing(true);
    const timer = setTimeout(() => {
      setClosing(false);
      setShown("none");
    }, 150);
    return () => clearTimeout(timer);
  }, [panel, shown]);

  // Escape closes the drawer, as it closes every other thing laid over the
  // conversation. Anything above the drawer (a modal, the palette, the
  // computer) has the key first, so it is left alone while one is open.
  useEffect(() => {
    if (panel === "none") return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (useStore.getState().paletteOpen) return;
      if (document.querySelector(".scrim, .computer-view")) return;
      setPanel("none");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel, setPanel]);

  if (shown === "none") return null;
  return (
    <>
      <div className={`panel-scrim${closing ? " panel-scrim--closing" : ""}`} onClick={() => setPanel("none")} />
      <aside className={`panel${closing ? " panel--closing" : ""}`}>
        {/* Gated on `shown`, not `panel`: `panel` is already "none" while the
            drawer animates out, so gating on it blanked the contents instantly
            and slid an empty box off screen — defeating the very hold above. */}
        {shown === "overview" ? <Overview /> : null}
        {shown === "routine" ? <RoutineView /> : null}
        {shown === "settings" ? <Settings /> : null}
        {shown === "vault" ? <VaultView /> : null}
        {shown === "conversations" ? <ConversationsView /> : null}
        {shown === "artifacts" ? <ArtifactsView /> : null}
      </aside>
    </>
  );
}
