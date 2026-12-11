import {
  emptyTokenUsage,
  type BrainConfig,
  type TokenUsage,
} from '@agent-fleet/shared';

export interface HttpBrainResult {
  text: string;
  usage: TokenUsage;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function displayName(brain: BrainConfig): string {
  return brain.name?.trim() || brain.id || brain.provider;
}

function toCount(value: unknown): number {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) return 0;
  return Math.max(0, Math.trunc(numberValue));
}

function makeUsage(input: unknown, output: unknown, total?: unknown): TokenUsage {
  const inputTokens = toCount(input);
  const outputTokens = toCount(output);
  const totalTokens =
    total === undefined || total === null ? inputTokens + outputTokens : toCount(total);
  return { inputTokens, outputTokens, totalTokens };
}

function requireApiKey(brain: BrainConfig): string {
  const apiKey = brain.apiKey?.trim();
  if (!apiKey) {
    throw new Error(
      `大脑「${displayName(brain)}」缺少 API Key，请先在设置中填写对应的 API Key 后再试。`,
    );
  }
  return apiKey;
}

function requireBaseUrl(brain: BrainConfig): string {
  const baseUrl = brain.baseUrl?.trim();
  if (!baseUrl) {
    throw new Error(
      `大脑「${displayName(brain)}」缺少 baseUrl，请先在设置中填写 API 地址（例如 https://api.openai.com/v1）。`,
    );
  }
  return baseUrl.replace(/\/+$/, '');
}

