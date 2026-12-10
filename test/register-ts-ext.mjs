import { register } from "node:module";
register("./ts-ext-resolve.mjs", import.meta.url);

// KYB-712 AC6: refuse any process-group signal to a process this test did not start.
import "./helpers/group-signal-guard.mjs";
