import type { BrainConfig, BrainProviderType, TokenUsage } from '@agent-fleet/shared';
import { callCliBrain } from './cli-brain.js';
import { callHttpBrain } from './http-brain.js';
import {
  buildPlanPrompt,
  buildReviewPrompt,
  parsePlanOutput,
  parseReviewResult,
} from './prompts.js';
import type {
  BrainClient,
  PlanGoalRequest,
  PlanGoalResponse,
  ReviewTaskRequest,
  ReviewTaskResponse,
} from './types.js';

const HTTP_PROVIDERS = new Set<BrainProviderType>([
  'openai-compatible',
  'gemini',
  'anthropic',
]);

/**
 * Default brain client: builds prompts, routes the call to the configured
 * provider (HTTP or local CLI), then parses the result into strong types.
 */
export class DefaultBrainClient implements BrainClient {
  async planGoal(req: PlanGoalRequest): Promise<PlanGoalResponse> {
    const { system, user } = buildPlanPrompt(req);
    const { text, usage } = await this.invokeBrain(req.brain, req.rootPath, system, user);

    return {
      plan: parsePlanOutput(text, req.defaultWorkerId),
      usage,
      rawText: text,
    };
  }

  async reviewTask(req: ReviewTaskRequest): Promise<ReviewTaskResponse> {
    const { system, user } = buildReviewPrompt(req);
    const { text, usage } = await this.invokeBrain(req.brain, req.cwd, system, user);
    const review = parseReviewResult(text);

    // Hard safety net: a failed verification command can never be approved,
    // even if the model ignores the instruction.
    if ((req.verifyResults ?? []).some((result) => !result.passed || result.exitCode !== 0)) {
      review.approved = false;
    }

    return { review, usage, rawText: text };
  }

  private async invokeBrain(
    brain: BrainConfig,
    cwd: string,
    system: string,
    user: string,
  ): Promise<{ text: string; usage: TokenUsage }> {
    if (HTTP_PROVIDERS.has(brain.provider)) {
      return callHttpBrain(brain, system, user);
    }

    if (brain.provider === 'cli-dsh' || brain.provider === 'cli-codex') {
      return callCliBrain(brain, cwd, system, user);
    }

    throw new Error(`未知的大脑 Provider：「${String(brain.provider)}」。`);
  }
}

export function createBrainClient(): BrainClient {
  return new DefaultBrainClient();
}

export { callCliBrain, callHttpBrain };
export {
  buildPlanPrompt,
  buildReviewPrompt,
  extractJsonObject,
  MAX_REVIEW_DIFF_CHARS,
  parsePlanOutput,
  parseReviewResult,
} from './prompts.js';
export type {
  BrainClient,
  PlanGoalRequest,
  PlanGoalResponse,
  ReviewTaskRequest,
  ReviewTaskResponse,
} from './types.js';
