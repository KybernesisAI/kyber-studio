import { spawn, type ChildProcess } from "node:child_process";
import { join, posix } from "node:path";

/**
 * How to run a command line, and how to stop it, on the platform we are on.
 *
 * Both of this app's command-execution paths — the local-exec relay and local
 * MCP servers — used to hardcode `spawn(process.env.SHELL ?? "/bin/bash",
 * ["-lc", line])`. On Windows there is no `SHELL`, no `/bin/bash` and no `-lc`,
 * so both were dead on arrival rather than degraded.
 *
 * The POSIX form is unchanged by this module. Only Windows is new.
 */

export interface ShellInvocation {
  /** The program to spawn. */
  file: string;
  /** Its arguments, with the command line as the final element. */
  args: string[];
  /**
   * Windows only. Pass straight to `spawn`; on POSIX it is `undefined` and
   * `spawn` ignores it.
   */
  windowsVerbatimArguments?: boolean;
}

/**
 * Run `commandLine` through this platform's shell.
 *
 * ## Why a shell at all
 *
 * The relay receives a command LINE from an agent — `npm test && npm run lint`,
 * pipes, globs and all — not a program plus arguments. Something has to parse
 * it, and that is what a shell is for.
 *
 * ## Why a LOGIN shell on POSIX, and why Windows needs no equivalent
 *
 * `-l` sources the user's profile, so an agent told "run npm test" gets the npm
 * the user has rather than the minimal PATH an Electron app inherits. On
 * Windows there is no profile to source: PATH lives in the registry and is
 * inherited by every process, so the reason for `-l` does not transfer and
 * there is nothing to replace it with.
 *
 * Windows still needs the shell for a different reason — `npx` and friends are
 * `.cmd` shims, and node's own documentation states that `.bat` and `.cmd`
 * files cannot be spawned directly. It recommends spawning `cmd.exe` and
 * passing the command as an argument, which is what this does.
 *
 * ## Why not `shell: true`
 *
 * Because on POSIX it runs `/bin/sh`, NOT a login shell — which would throw
 * away the entire reason this module exists. Everything above about the user's
 * own PATH would stop being true.
 *
 * There is also DEP0190, a runtime deprecation as of node 24 covering
 * `shell: true` when an args array is passed too, because those args are
 * space-joined rather than escaped. That one does not strictly apply to us —
 * node only emits it when `args.length > 0` — so it is a reason to distrust the
 * option, not the reason this module does not use it.
 *
 * ## The two Windows switches
 *
 * - `/d` skips any `AutoRun` command the user has in the registry. Without it,
 *   every agent-issued command would first run whatever `AutoRun` holds, and
 *   its output would arrive interleaved with the command's own.
 * - `/s` makes `cmd.exe` strip the FIRST and LAST quote of the string after
 *   `/c` and otherwise leave it alone. That is why the command line is wrapped
 *   in a pair of quotes here: the pair `/s` eats has to be OURS. Without the
 *   wrap it eats the caller's, so `"C:\\Program Files\\nodejs\\npm.cmd" test`
 *   becomes an attempt to run `C:\\Program` — and a path under
 *   `C:\\Program Files` is the ordinary Windows shape, not an edge case.
 *   `windowsVerbatimArguments` then stops node adding quoting of its own on
 *   top. This is the form node itself uses internally for `shell: true`.
 *
 * What is TESTED: the file and argv this returns on both platforms, that the
 * command line is always the last element, and that `ComSpec` and `SHELL` are
 * honoured when set. Whether `cmd.exe` then behaves as documented is not
 * tested here — it cannot be, off Windows.
 */
