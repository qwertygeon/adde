import { randomUUID } from "node:crypto";

// These wire values also identify attempts already saved by the pilot.
const prefixes = {
  project: "prj_",
  work: "wrk_",
  task: "tsk_",
  session: "session-",
  attempt: "att_",
  dispatch: "dsp_",
} as const;

export function newPilotId(kind: keyof typeof prefixes): string {
  return prefixes[kind] + randomUUID().replaceAll("-", "");
}

export function isPilotDispatchKey(value: string): boolean {
  return (
    value.startsWith(prefixes.dispatch) &&
    /^[0-9A-Za-z]{1,64}$/.test(value.slice(prefixes.dispatch.length))
  );
}
