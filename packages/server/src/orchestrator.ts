import {
  addTokenUsage,
  getReadyTasks,
  normalizePlannedSubtasks,
  validateAndLayerDag,
  type ApprovePlanInput,
  type BrainConfig,
  type CreateRunInput,
  type HumanMessageInput,
  type ProjectRecord,
  type RunRecord,
  type TaskDiffResponse,
  type TaskRecord,
} from '@agent-fleet/shared';
import type { BrainClient } from './brains/types.js';
import type { FleetDatabase } from './db.js';
import type { RunEventBus } from './events.js';
import { runVerificationCommands } from './verifier.js';
import type { WorkerRegistry } from './workers/index.js';
import {
  createTaskWorktree,
  getRepoOverview,
  getWorktreeDiff,
  inspectRepo,
  mergeTaskWorktree,
  removeTaskWorktree,
} from './worktree.js';

export class Orchestrator {
  private readonly activeTaskControllers = new Map<string, AbortController>();
  private readonly activeRunIds = new Set<string>();
  private readonly schedulingRuns = new Set<string>();

  constructor(
    private readonly db: FleetDatabase,
    private readonly events: RunEventBus,
    private readonly brainClient: BrainClient,
    private readonly workers: WorkerRegistry,
  ) {}

  private resolveBrain(brainId?: string): BrainConfig {
    const settings = this.db.getSettings();
    const targetId = brainId || settings.activeBrainId;
    const found = settings.brains.find((b) => b.id === targetId) ?? settings.brains[0];
    if (!found) {
      throw new Error('No brain configuration found in settings.');
    }
    return found;
  }

  private addRunTokens(runId: string, delta: { inputTokens?: number; outputTokens?: number; totalTokens?: number }): void {
    const run = this.db.getRun(runId);
    if (!run) return;
    this.db.updateRun(runId, {
      totalTokenUsage: addTokenUsage(run.totalTokenUsage, delta),
    });
  }

  async startRun(input: CreateRunInput): Promise<RunRecord> {
    const project = this.db.getProject(input.projectId);
    if (!project) {
      throw new Error(`Project not found: ${input.projectId}`);
    }
    const settings = this.db.getSettings();
    const brain = this.resolveBrain(input.brainId);
    const cleanedAllowed = input.allowedWorkerIds
      ?.map((s) => s.trim())
      .filter(Boolean);
    const allowedWorkerIds =
      cleanedAllowed && cleanedAllowed.length > 0 ? Array.from(new Set(cleanedAllowed)) : undefined;

    const run = this.db.createRun({
      projectId: project.id,
      goal: input.goal.trim(),
      autoApprove: Boolean(input.autoApprove),
      brainId: brain.id,
      allowedWorkerIds,
    });

    this.events.emit({
      runId: run.id,
      type: 'run_status',
      message: `Run created. Planning with brain "${brain.name}"...`,
      payload: { status: 'planning', brainId: brain.id, allowedWorkerIds },
    });

    // Run planning asynchronously so HTTP POST returns immediately with the run id
    void this.executePlanning(
      run.id,
      project,
      brain,
      input.preferredWorkerId || project.preferredWorkerId || settings.defaultWorkerId,
      allowedWorkerIds,
    );
    return run;
  }

