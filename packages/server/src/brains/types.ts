import type {
  BrainConfig,
  PlanOutput,
  ReviewResult,
  TaskRecord,
  TokenUsage,
  VerificationCommandResult,
  WorkerInfo,
} from '@agent-fleet/shared';

export interface PlanGoalRequest {
  brain: BrainConfig;
  goal: string;
  projectName: string;
  rootPath: string;
  repoOverview: string;
  defaultVerifyCommands: string[];
  availableWorkers: WorkerInfo[];
  defaultWorkerId: string;
}

export interface PlanGoalResponse {
  plan: PlanOutput;
  usage: TokenUsage;
  rawText: string;
}

export interface ReviewTaskRequest {
  brain: BrainConfig;
  goal: string;
  task: TaskRecord;
  cwd: string;
  workerOutput: string;
  gitStat: string;
  gitDiff: string;
  verifyResults: VerificationCommandResult[];
}

export interface ReviewTaskResponse {
  review: ReviewResult;
  usage: TokenUsage;
  rawText: string;
}

export interface BrainClient {
  planGoal(req: PlanGoalRequest): Promise<PlanGoalResponse>;
  reviewTask(req: ReviewTaskRequest): Promise<ReviewTaskResponse>;
}
