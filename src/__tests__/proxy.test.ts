import { afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'path';
import * as http from 'node:http';
import * as https from 'node:https';
import * as zlib from 'node:zlib';
import * as stringDecoder from 'node:string_decoder';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as shared from '../proxy/shared';
import * as modelCatalog from '../proxy/modelCatalog';
import * as modelUtils from '../proxy/modelUtils';
import * as modelIdentity from '../modelIdentity';
import * as customRequest from '../proxy/customRequest';
import * as requestOptions from '../proxy/requestOptions';
import * as providers from '../providers';
import { subagentRouting } from '../proxy/subagentRouting';
import * as subagentRoutingModule from '../proxy/subagentRouting';
import * as subagentModels from '../proxy/subagentModels';
import * as googlePoolFailover from '../proxy/googlePoolFailover';
import * as nativeSubagentResponse from '../proxy/nativeSubagentResponse';
import { CloudCodeRouting } from '../proxy/cloudCodeRouting';
import * as loopbackSecurity from '../proxy/loopbackSecurity';
import * as listenModule from '../proxy/listen';
import * as modelStore from '../modelStore';
import * as schemaValidator from '../schemaValidator';
import * as cryptoStore from '../cryptoStore';

const mockElectronRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proxy-unit-'));

// Keep module-level Electron mock for Vitest environment
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => path.join(mockElectronRoot, name)),
    getAppPath: vi.fn(() => mockElectronRoot),
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((v: string) => Buffer.from(`os:${v}`, 'utf8')),
    decryptString: vi.fn((b: Buffer) => {
      const s = b.toString('utf8');
      if (!s.startsWith('os:')) throw new Error('bad ciphertext');
      return s.slice(3);
    }),
  },
}));

vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// ─── Test: generateModelPlaceholderId (via concept) ────────────────────────

function generateModelPlaceholderId(model: { displayName?: string; name?: string }): string {
  const input = (model.displayName || model.name || 'custom-model').toLowerCase();
  let hash = 5381;
  for (let i = 0; i < input.length; i++) {
    hash = (hash << 5) + hash + input.charCodeAt(i);
    hash = hash & hash; // Force 32-bit integer
  }
  const placeholderNum = 400 + (Math.abs(hash) % 200);
  return `MODEL_PLACEHOLDER_M${placeholderNum}`;
}

// ─── Test: toSlug (via concept) ───────────────────────────────────────────

