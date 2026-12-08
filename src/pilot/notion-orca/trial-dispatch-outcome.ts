import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const providerCode = z.enum([
  "runtime_timeout",
  "runtime_unavailable",
  "remote_runtime_unavailable",
  "invalid_runtime_response",
  "invalid_argument",
  "invalid_params",
  "no_active_sender_terminal",
  "no_active_terminal",
  "consumer_fenced",
  "terminal_handle_stale",
  "terminal_gone",
  "terminal_not_found",
  "task_not_found",
  "agent_unconfigured",
  "worker_agent_unavailable",
  "worker_prompt_too_large",
  "agent_server_route_refused",
  "incompatible_runtime",
  "delivery_in_progress",
  "retry_not_replayable",
  "start_failed",
  "start_outcome_unknown",
  "turn_start_unobserved",
  "agent_not_ready",
  "worker_inventory_incomplete",
  "method_not_found",
  "runtime_error",
]);
const systemCode = z.enum([
  "ENOENT",
  "EACCES",
  "EPIPE",
  "ETIMEDOUT",
  "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
]);
const exitSignal = z.enum(["SIGHUP", "SIGINT", "SIGTERM", "SIGKILL", "SIGPIPE", "SIGABRT"]);
const requestId = z.uuid();
const dispatchId = z.string().regex(/^ctx_[a-zA-Z0-9-]+$/);
const disposition = z.enum(["in_progress", "not_sent", "outcome_unknown"]);
const transportErrors = new Set([
  "runtime_unavailable",
  "remote_runtime_unavailable",
  "runtime_timeout",
  "invalid_runtime_response",
]);
export const dispatchObservation = z
  .object({
    outcome: z.enum(["not-sent", "rejected-without-effects", "received", "outcome-unknown"]),
    code: z.union([providerCode, z.literal("spawn-failed"), z.literal("unclassified")]),
    detail: z.literal("target-agent-unrecognized").optional(),
    exitCode: z.int().min(0).max(255).optional(),
    systemCode: systemCode.optional(),
    signal: exitSignal.optional(),
    requestId: requestId.optional(),
    dispatchId: dispatchId.optional(),
    officialDisposition: disposition.optional(),
    retryWithSameRequest: z.literal(true).optional(),
  })
  .strict();
export type DispatchObservation = z.infer<typeof dispatchObservation>;

export class TrialDispatchError extends Error {
  constructor(
    readonly observation: DispatchObservation,
    readonly phase: "worker-start" | "run-create" | "lookup" = "worker-start",
  ) {
    super("Orca dispatch requires reconciliation.");
  }
}

const details = z.object({
  requestSent: z.boolean().optional(),
  effectsApplied: z.boolean().optional(),
  effects: z.array(z.unknown()).optional(),
  residualResources: z.array(z.unknown()).optional(),
  accepted: z.unknown().optional(),
  orchestrationRequestId: requestId.optional(),
  dispatchId: dispatchId.optional(),
  recovery: z
    .object({
      orchestrationRequestId: requestId.optional(),
      dispatchId: dispatchId.optional(),
      disposition: disposition.optional(),
      recoveryBlocked: z.boolean().optional(),
      retryCommand: z.array(z.string()).optional(),
    })
    .optional(),
});
const envelope = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const failure = z.object({
  code: z.string().optional(),
  message: z.unknown().optional(),
  data: z.unknown().optional(),
});
const issued = z.object({
  dispatchId,
  state: z.enum(["failed", "outcome_unknown", "starting", "ready"]),
});

function refusedTargetAgent(args: string[], message: unknown, id: string | undefined): boolean {
  const flag = args.indexOf("--terminal");
  const target = args[flag + 1];
  if (
    args[0] !== "orchestration" ||
    args[1] !== "worker-start" ||
    args.includes("--agent") ||
    flag < 0 ||
    !target
  )
    return false;
  const text = `Terminal ${target} is not running a recognized agent.`;
  return (
    message === text || (!!id && message === `${text} Orchestration mutation request ID: ${id}.`)
  );
}