function requireModel(brain: BrainConfig): string {
  const model = brain.model?.trim();
  if (!model) {
    throw new Error(`大脑「${displayName(brain)}」缺少 model，请先在设置中填写模型名称。`);
  }
  return model;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (isRecord(content) && typeof content.text === 'string') return content.text;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (isRecord(part) && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

function truncate(value: string, maxChars: number): string {
  const trimmed = value.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars)}...`;
}

function extractApiError(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  const error = data.error;
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (isRecord(error) && typeof error.message === 'string' && error.message.trim()) {
    return error.message.trim();
  }
  if (typeof data.message === 'string' && data.message.trim()) return data.message.trim();
  return undefined;
}

async function readResponseText(response: Response): Promise<string> {
  if (typeof response.text === 'function') {
    return response.text();
  }
  if (typeof response.json === 'function') {
    return JSON.stringify(await response.json()) ?? '';
  }
  return '';
}

async function readJsonResponse(
  response: Response,
  label: string,
): Promise<JsonRecord> {
  const raw = await readResponseText(response);
  let parsed: unknown;
  let parseError: string | undefined;

  if (raw.trim()) {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      parseError = error instanceof Error ? error.message : String(error);
    }
  } else {
    parsed = {};
  }

  if (!response.ok) {
    const detail =
      extractApiError(parsed) || truncate(raw, 800) || `HTTP ${response.status}`;
    throw new Error(`${label} 请求失败（HTTP ${response.status}）：${detail}`);
  }

  if (parseError) {
    throw new Error(`${label} 返回了无法解析的 JSON 响应：${parseError}`);
  }

  if (!isRecord(parsed)) {
    throw new Error(`${label} 返回了非对象 JSON 响应，无法解析。`);
  }

  return parsed;
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: JsonRecord,
  label: string,
): Promise<JsonRecord> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`调用 ${label} 失败（网络错误）：${message}`);
  }

  return readJsonResponse(response, label);
}

async function callOpenAiCompatible(
  brain: BrainConfig,
  system: string,
  user: string,
): Promise<HttpBrainResult> {
  const label = 'OpenAI 兼容 API';
  const apiKey = requireApiKey(brain);
  const baseUrl = requireBaseUrl(brain);
  const model = requireModel(brain);

  const body: JsonRecord = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
  if (brain.temperature !== undefined) body.temperature = brain.temperature;
  if (brain.maxTokens !== undefined) body.max_tokens = brain.maxTokens;

  const data = await postJson(
    `${baseUrl}/chat/completions`,
    {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body,
    label,
  );

  const choices = data.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error(`${label} 响应缺少 choices[0]，无法读取模型输出。`);
  }

  const firstChoice = choices[0];
  const message =
    isRecord(firstChoice) && isRecord(firstChoice.message)
      ? firstChoice.message
      : undefined;
  const text = extractText(message?.content);
  if (!text.trim()) {
    throw new Error(`${label} 响应未包含文本内容（choices[0].message.content 为空）。`);
  }

  const usage = isRecord(data.usage)
    ? makeUsage(data.usage.prompt_tokens, data.usage.completion_tokens, data.usage.total_tokens)
    : emptyTokenUsage();

  return { text, usage };
}

async function callGemini(
  brain: BrainConfig,
  system: string,
  user: string,
): Promise<HttpBrainResult> {
  const label = 'Gemini API';
  const apiKey = requireApiKey(brain);
  const baseUrl = requireBaseUrl(brain);
  const model = requireModel(brain);

  const generationConfig: JsonRecord = {};
  if (brain.temperature !== undefined) generationConfig.temperature = brain.temperature;
  if (brain.maxTokens !== undefined) generationConfig.maxOutputTokens = brain.maxTokens;

  const body: JsonRecord = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
  };
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const data = await postJson(
    url,
    { 'Content-Type': 'application/json' },
    body,
    label,
  );

  const candidates = data.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    const blockReason =
      isRecord(data.promptFeedback) && typeof data.promptFeedback.blockReason === 'string'
        ? `（blockReason: ${data.promptFeedback.blockReason}）`
        : '';
    throw new Error(`${label} 响应缺少 candidates${blockReason}，无法读取模型输出。`);
  }

  const firstCandidate = candidates[0];
  const content =
    isRecord(firstCandidate) && isRecord(firstCandidate.content)
      ? firstCandidate.content
      : undefined;
  const text = extractText(content?.parts);
  if (!text.trim()) {
    const finishReason =
      isRecord(firstCandidate) && typeof firstCandidate.finishReason === 'string'
        ? `（finishReason: ${firstCandidate.finishReason}）`
        : '';
    throw new Error(`${label} 响应未包含文本内容${finishReason}。`);
  }

  const usage = isRecord(data.usageMetadata)
    ? makeUsage(
        data.usageMetadata.promptTokenCount,
        data.usageMetadata.candidatesTokenCount,
        data.usageMetadata.totalTokenCount,
      )
    : emptyTokenUsage();

  return { text, usage };
}

async function callAnthropic(
  brain: BrainConfig,
  system: string,
  user: string,
): Promise<HttpBrainResult> {
  const label = 'Anthropic API';
  const apiKey = requireApiKey(brain);
  const baseUrl = requireBaseUrl(brain);
  const model = requireModel(brain);

  const maxTokens =
    brain.maxTokens !== undefined && brain.maxTokens > 0 ? brain.maxTokens : 4096;

  const body: JsonRecord = {
    model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content: user }],
  };
  if (brain.temperature !== undefined) body.temperature = brain.temperature;

  const data = await postJson(
    `${baseUrl}/messages`,
    {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body,
    label,
  );

  const text = extractText(data.content);
  if (!text.trim()) {
    throw new Error(`${label} 响应未包含文本内容（content 中没有 text 块）。`);
  }

  const usage = isRecord(data.usage)
    ? makeUsage(data.usage.input_tokens, data.usage.output_tokens)
    : emptyTokenUsage();

  return { text, usage };
}

/**
 * Call a remote HTTP brain provider using Node's built-in fetch.
 *
 * Supported providers: 'openai-compatible', 'gemini', 'anthropic'.
 */
export async function callHttpBrain(
  brain: BrainConfig,
  system: string,
  user: string,
): Promise<HttpBrainResult> {
  switch (brain.provider) {
    case 'openai-compatible':
      return callOpenAiCompatible(brain, system, user);
    case 'gemini':
      return callGemini(brain, system, user);
    case 'anthropic':
      return callAnthropic(brain, system, user);
    default:
      throw new Error(
        `callHttpBrain 不支持的大脑 Provider：「${brain.provider}」。CLI Provider 请使用 callCliBrain。`,
      );
  }
}
