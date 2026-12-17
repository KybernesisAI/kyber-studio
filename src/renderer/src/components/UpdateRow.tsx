import { type ReactNode, useEffect, useState } from "react";
import type { UpdateState } from "@shared/ipc";
import { Icon } from "./primitives";

/**
 * The update control, in the sidebar footer.
 *
 * Invisible when there is nothing to do — an app that permanently displays "up
 * to date" is spending a row of a person's screen on reassurance. It appears
 * when a release lands, shows progress while downloading, and then becomes the
 * restart.
 *
 * Downloading is a separate press from installing, deliberately. The download
 * can happen while someone works; the restart takes their conversation with it,
 * so that moment is theirs to choose.
 */
/** The failing-check row's label and tooltip, exported for its test. */
export const CHECK_FAILING_LABEL = "Can't check for updates";
export const CHECK_FAILING_DETAIL =
  "Studio could not reach its update server, so it cannot tell whether a newer version is out. Click to try again.";

export function UpdateRow(): ReactNode {
  const [state, setState] = useState<UpdateState>({ status: "idle", version: null });

  useEffect(() => {
    let live = true;
    void window.studio?.updaterState().then((s) => {
      if (live) setState(s);
    });
    const stop = window.studio?.onUpdater(setState);
    return () => {
      live = false;
      stop?.();
    };
  }, []);

  if (state.status === "available") {
    return (
      <button className="foot-row" onClick={() => void window.studio?.updaterDownload()}>
        <Icon name="download" size={15} />
        <span className="foot-row__label">Update available</span>
        {state.version ? <span className="foot-row__note">v{state.version}</span> : null}
      </button>
    );
  }

  if (state.status === "downloading") {
    return (
      <div className="foot-row">
        <Icon name="download" size={15} />
        <span className="foot-row__label">Downloading…</span>
        <span className="foot-row__note">{state.percent ?? 0}%</span>
      </div>
    );
  }

  if (state.status === "downloaded") {
    return (
      <button className="foot-row foot-row--accent" onClick={() => void window.studio?.updaterInstall()}>
        <Icon name="arrowUp" size={15} />
        <span className="foot-row__label">Restart to update</span>
        {state.version ? <span className="foot-row__note">v{state.version}</span> : null}
      </button>
    );
  }

  // A failing check is not a failed update: nothing was downloaded or
  // installed, Studio just cannot find out whether there is anything to get.
  // Main only sends this after several scheduled checks in a row have failed,
  // or at once when a person pressed Retry (KYB-606). Its tooltip is fixed
  // text, not the raw error, which is in the log.
  if (state.status === "error" && state.failure === "check") {
    return (
      <button
        className="foot-row"
        title={CHECK_FAILING_DETAIL}
        onClick={() => void window.studio?.updaterCheck()}
      >
        <Icon name="alert" size={15} />
        <span className="foot-row__label">{CHECK_FAILING_LABEL}</span>
        <span className="foot-row__note">Retry</span>
      </button>
    );
  }

  // A failed download used to make this row simply disappear, which reads as
  // "the update finished" — the error was pushed from main and rendered nowhere.
  // Clicking retries, which is also the only manual check the app has.
  if (state.status === "error") {
    return (
      <button
        className="foot-row"
        title={state.error ?? "The update could not be downloaded."}
        onClick={() => void window.studio?.updaterCheck()}
      >
        <Icon name="alert" size={15} />
        <span className="foot-row__label">Update failed</span>
        <span className="foot-row__note">Retry</span>
      </button>
    );
  }

  return null;
}
