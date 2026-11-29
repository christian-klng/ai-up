import { Queue } from "bullmq";
import IORedis from "ioredis";
import { eq } from "drizzle-orm";
import { db } from "@/server/db/client";
import { workflows } from "@/server/db/schema";
import { env } from "@/server/env";
import { logger } from "@/server/logger";
import { scheduleToRepeat, type ScheduleConfig } from "./triggers";

/**
 * BullMQ queue "workflow-runs": jobs of four kinds
 *  - { kind: "run", runId }                  → execute an already created run
 *  - { kind: "schedule", workflowId }        → repeatable job (job scheduler) → creates + executes a run
 *  - { kind: "evaluate", contentId, versionId } → LLM check of an entry against its template criteria
 *  - { kind: "agent-turn", threadId }        → one turn of an AI agent chat (tool loop, streams to the UI)
 *  - { kind: "purge-communities" }           → daily sweep: deletes communities whose grace period ran out
 *  - { kind: "cleanup-form-uploads" }        → daily sweep: removes public-form uploads nobody submitted
 *  - { kind: "whiteboard-flush", contentId, key } → saves a live whiteboard session as an entry version
 *  - { kind: "call-invite-mail", meetingId, userId } → invitation mail for a private call (docs/private-calls.md 5.6)
 *  - { kind: "expire-calls" }                → daily sweep: ends private calls left idle for a day
 * Web enqueues; the worker consumes (see worker/index.ts).
 */
export const WORKFLOW_QUEUE = "workflow-runs";
export type WorkflowJob =
  | { kind: "run"; runId: string }
  | { kind: "schedule"; workflowId: string }
  | { kind: "evaluate"; contentId: string; versionId: string }
  | { kind: "agent-turn"; threadId: string }
  | { kind: "purge-communities" }
  | { kind: "cleanup-form-uploads" }
  | { kind: "whiteboard-flush"; contentId: string; key: string }
  | { kind: "call-invite-mail"; meetingId: string; userId: string }
  | { kind: "expire-calls" };

const g = globalThis as unknown as { __aiupQueue?: Queue<WorkflowJob>; __aiupQueueConn?: IORedis };

export function getQueue(): Queue<WorkflowJob> {
  if (!g.__aiupQueue) {
    g.__aiupQueueConn = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });
    g.__aiupQueue = new Queue<WorkflowJob>(WORKFLOW_QUEUE, {
      connection: g.__aiupQueueConn,
      defaultJobOptions: { removeOnComplete: 500, removeOnFail: 1000, attempts: 1 },
    });
  }
  return g.__aiupQueue;
}

export async function enqueueRun(runId: string): Promise<void> {
  await getQueue().add("run", { kind: "run", runId }, { jobId: `run-${runId}` });
}

/**
 * Queues an entry evaluation. Best effort: saving an entry must never fail because Redis hiccuped.
 * The job id dedupes repeated requests for the same version (e.g. re-check while one is still queued).
 */
export async function enqueueEvaluation(contentId: string, versionId: string): Promise<void> {
  try {
    // removeOnComplete/Fail frees the job id again – otherwise a later re-check of the same
    // version would be swallowed as a duplicate. Outcomes are logged and stored in the DB anyway.
    await getQueue().add("evaluate", { kind: "evaluate", contentId, versionId }, { jobId: `eval-${versionId}`, removeOnComplete: true, removeOnFail: true });
  } catch (err) {
    logger.warn({ err, contentId, versionId }, "could not enqueue entry evaluation");
  }
}

/**
 * Queues one agent turn. The job id keeps a thread single-tracked: while a turn is queued or
 * running, a second send cannot start a parallel loop on the same conversation.
 */
export async function enqueueAgentTurn(threadId: string): Promise<"queued" | "busy"> {
  const queue = getQueue();
  const jobId = `agent-${threadId}`;
  // A plain add() with an existing job id is silently swallowed, which would lose the message.
  // Checking first lets the caller say "busy" instead.
  if (await queue.getJob(jobId)) return "busy";
  await queue.add("agent-turn", { kind: "agent-turn", threadId }, { jobId, removeOnComplete: true, removeOnFail: true });
  return "queued";
}

export const whiteboardFlushJobId = (contentId: string, key: string) => `wb-${contentId}-${key}`;