export function shellInvocation(commandLine: string): ShellInvocation {
  // Read at call time, not at module load: a test can pin `process.platform`
  // around a single call, and the main process never changes platform anyway.
  if (process.platform === "win32") {
    return {
      // Microsoft requires %COMSPEC% in the root environment but not in a
      // child's, so node falls back to the bare name; so do we.
      file: process.env.ComSpec ?? "cmd.exe",
      // The wrap is load-bearing, not decoration — see the docblock. Review
      // found this missing: the comment above described the mechanism
      // correctly while the code supplied no pair for `/s` to strip.
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }
  return {
    file: process.env.SHELL ?? "/bin/bash",
    args: ["-lc", commandLine],
  };
}

/**
 * The shells whose login form runs `mcpServerInvocation`'s script, by basename.
 *
 * The script is POSIX syntax. fish and tcsh would not run it, so a shell not
 * on this list is started exactly as `shellInvocation` starts it, and prints
 * no marker (KYB-708).
 */
const MARKER_SHELLS = new Set(["bash", "zsh", "sh", "dash", "ksh", "ash"]);

/** What `mcpServerInvocation` returns: the spawn, and the marker it prints. */
export interface McpServerInvocation extends ShellInvocation {
  /**
   * The line the shell writes to stderr once the user's profile has run and
   * before the server starts, or `undefined` when this invocation prints none.
   */
  marker?: string;
}

/**
 * Run a local MCP server's `commandLine`, marking where the profile ends.
 *
 * ## Why a marker
 *
 * A login shell runs the user's profile before the command, and whatever the
 * profile writes to stderr arrives on the same pipe as the server's own
 * stderr. The panel showed those lines as the server's words, and Connect
 * could open a link the profile printed instead of the server's sign-in link
 * (KYB-708). So for a shell on the allow-list this prints `marker` on its own
 * line after the profile, and the reader in `localMcp.ts` drops every stderr
 * line that came before it.
 *
 * ## The form, and why
 *
 * `$SHELL -lc '<script>' $SHELL '<commandLine>'`. The login shell runs the
 * profile, then the script, which prints the marker and then replaces itself
 * with a NON-login shell of the same kind running the command line. So:
 *
 * - the command line is its own argument (`$1`), and is never part of the
 *   script's text, so nothing in it is parsed twice;
 * - the profile's exported environment, PATH included, carries over, which is
 *   the reason `-l` is used at all;
 * - `exec` keeps the process we hold as the server's shell, so stopping a
 *   server stops it as it did before. `eval "$1"` was measured leaving the
 *   server running under bash after SIGTERM, because bash stayed as its parent;
 * - `${BASH_VERSION:+--norc}` passes `--norc` to bash, and expands to nothing
 *   in every other shell unless `BASH_VERSION` is exported into the
 *   environment it inherits. bash never exports it; if something else did,
 *   dash, zsh and mksh would refuse `--norc` and the server would fail to
 *   start, with the shell's error shown by Check again. A non-login `bash -c`
 *   reads `~/.bashrc` when its stdin is a socket and the `SHLVL` it inherits
 *   is unset or 0 (bash adds one, then checks for below 2), because it then
 *   thinks rshd or sshd started it. Node's stdin pipe is a socket, and an app started
 *   from a desktop session may have no `SHLVL`, so without `--norc` a
 *   `.bashrc` line would arrive after the marker and be shown as the server's.
 *   A login shell never reads `.bashrc` itself, so the plain `bash -lc` form
 *   never did either.
 *
 * What it costs:
 *
 * - the command line can no longer call a function the profile defines, or
 *   read a variable the profile sets without exporting it;
 * - `BASH_ENV` (bash) and `~/.zshenv` (zsh) now run twice per start, once
 *   before the marker and once after it, in the shell the script execs. What
 *   they print after the marker is still shown as the server's, as it was
 *   before the marker existed;
 * - `$1` is set while the profile runs, so a profile that runs a top-level
 *   `set --` or `shift` changes the command that runs.
 *
 * The marker is put into the script as text rather than passed in the
 * environment, which the server would inherit. That is only safe because the
 * caller generates it from letters, digits and hyphens, and it is checked here.
 * `printf` writes a newline first, so a profile's unfinished last line cannot
 * join it.
 *
 * ## Only for MCP servers, and not on Windows
 *
 * The run-commands action keeps `shellInvocation` unchanged. On Windows this
 * IS `shellInvocation`: `/d` already stops `cmd.exe` running AutoRun, the
 * nearest thing Windows has to a profile, so there is nothing to mark.
 */
export function mcpServerInvocation(commandLine: string, marker: string): McpServerInvocation {
  if (process.platform === "win32") return shellInvocation(commandLine);
  const shell = process.env.SHELL ?? "/bin/bash";
  if (!MARKER_SHELLS.has(posix.basename(shell))) return { file: shell, args: ["-lc", commandLine] };
  // Interpolated into shell text below, so anything but this alphabet would be
  // a quoting bug. It never happens with the caller's markers; this is a guard.
  if (!/^[A-Za-z0-9-]+$/.test(marker)) throw new Error("A shell marker must be letters, digits and hyphens.");
  const script = `printf '\\n%s\\n' ${marker} >&2; exec "$0" \${BASH_VERSION:+--norc} -c "$1"`;
  return { file: shell, args: ["-lc", script, shell, commandLine], marker };
}

/**
 * Stop a shell-spawned child and anything it started.
 *
 * ## The name is only fully true on Windows. Read this before trusting it.
 *
 * **On Windows** `cmd.exe /c` never execs: it creates a separate child and
 * waits. Terminating the pid we hold would stop `cmd.exe` and leave the actual
 * command — a build, a test run, a dev server — running with no parent and no
 * handle. `taskkill /T` walks the tree and `/F` does not ask, so here the whole
 * tree really does go.
 *
 * **On POSIX only the direct child is signalled, and a compound command can
 * still orphan.** `bash -lc 'sleep 5'` execs, so the pid we hold IS `sleep`.
 * `bash -lc 'sleep 5 && echo done'` does not: bash stays, forks, and killing
 * the pid we hold leaves `sleep` reparented to init. Compound lines are exactly
 * what the relay is for, so this is a real hole — but it is PRE-EXISTING and
 * unchanged by this module, which is why it is documented rather than fixed
 * here. Closing it needs a process group (`detached` at the spawn plus
 * `process.kill(-pid)`), which is a live behaviour change on the platform that
 * has users, and belongs in its own ticket.
 *
 * For local MCP servers that ticket was KYB-712: they are spawned detached on
 * POSIX and stopped with `killGroup` below, never with this. The run-commands
 * action still comes here, so for it the hole above is still open.
 *
 * Measured, not assumed: `bash -lc 'sleep 5 && echo done'` then `kill -9` on
 * the shell's pid leaves `sleep` running with ppid 1.
 *
 * ## The signal, and why it is a parameter
 *
 * Callers had different ones and both are preserved. `stopAll` used a bare
 * `child.kill()`, which is SIGTERM — an MCP server's one chance to flush state
 * or drop a lockfile — so SIGTERM is the default. The relay's timeout used
 * SIGKILL and passes it explicitly.
 *
 * On Windows the distinction does not exist: `taskkill /F` is forceful either
 * way, because there is no graceful signal to send. Stated rather than hidden.
 *
 * REASONED, not measured: that `cmd.exe /c` orphans its child. It follows from
 * documented behaviour, not from an observation on Windows. The observation
 * that would confirm it is a timed-out `run-command` on Windows leaving no
 * stray process in Task Manager.
 *
 * What is TESTED: the signal each caller gets on POSIX, that Windows shells out
 * to `taskkill` with the tree and force flags and the child's own pid, and both
 * fallbacks when `taskkill` cannot run.
 */
export function killTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  if (process.platform === "win32") {
    if (typeof child.pid === "number") {
      try {
        // Absolute path rather than the bare name: this is the process-control
        // path of a component that runs agent-supplied commands, so it should
        // not be resolvable through PATH.
        const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
        // Detached and fully ignored: we are not waiting on the killer, and its
        // output would otherwise be attributed to the command being killed.
        const killer = spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          detached: true,
        });
        killer.unref();
        // A failed `taskkill` must not surface as an unhandled error event on a
        // process we are already abandoning.
        killer.on("error", () => child.kill());
        return;
      } catch {
        // Fall through to the handle we hold.
      }
    }
    // No signal name: once we are down to the handle on Windows this is a
    // TerminateProcess either way, and `signal` has nothing left to express.
    child.kill();
    return;
  }
  child.kill(signal);
}

