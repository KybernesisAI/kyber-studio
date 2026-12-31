import { type ReactNode, useEffect, useState } from "react";
import type { LocalAsk as Ask } from "@shared/ipc";
import { Icon } from "./primitives";

/** What each path effect does, as the card's Never names it. */
const EFFECT_PHRASE: Record<string, string> = {
  "read-file": "read or search files",
  "write-file": "write or edit files",
  "list-directory": "list folders",
};

/**
 * What the card's Always allow and Never will each cover, before the click
 * (KYB-721, lane G.6). Null for a card with no location, which offers the
 * answers as before.
 *
 * Always allow names the resolved absolute location: a folder with
 * everything inside it except protected locations, or one file. It does not
 * call a folder grant safe: a home-folder grant still reaches documents,
 * source and history. Never is effect-wide (decision 3), and says so.
 */
export function coverageText(ask: Pick<Ask, "action" | "target" | "kind">): { always: string; never: string } | null {
  const phrase = EFFECT_PHRASE[ask.action];
  if (!phrase || !ask.target || (ask.kind !== "dir" && ask.kind !== "file")) return null;
  return {
    always:
      ask.kind === "dir"
        ? `Always allow covers ${ask.target} and everything inside it, except protected locations.`
        : `Always allow covers ${ask.target} only.`,
    never: `Never applies to every request to ${phrase} on this computer, not only this one.`,
  };
}

/**
 * The consent card for anything that touches this machine.
 *
 * Deliberately plain about the effect and the exact target: an agent asking to
 * run `rm -rf build` should show that command, not "the agent wants to use a
 * tool". Approving is a real decision, so the card names what will happen, who
 * asked, and offers the honest three answers rather than a yes/no that hides
 * the standing choice.
 */
export function LocalAskCard(): ReactNode {
  const [queue, setQueue] = useState<Ask[]>([]);

  useEffect(() => {
    if (!window.studio) return;
    const offAsk = window.studio.onLocalAsk((ask) =>
      setQueue((q) => (q.some((x) => x.id === ask.id) ? q : [...q, ask])),
    );
    const offDone = window.studio.onLocalDone(({ id }) =>
      setQueue((q) => q.filter((x) => x.id !== id)),
    );
    return () => {
      offAsk();
      offDone();
    };
  }, []);

  const current = queue[0];
  if (!current) return null;

  const coverage = coverageText(current);

  const answer = (allow: boolean, remember: boolean): void => {
    void window.studio.localAnswer({ id: current.id, allow, remember });
    setQueue((q) => q.filter((x) => x.id !== current.id));
  };

  return (
    <div className="ask">
      <div className="ask__head">
        <span className="ask__warn">
          <Icon name="alert" size={15} />
        </span>
        <span className="ask__title">{current.label}</span>
        <button className="topbar__btn" title="Not now" onClick={() => answer(false, false)}>
          <Icon name="close" size={13} />
        </button>
      </div>

      {current.detail ? <div className="ask__detail">{current.detail}</div> : null}

      {coverage ? (
        <div className="ask__coverage">
          <div className="muted">{coverage.always}</div>
          <div className="muted">{coverage.never}</div>
        </div>
      ) : null}

      <div className="ask__who">
        {current.agent} is asking. This applies to every agent you use.
      </div>

      <div className="ask__actions">
        <button className="btn btn--primary" onClick={() => answer(true, true)}>
          Always allow
        </button>
        <button className="btn" onClick={() => answer(true, false)}>
          Allow once
        </button>
        <button className="btn" onClick={() => answer(false, true)}>
          Never
        </button>
      </div>

      {queue.length > 1 ? (
        <div className="ask__more">{queue.length - 1} more waiting</div>
      ) : null}
    </div>
  );
}