/**
 * Queues the save of a live whiteboard session. One job per board (the id dedupes); the worker
 * postpones it itself while the session is busy (see src/server/whiteboards/flush.ts). `expedite`
 * pulls an already waiting job forward – used when the last participant leaves.
 */
export async function scheduleWhiteboardFlush(contentId: string, key: string, delayMs: number, opts: { expedite?: boolean } = {}): Promise<void> {
  try {
    const queue = getQueue();
    const jobId = whiteboardFlushJobId(contentId, key);
    const existing = await queue.getJob(jobId);
    if (existing) {
      if (opts.expedite && (await existing.isDelayed())) await existing.changeDelay(delayMs);
      return;
    }
    await queue.add("whiteboard-flush", { kind: "whiteboard-flush", contentId, key }, { jobId, delay: delayMs, removeOnComplete: true, removeOnFail: true });
  } catch (err) {
    logger.warn({ err, contentId, key }, "could not schedule whiteboard save");
  }
}

// BullMQ forbids ":" in custom ids
const schedulerId = (workflowId: string) => `wf-${workflowId}`;

/**
 * Reconciles BullMQ job schedulers with active schedule-trigger workflows.
 * Idempotent; called after every workflow change and on worker start.
 */
export async function syncSchedules(): Promise<void> {
  const queue = getQueue();
  // Deliberately across all communities: the scheduler is platform-wide and every job carries its
  // own workflow id, from which the run takes the community again (see dispatch.ts / engine.ts).
  const active = await db.query.workflows.findMany({ where: eq(workflows.status, "active") });
  const wanted = new Map<string, ScheduleConfig>();
  for (const w of active) if (w.trigger.type === "schedule") wanted.set(w.id, w.trigger.config as ScheduleConfig);

  const existing = await queue.getJobSchedulers(0, 1000);
  for (const s of existing) {
    if (!s.key.startsWith("wf-")) continue;
    const wfId = s.key.slice(3);
    if (!wanted.has(wfId)) {
      await queue.removeJobScheduler(s.key);
      logger.info({ workflowId: wfId }, "schedule removed");
    }
  }
  for (const [wfId, cfg] of wanted) {
    const repeat = scheduleToRepeat(cfg);
    // upsert replaces the schedule when pattern/every changed
    await queue.upsertJobScheduler(schedulerId(wfId), repeat, { name: "schedule", data: { kind: "schedule", workflowId: wfId }, opts: { removeOnComplete: 100, removeOnFail: 100 } });
  }
  logger.debug({ count: wanted.size }, "schedules synced");
}

/** Grace period between deleting a community and it being gone for good (docs/communities.md 6.7). */
export const COMMUNITY_PURGE_GRACE_DAYS = 14;

const PURGE_SCHEDULER_ID = "sys-purge-communities";

/**
 * Registers the daily sweep that removes communities past their grace period. A job scheduler like
 * the workflow ones, but owned by the system – the `sys-` prefix keeps `syncSchedules()` from
 * treating it as an orphaned workflow and removing it.
 */
export async function ensureSystemSchedules(): Promise<void> {
  await getQueue().upsertJobScheduler(
    PURGE_SCHEDULER_ID,
    { pattern: "17 3 * * *", tz: env.APP_TIMEZONE },
    { name: "purge-communities", data: { kind: "purge-communities" }, opts: { removeOnComplete: 20, removeOnFail: 20 } },
  );
  await getQueue().upsertJobScheduler(
    "sys-cleanup-form-uploads",
    { pattern: "47 3 * * *", tz: env.APP_TIMEZONE },
    { name: "cleanup-form-uploads", data: { kind: "cleanup-form-uploads" }, opts: { removeOnComplete: 20, removeOnFail: 20 } },
  );
  await getQueue().upsertJobScheduler(
    "sys-expire-calls",
    { pattern: "27 4 * * *", tz: env.APP_TIMEZONE },
    { name: "expire-calls", data: { kind: "expire-calls" }, opts: { removeOnComplete: 20, removeOnFail: 20 } },
  );
}

export async function nextScheduledRun(workflowId: string): Promise<Date | null> {
  const s = await getQueue().getJobScheduler(schedulerId(workflowId));
  return s?.next ? new Date(s.next) : null;
}
