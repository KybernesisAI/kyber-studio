// KYB-712 AC6: no test may send a process-group signal to a process it did not
// start.
//
// Local MCP servers are stopped on POSIX with `process.kill(-pid)`, which
// signals every process in the group whose id is `pid`. Several test files hand
// `localMcp` fake children with made-up pids (4242, 4000+n and so on); a stop
// there would send a real SIGTERM to whatever group on the test machine has
// that id. Those files route the signal to the fake child instead
// (`fake-group-signals.mjs`). This guard is the backstop for a file that does
// not: it is loaded into every `npm test` process by `register-ts-ext.mjs`, and
// it refuses any group signal whose group leader is not a child of the process
// sending it.
//
// A refusal throws, but the code under test may catch that (`killGroup` falls
// back to the handle on any error but ESRCH), so it also fails the file another
// way: the error is rethrown outside any try, which the test runner reports as
// a failure, and the process exit code is forced to 1.
//
// Only a positive integer pid names one process; those go straight through.
// Anything else is a signal to a group or to nothing: a negative pid is let
// through only when its group leader is a child of this process, and `0` (this
// process's own group, which holds the test runner), `-1` (every process this
// user may signal) and a pid that is not an integer at all (`-undefined`, a
// stop of a child that never got a pid) are always refused.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const realKill = process.kill.bind(process);

/** The parent pid of `pid`, or undefined when there is no such process. */
function parentOf(pid) {
  if (process.platform === "linux") {
    let stat;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return undefined;
    }
    // `pid (comm) state ppid ...`; comm may hold spaces or parentheses, so
    // read from after the LAST closing parenthesis.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(fields[1]);
  }
  try {
    const out = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
    const ppid = Number(out.trim());
    return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
  } catch {
    return undefined;
  }
}

/** Every refusal so far, for a test that checks the guard itself. */
export const refusals = [];

let failing = false;
function failTheFile(error) {
  refusals.push(error.message);
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
  if (!failing) {
    failing = true;
    process.on("exit", () => {
      process.exitCode = 1;
    });
  }
  setImmediate(() => {
    throw error;
  });
}

/** Why a signal to `pid` is refused, or undefined when it may go. */
function refusal(pid) {
  const n = Number(pid);
  if (Number.isInteger(n) && n > 0) return undefined;
  if (!Number.isInteger(n) || n === 0 || n === -1) return "it does not name one process group this test started";
  if (parentOf(-n) !== process.pid) return `process ${-n} is not a child of this test process (${process.pid})`;
  return undefined;
}

process.kill = function guardedKill(pid, signal) {
  const why = refusal(pid);
  if (why) {
    const error = new Error(
      `KYB-712 group-signal guard: refused process.kill(${String(pid)}, ${String(signal)}): ${why}. ` +
        `A test that hands out fake children must route group signals to them ` +
        `(test/helpers/fake-group-signals.mjs).`,
    );
    error.code = "EPERM";
    failTheFile(error);
    throw error;
  }
  return realKill(pid, signal);
};
