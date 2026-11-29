/**
 * Background worker (BullMQ): executes workflow runs, schedule triggers, entry evaluations and
 * AI agent turns, live whiteboard saves, private call mails and sweeps.
 * Shares src/server/** with the web process; never imports next/* or React.
 */
import { DelayedError, Worker, type Job } from "bullmq";
import IORedis from "ioredis";
import { eq } from "drizzle-orm";
import { env } from "@/server/env";
import { listCommunitiesToPurge } from "@/server/domain/communities";
import { purgeCommunity } from "@/server/domain/community-setup";
import { cleanupOrphanFormUploads } from "@/server/domain/collection-forms";
import { expireIdleCalls, sendCallInviteMail } from "@/server/domain/call-invitations";
import { logger } from "@/server/logger";
import { db, pool } from "@/server/db/client";
import { workflows } from "@/server/db/schema";
import { COMMUNITY_PURGE_GRACE_DAYS, WORKFLOW_QUEUE, ensureSystemSchedules, getQueue, syncSchedules, type WorkflowJob } from "@/server/workflows/queue";
import { createRun, executeRun } from "@/server/workflows/engine";
import { loadRegistry } from "@/server/workflows/registry";
import { evaluateContentVersion } from "@/server/domain/evaluation";
import { runTurn } from "@/server/agents/loop";
import { flushBoard } from "@/server/whiteboards/flush";

const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });

async function processJob(job: Job<WorkflowJob>, token?: string): Promise<void> {
  const data = job.data;
  if (data.kind === "whiteboard-flush") {
    const result = await flushBoard({ contentId: data.contentId, key: data.key });
    if ("postponeMs" in result && token) {
      // Same job, later: the session is still busy (docs/whiteboard.md 5.4).
      await job.moveToDelayed(Date.now() + result.postponeMs, token);
      throw new DelayedError();
    }
    if ("saved" in result) logger.info({ contentId: data.contentId, key: data.key, versionNo: result.saved }, "whiteboard session saved");
    else if ("skipped" in result) logger.debug({ contentId: data.contentId, key: data.key, reason: result.skipped }, "whiteboard flush skipped");
    return;
  }
  if (data.kind === "run") {
    await executeRun(data.runId);
    return;
  }
  if (data.kind === "evaluate") {
    const result = await evaluateContentVersion(data.contentId, data.versionId);
    if (!result.ok) logger.debug({ contentId: data.contentId, versionId: data.versionId, reason: result.reason }, "entry evaluation skipped");
    return;
  }
  if (data.kind === "agent-turn") {
    const result = await runTurn(data.threadId);
    if (result.status === "error") logger.warn({ threadId: data.threadId, error: result.error }, "agent turn ended with an error");
    return;
  }
  if (data.kind === "purge-communities") {
    // Deleted communities are kept for a grace period so an accidental deletion can be undone.
    const due = await listCommunitiesToPurge(COMMUNITY_PURGE_GRACE_DAYS);
    for (const c of due) {
      const { files } = await purgeCommunity(c.id);
      logger.info({ communityId: c.id, name: c.name, files }, "community purged after grace period");
    }
    if (due.length) logger.info({ count: due.length }, "purge sweep finished");
    return;
  }
  if (data.kind === "call-invite-mail") {
    const outcome = await sendCallInviteMail(data.meetingId, data.userId);
    logger.info({ callId: data.meetingId, userId: data.userId, outcome }, "call invitation mail");
    return;
  }
  if (data.kind === "expire-calls") {
    const ended = await expireIdleCalls();
    if (ended) logger.info({ ended }, "idle private calls ended");
    return;
  }
  if (data.kind === "cleanup-form-uploads") {
    const removed = await cleanupOrphanFormUploads();
    if (removed) logger.info({ removed }, "form uploads without a submission removed");
    return;
  }
  if (data.kind === "schedule") {
    const wf = await db.query.workflows.findFirst({ where: eq(workflows.id, data.workflowId) });
    if (!wf || wf.status !== "active" || wf.trigger.type !== "schedule") {
      logger.info({ workflowId: data.workflowId }, "schedule job for inactive/missing workflow – ignoring");
      return;
    }
    const now = new Date();
    const run = await createRun(wf, { scheduledFor: job.processedOn ? new Date(job.timestamp).toISOString() : now.toISOString(), firedAt: now.toISOString() });
    if (run) await executeRun(run.id);
  }
}

async function main() {
  await pool.query("select 1");
  logger.info({ redis: env.REDIS_URL.replace(/\/\/.*@/, "//***@") }, "worker: database and redis reachable");

  await loadRegistry();
  await syncSchedules();
  await ensureSystemSchedules();
  // Re-sync periodically in case a web instance changed schedules while we were down.
  const resync = setInterval(() => void syncSchedules().catch((err) => logger.warn({ err }, "schedule resync failed")), 5 * 60_000);

  const worker = new Worker<WorkflowJob>(WORKFLOW_QUEUE, processJob, {
    connection,
    concurrency: env.WORKFLOW_CONCURRENCY,
    lockDuration: 5 * 60_000,
  });
  worker.on("failed", (job, err) => logger.error({ jobId: job?.id, data: job?.data, err }, "workflow job failed"));
  worker.on("error", (err) => logger.error({ err }, "worker error"));

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "worker: shutting down");
    clearInterval(resync);
    await worker.close();
    await getQueue().close();
    await connection.quit();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  logger.info({ concurrency: env.WORKFLOW_CONCURRENCY }, "worker: ready");
}

main().catch((err) => {
  logger.error({ err }, "worker: fatal");
  process.exit(1);
});