/** Retain only fixed diagnostics and the provider keys needed for a private read-back. */
export function readOrcaReply(
  args: string[],
  stdout: string,
  stderr: string,
  error: {
    code?: string | number | null | undefined;
    syscall?: string | undefined;
    killed?: boolean | undefined;
    signal?: string | null | undefined;
  } | null,
): unknown {
  const stderrCode = providerCode.safeParse(/^error: ([a-z_]+):/mu.exec(stderr)?.[1]).data;
  const exitCode = z
    .int()
    .min(0)
    .max(255)
    .safeParse(error === null ? 0 : error.code).data;
  const nativeCode = systemCode.safeParse(error?.code).data;
  const signal = exitSignal.safeParse(error?.signal).data;
  const failed = (observation: DispatchObservation) =>
    new TrialDispatchError({
      ...observation,
      ...(exitCode !== undefined && { exitCode }),
      ...(nativeCode && { systemCode: nativeCode }),
      ...(signal && { signal }),
    });
  const unknown = (code: DispatchObservation["code"] = stderrCode ?? "unclassified") =>
    failed({ outcome: "outcome-unknown", code });
  if (error?.syscall === "spawn orca" && (error.code === "ENOENT" || error.code === "EACCES"))
    throw failed({ outcome: "not-sent", code: "spawn-failed" });

  let reply;
  try {
    reply = envelope.parse(JSON.parse(stdout));
  } catch {
    throw unknown();
  }
  if (reply.ok && !error) return reply.result;
  const e = failure.safeParse(reply.error).data;
  const code = providerCode.safeParse(e?.code).data ?? stderrCode ?? "unclassified";
  const worker = issued.safeParse(reply.result).data;
  const data = details.safeParse(e?.data).data;
  const r = data?.recovery;
  const id = data?.orchestrationRequestId;
  if (
    (r?.orchestrationRequestId && id !== r.orchestrationRequestId) ||
    (r?.dispatchId && data?.dispatchId && r.dispatchId !== data.dispatchId)
  )
    throw unknown(code);
  const assigned = r?.dispatchId ?? data?.dispatchId;
  if (worker && assigned && worker.dispatchId !== assigned) throw unknown(code);
  if (worker)
    throw failed({
      outcome: "received",
      code:
        providerCode.safeParse(e?.code).data ??
        (worker.state === "failed" ? "start_failed" : "start_outcome_unknown"),
      dispatchId: worker.dispatchId,
      ...(id && { requestId: id }),
      ...(r?.disposition && { officialDisposition: r.disposition }),
    });
  // Only identify the explicit target check from its structured, target-bound refusal.
  // This diagnostic is independent of the provider's evidence about effects and retries.
  const targetDetail =
    !reply.ok &&
    e?.code === "agent_unconfigured" &&
    !assigned &&
    refusedTargetAgent(args, e.message, id)
      ? { detail: "target-agent-unrecognized" as const }
      : {};
  if (!data || reply.ok) throw failed({ outcome: "outcome-unknown", code, ...targetDetail });
  const effects = !!(
    data.effectsApplied ||
    data.effects?.length ||
    data.residualResources?.length ||
    data.accepted != null
  );
  const exited = !error?.killed && !error?.signal && exitCode !== undefined;
  const unsent =
    exited &&
    data.requestSent === false &&
    !assigned &&
    !effects &&
    (!r || r.disposition === "not_sent");
  const outcome =
    assigned || r?.disposition === "in_progress"
      ? "received"
      : unsent
        ? "not-sent"
        : exited && data.effectsApplied === false && !effects && !r
          ? "rejected-without-effects"
          : "outcome-unknown";
  // The CLI may name its configured executable. Reconstruct the call; never run a returned command.
  const executable = r?.retryCommand?.[0];
  const retry =
    unsent &&
    transportErrors.has(e?.code ?? "") &&
    id &&
    r?.disposition === "not_sent" &&
    r.recoveryBlocked === false &&
    r.orchestrationRequestId === id &&
    executable &&
    (executable === "orca" || executable === process.env.ORCA_CLI_COMMAND?.trim()) &&
    isDeepStrictEqual(r.retryCommand, [executable, ...args, "--retry-request", id]);
  throw failed({
    outcome,
    code,
    ...targetDetail,
    ...(id && { requestId: id }),
    ...(assigned && { dispatchId: assigned }),
    ...(r?.disposition && { officialDisposition: r.disposition }),
    ...(retry && { retryWithSameRequest: true as const }),
  });
}