  private async executePlanning(
    runId: string,
    project: ProjectRecord,
    brain: BrainConfig,
    defaultWorkerId: string,
    allowedWorkerIds?: string[],
  ): Promise<void> {
    const settings = this.db.getSettings();
    try {
      const [repoOverview, allWorkers] = await Promise.all([
        getRepoOverview(project.rootPath),
        this.workers.listWorkers(settings.customWorkers),
      ]);

      const run = this.db.getRun(runId);
      if (!run || run.status === 'cancelled') return;

      const allowedSet =
        allowedWorkerIds && allowedWorkerIds.length > 0 ? new Set(allowedWorkerIds) : undefined;
      const filteredWorkers = allowedSet
        ? allWorkers.filter((w) => allowedSet.has(w.id))
        : allWorkers;
      const availableWorkers = filteredWorkers.length > 0 ? filteredWorkers : allWorkers;
      const effectiveDefaultWorkerId =
        allowedSet && !allowedSet.has(defaultWorkerId)
          ? allowedWorkerIds![0]
          : defaultWorkerId;

      const planRes = await this.brainClient.planGoal({
        brain,
        goal: run.goal,
        projectName: project.name,
        rootPath: project.rootPath,
        repoOverview,
        defaultVerifyCommands: project.defaultVerifyCommands,
        availableWorkers,
        defaultWorkerId: effectiveDefaultWorkerId,
      });

      this.addRunTokens(runId, planRes.usage);

      const normalized = normalizePlannedSubtasks(
        planRes.plan.subtasks,
        effectiveDefaultWorkerId,
      ).map((st) => ({
        ...st,
        workerId:
          allowedSet && (!st.workerId || !allowedSet.has(st.workerId))
            ? effectiveDefaultWorkerId
            : st.workerId || effectiveDefaultWorkerId,
      }));
      if (normalized.length === 0) {
        throw new Error('Brain returned an empty subtask list.');
      }

      const dag = validateAndLayerDag(normalized);
      if (!dag.valid) {
        throw new Error(`Invalid task DAG from brain: ${dag.errors.join('; ')}`);
      }

      this.db.replaceRunTasks(
        runId,
        normalized.map((st) => ({
          key: st.key,
          title: st.title,
          description: st.description,
          workerId: st.workerId || defaultWorkerId,
          dependsOn: st.dependsOn,
          verifyCommands:
            st.verifyCommands.length > 0 ? st.verifyCommands : project.defaultVerifyCommands,
          maxRetries: settings.defaultMaxRetries,
        })),
      );

      this.db.updateRun(runId, {
        planSummary: planRes.plan.summary,
        status: run.autoApprove ? 'running' : 'awaiting_approval',
      });

      this.events.emit({
        runId,
        type: 'plan_ready',
        message: `Plan generated with ${normalized.length} subtask(s).`,
        payload: {
          summary: planRes.plan.summary,
          subtaskCount: normalized.length,
          layers: dag.layers,
          autoApprove: run.autoApprove,
        },
      });

      if (run.autoApprove) {
        this.events.emit({
          runId,
          type: 'run_status',
          message: 'Auto-approve enabled. Starting execution...',
          payload: { status: 'running' },
        });
        this.activeRunIds.add(runId);
        void this.scheduleRun(runId);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.updateRun(runId, { status: 'failed', error: msg });
      this.events.emit({
        runId,
        type: 'error',
        message: `Planning failed: ${msg}`,
      });
    }
  }

  async approvePlan(runId: string, input?: ApprovePlanInput): Promise<RunRecord> {
    const run = this.db.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.status !== 'awaiting_approval' && run.status !== 'paused') {
      throw new Error(`Run cannot be approved in status "${run.status}".`);
    }

    const project = this.db.getProject(run.projectId);
    const settings = this.db.getSettings();
    const defaultWorkerId = project?.preferredWorkerId || settings.defaultWorkerId;

    if (input?.subtasks && input.subtasks.length > 0) {
      const normalized = normalizePlannedSubtasks(input.subtasks, defaultWorkerId);
      const dag = validateAndLayerDag(normalized);
      if (!dag.valid) {
        throw new Error(`Invalid edited DAG: ${dag.errors.join('; ')}`);
      }
      this.db.replaceRunTasks(
        runId,
        normalized.map((st) => ({
          key: st.key,
          title: st.title,
          description: st.description,
          workerId: st.workerId || defaultWorkerId,
          dependsOn: st.dependsOn,
          verifyCommands: st.verifyCommands,
          maxRetries: settings.defaultMaxRetries,
        })),
      );
    }

    const updated = this.db.updateRun(runId, {
      planSummary: input?.planSummary ?? run.planSummary,
      status: 'running',
      error: undefined,
    })!;

    this.events.emit({
      runId,
      type: 'run_status',
      message: 'Plan approved. Dispatching worker fleet...',
      payload: { status: 'running' },
    });

    this.activeRunIds.add(runId);
    void this.scheduleRun(runId);
    return updated;
  }