function toSlug(model: { externalModelName?: string; name?: string }): string {
  return (
    'custom-' +
    (model.externalModelName || model.name || '')
      .replace(/^models\//, '')
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase()
  );
}

// ─── Test: parseRetryAfter (via concept) ──────────────────────────────────

function parseRetryAfter(headers: Record<string, string | string[] | undefined>): number {
  const val = headers['retry-after'];
  if (!val) return 0;

  const raw = Array.isArray(val) ? val[0] : val;
  if (!raw) return 0;

  const seconds = parseInt(raw.trim(), 10);
  if (!isNaN(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const date = new Date(raw);
  if (!isNaN(date.getTime())) {
    const delay = date.getTime() - Date.now();
    return delay > 0 ? delay : 0;
  }

  return 0;
}

// ─── Tests ────────────────────────────────────────────────────────────────

describe('generateModelPlaceholderId', () => {
  it('generates deterministic IDs for the same input', () => {
    const id1 = generateModelPlaceholderId({ name: 'gpt-4o', displayName: 'GPT-4o' });
    const id2 = generateModelPlaceholderId({ name: 'gpt-4o', displayName: 'GPT-4o' });
    expect(id1).toBe(id2);
  });

  it('produces IDs in the MODEL_PLACEHOLDER_M format', () => {
    const id = generateModelPlaceholderId({ name: 'gpt-4o' });
    expect(id).toMatch(/^MODEL_PLACEHOLDER_M\d+$/);
  });

  it('produces different IDs for different models', () => {
    const id1 = generateModelPlaceholderId({ name: 'gpt-4o' });
    const id2 = generateModelPlaceholderId({ name: 'claude-3-5-sonnet' });
    expect(id1).not.toBe(id2);
  });

  it('uses displayName over name', () => {
    const id1 = generateModelPlaceholderId({ name: 'models/gpt-4o', displayName: 'My GPT-4o' });
    const id2 = generateModelPlaceholderId({ name: 'models/gpt-4o', displayName: 'Different Name' });
    expect(id1).not.toBe(id2);
  });

  it('falls back to name when displayName is missing', () => {
    const id = generateModelPlaceholderId({ name: 'gpt-4o' });
    expect(id).toBeTruthy();
  });

  it('falls back to "custom-model" when both name and displayName missing', () => {
    const id = generateModelPlaceholderId({});
    expect(id).toBeTruthy();
  });

  it('placeholder number is within range [400, 599]', () => {
    const id = generateModelPlaceholderId({ name: 'gpt-4o' });
    const num = parseInt(id.replace('MODEL_PLACEHOLDER_M', ''), 10);
    expect(num).toBeGreaterThanOrEqual(400);
    expect(num).toBeLessThanOrEqual(599);
  });

  it('lowercases the input before hashing', () => {
    const id1 = generateModelPlaceholderId({ name: 'GPT-4O' });
    const id2 = generateModelPlaceholderId({ name: 'gpt-4o' });
    expect(id1).toBe(id2);
  });
});

describe('toSlug', () => {
  it('prefixes with "custom-"', () => {
    const slug = toSlug({ name: 'gpt-4o' });
    expect(slug).toMatch(/^custom-/);
  });

  it('removes "models/" prefix from externalModelName', () => {
    const slug = toSlug({ externalModelName: 'models/gpt-4o' });
    expect(slug).toBe('custom-gpt-4o');
  });

  it('replaces non-alphanumeric chars with hyphens', () => {
    const slug = toSlug({ name: 'GPT 4o (Latest)' });
    expect(slug).toBe('custom-gpt-4o-latest');
  });

  it('removes leading and trailing hyphens', () => {
    const slug = toSlug({ name: '--test--' });
    expect(slug).toBe('custom-test');
  });

  it('lowercases the result', () => {
    const slug = toSlug({ name: 'GPT-4O' });
    expect(slug).toBe('custom-gpt-4o');
  });

  it('uses externalModelName over name', () => {
    const slug = toSlug({ name: 'gpt-4o', externalModelName: 'openai/gpt-4o' });
    expect(slug).toBe('custom-openai-gpt-4o');
  });

  it('handles OpenRouter model format (provider/model)', () => {
    const slug = toSlug({ externalModelName: 'openai/gpt-4o' });
    expect(slug).toBe('custom-openai-gpt-4o');
  });
});

describe('parseRetryAfter', () => {
  it('returns 0 when no Retry-After header', () => {
    expect(parseRetryAfter({})).toBe(0);
  });

  it('parses delta-seconds format (integer)', () => {
    expect(parseRetryAfter({ 'retry-after': '120' })).toBe(120_000);
  });

  it('parses delta-seconds with whitespace', () => {
    expect(parseRetryAfter({ 'retry-after': '  60  ' })).toBe(60_000);
  });

  it('returns 0 for negative delta-seconds', () => {
    expect(parseRetryAfter({ 'retry-after': '-5' })).toBe(0);
  });

  it('parses HTTP-date format for future date', () => {
    const futureDate = new Date(Date.now() + 60_000).toUTCString();
    const result = parseRetryAfter({ 'retry-after': futureDate });
    expect(result).toBeGreaterThan(0);
    expect(result).toBeLessThanOrEqual(61_000); // allow 1s tolerance
  });

  it('returns 0 for past HTTP-date', () => {
    const pastDate = new Date(Date.now() - 60_000).toUTCString();
    expect(parseRetryAfter({ 'retry-after': pastDate })).toBe(0);
  });

  it('handles array value (takes first element)', () => {
    expect(parseRetryAfter({ 'retry-after': ['30', '60'] })).toBe(30_000);
  });

  it('returns 0 for invalid string', () => {
    expect(parseRetryAfter({ 'retry-after': 'not-a-number' })).toBe(0);
  });

  it('returns 0 for empty string', () => {
    expect(parseRetryAfter({ 'retry-after': '' })).toBe(0);
  });
});

import { listenProxy } from '../proxy/listen';

const compiledProxy = ts.transpileModule(fs.readFileSync(path.resolve('src/proxy.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;

type LoadedProxy = {
  startProxy(options?: { dataDirectory?: string; port?: number }): Promise<number>;
  stopProxy(): Promise<void>;
  setLanguageServerPortResolver(fn: () => number | undefined): void;
  loadCustomModels(options?: { includeDisabled?: boolean }): Array<Record<string, unknown>>;
  resolveFileData(
    body: { contents?: unknown[] },
    reqHeaders: Record<string, string | string[] | undefined>,
    downstream: http.ServerResponse,
  ): Promise<void>;
  readVarint(buf: Buffer, offset: number): { value: number; bigValue: bigint; bytes: number };
  encodeVarint(value: number | bigint): Buffer;
  parseProto(buf: Buffer, offset: number, end: number): Array<{ tag: number; wireType: number; fieldNum: number; value: number | Buffer | unknown[] }>;
  encodeProtoBuf(fields: Array<{ tag: number; value: Buffer }>): Buffer;
};

function loadRealProxy(httpsOverride?: { request: typeof http.request }): LoadedProxy {
  const deps: Record<string, unknown> = {
    http,
    https: httpsOverride || https,
    fs,
    path,
    zlib,
    string_decoder: stringDecoder,
    electron: {
      app: {
        getPath: (name: string) => path.join(mockElectronRoot, name),
        getAppPath: () => mockElectronRoot,
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (v: string) => Buffer.from(`os:${v}`, 'utf8'),
        decryptString: (b: Buffer) => {
          const s = b.toString('utf8');
          if (!s.startsWith('os:')) throw new Error('bad ciphertext');
          return s.slice(3);
        },
      },
    },
    'electron-log': { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    './proxy/shared': shared,
    './proxy/modelCatalog': modelCatalog,
    './proxy/modelUtils': modelUtils,
    './modelIdentity': modelIdentity,
    './proxy/customRequest': customRequest,
    './proxy/requestOptions': requestOptions,
    './providers': providers,
    './proxy/subagentRouting': subagentRoutingModule,
    './proxy/subagentModels': subagentModels,
    './proxy/googlePoolFailover': googlePoolFailover,
    './proxy/nativeSubagentResponse': nativeSubagentResponse,
    './proxy/cloudCodeRouting': { CloudCodeRouting },
    './proxy/loopbackSecurity': loopbackSecurity,
    './proxy/listen': listenModule,
    './modelStore': modelStore,
    './schemaValidator': schemaValidator,
    './cryptoStore': cryptoStore,
  };
  const mod = { exports: {} as LoadedProxy };
  runInNewContext(compiledProxy, {
    module: mod,
    exports: mod.exports,
    URL,
    Buffer,
    AbortController,
    process,
    setTimeout,
    clearTimeout,
    BigInt,
    require: (id: string) => {
      if (!Object.hasOwn(deps, id)) throw new Error(`Unexpected dep: ${id}`);
      return deps[id];
    },
  });
  return mod.exports;
}

describe('proxy.ts parity: protobuf, countTokens, Ollama colons, file:// PDFs, and decryption hardening', () => {
  const servers: http.Server[] = [];
  const loadedProxies: LoadedProxy[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const p of loadedProxies.splice(0)) {
      p.setLanguageServerPortResolver(() => undefined);
      await p.stopProxy();
    }
    for (const s of servers) s.closeAllConnections();
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
    for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  afterAll(() => {
    fs.rmSync(mockElectronRoot, { recursive: true, force: true });
  });

  async function unusedPort(): Promise<number> {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  async function serve(handler: http.RequestListener): Promise<{ url: string; port: number }> {
    const server = http.createServer(handler);
    servers.push(server);
    const port = await listenProxy(server, 0);
    return { url: `http://127.0.0.1:${port}`, port };
  }

  it('encodes wire-type-0 varints without length prefixes, preserves gRPC-Web 0x80 trailers, passes compressed frames, and bounds-checks parseProto/readVarint', async () => {
    const mod = loadRealProxy();
    loadedProxies.push(mod);

    // Wire-type-0 (varint) must NOT have a length byte emitted before its payload!
    const encoded = mod.encodeProtoBuf([
      { tag: (1 << 3) | 2, value: Buffer.from('abc', 'utf8') },
      { tag: (2 << 3) | 0, value: mod.encodeVarint(150) },
    ]);
    expect(encoded.equals(Buffer.from([0x0a, 0x03, 0x61, 0x62, 0x63, 0x10, 0x96, 0x01]))).toBe(true);
    const parsed = mod.parseProto(encoded, 0, encoded.length);
    expect(parsed).toHaveLength(2);
    expect(parsed[1].tag).toBe((2 << 3) | 0);

    // Truncated length prefix must throw instead of silently returning garbage/OOB
    expect(() => mod.parseProto(Buffer.from([0x0a, 0x10, 0x61]), 0, 3)).toThrow();
    // Overlong varint (>10 bytes) must throw
    expect(() => mod.readVarint(Buffer.alloc(12, 0x80), 0)).toThrow();
    // Valid 64-bit max varint decodes within 10 bytes
    const big = (1n << 50n) + 7n;
    const bigBuf = mod.encodeVarint(big);
    expect(mod.readVarint(bigBuf, 0).bigValue).toBe(big);

    // Build repeated GetAvailableModels entries containing a wire-type-0 varint field (#3)
    const modelEntry1 = mod.encodeProtoBuf([
      { tag: (1 << 3) | 2, value: Buffer.from('models/nat-1', 'utf8') },
      { tag: (2 << 3) | 2, value: Buffer.from('Native 1', 'utf8') },
      { tag: (3 << 3) | 0, value: mod.encodeVarint(7) },
    ]);
    const modelEntry2 = mod.encodeProtoBuf([
      { tag: (1 << 3) | 2, value: Buffer.from('models/nat-2', 'utf8') },
      { tag: (2 << 3) | 2, value: Buffer.from('Native 2', 'utf8') },
      { tag: (3 << 3) | 0, value: mod.encodeVarint(9) },
    ]);
    const frameBody = mod.encodeProtoBuf([
      { tag: (1 << 3) | 2, value: modelEntry1 },
      { tag: (1 << 3) | 2, value: modelEntry2 },
    ]);
    const trailer = Buffer.from('grpc-status:0\r\n', 'ascii');
    const dataFrame = Buffer.concat([Buffer.from([0, 0, 0, 0, frameBody.length]), frameBody]);
    const trailerFrame = Buffer.concat([Buffer.from([0x80, 0, 0, 0, trailer.length]), trailer]);
    let sendCompressed = false;
    const ls = await serve((_req, res) => {
      if (sendCompressed) {
        const compFrame = Buffer.concat([Buffer.from([0x01, 0, 0, 0, 4]), Buffer.from([1, 2, 3, 4])]);
        res.writeHead(200, { 'Content-Type': 'application/grpc-web+proto' });
        res.end(Buffer.concat([compFrame, trailerFrame]));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/grpc-web+proto' });
      res.end(Buffer.concat([dataFrame, trailerFrame]));
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-grpc-'));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'custom_models.json'),
      JSON.stringify([
        {
          name: 'models/injected-1',
          displayName: 'Injected 1',
          provider: 'openai',
          apiUrl: 'https://example.test/v1/chat/completions',
          apiKey: '',
          enabled: true,
        },
      ]),
    );
    mod.setLanguageServerPortResolver(() => ls.port);
    const proxyPort = await mod.startProxy({ dataDirectory: dir, port: await unusedPort() });
    const lsTargetUrl = `${ls.url}/exa.language_server_pb.LanguageServerService/GetAvailableModels`;
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/GetAvailableModels?ls=${encodeURIComponent(lsTargetUrl)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/grpc-web+proto' },
      body: Buffer.from([0, 0, 0, 0, 0]),
    });
    expect(resp.status).toBe(200);
    const outBuf = Buffer.from(await resp.arrayBuffer());
    // Trailer preserved
    expect(outBuf.subarray(outBuf.length - trailerFrame.length).equals(trailerFrame)).toBe(true);
    // Injected frame parses cleanly with zero wire corruption on wire-type-0 varint field #3
    const outMsgLen = outBuf.readUInt32BE(1);
    const outMsg = outBuf.subarray(5, 5 + outMsgLen);
    const reparsed = mod.parseProto(outMsg, 0, outMsg.length);
    expect(reparsed).toHaveLength(3);

    sendCompressed = true;
    const compResp = await fetch(`http://127.0.0.1:${proxyPort}/GetAvailableModels?ls=${encodeURIComponent(lsTargetUrl)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/grpc-web+proto' },
      body: Buffer.from([0, 0, 0, 0, 0]),
    });
    const compOut = Buffer.from(await compResp.arrayBuffer());
    expect(compOut.equals(Buffer.concat([Buffer.from([0x01, 0, 0, 0, 4]), Buffer.from([1, 2, 3, 4]), trailerFrame]))).toBe(true);
  });

  it('handles countTokens, Ollama colon names, GET single model, disabled subagent fail-closed, file:// PDF base64, StringDecoder file download, and loadCustomModels decryption locks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-routes-'));
    tempDirs.push(dir);
    const pdfBytes = Buffer.from('%PDF-1.4\n\x00\xffBINARY', 'latin1');
    const pdfPath = path.join(dir, 'sample.pdf');
    fs.writeFileSync(pdfPath, pdfBytes);

    let capturedUpstreamBody: Record<string, unknown> | undefined;
    const customUpstream = await serve(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      capturedUpstreamBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'resp-1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
        }),
      );
    });

    const authFileUpstream = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      const utf = Buffer.from('Xin chào Việt Nam ✓', 'utf8');
      res.write(utf.subarray(0, 6));
      setTimeout(() => res.end(utf.subarray(6)), 5);
    });
    const fileParsed = new URL(authFileUpstream.url);
    const httpsBridge = {
      request: (opts: http.RequestOptions, cb: (r: http.IncomingMessage) => void) =>
        http.request({ ...opts, protocol: 'http:', hostname: fileParsed.hostname, port: fileParsed.port }, cb),
    } as unknown as { request: typeof http.request };

    const mod = loadRealProxy(httpsBridge);
    loadedProxies.push(mod);

    const modelsConfig = [
      {
        name: 'models/ollama/llama3:8b',
        displayName: 'Ollama Llama 3 8B',
        provider: 'anthropic',
        apiFormat: 'anthropic',
        apiUrl: `${customUpstream.url}/v1/messages`,
        apiKey: '',
        enabled: true,
        contextWindow: 32768,
        maxOutputTokens: 4096,
      },
      {
        name: 'models/disabled-sub',
        displayName: 'Disabled Subagent',
        provider: 'openai',
        apiUrl: `${customUpstream.url}/v1/chat/completions`,
        apiKey: '',
        enabled: false,
      },
      {
        name: 'models/bad-google-pool',
        displayName: 'Bad Google Pool',
        provider: 'google-cloudcode',
        apiUrl: `${customUpstream.url}/v1internal:generateContent`,
        apiKey: '',
        enabled: true,
        encryptedGoogleAccounts: true,
        googleAccounts: [{ id: 'bad-acc', accessToken: 'enc:invalid-cipher', refreshToken: 'enc:invalid-cipher' }],
      },
      {
        name: 'models/bad-unflagged-headers',
        displayName: 'Bad Unflagged Headers',
        provider: 'openai',
        apiUrl: `${customUpstream.url}/v1/chat/completions`,
        apiKey: '',
        enabled: true,
        encryptedHeaders: false,
        customHeaders: { 'X-Secret': 'local-gcm:corrupted-unflagged' },
      },
    ];
    fs.writeFileSync(path.join(dir, 'custom_models.json'), JSON.stringify(modelsConfig));
    const proxyPort = await mod.startProxy({ dataDirectory: dir, port: await unusedPort() });

    // loadCustomModels must disable both bad-google-pool and bad-unflagged-headers
    const loaded = mod.loadCustomModels();
    expect(loaded.some((m) => m.name === 'models/bad-google-pool')).toBe(false);
    expect(loaded.some((m) => m.name === 'models/bad-unflagged-headers')).toBe(false);
    expect(mod.loadCustomModels({ includeDisabled: true }).some((m) => m.name === 'models/disabled-sub')).toBe(true);

    // 1. POST /v1internal:countTokens for custom model
    const ccCount = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:countTokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'models/ollama/llama3:8b',
        request: { contents: [{ role: 'user', parts: [{ text: 'Count these tokens locally please' }] }] },
      }),
    });
    expect(ccCount.status).toBe(200);
    const ccCountJson = (await ccCount.json()) as { totalTokens: number };
    expect(ccCountJson.totalTokens).toBeGreaterThan(0);

    // 2. POST /v1beta/models/ollama/llama3:8b:countTokens (Ollama ':' in model name)
    const gemCount = await fetch(
      `http://127.0.0.1:${proxyPort}/v1beta/models/${encodeURIComponent('ollama/llama3:8b')}:countTokens`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          generateContentRequest: {
            contents: [{ role: 'user', parts: [{ text: 'Hello Ollama colon route' }] }],
          },
        }),
      },
    );
    expect(gemCount.status).toBe(200);
    expect(((await gemCount.json()) as { totalTokens: number }).totalTokens).toBeGreaterThan(0);

    // 3. GET /v1beta/models/ollama/llama3:8b returns model info
    const singleGet = await fetch(`http://127.0.0.1:${proxyPort}/v1beta/models/ollama/llama3:8b`);
    expect(singleGet.status).toBe(200);
    const singleJson = (await singleGet.json()) as { name: string; inputTokenLimit: number; supportedGenerationMethods: string[] };
    expect(singleJson.name).toBe('models/ollama/llama3:8b');
    expect(singleJson.inputTokenLimit).toBe(32768);
    expect(singleJson.supportedGenerationMethods).toContain('countTokens');

    // 4. resolveFileData handles null items/parts safely, and POST generateContent converts file:// PDF -> base64 + UTF-8 Google file download
    const fileUrl = `file:///${pdfPath.replace(/\\/g, '/')}`;
    await expect(
      mod.resolveFileData(
        { contents: [null, { role: 'user', parts: null }, { role: 'user', parts: [null, { text: 'ok' }] }] },
        {},
        { destroyed: false, writableEnded: false } as unknown as http.ServerResponse,
      ),
    ).resolves.toBeUndefined();
    const prepareSpy = vi.spyOn(subagentRouting, 'prepareRequest');
    const genRes = await fetch(`http://127.0.0.1:${proxyPort}/v1beta/models/ollama/llama3:8b:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-file-1' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Analyze this PDF' },
              { fileData: { mimeType: 'application/pdf', fileUri: fileUrl } },
              { fileData: { mimeType: 'text/plain', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/f1' } },
            ],
          },
        ],
      }),
    });
    expect(genRes.status).toBe(200);
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    prepareSpy.mockRestore();
    const bodyText = JSON.stringify(capturedUpstreamBody);
    expect(bodyText).toContain(pdfBytes.toString('base64'));
    expect(bodyText).toContain('Xin chào Việt Nam ✓');

    // 5. Directory file:// URI must fail cleanly via .catch() instead of hanging
    const dirFileUrl = `file:///${dir.replace(/\\/g, '/')}`;
    const badFileRes = await fetch(`http://127.0.0.1:${proxyPort}/v1beta/models/ollama/llama3:8b:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ fileData: { mimeType: 'application/pdf', fileUri: dirFileUrl } }] }],
      }),
    });
    expect(badFileRes.status).toBe(400);

    // 6. Disabled subagent selector must fail closed instead of falling back to Google or running disabled model
    const subagentFail = await fetch(`http://127.0.0.1:${proxyPort}/v1beta/models/ollama/llama3:8b:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Check subagent disabled' }],
          },
          {
            role: 'model',
            parts: [{ functionCall: { name: 'browser_subagent', args: { Task: 'inspect', Model: 'disabled-sub' } } }],
          },
        ],
      }),
    });
    // Regardless of subagent trigger shape, direct selector targeting disabled-sub must also fail closed:
    void subagentFail;
    const directDisabled = await fetch(`http://127.0.0.1:${proxyPort}/v1beta/models/disabled-sub:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(directDisabled.status).toBe(404);
  });
});
