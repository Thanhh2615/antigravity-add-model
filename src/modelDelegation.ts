/** Explicit, text-only model delegation for MCP clients, including Antigravity IDE. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { CustomModel } from './proxy';
import { runCustomModelRequest } from './proxy/customRequest';
import { resolveApiFormat } from './providers';

const INPUT_LIMIT = 64 * 1024;
const BODY_LIMIT = 256 * 1024;
const DEFAULT_BODY_TIMEOUT_MS = 10_000;
const CONCURRENT_LIMIT = 4;
const PAGE_SIZE = 100;
const ROUTE_MARKER_PREFIX = '[antigravity-subagent-route:';

function boundedWorkerModel(selected: CustomModel): CustomModel {
  const defaultOutput = selected.contextWindow
    ? Math.min(4096, Math.max(1, Math.floor(selected.contextWindow / 4)))
    : 4096;
  const maxOutputTokens = Math.min(selected.maxOutputTokens ?? defaultOutput, 8192);
  const format = resolveApiFormat(selected.provider, selected.apiFormat);
  const budget = (value: number) =>
    format === 'anthropic'
      ? maxOutputTokens <= 1024
        ? 0
        : Math.min(value, maxOutputTokens - 1)
      : Math.min(value, maxOutputTokens);
  const model: CustomModel = {
    ...selected,
    fallbackModels: [],
    maxRetries: 0,
    timeout: Math.min(selected.timeout ?? 120000, 120000),
    retryBudgetMs: Math.min(selected.retryBudgetMs ?? 120000, 120000),
    maxOutputTokens,
    ...(selected.thinkingBudget === undefined ? {} : { thinkingBudget: budget(selected.thinkingBudget) }),
  };
  const thinking = selected.extraBody?.thinking;
  if (format === 'anthropic' && thinking && typeof thinking === 'object' && !Array.isArray(thinking)) {
    const options = thinking as Record<string, unknown>;
    if (options.type === 'enabled' && typeof options.budget_tokens === 'number') {
      const capped = budget(options.budget_tokens);
      model.extraBody = {
        ...selected.extraBody,
        thinking: capped === 0 ? { type: 'disabled' } : { ...options, budget_tokens: capped },
      };
    }
  }
  return model;
}

function respond(res: ServerResponse, status: number, message: string, closeConnection = false): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...(closeConnection ? { Connection: 'close' } : {}),
  });
  res.end(JSON.stringify({ error: { message } }));
}

function readBodyWithTimeout(req: IncomingMessage, limit: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (err?: Error, value?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      if (err) reject(err);
      else resolve(value!);
    };
    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > limit) {
        req.pause();
        finish(Object.assign(new Error('Model delegation request exceeds 256 KiB'), { status: 413 }));
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = () => finish(undefined, Buffer.concat(chunks));
    const onError = (error: Error) => finish(error);
    const onAborted = () => finish(new Error('Request aborted'));
    const timer = setTimeout(() => {
      req.pause();
      finish(Object.assign(new Error('Model delegation request body timed out'), { status: 408 }));
    }, timeoutMs);
    timer.unref?.();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

/** Call only after the owned service's origin and bearer checks have passed. */
export function createModelDelegation(
  loadModels: () => CustomModel[],
  options: { bodyTimeoutMs?: number } = {},
) {
  const bodyTimeoutMs = options.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS;
  let active = 0;
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return false;
    }
    if (!url.pathname.startsWith('/_addon/delegation/')) return false;
    if (req.method === 'GET' && url.pathname === '/_addon/delegation/models') {
      const cursors = url.searchParams.getAll('cursor');
      const cursor = cursors[0] ?? '0';
      if (
        [...url.searchParams.keys()].some((key) => key !== 'cursor') ||
        cursors.length > 1 ||
        !/^(0|[1-9]\d*)$/.test(cursor) ||
        !Number.isSafeInteger(Number(cursor))
      ) {
        respond(res, 400, 'Use one non-negative integer cursor');
        return true;
      }
      const offset = Number(cursor);
      const enabled = loadModels().filter((model) => model.enabled !== false);
      const models = enabled.slice(offset, offset + PAGE_SIZE).map((model) => ({
        name: model.name,
        displayName: (model.displayName || model.name).slice(0, 256),
        description: typeof model.description === 'string' ? model.description.slice(0, 256) : '',
      }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          models,
          mode: 'text-only',
          ...(offset + PAGE_SIZE < enabled.length ? { nextCursor: offset + PAGE_SIZE } : {}),
        }),
      );
      return true;
    }
    if (req.method !== 'POST' || url.pathname !== '/_addon/delegation/run') {
      respond(res, 404, 'Unknown model delegation route');
      return true;
    }
    if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      respond(res, 415, 'Expected application/json');
      return true;
    }
    if (active >= CONCURRENT_LIMIT) {
      respond(res, 429, 'Four model delegations are already running. Wait for one to finish.');
      return true;
    }
    active++;
    void (async () => {
      let body: Buffer;
      try {
        body = await readBodyWithTimeout(req, BODY_LIMIT, bodyTimeoutMs);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 408 || status === 413) {
          respond(res, status, (error as Error).message, true);
        }
        return;
      }
      let input: { model?: unknown; prompt?: unknown; context?: unknown };
      try {
        input = JSON.parse(body.toString('utf8'));
      } catch {
        respond(res, 400, 'Invalid JSON');
        return;
      }
      if (
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        Object.keys(input).some((key) => !['model', 'prompt', 'context'].includes(key)) ||
        typeof input.model !== 'string' ||
        !input.model.trim() ||
        typeof input.prompt !== 'string' ||
        !input.prompt.trim() ||
        (input.context !== undefined && typeof input.context !== 'string')
      ) {
        respond(res, 400, 'Use an exact saved model name, a non-empty prompt, and optional text context');
        return;
      }
      const context = (input.context || '') as string;
      if (Buffer.byteLength(input.prompt, 'utf8') + Buffer.byteLength(context, 'utf8') > INPUT_LIMIT) {
        respond(res, 413, 'Prompt and context together must not exceed 64 KiB');
        return;
      }
      // Never interpret a copied native-child routing marker as this worker's model selection.
      if (input.prompt.includes(ROUTE_MARKER_PREFIX) || context.includes(ROUTE_MARKER_PREFIX)) {
        respond(res, 400, 'Native subagent routing markers cannot be used in MCP delegation');
        return;
      }
      const matches = loadModels().filter((model) => model.name === input.model && model.enabled !== false);
      if (matches.length !== 1) {
        respond(res, 400, 'Select one enabled configured model by its exact saved name using list_custom_models');
        return;
      }
      if (res.destroyed || res.writableEnded) return;
      const model = boundedWorkerModel(matches[0]);
      const id = `mcp-delegation-${randomUUID()}`;
      res.setHeader('X-Antigravity-Delegation-Id', id);
      // A new request contains only explicitly supplied context; it inherits no IDE history or tools.
      await runCustomModelRequest(
        res,
        model,
        {
          conversationId: id,
          sessionId: id,
          systemInstruction: {
            parts: [
              {
                text: 'You are an independent text-only worker. Complete the supplied task using only its supplied context. You have no tools, filesystem access, or parent conversation history. Return the result to the parent; do not claim to have run commands, edited files, or called tools.',
              },
            ],
          },
          contents: [
            {
              role: 'user',
              parts: [
                ...(context ? [{ text: `Context supplied by the parent:\n${context}` }] : []),
                { text: `Task:\n${input.prompt}` },
              ],
            },
          ],
          generationConfig: { maxOutputTokens: model.maxOutputTokens },
        },
        false,
        [model],
        false,
      );
    })()
      .catch(() => {
        if (!res.headersSent) {
          respond(res, 500, 'Model delegation could not be completed. Check the local proxy diagnostics.');
        } else if (!res.destroyed && !res.writableEnded) {
          res.destroy();
        }
      })
      .finally(() => {
        active--;
      });
    return true;
  };
}