  pauseRun(runId: string): RunRecord {
    const run = this.db.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.activeRunIds.delete(runId);
    const updated = this.db.updateRun(runId, { status: 'paused' })!;
    this.events.emit({
      runId,
      type: 'run_status',
      message: 'Run paused. No new tasks will be dispatched until resumed.',
      payload: { status: 'paused' },
    });
    return updated;
  }

  resumeRun(runId: string): RunRecord {
    const run = this.db.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const updated = this.db.updateRun(runId, { status: 'running' })!;
    this.activeRunIds.add(runId);
    this.events.emit({
      runId,
      type: 'run_status',
      message: 'Run resumed.',
      payload: { status: 'running' },
    });
    void this.scheduleRun(runId);
    return updated;
  }

  cancelRun(runId: string): RunRecord {
    const run = this.db.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.activeRunIds.delete(runId);
    for (const task of run.tasks) {
      const ctrl = this.activeTaskControllers.get(task.id);
      if (ctrl) {
        ctrl.abort();
        this.activeTaskControllers.delete(task.id);
      }
      if (
        task.status === 'pending' ||
        task.status === 'queued' ||
        task.status === 'running' ||
        task.status === 'verifying' ||
        task.status === 'reviewing'
      ) {
        this.db.updateTask(task.id, { status: 'cancelled' });
      }
    }
    const updated = this.db.updateRun(runId, { status: 'cancelled' })!;
    this.events.emit({
      runId,
      type: 'run_status',
      message: 'Run cancelled.',
      payload: { status: 'cancelled' },
    });
    return updated;
  }

  async sendHumanMessage(taskId: string, input: HumanMessageInput): Promise<TaskRecord> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const run = this.db.getRun(task.runId);
    if (!run) throw new Error(`Run not found: ${task.runId}`);

    if (this.activeTaskControllers.has(task.id)) {
      throw new Error('Task is currently executing. Wait for the current turn to finish or pause/cancel first.');
    }

    this.events.emit({
      runId: run.id,
      taskId: task.id,
      type: 'human_message',
      message: input.message,
      payload: { resumeTask: input.resumeTask !== false },
    });

    if (input.resumeTask === false) {
      return task;
    }

    // Re-activate run & dispatch this task immediately with human guidance
    this.activeRunIds.add(run.id);
    if (run.status === 'paused' || run.status === 'failed' || run.status === 'awaiting_merge') {
      this.db.updateRun(run.id, { status: 'running' });
    }
    const updatedTask = this.db.updateTask(task.id, {
      status: 'queued',
      // Give one extra retry slot if human explicitly intervenes after hitting retry cap
      maxRetries: Math.max(task.maxRetries, task.attemptCount + 1),
    })!;

