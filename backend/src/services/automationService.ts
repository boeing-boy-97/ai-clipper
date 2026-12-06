import { supabaseAdmin } from "../config/supabase.js";
import { badRequest, conflict, forbidden, notFound, serverError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { createProcessJob } from "./jobService.js";
import { notify } from "./notificationService.js";

/**
 * Automation workflows.
 *
 * `ac_automation_workflows` and `ac_workflow_runs` existed in the schema with no code behind
 * them, so "Create automation" was a one-shot project action with no reusable or pausable
 * definition. This is the real engine:
 *
 *  - A workflow is a durable definition (source, clip settings, target accounts, approval and
 *    publishing mode) that can be run many times.
 *  - A run is one execution with a checkpoint trail, so a failed run is inspectable and a
 *    resumed run does not redo paid AI work (the worker reads the same checkpoints).
 *  - Enabling auto-publish is gated: it requires at least one connected publishing account and
 *    an explicit level of consent, because the platform policies require specific consent
 *    before uploading on a user's behalf.
 */

export type AutomationMode = "manual" | "bulk" | "auto";

export type WorkflowInput = {
  name: string;
  projectId?: string | null;
  sourceId?: string | null;
  settings?: Record<string, unknown>;
  targetAccountIds?: string[];
  mode?: AutomationMode;
  enabled?: boolean;
  schedule?: { timezone?: string; maxPerDay?: number; minIntervalMinutes?: number } | null;
};

const MODE_TO_FLAGS: Record<AutomationMode, { autoApprove: boolean; autoPublish: boolean }> = {
  // Manual is the default for a first release: a human reviews every clip.
  manual: { autoApprove: false, autoPublish: false },
  bulk: { autoApprove: true, autoPublish: false },
  auto: { autoApprove: true, autoPublish: true },
};

function flagsToMode(row: { auto_approve: boolean; auto_publish: boolean }): AutomationMode {
  if (row.auto_publish) return "auto";
  if (row.auto_approve) return "bulk";
  return "manual";
}

/** Target accounts must belong to the caller and be publishing-capable. */
async function assertAccounts(userId: string, accountIds: string[]): Promise<void> {
  if (!accountIds.length) return;
  const { data, error } = await supabaseAdmin
    .from("ac_social_accounts")
    .select("id, user_id, status, publishing_enabled, platform")
    .in("id", accountIds);
  if (error) throw serverError(error.message);

  const found = new Map((data ?? []).map((a) => [a.id, a]));
  for (const id of accountIds) {
    const account = found.get(id);
    // Do not distinguish "does not exist" from "belongs to someone else".
    if (!account || account.user_id !== userId) throw notFound("Social account not found");
    if (account.status !== "connected") {
      throw conflict(`${account.platform} account is ${account.status} — reconnect it first`);
    }
    if (!account.publishing_enabled) {
      throw conflict(`Publishing is disabled for this ${account.platform} account`);
    }
  }
}

export type PresentedWorkflow = {
  id: string;
  name: string;
  project_id: string | null;
  enabled: boolean;
  mode: AutomationMode;
  auto_approve: boolean;
  auto_publish: boolean;
  target_account_ids: string[];
  settings: Record<string, unknown>;
  schedule: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
};

export function presentWorkflow(row: Record<string, unknown>): PresentedWorkflow {
  const mode = flagsToMode(row as { auto_approve: boolean; auto_publish: boolean });
  return {
    id: row.id as string,
    name: row.name as string,
    project_id: (row.project_id as string | null) ?? null,
    enabled: Boolean(row.enabled),
    mode,
    auto_approve: Boolean(row.auto_approve),
    auto_publish: Boolean(row.auto_publish),
    target_account_ids: (row.target_account_ids as string[]) ?? [],
    settings: (row.settings as Record<string, unknown>) ?? {},
    schedule: (row.schedule_settings as Record<string, unknown> | null) ?? null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

export async function createWorkflow(userId: string, input: WorkflowInput) {
  const mode = input.mode ?? "manual";
  const flags = MODE_TO_FLAGS[mode];
  const targetIds = input.targetAccountIds ?? [];

  await assertAccounts(userId, targetIds);
  if (flags.autoPublish && targetIds.length === 0) {
    throw badRequest("Automatic publishing needs at least one connected target account");
  }

  if (input.projectId) {
    const { data: project } = await supabaseAdmin
      .from("ac_projects").select("id, user_id").eq("id", input.projectId).maybeSingle();
    if (!project) throw notFound("Project not found");
    if (project.user_id !== userId) throw forbidden();
  }

  const { data, error } = await supabaseAdmin
    .from("ac_automation_workflows")
    .insert({
      user_id: userId,
      project_id: input.projectId ?? null,
      name: input.name,
      enabled: input.enabled ?? true,
      auto_approve: flags.autoApprove,
      auto_publish: flags.autoPublish,
      target_account_ids: targetIds,
      settings: { ...(input.settings ?? {}), source_id: input.sourceId ?? null },
      schedule_settings: input.schedule ?? {},
    })
    .select("*")
    .single();
  if (error) throw serverError(error.message);
  return presentWorkflow(data);
}

export async function listWorkflows(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_automation_workflows").select("*")
    .eq("user_id", userId).order("created_at", { ascending: false });
  if (error) throw serverError(error.message);

  const ids = (data ?? []).map((w) => w.id);
  const runs = ids.length
    ? await supabaseAdmin.from("ac_workflow_runs")
        .select("id, workflow_id, status, checkpoint, started_at, finished_at")
        .in("workflow_id", ids).order("started_at", { ascending: false })
    : { data: [], error: null };

  const latest = new Map<string, Record<string, unknown>>();
  for (const run of runs.data ?? []) {
    if (!latest.has(run.workflow_id)) latest.set(run.workflow_id, run);
  }
  return (data ?? []).map((w) => ({ ...presentWorkflow(w), last_run: latest.get(w.id) ?? null }));
}

async function getOwnedWorkflow(workflowId: string, userId: string) {
  const { data, error } = await supabaseAdmin
    .from("ac_automation_workflows").select("*").eq("id", workflowId).maybeSingle();
  if (error) throw serverError(error.message);
  if (!data) throw notFound("Automation not found");
  if (data.user_id !== userId) throw notFound("Automation not found");
  return data;
}

export async function getWorkflow(workflowId: string, userId: string) {
  const workflow = await getOwnedWorkflow(workflowId, userId);
  const { data: runs } = await supabaseAdmin
    .from("ac_workflow_runs").select("*")
    .eq("workflow_id", workflowId).order("started_at", { ascending: false }).limit(20);
  return { ...presentWorkflow(workflow), runs: runs ?? [] };
}

export async function updateWorkflow(workflowId: string, userId: string, input: Partial<WorkflowInput>) {
  const workflow = await getOwnedWorkflow(workflowId, userId);

  const patch: Record<string, unknown> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  if (input.targetAccountIds !== undefined) {
    await assertAccounts(userId, input.targetAccountIds);
    patch.target_account_ids = input.targetAccountIds;
  }
  if (input.mode !== undefined) {
    const flags = MODE_TO_FLAGS[input.mode];
    const targets = (input.targetAccountIds ?? workflow.target_account_ids ?? []) as string[];
    if (flags.autoPublish && targets.length === 0) {
      throw badRequest("Automatic publishing needs at least one connected target account");
    }
    patch.auto_approve = flags.autoApprove;
    patch.auto_publish = flags.autoPublish;
  }
  if (input.settings !== undefined) {
    patch.settings = { ...(workflow.settings ?? {}), ...input.settings };
  }
  if (input.sourceId !== undefined) {
    patch.settings = { ...(patch.settings ?? workflow.settings ?? {}), source_id: input.sourceId };
  }
  if (input.schedule !== undefined) patch.schedule_settings = input.schedule ?? {};

  if (!Object.keys(patch).length) throw badRequest("Nothing to update");

  const { data, error } = await supabaseAdmin
    .from("ac_automation_workflows").update(patch)
    .eq("id", workflowId).eq("user_id", userId).select("*").single();
  if (error) throw serverError(error.message);
  return presentWorkflow(data);
}

export async function deleteWorkflow(workflowId: string, userId: string) {
  await getOwnedWorkflow(workflowId, userId);
  const { error } = await supabaseAdmin
    .from("ac_automation_workflows").delete().eq("id", workflowId).eq("user_id", userId);
  if (error) throw serverError(error.message);
}

/**
 * Start a run.
 *
 * Refuses to start a second concurrent run for the same workflow: two runs would duplicate
 * AI spend and could render the same source twice.
 */
export async function startRun(workflowId: string, userId: string) {
  const workflow = await getOwnedWorkflow(workflowId, userId);
  if (!workflow.enabled) throw conflict("This automation is paused");

  const { data: running } = await supabaseAdmin
    .from("ac_workflow_runs").select("id")
    .eq("workflow_id", workflowId).eq("status", "running").limit(1);
  if (running && running.length) throw conflict("This automation is already running");

  const sourceId = (workflow.settings as Record<string, unknown>)?.source_id as string | undefined;
  const projectId = workflow.project_id as string | null;
  if (!sourceId || !projectId) {
    throw badRequest("This automation has no source to process yet. Attach a source and try again.");
  }

  const { data: source } = await supabaseAdmin
    .from("ac_media_sources").select("id, user_id, import_status, project_id")
    .eq("id", sourceId).maybeSingle();
  if (!source || source.user_id !== userId) throw notFound("Source not found");
  if (source.import_status !== "ready") {
    throw conflict("The source media is not ready yet — finish the upload first");
  }

  const { data: run, error: runErr } = await supabaseAdmin
    .from("ac_workflow_runs")
    .insert({ workflow_id: workflowId, project_id: projectId, status: "running" })
    .select("*").single();
  if (runErr) throw serverError(runErr.message);

  try {
    const { job } = await createProcessJob({
      userId,
      projectId,
      sourceId,
      settings: (workflow.settings ?? {}) as Record<string, unknown>,
      workflowRunId: run.id as string,
    });
    await supabaseAdmin.from("ac_workflow_runs")
      .update({ job_id: job.id, checkpoint: "SOURCE_READY" })
      .eq("id", run.id);
    await notify({
      userId,
      kind: "info",
      title: `Automation “${workflow.name}” started`,
      body: "Processing has begun. You will be told when your clips are ready.",
      severity: "info",
      link: `/projects/${projectId}`,
      dedupeKey: `run:${run.id}:started`,
    });
    return { run_id: run.id, job_id: job.id, status: job.status };
  } catch (e) {
    // The run must not be left "running" if the job never queued.
    await supabaseAdmin.from("ac_workflow_runs")
      .update({ status: "failed", finished_at: new Date().toISOString() })
      .eq("id", run.id);
    logger.warn({ err: e instanceof Error ? e.message : e, workflowId }, "automation run failed to start");
    throw e;
  }
}

export async function getRun(runId: string, userId: string) {
  const { data: run, error } = await supabaseAdmin
    .from("ac_workflow_runs").select("*").eq("id", runId).maybeSingle();
  if (error) throw serverError(error.message);
  if (!run) throw notFound("Run not found");

  const workflow = await getOwnedWorkflow(run.workflow_id as string, userId);
  let job = null;
  if (run.job_id) {
    const { data } = await supabaseAdmin
      .from("ac_jobs")
      .select("id, status, stage, progress, message, checkpoint, error_code, error_message, created_at, finished_at")
      .eq("id", run.job_id).maybeSingle();
    job = data ?? null;
  }
  return { ...run, workflow: { id: workflow.id, name: workflow.name }, job };
}

export async function cancelRun(runId: string, userId: string) {
  const run = await getRun(runId, userId);
  if (run.status !== "running") throw conflict("Only a running automation can be cancelled");
  if (run.job_id) {
    await supabaseAdmin.from("ac_jobs")
      .update({ status: "cancelled", message: "Cancelled by the user" })
      .eq("id", run.job_id).in("status", ["queued", "retrying", "processing"]);
  }
  const { error } = await supabaseAdmin.from("ac_workflow_runs")
    .update({ status: "cancelled", finished_at: new Date().toISOString() })
    .eq("id", runId);
  if (error) throw serverError(error.message);
  return { id: runId, status: "cancelled" };
}

/** Pause/resume flips the workflow's enabled flag; runs already started are unaffected. */
export async function setEnabled(workflowId: string, userId: string, enabled: boolean) {
  return updateWorkflow(workflowId, userId, { enabled });
}
