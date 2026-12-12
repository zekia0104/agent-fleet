import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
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

/**
 * Normalize a proxy setting such as `127.0.0.1:7890` or `http://127.0.0.1:7890`
 * into a valid URL string, or undefined when empty/malformed.
 */
export function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const withScheme = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function matchesNoProxy(hostname: string, noProxyRaw: string | undefined): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return true;
  }
  if (!noProxyRaw?.trim()) return false;
  for (const entry of noProxyRaw.split(',')) {
    const rule = entry.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;
    const ruleHost = rule.replace(/^\*\./, '.').split(':')[0];
    if (!ruleHost) continue;
    if (ruleHost.startsWith('.')) {
      if (host === ruleHost.slice(1) || host.endsWith(ruleHost)) return true;
    } else if (host === ruleHost || host.endsWith(`.${ruleHost}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve the outbound HTTP proxy URL for a target URL from environment variables.
 */
export function resolveProxyForUrl(
  targetUrl: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return undefined;
  }
  if (matchesNoProxy(parsed.hostname, env.NO_PROXY ?? env.no_proxy)) {
    return undefined;
  }
  const candidates =
    parsed.protocol === 'https:'
      ? [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy]
      : [env.HTTP_PROXY, env.http_proxy];
  for (const candidate of candidates) {
    const normalized = normalizeProxyUrl(candidate);
    if (normalized) return normalized;
  }
  return undefined;
}

/**
 * Normalize human-readable Gemini model names (e.g. `gemini 4 Neon`) into REST model IDs (`gemini-4-neon`).
 */
export function normalizeGeminiModelId(raw: string): string {
  return raw
    .trim()
    .replace(/^models\//i, '')
    .replace(/\s+/g, '-')
    .toLowerCase();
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

const PROXIED_REQUEST_TIMEOUT_MS = 90_000;

function isTransientSocketError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: string }).code ?? '';
  const msg = err.message.toLowerCase();
  return (
    code === 'ECONNRESET' ||
    msg.includes('socket hang up') ||
    msg.includes('econnreset') ||
    msg.includes('before secure tls connection was established')
  );
}

interface RawHttpResult {
  status: number;
  rawText: string;
}

function postJsonViaProxyOnce(
  targetUrl: string,
  proxyUrl: string,
  headers: Record<string, string>,
  payload: string,
): Promise<RawHttpResult> {
  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));
  const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const proxyAuth =
    proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : undefined;

  return new Promise<RawHttpResult>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const finish = (res: RawHttpResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const requestHeaders: Record<string, string> = {
      ...headers,
      'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
    };

    if (target.protocol === 'http:') {
      if (proxyAuth) {
        requestHeaders['Proxy-Authorization'] = proxyAuth;
      }
      const req = http.request(
        {
          host: proxy.hostname,
          port: proxyPort,
          method: 'POST',
          path: target.toString(),
          headers: {
            Host: target.host,
            ...requestHeaders,
          },
          timeout: PROXIED_REQUEST_TIMEOUT_MS,
        },
        (res) => {
          let rawText = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            rawText += chunk;
          });
          res.on('end', () => finish({ status: res.statusCode ?? 500, rawText }));
        },
      );
      req.on('timeout', () => req.destroy(new Error('HTTP proxy request timed out')));
      req.on('error', (err) => fail(err));
      req.write(payload);
      req.end();
      return;
    }

    const connectHeaders: Record<string, string> = {
      Host: `${target.hostname}:${targetPort}`,
    };
    if (proxyAuth) {
      connectHeaders['Proxy-Authorization'] = proxyAuth;
    }

    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: connectHeaders,
      timeout: PROXIED_REQUEST_TIMEOUT_MS,
    });

    connectReq.on('connect', (connectRes, socket) => {
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`HTTP CONNECT 代理握手失败（状态码 ${connectRes.statusCode ?? 'unknown'}）`));
        return;
      }

      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
      });

      tlsSocket.setTimeout(PROXIED_REQUEST_TIMEOUT_MS, () => {
        tlsSocket.destroy(new Error('TLS socket timed out'));
      });

      tlsSocket.once('error', (err) => fail(err));
      tlsSocket.once('secureConnect', () => {
        const hreq = https.request(
          {
            hostname: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method: 'POST',
            createConnection: () => tlsSocket,
            headers: requestHeaders,
            timeout: PROXIED_REQUEST_TIMEOUT_MS,
          },
          (hres) => {
            let rawText = '';
            hres.setEncoding('utf8');
            hres.on('data', (chunk) => {
              rawText += chunk;
            });
            hres.on('end', () => finish({ status: hres.statusCode ?? 500, rawText }));
          },
        );
        hreq.on('timeout', () => hreq.destroy(new Error('HTTPS request timed out')));
        hreq.on('error', (err) => fail(err));
        hreq.write(payload);
        hreq.end();
      });
    });

    connectReq.on('timeout', () => connectReq.destroy(new Error('HTTP CONNECT timed out')));
    connectReq.on('error', (err) => fail(err));
    connectReq.end();
  });
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: JsonRecord,
  label: string,
): Promise<JsonRecord> {
  const proxyUrl = resolveProxyForUrl(url);
  if (proxyUrl) {
    const payload = JSON.stringify(body);
    let rawRes: RawHttpResult | undefined;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        rawRes = await postJsonViaProxyOnce(url, proxyUrl, headers, payload);
        break;
      } catch (error) {
        lastErr = error;
        if (attempt === 0 && isTransientSocketError(error)) {
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`调用 ${label} 失败（代理网络错误）：${message}`);
      }
    }
    if (!rawRes) {
      const message = lastErr instanceof Error ? lastErr.message : String(lastErr);
      throw new Error(`调用 ${label} 失败（代理网络错误）：${message}`);
    }
    const fakeResponse = {
      ok: rawRes.status >= 200 && rawRes.status < 300,
      status: rawRes.status,
      text: async () => rawRes.rawText,
    } as unknown as Response;
    return readJsonResponse(fakeResponse, label);
  }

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
  const model = normalizeGeminiModelId(requireModel(brain));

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