    void this.executeTask(run.id, updatedTask.id, input.message);
    return updatedTask;
  }

  async retryTask(taskId: string): Promise<TaskRecord> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (this.activeTaskControllers.has(task.id)) {
      throw new Error('Task is currently running.');
    }
    const updated = this.db.updateTask(task.id, {
      status: 'pending',
      maxRetries: Math.max(task.maxRetries, task.attemptCount + 1),
    })!;
    this.activeRunIds.add(task.runId);
    this.db.updateRun(task.runId, { status: 'running' });
    this.events.emit({
      runId: task.runId,
      taskId: task.id,
      type: 'task_status',
      message: `Task ${task.key} re-queued manually.`,
      payload: { status: 'pending' },
    });
    void this.scheduleRun(task.runId);
    return updated;
  }

  async scheduleRun(runId: string): Promise<void> {
    if (this.schedulingRuns.has(runId)) return;
    this.schedulingRuns.add(runId);

    try {
      const run = this.db.getRun(runId);
      if (!run || run.status !== 'running' || !this.activeRunIds.has(runId)) {
        return;
      }

      const project = this.db.getProject(run.projectId);
      if (!project) return;
      const settings = this.db.getSettings();

      const repoCheck = await inspectRepo(project.rootPath);
      const canParallelWorktree = repoCheck.isGitRepo && repoCheck.hasCommits;
      const maxConcurrency = canParallelWorktree ? Math.max(1, settings.maxParallelTasks) : 1;

      const inFlightCount = run.tasks.filter(
        (t) =>
          t.status === 'queued' ||
          t.status === 'running' ||
          t.status === 'verifying' ||
          t.status === 'reviewing',
      ).length;

      const slots = Math.max(0, maxConcurrency - inFlightCount);
      const ready = getReadyTasks(run.tasks).slice(0, slots);

      for (const task of ready) {
        this.db.updateTask(task.id, { status: 'queued' });
        void this.executeTask(runId, task.id);
      }

      // Check terminal conditions if nothing is running or newly scheduled
      const refreshed = this.db.getRun(runId)!;
      const stillActive = refreshed.tasks.some(
        (t) =>
          t.status === 'queued' ||
          t.status === 'running' ||
          t.status === 'verifying' ||
          t.status === 'reviewing',
      );
      const hasReady = getReadyTasks(refreshed.tasks).length > 0;

      if (!stillActive && !hasReady) {
        this.activeRunIds.delete(runId);
        const allCompleted = refreshed.tasks.every((t) => t.status === 'completed');
        const anyNeedsHuman = refreshed.tasks.some((t) => t.status === 'needs_human');
        const anyFailed = refreshed.tasks.some((t) => t.status === 'failed');

        if (allCompleted) {
          const hasUnmergedWorktrees = refreshed.tasks.some((t) => t.worktreePath && !t.merged);
          const nextStatus = hasUnmergedWorktrees ? 'awaiting_merge' : 'completed';
          this.db.updateRun(runId, { status: nextStatus });
          this.events.emit({
            runId,
            type: 'run_status',
            message:
              nextStatus === 'awaiting_merge'
                ? 'All tasks passed verification and review! Ready for final merge approval.'
                : 'All tasks completed successfully!',
            payload: { status: nextStatus },
          });
        } else if (anyNeedsHuman) {
          this.db.updateRun(runId, { status: 'paused' });
          this.events.emit({
            runId,
            type: 'run_status',
            message: 'Paused: one or more tasks require human intervention.',
            payload: { status: 'paused' },
          });
        } else if (anyFailed) {
          this.db.updateRun(runId, { status: 'failed' });
          this.events.emit({
            runId,
            type: 'run_status',
            message: 'Run stopped because one or more tasks failed.',
            payload: { status: 'failed' },
          });
        }
      }
    } finally {
      this.schedulingRuns.delete(runId);
    }
  }

  private buildWorkerInitialPrompt(run: RunRecord, task: TaskRecord, cwd: string): string {
    const depNotes =
      task.dependsOn.length > 0
        ? `Dependencies already completed: ${task.dependsOn.join(', ')}`
        : 'No prerequisite tasks.';
    const verifyList =
      task.verifyCommands.length > 0
        ? task.verifyCommands.map((c) => `- ${c}`).join('\n')
        : '(none configured)';
    return [
      `You are an engineering worker agent in Agent Fleet executing subtask [${task.key}].`,
      ``,
      `Overall Goal: ${run.goal}`,
      `Working Directory: ${cwd}`,
      depNotes,
      ``,
      `Subtask Title: ${task.title}`,
      `Subtask Instructions:`,
      task.description,
      ``,
      `Verification commands that will be executed after you finish:`,
      verifyList,
      ``,
      `Rules:`,
      `- Implement the subtask cleanly and completely within the working directory.`,
      `- Run relevant checks/tests if helpful before finishing.`,
      `- Do NOT commit git branches unless needed; leave clean edited/new files in the working tree.`,
      `- Finish with a concise summary of what you changed and verified.`,
    ].join('\n');
  }

  private buildReworkPrompt(
    task: TaskRecord,
    verifyText: string,
    reviewFeedback: string,
  ): string {
    return [
      `The automated verification and supervisor code review for subtask [${task.key}] did NOT pass.`,
      `Please fix every issue below and make sure all verification commands succeed.`,
      ``,
      `### Verification Results`,
      verifyText || '(no commands failed)',
      ``,
      `### Supervisor Review Feedback`,
      reviewFeedback || '(no additional feedback)',
      ``,
      `Apply minimal, clean fixes in this workspace and summarize what you fixed.`,
    ].join('\n');
  }

  private async executeTask(
    runId: string,
    taskId: string,
    humanPromptOverride?: string,
  ): Promise<void> {
    const controller = new AbortController();
    this.activeTaskControllers.set(taskId, controller);

    try {
      const run = this.db.getRun(runId);
      const task = this.db.getTask(taskId);
      if (!run || !task) return;
      const project = this.db.getProject(run.projectId);
      if (!project) return;
      const settings = this.db.getSettings();
      const brain = this.resolveBrain(run.brainId);

      // Prepare worktree if Git repo with commits and not yet created
      let workingDir = project.rootPath;
      let currentTask = task;

      const repoCheck = await inspectRepo(project.rootPath);
      if (repoCheck.isGitRepo && repoCheck.hasCommits) {
        if (!currentTask.worktreePath) {
          const wt = await createTaskWorktree(project.rootPath, run.id, currentTask.key);
          currentTask = this.db.updateTask(currentTask.id, {
            worktreePath: wt.worktreePath,
            branchName: wt.branchName,
            baseCommit: wt.baseCommit,
          })!;
          this.events.emit({
            runId,
            taskId,
            type: 'task_status',
            message: `Isolated worktree ready on branch ${wt.branchName}`,
            payload: { worktreePath: wt.worktreePath, branchName: wt.branchName },
          });
        }
        workingDir = currentTask.worktreePath!;
      }

      const adapter = this.workers.getAdapter(currentTask.workerId, settings.customWorkers);
      if (!adapter) {
        throw new Error(`Worker adapter "${currentTask.workerId}" not found.`);
      }

      let nextPrompt = humanPromptOverride
        ? humanPromptOverride
        : this.buildWorkerInitialPrompt(run, currentTask, workingDir);

      // Main execute -> verify -> brain review -> rework loop
      while (!controller.signal.aborted) {
        const attemptNum = currentTask.attemptCount + 1;
        currentTask = this.db.updateTask(currentTask.id, {
          status: 'running',
          attemptCount: attemptNum,
        })!;

        this.events.emit({
          runId,
          taskId,
          type: 'task_status',
          message: `Attempt ${attemptNum}/${currentTask.maxRetries + 1} started on worker "${adapter.name}"`,
          payload: { status: 'running', attempt: attemptNum, workerId: adapter.id },
        });

        const workerRes = await adapter.run({
          cwd: workingDir,
          prompt: nextPrompt,
          sessionId: currentTask.workerSessionId,
          signal: controller.signal,
          onEvent: (ev) => {
            if (ev.type === 'session' && ev.sessionId) {
              this.db.updateTask(currentTask.id, { workerSessionId: ev.sessionId });
              this.events.emit({
                runId,
                taskId,
                type: 'worker_session',
                message: ev.message,
                payload: { sessionId: ev.sessionId },
              });
              return;
            }
            const typeMap = {
              thinking: 'worker_thinking',
              text: 'worker_text',
              tool: 'worker_tool',
              stderr: 'worker_stderr',
              status: 'task_status',
            } as const;
            const mapped = typeMap[ev.type as keyof typeof typeMap];
            if (mapped) {
              this.events.emit({
                runId,
                taskId,
                type: mapped,
                message: ev.message,
              });
            }
          },
        });

        const updatedTokens = addTokenUsage(currentTask.tokenUsage, workerRes.usage);
        this.addRunTokens(runId, workerRes.usage);
        currentTask = this.db.updateTask(currentTask.id, {
          workerSessionId: workerRes.sessionId ?? currentTask.workerSessionId,
          lastOutput: workerRes.finalText || workerRes.error || '',
          tokenUsage: updatedTokens,
        })!;

        if (controller.signal.aborted) {
          this.db.updateTask(currentTask.id, { status: 'cancelled' });
          return;
        }

        if (!workerRes.success) {
          this.events.emit({
            runId,
            taskId,
            type: 'error',
            message: `Worker failed (exit ${workerRes.exitCode}): ${workerRes.error || 'unknown error'}`,
          });
          if (attemptNum > currentTask.maxRetries) {
            this.db.updateTask(currentTask.id, { status: 'needs_human' });
            this.events.emit({
              runId,
              taskId,
              type: 'task_status',
              message: `Reached max retries (${currentTask.maxRetries}). Awaiting human intervention.`,
              payload: { status: 'needs_human' },
            });
            return;
          }
          nextPrompt = `Previous execution failed with error:\n${workerRes.error}\nPlease resolve the issue and complete subtask [${currentTask.key}].`;
          continue;
        }

        // Phase 1 of Dual Verification: Deterministic Shell Commands
        currentTask = this.db.updateTask(currentTask.id, { status: 'verifying' })!;
        this.events.emit({
          runId,
          taskId,
          type: 'task_status',
          message:
            currentTask.verifyCommands.length > 0
              ? `Running ${currentTask.verifyCommands.length} verification command(s)...`
              : 'No verification commands configured; proceeding to supervisor diff review.',
          payload: { status: 'verifying' },
        });

        const verifyOutcome = await runVerificationCommands(workingDir, currentTask.verifyCommands, {
          signal: controller.signal,
          onCommandResult: (res) => {
            this.events.emit({
              runId,
              taskId,
              type: 'verify_result',
              message: `${res.passed ? 'PASS' : 'FAIL'} (${res.durationMs}ms): ${res.command}`,
              payload: { ...res },
            });
          },
        });

        currentTask = this.db.updateTask(currentTask.id, {
          lastVerifyResults: verifyOutcome.results,
        })!;

        if (controller.signal.aborted) {
          this.db.updateTask(currentTask.id, { status: 'cancelled' });
          return;
        }

        // Phase 2 of Dual Verification: Brain Diff & Code Review
        currentTask = this.db.updateTask(currentTask.id, { status: 'reviewing' })!;
        this.events.emit({
          runId,
          taskId,
          type: 'task_status',
          message: `Brain "${brain.name}" reviewing diff and verification results...`,
          payload: { status: 'reviewing' },
        });

        const diffInfo =
          currentTask.worktreePath
            ? await getWorktreeDiff(currentTask.worktreePath, currentTask.baseCommit)
            : { stat: '(non-git directory)', diff: '', changedFiles: [] };

        const reviewRes = await this.brainClient.reviewTask({
          brain,
          goal: run.goal,
          task: currentTask,
          cwd: workingDir,
          workerOutput: currentTask.lastOutput || '',
          gitStat: diffInfo.stat,
          gitDiff: diffInfo.diff,
          verifyResults: verifyOutcome.results,
        });

        this.addRunTokens(runId, reviewRes.usage);

        // Enforce deterministic gate: if any verify command failed, never approve
        const finalReview = {
          ...reviewRes.review,
          approved: verifyOutcome.allPassed && reviewRes.review.approved,
        };

        currentTask = this.db.updateTask(currentTask.id, {
          lastReview: finalReview,
        })!;

        this.events.emit({
          runId,
          taskId,
          type: 'review_result',
          message: `${finalReview.approved ? 'APPROVED' : 'CHANGES REQUESTED'}: ${finalReview.summary}`,
          payload: { review: finalReview },
        });

        if (finalReview.approved) {
          this.db.updateTask(currentTask.id, { status: 'completed' });
          this.events.emit({
            runId,
            taskId,
            type: 'task_status',
            message: `Subtask [${currentTask.key}] completed and approved.`,
            payload: { status: 'completed' },
          });
          return;
        }

        // Did not pass — retry if budget remains, else pause for human
        if (attemptNum > currentTask.maxRetries) {
          this.db.updateTask(currentTask.id, { status: 'needs_human' });
          this.events.emit({
            runId,
            taskId,
            type: 'task_status',
            message: `Subtask [${currentTask.key}] exhausted ${currentTask.maxRetries} retries. Needs human guidance.`,
            payload: { status: 'needs_human' },
          });
          return;
        }

        const verifySummaryText = verifyOutcome.results
          .map(
            (r) =>
              `$ ${r.command} -> exit ${r.exitCode}\n${r.stderr || r.stdout}`.slice(0, 3000),
          )
          .join('\n\n');

        nextPrompt = this.buildReworkPrompt(
          currentTask,
          verifySummaryText,
          `${finalReview.summary}\n${finalReview.feedback}\n${finalReview.issues
            .map((i) => `- [${i.severity}] ${i.file ? `${i.file}: ` : ''}${i.message}`)
            .join('\n')}`,
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.db.updateTask(taskId, { status: 'failed', lastOutput: msg });
      this.events.emit({
        runId,
        taskId,
        type: 'error',
        message: `Task execution error: ${msg}`,
      });
    } finally {
      this.activeTaskControllers.delete(taskId);
      // Trigger next scheduling pass
      void this.scheduleRun(runId);
    }
  }

  async getTaskDiff(taskId: string): Promise<TaskDiffResponse> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.worktreePath) {
      return {
        taskId: task.id,
        isGitRepo: false,
        stat: 'No isolated Git worktree (ran directly in project directory).',
        diff: '',
        changedFiles: [],
      };
    }
    const diff = await getWorktreeDiff(task.worktreePath, task.baseCommit);
    return {
      taskId: task.id,
      branchName: task.branchName,
      worktreePath: task.worktreePath,
      isGitRepo: true,
      stat: diff.stat,
      diff: diff.diff,
      changedFiles: diff.changedFiles,
    };
  }

  async mergeTask(taskId: string): Promise<{ merged: boolean; message: string; conflictFiles?: string[] }> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const run = this.db.getRun(task.runId);
    if (!run) throw new Error(`Run not found: ${task.runId}`);
    const project = this.db.getProject(run.projectId);
    if (!project) throw new Error(`Project not found: ${run.projectId}`);

    if (!task.worktreePath || !task.branchName) {
      this.db.updateTask(task.id, { merged: true });
      return { merged: true, message: 'No worktree branch to merge (edited directly).' };
    }

    const res = await mergeTaskWorktree(
      project.rootPath,
      task.worktreePath,
      task.branchName,
      `[${task.key}] ${task.title}`,
    );

    this.events.emit({
      runId: run.id,
      taskId: task.id,
      type: 'merge_result',
      message: res.message,
      payload: { ...res },
    });

    if (res.merged) {
      await removeTaskWorktree(project.rootPath, task.worktreePath, task.branchName, true);
      this.db.updateTask(task.id, { merged: true });
      const refreshed = this.db.getRun(run.id)!;
      if (refreshed.tasks.every((t) => t.status === 'completed' && (t.merged || !t.worktreePath))) {
        this.db.updateRun(run.id, { status: 'completed' });
        this.events.emit({
          runId: run.id,
          type: 'run_status',
          message: 'All task branches merged. Run completed!',
          payload: { status: 'completed' },
        });
      }
    }

    return res;
  }

  async mergeRunAll(runId: string): Promise<{ results: Array<{ taskId: string; key: string; merged: boolean; message: string; conflictFiles?: string[] }> }> {
    const run = this.db.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const dag = validateAndLayerDag(run.tasks);
    const orderedKeys = dag.valid ? dag.layers.flat() : run.tasks.map((t) => t.key);
    const byKey = new Map(run.tasks.map((t) => [t.key, t]));
    const results: Array<{ taskId: string; key: string; merged: boolean; message: string; conflictFiles?: string[] }> = [];

    for (const key of orderedKeys) {
      const task = byKey.get(key);
      if (!task || task.merged || task.status !== 'completed') continue;
      const r = await this.mergeTask(task.id);
      results.push({ taskId: task.id, key: task.key, ...r });
      if (!r.merged) break;
    }

    return { results };
  }

  async discardTaskWorktree(taskId: string): Promise<void> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const run = this.db.getRun(task.runId);
    if (!run) return;
    const project = this.db.getProject(run.projectId);
    if (!project) return;
    await removeTaskWorktree(project.rootPath, task.worktreePath, task.branchName, true);
    this.db.updateTask(task.id, { worktreePath: undefined, branchName: undefined });
    this.events.emit({
      runId: run.id,
      taskId: task.id,
      type: 'merge_result',
      message: `Discarded worktree for [${task.key}].`,
    });
  }

  async deleteRun(runId: string): Promise<{ deleted: boolean }> {
    const run = this.db.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const hasActiveTask = run.tasks.some((t) => this.activeTaskControllers.has(t.id));
    if (run.status === 'planning' || run.status === 'running' || hasActiveTask) {
      throw new Error('无法删除正在执行中的任务，请先取消或暂停后再删除。');
    }

    const project = this.db.getProject(run.projectId);
    if (project) {
      for (const task of run.tasks) {
        if (!task.merged && (task.worktreePath || task.branchName)) {
          try {
            await removeTaskWorktree(project.rootPath, task.worktreePath, task.branchName, true);
          } catch {
            // Ignore stale or missing worktree cleanup failures during deletion
          }
        }
      }
    }

    this.activeRunIds.delete(runId);
    return { deleted: this.db.deleteRun(runId) };
  }

  async deleteAbnormalRuns(
    projectId?: string,
  ): Promise<{ deletedCount: number; deletedIds: string[] }> {
    const abnormal = this.db
      .listRuns(projectId)
      .filter((r) => r.status === 'failed' || r.status === 'cancelled');
    const deletedIds: string[] = [];
    for (const run of abnormal) {
      const res = await this.deleteRun(run.id);
      if (res.deleted) {
        deletedIds.push(run.id);
      }
    }
    return { deletedCount: deletedIds.length, deletedIds };
  }

  async deleteTask(taskId: string): Promise<{ deleted: boolean; runId: string }> {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (
      this.activeTaskControllers.has(task.id) ||
      task.status === 'queued' ||
      task.status === 'running' ||
      task.status === 'verifying' ||
      task.status === 'reviewing'
    ) {
      throw new Error('无法删除正在执行中的子任务，请先取消后再删除。');
    }

    const run = this.db.getRun(task.runId);
    const project = run ? this.db.getProject(run.projectId) : undefined;
    if (project && !task.merged && (task.worktreePath || task.branchName)) {
      try {
        await removeTaskWorktree(project.rootPath, task.worktreePath, task.branchName, true);
      } catch {
        // Ignore stale or missing worktree cleanup failures
      }
    }

    if (run) {
      for (const sibling of run.tasks) {
        if (sibling.id !== task.id && sibling.dependsOn.includes(task.key)) {
          this.db.updateTask(sibling.id, {
            dependsOn: sibling.dependsOn.filter((k) => k !== task.key),
          });
        }
      }
    }

    const deleted = this.db.deleteTask(task.id);
    if (deleted) {
      this.events.emit({
        runId: task.runId,
        type: 'task_status',
        message: `已删除异常子任务 [${task.key}] ${task.title}`,
      });
    }
    return { deleted, runId: task.runId };
  }
}
