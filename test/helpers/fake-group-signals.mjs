// KYB-712: for test files that mock `node:child_process` and hand `localMcp`
// fake children with made-up pids.
//
// On POSIX a local MCP server is stopped by signalling its process group,
// `process.kill(-pid, signal)`. For a fake child that pid belongs to nobody, or
// worse to some unrelated group on the test machine. `routeGroupSignals` takes
// the list the file pushes its fake children onto and hands any group signal
// aimed at one of them to that child's own `kill`, so a file that counts stops
// through `child.kill` still sees each one, and nothing real is signalled.
//
// Every group signal is also recorded in `groupSignals`, so a test can tell a
// group stop (the POSIX path) from a direct `child.kill` (the fallback).
//
// A group signal for a pid that is not one of the fakes goes on to the next
// `process.kill`, which in `npm test` is the group-signal guard: it refuses and
// fails the file.

/** @type {{ pid: number, signal: string | number | undefined }[]} */
export const groupSignals = [];

/**
 * @param {Array<{ pid?: number, kill(signal?: string | number): unknown }>} spawned
 *   the array the file pushes its fake children onto. Files empty it between
 *   tests while a server from an earlier test may still be running, so every
 *   child pushed onto it is also recorded here, and a signal is matched
 *   against all of them, newest first. A file whose fakes share one pid while
 *   more than one may be running must give them distinct pids: the signal
 *   carries only the pid, so it cannot tell them apart.
 */
export function routeGroupSignals(spawned) {
  const seen = [];
  const push = spawned.push;
  spawned.push = function recordingPush(...children) {
    seen.push(...children);
    return push.apply(this, children);
  };
  const next = process.kill;
  process.kill = function routedKill(pid, signal) {
    if (typeof pid === "number" && pid < 0) {
      const child = seen.findLast((candidate) => candidate.pid === -pid);
      if (child) {
        groupSignals.push({ pid: -pid, signal });
        child.kill(signal);
        return true;
      }
    }
    return next.call(process, pid, signal);
  };
}