/**
 * Stop a child that was spawned `detached` on POSIX, together with everything
 * in its process group (KYB-712). Only for such a child: `detached` makes it
 * the leader of a new group (and a new session, so it has no controlling
 * terminal) whose id is its pid, so `-pid` names that group and nothing
 * else. Sent to a child that was NOT spawned detached, `-pid`
 * would name whatever group happens to have that id, so callers decide from
 * how they spawned, never from the platform at the time of the stop.
 *
 * Why a group: local MCP servers start through the login shell, and whether
 * the pid we hold is the server depends on the shell. bash hands its pid to
 * the last command of a simple line; dash never does, and bash does not for a
 * line such as `<server>; true`. Then the pid is the shell, signalling it ends
 * the shell, and the server is left running with its credentials in its
 * environment. The group holds the shell, the server and anything the server
 * started in its group, whatever the shell did. A descendant that leaves the
 * group (`setsid`, `setpgid`, a server's own detached workers) is not reached.
 *
 * - SIGTERM by default, as `killTree` sends: a server's one chance to flush
 *   state or drop a lockfile.
 * - A group that is already gone (ESRCH) is not an error: everything in it has
 *   exited, which is what a stop wants.
 * - No pid (a child whose spawn failed) means no group: the handle is
 *   signalled instead, which is what was done before.
 * - Any other failure (EPERM, say) falls back to the handle, so a stop never
 *   does less than it did before this existed.
 * - Windows has no process groups to signal; there this is `killTree`, which
 *   walks the tree with `taskkill /T`.
 *
 * It does not set `child.killed`, which only `child.kill()` sets. Callers take
 * the child out of their own bookkeeping before stopping it, so nothing reads
 * `killed` to decide whether a stopped server is running.
 *
 * MEASURED, Linux, dash 0.5.12 and bash 5.2.21: through `-lc` and KYB-708's
 * marker form, SIGTERM to the pid we hold leaves the server running under dash
 * and under bash with `<server>; true`; SIGTERM to the group ends it in both.
 */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  if (process.platform === "win32") {
    killTree(child, signal);
    return;
  }
  if (!child.pid) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    child.kill(signal);
  }
}
