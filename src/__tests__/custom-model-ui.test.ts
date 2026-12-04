import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const preload = ts.transpileModule(readFileSync(resolve('src/customPreload.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const model = {
  name: 'models/primary',
  displayName: 'Primary',
  provider: 'openai',
  apiFormat: 'openai',
  apiUrl: 'https://provider.example/v1',
  apiKey: '********',
  externalModelName: 'model-a',
  customHeaders: { 'X-Workspace': '********' },
  enabled: true,
};
const presets = [
  { id: 'openai', label: 'OpenAI', defaultUrl: 'https://provider.example/v1', apiFormat: 'openai', keyRequired: true },
  { id: 'ollama', label: 'Ollama', defaultUrl: 'http://127.0.0.1:11434/v1', apiFormat: 'openai', keyRequired: false },
  {
    id: 'workers-ai',
    label: 'Cloudflare Workers AI',
    defaultUrl: 'https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/ai/v1/chat/completions',
    apiFormat: 'openai',
    keyRequired: true,
  },
  {
    id: 'google-cloudcode',
    label: 'Google Cloud Code accounts',
    defaultUrl: 'https://daily-cloudcode-pa.googleapis.com',
    apiFormat: 'google',
    keyRequired: false,
  },
];
const openWindows: JSDOM[] = [];
afterEach(() => {
  for (const dom of openWindows.splice(0)) {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    dom.window.close();
  }
});
const settle = () => new Promise<void>((done) => setImmediate(done));

async function fixture(
  html = '<section id="settings"><h2>Models &amp; Usage</h2></section>',
  initialModels: Record<string, unknown>[] = [model],
  url = 'http://127.0.0.1:54321/settings',
) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${html}</body></html>`, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  openWindows.push(dom);
  await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
  let models = structuredClone(initialModels);
  const handlers: Record<string, (...args: any[]) => unknown> = {
    'storage:get-custom-models': () => structuredClone(models),
    'storage:get-provider-presets': () => presets,
    'storage:save-custom-model': (entry) => {
      const index = models.findIndex(
        (value) => value.name === (entry.copyFrom ? entry.name : entry.originalName || entry.name),
      );
      if (index < 0) models.push(structuredClone(entry));
      else models[index] = structuredClone(entry);
      return { success: true };
    },
    'storage:set-model-reasoning-effort': (target, effort) => {
      const entry = models.find((value) => value.name === target?.name);
      if (!entry) return { success: false, error: 'Model not found' };
      if (effort) entry.reasoningEffort = effort;
      else delete entry.reasoningEffort;
      return { success: true };
    },
    'storage:check-upstream-update': () => ({
      success: true,
      repo: 'vahapogut/antigravity-add-model',
      branch: 'main',
      currentVersion: '2.0.1',
      currentCommit: '0c5a962',
      latestCommit: '0c5a962',
      latestCommitFull: '0c5a962000000000000000000000000000000000',
      latestMessage: 'Merge pull request #83',
      latestDate: '2026-11-30T20:56:38Z',
      commitUrl: 'https://github.com/vahapogut/antigravity-add-model/commit/0c5a962000000000000000000000000000000000',
      compareUrl: 'https://github.com/vahapogut/antigravity-add-model/compare/0c5a962...main',
      upToDate: true,
    }),
    'storage:open-upstream-url': () => ({ success: true }),
    'storage:delete-custom-model': (name) => {
      models = models.filter((entry) => entry.name !== name);
      return { success: true };
    },
    'storage:test-model-connection': () => ({
      success: true,
      message: 'Model listing verified. Generation was not tested.',
    }),
    'storage:test-model-generation': () => ({ success: true, message: 'Generation succeeded (HTTP 200, 12 ms).' }),
    'storage:create-effort-variants': () => ({ success: true, count: 3 }),
    'storage:get-diagnostics': () => ({
      success: true,
      active: 0,
      capacity: 200,
      summary: { requests: 1, succeeded: 1, failed: 0, cancelled: 0, measuredRequests: 0 },
      recentModels: ['models/primary'],
      requests: [
        {
          id: 'test',
          timestamp: Date.now(),
          model: '<script>bad()</script>',
          provider: 'openai',
          outcome: 'succeeded',
          status: 200,
          latencyMs: 12,
          stream: false,
          kind: 'request',
        },
      ],
    }),
    'storage:clear-diagnostics': () => ({ success: true }),
    'storage:discover-models': () => ({
      success: true,
      models: [
        { id: 'model-b', displayName: 'Second model' },
        { id: 'model-c', displayName: '<script>bad()</script>' },
      ],
    }),
    'storage:discover-local': () => ({
      success: true,
      servers: [{ provider: 'ollama', apiUrl: 'http://127.0.0.1:11434/v1', models: [{ id: 'local-model' }] }],
    }),
    'storage:export-custom-models': () => ({
      version: 1,
      models: [{ name: 'models/primary', provider: 'openai', apiUrl: model.apiUrl, externalModelName: 'model-a' }],
    }),
    'storage:import-custom-models': () => ({ success: true, count: 2 }),
    'storage:get-gateway': () => ({
      url: 'https://gateway.example',
      token: '********',
      dashboardUrl: 'https://dashboard.example',
    }),
    'storage:save-gateway': () => ({ success: true }),
    'storage:test-gateway': () => ({ success: true, message: 'Gateway authenticated; 2 aliases available' }),
    'storage:import-gateway-models': () => ({ success: true, count: 2 }),
    'storage:open-gateway-dashboard': () => ({ success: true }),
    'storage:google-login': (input) => ({
      success: true,
      account: {
        id: 'pending-account',
        label: 'New account',
        clientId: 'desktop.apps.googleusercontent.com',
        refreshToken: '********',
        accessToken: '********',
        expiresAt: 2000000000000,
        authMode: input.authMode,
        ...(input.authMode === 'antigravity'
          ? { project: 'prepared-project', cloudCodeEndpoint: 'https://cloudcode-pa.googleapis.com' }
          : {}),
      },
    }),
    'storage:google-login-cancel': () => ({ success: true }),
    'storage:google-test-account': () => ({ success: true, message: 'Quota checked', quota: { remaining: 75 } }),
    'storage:google-account-prepare': (input) => ({
      success: true,
      account: {
        ...(input.account ||
          (models.find((entry) => entry.name === input.modelName)?.googleAccounts as { id: string }[])?.find(
            (account) => account.id === input.accountId,
          )),
        project: 'prepared-project',
        cloudCodeEndpoint: 'https://cloudcode-pa.googleapis.com',
      },
    }),
    'storage:google-pool-status': () => ({ success: true, accounts: [{ id: 'saved-account', inFlight: 0 }] }),
    'storage:google-link-account': () => ({ success: true }),
    'storage:google-select-account': ({ modelName, accountId }) => {
      const entry = models.find((model) => model.name === modelName)!;
      const pool = { ...(entry.googlePool as Record<string, unknown> || {}) };
      if (accountId) pool.preferredAccountId = accountId;
      else delete pool.preferredAccountId;
      entry.googlePool = pool;
      return { success: true };
    },
    'storage:google-remove-account': ({ modelName, accountId }) => {
      const entry = models.find((model) => model.name === modelName)!;
      const accounts = (entry.googleAccounts as { id: string; enabled?: boolean }[]).filter((account) => account.id !== accountId);
      entry.googleAccounts = accounts;
      if (!accounts.some((account) => account.enabled !== false)) entry.enabled = false;
      const pool = entry.googlePool as { preferredAccountId?: string } | undefined;
      if (pool?.preferredAccountId === accountId) delete pool.preferredAccountId;
      return { success: true };
    },
  };
  const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    if (!handlers[channel]) throw new Error(`Unexpected IPC: ${channel}`);
    return handlers[channel](...args);
  });
  const vendorStorage = Object.freeze({ getItems: vi.fn(), updateItems: vi.fn() });
  const context = dom.getInternalVMContext();
  Object.assign(context, {
    exports: {},
    require: (id: string) => {
      if (id !== 'electron') throw new Error(`Sandbox dependency: ${id}`);
      return { ipcRenderer: { invoke } };
    },
    Response,
    Request,
  });
  const nativeFetch = vi.fn(async () => new Response('{"models":{}}', { headers: { 'content-type': 'application/json' } }));
  Object.assign(dom.window, {
    nativeStorage: vendorStorage,
    fetch: nativeFetch,
    confirm: vi.fn(() => {
      throw new Error('Blocking native confirmation dialogs must not be used.');
    }),
  });
  runInContext(preload, context);
  dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  await settle();
  const document = dom.window.document;
  function input(id: string, value?: string): HTMLInputElement {
    const node = document.getElementById(id) as HTMLInputElement;
    expect(node, `Missing #${id}`).toBeTruthy();
    if (value !== undefined) node.value = value;
    return node;
  }
  async function click(label: string, within: Element | Document = document) {
    const node = Array.from(within.querySelectorAll<HTMLButtonElement>('button')).find(
      (value) => value.textContent === label,
    );
    expect(node, `Missing button ${label}`).toBeTruthy();
    node!.click();
    await settle();
  }
  return { dom, document, invoke, handlers, input, click, vendorStorage, nativeFetch, getModels: () => models };
}

describe('custom model settings in the preserved vendor preload', () => {
  it.each(['Cancel', 'Escape', 'Close'])('cancels model deletion with %s without changing storage', async (action) => {
    const f = await fixture();
    const deleteButton = [...f.document.querySelectorAll<HTMLButtonElement>('button')].find(
      (node) => node.textContent === 'Delete',
    )!;
    deleteButton.focus();
    await f.click('Delete');
    const dialog = f.document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain('Delete “Primary”?');
    expect(f.invoke).not.toHaveBeenCalledWith('storage:delete-custom-model', model.name);
    if (action === 'Escape')
      dialog.dispatchEvent(new f.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    else await f.click(action, dialog);
    expect(f.document.getElementById('agy-modal-overlay')).toBeNull();
    expect(f.document.activeElement).toBe(deleteButton);
    expect(deleteButton.disabled).toBe(false);
    expect(f.invoke).not.toHaveBeenCalledWith('storage:delete-custom-model', model.name);
    expect(f.getModels()).toHaveLength(1);
    expect(f.dom.window.confirm).not.toHaveBeenCalled();
  });

  it('deletes through an in-app dialog and keeps Add model and the native prompt focusable', async () => {
    const f = await fixture(
      '<section id="settings"><h2>Models &amp; Usage</h2><button id="native-refresh">Refresh</button></section><textarea id="native-prompt"></textarea>',
    );
    const refresh = vi.fn(() => expect(f.document.getElementById('agy-modal-overlay')).toBeNull());
    f.document.getElementById('native-refresh')!.addEventListener('click', refresh);
    await f.click('Delete');
    await f.click('Delete model', f.document.querySelector('[role="dialog"]')!);
    expect(f.invoke.mock.calls.filter(([channel]) => channel === 'storage:delete-custom-model')).toEqual([
      ['storage:delete-custom-model', model.name],
    ]);
    expect(f.getModels()).toHaveLength(0);
    expect(f.document.getElementById('agy-modal-overlay')).toBeNull();
    expect(f.document.activeElement).toBe(f.document.getElementById('agy-add-model'));
    expect(refresh).toHaveBeenCalledOnce();
    await f.click('Add model');
    const provider = f.input('agy-provider', 'ollama');
    provider.focus();
    provider.dispatchEvent(new f.dom.window.Event('change'));
    expect(f.document.activeElement).toBe(provider);
    const modelId = f.input('agy-model-id', 'replacement-model');
    modelId.focus();
    expect(f.document.activeElement).toBe(modelId);
    expect(modelId.disabled).toBe(false);
    expect(f.input('agy-api-url').value).toBe('http://127.0.0.1:11434/v1');
    await f.click('Close', f.document.querySelector('[role="dialog"]')!);
    const prompt = f.document.getElementById('native-prompt') as HTMLTextAreaElement;
    prompt.focus();
    prompt.value = 'The prompt is still available';
    expect(f.document.activeElement).toBe(prompt);
    expect(f.document.getElementById('agy-modal-overlay')).toBeNull();
    expect(f.dom.window.confirm).not.toHaveBeenCalled();
  });

  it('keeps a failed deletion visible and allows a retry', async () => {
    const f = await fixture();
    const remove = f.handlers['storage:delete-custom-model'];
    f.handlers['storage:delete-custom-model'] = () => ({ success: false, error: 'Could not write model settings.' });
    await f.click('Delete');
    const dialog = f.document.querySelector('[role="dialog"]')!;
    await f.click('Delete model', dialog);
    expect(dialog.querySelector('[role="status"]')!.textContent).toBe('Could not write model settings.');
    expect(f.getModels()).toHaveLength(1);
    expect([...dialog.querySelectorAll('button')].every((node) => !node.disabled)).toBe(true);
    f.handlers['storage:delete-custom-model'] = remove;
    await f.click('Delete model', dialog);
    expect(f.getModels()).toHaveLength(0);
    expect(f.document.getElementById('agy-modal-overlay')).toBeNull();
  });

  it('preserves document and nested scroll when deleting and focuses the adjacent surviving row without scrolling', async () => {
    const f = await fixture('<div id="nested" style="overflow:auto"><section id="settings"><h2>Models &amp; Usage</h2></section></div>',
      [model, { ...model, name: 'models/next', displayName: 'Next' }]);
    const nested = f.document.getElementById('nested')!;
    const documentScroll = f.document.documentElement;
    nested.scrollTop = 640;
    nested.scrollLeft = 40;
    documentScroll.scrollTop = 120;
    const content = f.document.getElementById('agy-custom-models-content')!;
    const replace = content.replaceChildren.bind(content);
    const replacements: number[] = [];
    vi.spyOn(content, 'replaceChildren').mockImplementation((...nodes) => {
      replace(...nodes);
      replacements.push(content.childElementCount);
      // Simulate a browser clamping the scroll while its content is replaced.
      nested.scrollTop = 0;
      nested.scrollLeft = 0;
      documentScroll.scrollTop = 0;
    });
    const focus = vi.spyOn(f.dom.window.HTMLElement.prototype, 'focus');
    const firstRow = content.querySelector<HTMLElement>('[data-model-name="models/primary"]')!;
    await f.click('Delete', firstRow);
    await f.click('Delete model', f.document.querySelector('[role="dialog"]')!);
    expect(replacements).toEqual([1]);
    expect(nested.scrollTop).toBe(640);
    expect(nested.scrollLeft).toBe(40);
    expect(documentScroll.scrollTop).toBe(120);
    const active = f.document.activeElement as HTMLElement;
    expect(active.closest<HTMLElement>('[data-model-name]')?.dataset.modelName).toBe('models/next');
    expect(active.textContent).toBe('Delete');
    expect(focus.mock.calls.at(-1)).toEqual([{ preventScroll: true }]);
  });

  it('restores cancel and final deletion focus without scrolling the page', async () => {
    const f = await fixture();
    const removeButton = [...f.document.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.textContent === 'Delete')!;
    removeButton.focus();
    const restoreFocus = vi.spyOn(removeButton, 'focus');
    await f.click('Delete');
    await f.click('Cancel', f.document.querySelector('[role="dialog"]')!);
    expect(restoreFocus).toHaveBeenCalledWith({ preventScroll: true });
    const add = f.document.getElementById('agy-add-model')!;
    const addFocus = vi.spyOn(add, 'focus');
    await f.click('Delete');
    await f.click('Delete model', f.document.querySelector('[role="dialog"]')!);
    expect(addFocus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('does not steal focus if the user moves to the native prompt while the model list refreshes', async () => {
    const f = await fixture('<section id="settings"><h2>Models &amp; Usage</h2></section><textarea id="native-prompt"></textarea>');
    const read = f.handlers['storage:get-custom-models'];
    let finish!: () => void;
    f.handlers['storage:get-custom-models'] = () => new Promise((resolve) => { finish = () => resolve(read()); });
    await f.click('Delete');
    await f.click('Delete model', f.document.querySelector('[role="dialog"]')!);
    const prompt = f.document.getElementById('native-prompt')!;
    prompt.focus();
    finish();
    await settle();
    expect(f.getModels()).toHaveLength(0);
    expect(f.document.activeElement).toBe(prompt);
  });

  it('does not close a new dialog when a previously confirmed deletion finishes', async () => {
    const f = await fixture();
    const remove = f.handlers['storage:delete-custom-model'];
    let finish!: () => void;
    f.handlers['storage:delete-custom-model'] = (name) => new Promise((resolve) => {
      finish = () => resolve(remove(name));
    });
    await f.click('Delete');
    await f.click('Delete model', f.document.querySelector('[role="dialog"]')!);
    await f.click('Close', f.document.querySelector('[role="dialog"]')!);
    await f.click('Add model');
    const input = f.input('agy-model-id', 'new-model');
    input.focus();
    finish();
    await settle();
    expect(f.getModels()).toHaveLength(0);
    expect(f.document.getElementById('agy-modal-title')!.textContent).toBe('Add custom model');
    expect(f.document.activeElement).toBe(input);
    expect(input.value).toBe('new-model');
    await f.click('Close', f.document.querySelector('[role="dialog"]')!);
    expect(f.document.getElementById('agy-modal-overlay')).toBeNull();
  });

  it('explains when a model has no available native picker identity', async () => {
    const f = await fixture(undefined, [{ ...model, nativePickerAvailable: false }]);
    expect(f.document.getElementById('agy-custom-models-content')!.textContent).toContain(
      'Not currently available in the native model picker',
    );
    expect(f.document.getElementById('agy-custom-models-content')!.textContent).toContain(
      'Direct API access remains available',
    );
  });

  it('shows diagnostics with unknown usage and escapes model names in filtered history and export', async () => {
    const f = await fixture();
    await f.click('Diagnostics');
    expect(f.document.getElementById('agy-diagnostics-summary')!.textContent).toContain('Token usage: unknown');
    expect(f.document.getElementById('agy-diagnostics-requests')!.textContent).toContain('<script>bad()</script>');
    expect(f.document.querySelector('#agy-modal-overlay script')).toBeNull();
    const search = f.input('agy-diagnostics-search', 'missing');
    search.dispatchEvent(new f.dom.window.Event('input', { bubbles: true }));
    expect(f.document.getElementById('agy-diagnostics-requests')!.textContent).toContain('No matching requests');
    await f.click('Export diagnostics');
    expect((f.document.getElementById('agy-diagnostics-export') as HTMLTextAreaElement).value).toContain(
      '"capacity": 200',
    );
    await f.click('Clear diagnostic history');
    expect(f.invoke).toHaveBeenCalledWith('storage:clear-diagnostics');
  });

  it('runs generation only after the user chooses the charge-labelled test flow', async () => {
    const f = await fixture();
    await f.click('Test generation');
    expect(f.document.getElementById('agy-modal-card')!.textContent).toContain('may charge');
    expect(f.invoke).not.toHaveBeenCalledWith('storage:test-model-generation', expect.anything());
    await f.click('Run generation test');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:test-model-generation',
      expect.objectContaining({ name: model.name, apiKey: '********' }),
    );
    expect(f.document.getElementById('agy-modal-card')!.textContent).toContain('Generation succeeded');
  });

  it('creates reasoning variants only after showing their budgets', async () => {
    const f = await fixture();
    await f.click('Effort variants');
    expect(f.document.getElementById('agy-modal-card')!.textContent).toContain('8,192');
    expect(f.invoke).not.toHaveBeenCalledWith('storage:create-effort-variants', model.name);
    await f.click('Create three variants');
    expect(f.invoke).toHaveBeenCalledWith('storage:create-effort-variants', model.name);
  });

  it('saves and clears compaction effort independently of normal reasoning settings', async () => {
    const f = await fixture(undefined, [{ ...model, reasoningEffort: 'xhigh', thinkingBudget: 8192 }]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-compaction-effort').value).toBe('');
    f.input('agy-compaction-effort', 'low');
    await f.click('Save model');
    expect(f.getModels()[0]).toMatchObject({
      reasoningEffort: 'xhigh',
      thinkingBudget: 8192,
      compactionReasoningEffort: 'low',
    });
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-compaction-effort').value).toBe('low');
    expect(f.input('agy-reasoning-effort').value).toBe('xhigh');
    expect(f.input('agy-thinking-budget').value).toBe('8192');
    f.input('agy-compaction-effort', 'none');
    await f.click('Save model');
    expect(f.getModels()[0]).toMatchObject({
      reasoningEffort: 'xhigh',
      thinkingBudget: 8192,
      compactionReasoningEffort: 'none',
    });
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-compaction-effort').value).toBe('none');
    f.input('agy-compaction-effort', '');
    await f.click('Save model');
    expect(f.getModels()[0]).toMatchObject({ reasoningEffort: 'xhigh', thinkingBudget: 8192 });
    expect(f.getModels()[0].compactionReasoningEffort).toBeUndefined();
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-compaction-effort').value).toBe('');
    expect(f.input('agy-reasoning-effort').value).toBe('xhigh');
    expect(f.input('agy-thinking-budget').value).toBe('8192');
  });

  it('defaults Orchestrator/Executor dropdown opt-in to off and round-trips nativeRoles', async () => {
    const f = await fixture(undefined, [model]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-native-roles').value).toBe('');

    f.input('agy-native-roles', 'orchestrator');
    await f.click('Save model');
    expect(f.getModels()[0].nativeRoles).toEqual(['orchestrator']);

    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-native-roles').value).toBe('orchestrator');
    f.input('agy-native-roles', 'orchestrator,executor');
    await f.click('Save model');
    expect(f.getModels()[0].nativeRoles).toEqual(['orchestrator', 'executor']);

    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-native-roles').value).toBe('orchestrator,executor');
    f.input('agy-native-roles', '');
    await f.click('Save model');
    expect(f.getModels()[0].nativeRoles).toBeUndefined();
  });

  it('round-trips the optional native compaction threshold without changing model limits or effort', async () => {
    const f = await fixture(undefined, [{
      ...model, contextWindow: 85000, maxOutputTokens: 8192,
      reasoningEffort: 'xhigh', compactionReasoningEffort: 'low',
    }]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-compaction-threshold').value).toBe('');
    expect(f.input('agy-compaction-threshold').min).toBe('10');
    expect(f.input('agy-compaction-threshold').max).toBe('90');
    f.input('agy-compaction-threshold', '80');
    await f.click('Save model');
    expect(f.getModels()[0]).toMatchObject({
      compactionThresholdPercent: 80, contextWindow: 85000, maxOutputTokens: 8192,
      reasoningEffort: 'xhigh', compactionReasoningEffort: 'low',
    });
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-compaction-threshold').value).toBe('80');
    f.input('agy-compaction-threshold', '');
    await f.click('Save model');
    expect(f.getModels()[0].compactionThresholdPercent).toBeUndefined();
    expect(f.getModels()[0]).toMatchObject({ contextWindow: 85000, maxOutputTokens: 8192, compactionReasoningEffort: 'low' });
  });

  it.each(['9', '91', '50.5'])('rejects out-of-range or fractional native compaction thresholds: %s', async (value) => {
    const f = await fixture(undefined, [{ ...model, contextWindow: 85000, maxOutputTokens: 8192 }]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    f.input('agy-compaction-threshold', value);
    await f.click('Save model');
    expect(f.invoke.mock.calls.filter(([channel]) => channel === 'storage:save-custom-model')).toHaveLength(0);
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toMatch(/IDE compaction threshold (?:must|cannot)/);
  });

  it('requires the real context window before saving a native threshold', async () => {
    const f = await fixture();
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    f.input('agy-compaction-threshold', '80');
    await f.click('Save model');
    expect(f.invoke.mock.calls.filter(([channel]) => channel === 'storage:save-custom-model')).toHaveLength(0);
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain('Set the actual context window');
  });

  it('offers adaptive account selection without changing an existing strategy', async () => {
    const f = await fixture(undefined, [
      { ...model, provider: 'google-cloudcode', googlePool: { strategy: 'quota' }, googleAccounts: [] },
    ]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    const strategy = f.document.getElementById('agy-google-pool-strategy') as HTMLSelectElement;
    expect(strategy.value).toBe('quota');
    expect(Array.from(strategy.options).map((option) => option.value)).toContain('adaptive');
  });

  it('mounts under a div-based Models & Usage heading without a text Refresh button', async () => {
    const f = await fixture(
      '<nav><button><span>Models &amp; Usage</span></button></nav><main class="overflow-y-auto"><div id="settings"><div><span>Models &amp; Usage</span><button aria-label="Refresh quota"></button></div></div></main>',
    );
    expect(f.document.querySelector('#settings > #agy-custom-models-section')).toBeTruthy();
    expect(f.document.querySelector('nav #agy-custom-models-section')).toBeNull();
    expect((f.dom.window as unknown as { nativeStorage: unknown }).nativeStorage).toBe(f.vendorStorage);
    expect(f.document.querySelectorAll('#agy-custom-models-section')).toHaveLength(1);
  });

  it('reinjects after the settings pane is replaced at the same URL and ignores unrelated panes', async () => {
    const f = await fixture(
      '<section id="settings"><h2>MCP Servers</h2><div><div><button>Refresh</button></div></div></section>',
    );
    f.document.getElementById('settings')!.remove();
    f.document.body.innerHTML = '<nav><button>Models &amp; Usage</button></nav><section><h2>Appearance</h2></section>';
    await new Promise((done) => setTimeout(done, 200));
    expect(f.document.querySelector('#agy-custom-models-section')).toBeNull();
    f.document.body.innerHTML = '<section id="new-settings"><h2>Models &amp; Usage</h2></section>';
    await vi.waitFor(() => expect(f.document.querySelector('#new-settings #agy-custom-models-section')).toBeTruthy());
    expect(f.document.querySelectorAll('#agy-custom-models-section')).toHaveLength(1);
    expect(f.document.querySelectorAll('#agy-manager-style')).toHaveLength(1);
  });

  it('guides Cloudflare account setup and blocks test, discovery, and save until the URL is complete', async () => {
    const f = await fixture();
    await f.click('Add model');
    f.input('agy-provider', 'workers-ai').dispatchEvent(new f.dom.window.Event('change'));
    expect(f.input('agy-api-url').value).toContain('/accounts/ACCOUNT_ID/');
    const hint = [...f.document.querySelectorAll('p')].find((node) => node.textContent?.startsWith('Cloudflare:'))!;
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toContain('Workers AI API token template');
    f.input('agy-api-key', 'private-token');
    f.input('agy-model-id', '@cf/text-model');
    await f.click('Test connection');
    await f.click('Fetch provider models');
    await f.click('Save model');
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain('32-character Account ID');
    expect(
      f.invoke.mock.calls.some(([channel]) =>
        ['storage:test-model-connection', 'storage:discover-models', 'storage:save-custom-model'].includes(channel),
      ),
    ).toBe(false);
    f.input(
      'agy-api-url',
      'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/v1/chat/completions',
    );
    await f.click('Test connection');
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain('Generation was not tested');
    await f.click('Save model');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:save-custom-model',
      expect.objectContaining({
        provider: 'workers-ai',
        apiFormat: 'openai',
        externalModelName: '@cf/text-model',
        apiKey: 'private-token',
      }),
    );
  });

  it.each([
    ['custom', { aUtHoRiZaTiOn: '********' }],
    ['custom', { 'X-Auth-Key': '********', 'X-Auth-Email': '********' }],
    ['workers-ai', { Authorization: '********' }],
    ['workers-ai', { 'X-Auth-Key': '********', 'X-Auth-Email': '********' }],
  ])('preserves existing Cloudflare header authentication for %s profiles', async (provider, customHeaders) => {
    const existing = {
      ...model,
      provider,
      apiKey: 'none',
      apiUrl: 'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/v1/chat/completions',
      customHeaders,
      externalModelName: '@cf/text-model',
    };
    const f = await fixture(undefined, [existing]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-api-key').value).toBe('');
    await f.click('Test connection');
    await f.click('Fetch provider models');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:test-model-connection',
      expect.objectContaining({ provider, apiKey: 'none', customHeaders }),
    );
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:discover-models',
      expect.objectContaining({ provider, apiKey: 'none', customHeaders }),
    );
    await f.click('Save model');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:save-custom-model',
      expect.objectContaining({ provider, apiKey: 'none', customHeaders }),
    );
    expect(f.document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('edits and renames while roundtripping masked credentials and advanced options', async () => {
    const f = await fixture();
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-api-key').type).toBe('password');
    expect(f.input('agy-api-key').value).toBe('********');
    f.input('agy-model-name', 'models/renamed');
    f.input('agy-model-id', 'model-a-v2');
    f.input('agy-display-name', 'Updated model');
    f.input('agy-reasoning-effort', 'high');
    f.input('agy-thinking-budget', '2048');
    f.input('agy-max-output', '8192');
    f.input('agy-context-window', '128000');
    f.input('agy-timeout', '45000');
    f.input('agy-max-retries', '2');
    f.input('agy-vision', 'false');
    f.input('agy-raw-url', 'true');
    f.input('agy-fallback-models', 'models/backup, models/local');
    f.input('agy-extra-body', '{"temperature":0.2}');
    f.input('agy-system-prompt', '  Always answer in Turkish.  ');
    await f.click('Save model');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:save-custom-model',
      expect.objectContaining({
        systemPrompt: 'Always answer in Turkish.',
        name: 'models/renamed',
        originalName: 'models/primary',
        externalModelName: 'model-a-v2',
        apiKey: '********',
        customHeaders: { 'X-Workspace': '********' },
        reasoningEffort: 'high',
        thinkingBudget: 2048,
        maxOutputTokens: 8192,
        contextWindow: 128000,
        timeout: 45000,
        maxRetries: 2,
        supportsVision: false,
        rawUrl: true,
        extraBody: { temperature: 0.2 },
        fallbackModels: ['models/backup', 'models/local'],
      }),
    );
    expect(f.document.querySelector('[role="dialog"]')).toBeNull();
    expect(f.document.querySelector('#agy-custom-models-content')!.textContent).toContain('Updated model');
  });

  it('duplicates with copyFrom and never renames the source record', async () => {
    const f = await fixture();
    await f.click('Duplicate');
    await f.click('Save model');
    const call = f.invoke.mock.calls.find(([channel]) => channel === 'storage:save-custom-model');
    expect(call?.[1]).toMatchObject({
      name: 'models/primary-copy',
      copyFrom: 'models/primary',
      apiKey: '********',
      customHeaders: { 'X-Workspace': '********' },
    });
    expect(call?.[1]).not.toHaveProperty('originalName');
    expect(f.getModels().map((value) => value.name)).toEqual(['models/primary', 'models/primary-copy']);
  });

  it('enables and disables a provider group while preserving each saved key', async () => {
    const f = await fixture(undefined, [
      model,
      { ...model, name: 'models/second', externalModelName: 'model-b', enabled: false },
    ]);
    await f.click('Enable group');
    expect(f.getModels().every((value) => value.enabled === true)).toBe(true);
    await f.click('Disable group');
    expect(f.getModels().every((value) => value.enabled === false && value.apiKey === '********')).toBe(true);
    expect(f.document.querySelectorAll('.agy-row[data-enabled="false"]')).toHaveLength(2);
  });

  it('discovers models with the saved identity and adds only selected IDs', async () => {
    const f = await fixture();
    await f.click('Discover models');
    await f.click('Fetch provider models');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:discover-models',
      expect.objectContaining({ name: model.name, apiKey: '********', apiUrl: model.apiUrl }),
    );
    expect(f.document.querySelector('#agy-modal-card script')).toBeNull();
    expect(f.document.querySelector('.agy-discovery')!.textContent).toContain('<script>bad()</script>');
    await f.click('Select all');
    await f.click('Add selected');
    const saves = f.invoke.mock.calls
      .filter(([channel]) => channel === 'storage:save-custom-model')
      .map((call) => call[1] as Record<string, unknown>);
    expect(saves).toHaveLength(2);
    expect(saves.map((value) => value.externalModelName)).toEqual(['model-b', 'model-c']);
    expect(saves.every((value) => value.copyFrom === model.name && !value.originalName)).toBe(true);
  });

  it('configures discovered local servers without requiring a key or nonexistent copy source', async () => {
    const f = await fixture();
    await f.click('Discover local');
    await f.click('Configure');
    f.input('agy-model-id', 'local-model');
    await f.click('Save model');
    const call = f.invoke.mock.calls.find(([channel]) => channel === 'storage:save-custom-model');
    expect(call?.[1]).toMatchObject({ provider: 'ollama', apiKey: 'none', externalModelName: 'local-model' });
    expect(call?.[1]).not.toHaveProperty('copyFrom');
  });

  it('filters hundreds of provider models, retains selection across searches, and imports catalog metadata', async () => {
    const f = await fixture();
    f.handlers['storage:discover-models'] = () => ({
      success: true,
      models: Array.from({ length: 450 }, (_, i) => ({
        id: `vendor/model-${i}`,
        displayName: `Catalog model ${i}`,
        contextWindow: 65536,
        maxOutputTokens: 4096,
        supportsVision: true,
        supportsThinking: false,
      })),
    });
    await f.click('Discover models');
    await f.click('Fetch provider models');
    const search = f.input('agy-discovery-search', 'model-449');
    search.dispatchEvent(new f.dom.window.Event('input', { bubbles: true }));
    expect(f.document.querySelectorAll('.agy-choice')).toHaveLength(1);
    await f.click('Select filtered');
    search.value = 'model-448';
    search.dispatchEvent(new f.dom.window.Event('input', { bubbles: true }));
    expect(f.document.querySelector('.agy-discovery')!.textContent).toContain('1 selected');
    await f.click('Select filtered');
    search.value = 'missing';
    search.dispatchEvent(new f.dom.window.Event('input', { bubbles: true }));
    expect(f.document.querySelector('.agy-discovery')!.textContent).toContain('No provider models match');
    await f.click('Add selected');
    const saved = f.getModels().filter((value) => value.name !== model.name);
    expect(saved.map((value) => value.externalModelName)).toEqual(['vendor/model-448', 'vendor/model-449']);
    expect(saved[0]).toMatchObject({
      contextWindow: 65536,
      maxOutputTokens: 4096,
      supportsVision: true,
      supportsThinking: false,
    });
  });

  it('keeps explicit limit overrides when importing catalog choices', async () => {
    const f = await fixture();
    f.handlers['storage:discover-models'] = () => ({
      success: true,
      models: [{ id: 'new-model', contextWindow: 32000, maxOutputTokens: 8000, supportsVision: true }],
    });
    await f.click('Discover models');
    f.input('agy-context-window', '16000');
    f.input('agy-max-output', '2048');
    f.input('agy-vision', 'false');
    await f.click('Fetch provider models');
    await f.click('Select all');
    await f.click('Add selected');
    expect(f.getModels().find((value) => value.externalModelName === 'new-model')).toMatchObject({
      contextWindow: 16000,
      maxOutputTokens: 2048,
      supportsVision: false,
    });
  });

  it('uses the redacted export endpoint and imports base64 without parsing it as JSON in the renderer', async () => {
    const f = await fixture();
    await f.click('Export');
    const exported = f.input('agy-config-json');
    expect(exported.value).not.toMatch(/apiKey|customHeaders|\*{8}/);
    expect(exported.readOnly).toBe(true);
    await f.click('Close');
    await f.click('Import');
    const encoded = Buffer.from('{"models":[]}').toString('base64');
    f.input('agy-config-json', encoded);
    await f.click('Import configuration');
    expect(f.invoke).toHaveBeenCalledWith('storage:import-custom-models', encoded);
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain('Imported 2 models');
  });

  it('shows validation and backend errors, retaining the form so the user can correct it', async () => {
    const f = await fixture();
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    f.input('agy-custom-headers', '{"Authorization":42}');
    await f.click('Save model');
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain('Custom header values must be strings');
    expect(f.invoke.mock.calls.some(([channel]) => channel === 'storage:save-custom-model')).toBe(false);
    f.input('agy-custom-headers', '{}');
    f.handlers['storage:save-custom-model'] = () => ({ success: false, error: 'Configuration is read-only' });
    await f.click('Save model');
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain('Configuration is read-only');
    expect(
      Array.from(f.document.querySelectorAll<HTMLButtonElement>('button')).find(
        (node) => node.textContent === 'Save model',
      )!.disabled,
    ).toBe(false);
  });

  it('keeps remote token masked while saving, testing, importing, and opening a dashboard', async () => {
    const f = await fixture();
    await f.click('Remote gateway');
    expect(f.input('agy-gateway-token').type).toBe('password');
    expect(f.input('agy-gateway-token').value).toBe('********');
    await f.click('Test gateway');
    expect(f.invoke).toHaveBeenCalledWith('storage:test-gateway', {
      url: 'https://gateway.example',
      token: '********',
      dashboardUrl: 'https://dashboard.example',
    });
    await f.click('Import model aliases');
    expect(f.invoke).toHaveBeenCalledWith('storage:save-gateway', expect.objectContaining({ token: '********' }));
    expect(f.invoke).toHaveBeenCalledWith('storage:import-gateway-models');
    await f.click('Open dashboard');
    expect(f.invoke).toHaveBeenCalledWith('storage:open-gateway-dashboard');
    f.handlers['storage:test-gateway'] = () => ({ success: false, error: 'Authentication rejected (HTTP 401)' });
    await f.click('Test gateway');
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain('HTTP 401');
  });

  it('filters disabled models from response injection and honors model limits', async () => {
    const f = await fixture(undefined, [
      { ...model, contextWindow: 32000, maxOutputTokens: 2048 },
      { ...model, name: 'models/disabled', externalModelName: 'disabled', enabled: false },
    ]);
    const response = await f.dom.window.fetch('http://127.0.0.1:50999/fetchAvailableModels');
    const result = await response.json();
    expect(result.models['custom-model-a']).toMatchObject({ maxTokens: 32000, maxOutputTokens: 2048 });
    expect(result.models['custom-disabled']).toBeUndefined();
  });

  it('edits a Google account pool without revealing persisted secrets', async () => {
    const savedAccount = {
      id: 'saved-account',
      label: 'Personal',
      refreshToken: '********',
      accessToken: '********',
      clientId: 'desktop.apps.googleusercontent.com',
      clientSecret: '********',
      authMode: 'antigravity',
      cloudCodeEndpoint: 'https://cloudcode-pa.googleapis.com',
      project: 'existing-project',
      enabled: true,
    };
    const f = await fixture(undefined, [
      {
        ...model,
        provider: 'google-cloudcode',
        apiFormat: 'google',
        apiKey: '',
        googleAccounts: [savedAccount],
        googlePool: { strategy: 'quota', maxConcurrency: 3, cooldownMs: 90000 },
      },
    ]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.document.getElementById('agy-google-account-config')!.hidden).toBe(false);
    expect(f.input('agy-api-key').closest('label')!.hidden).toBe(true);
    await f.click('Test account');
    expect(f.invoke).toHaveBeenCalledWith('storage:google-test-account', {
      modelName: model.name,
      accountId: 'saved-account',
    });
    await f.click('Edit account');
    expect(f.input('agy-account-refresh-token').type).toBe('password');
    expect(f.input('agy-account-client-secret').value).toBe('********');
    f.input('agy-account-label', 'Renamed account');
    await f.click('Apply account');
    f.input('agy-google-pool-strategy', 'round-robin');
    f.input('agy-google-project', 'my-project');
    await f.click('Test account');
    expect(f.invoke).toHaveBeenLastCalledWith('storage:google-test-account', {
      modelName: model.name,
      account: expect.objectContaining({ id: 'saved-account', label: 'Renamed account', refreshToken: '********' }),
    });
    await f.click('Test connection');
    expect(f.invoke).toHaveBeenLastCalledWith(
      'storage:test-model-connection',
      expect.objectContaining({
        name: model.name,
        googleAccounts: [expect.objectContaining({ id: 'saved-account', refreshToken: '********' })],
        googleProject: 'my-project',
        googlePool: { strategy: 'round-robin', maxConcurrency: 3, cooldownMs: 90000, nativeFailoverEnabled: false },
      }),
    );
    await f.click('Fetch provider models');
    expect(f.invoke).toHaveBeenLastCalledWith(
      'storage:discover-models',
      expect.objectContaining({
        name: model.name,
        googleAccounts: [expect.objectContaining({ id: 'saved-account', refreshToken: '********' })],
        googleProject: 'my-project',
      }),
    );
    await f.click('Save model');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:save-custom-model',
      expect.objectContaining({
        googleAccounts: [
          expect.objectContaining({
            id: 'saved-account',
            label: 'Renamed account',
            refreshToken: '********',
            clientSecret: '********',
            authMode: 'antigravity',
            cloudCodeEndpoint: 'https://cloudcode-pa.googleapis.com',
            project: 'existing-project',
          }),
        ],
        googleProject: 'my-project',
        googlePool: { strategy: 'round-robin', maxConcurrency: 3, cooldownMs: 90000, nativeFailoverEnabled: false },
      }),
    );
  });

  it('keeps custom OAuth login available and saves the pending masked account', async () => {
    const f = await fixture(undefined, []);
    await f.click('Add model');
    const provider = f.input('agy-provider', 'google-cloudcode');
    provider.dispatchEvent(new f.dom.window.Event('change'));
    expect(f.invoke.mock.calls.some(([channel]) => channel === 'storage:google-login')).toBe(false);
    f.input('agy-google-login-auth-mode', 'custom').dispatchEvent(new f.dom.window.Event('change'));
    expect(f.input('agy-google-login-client-id').closest('label')!.hidden).toBe(false);
    expect(f.input('agy-google-login-client-secret').closest('label')!.hidden).toBe(false);
    f.input('agy-google-login-client-id', 'desktop.apps.googleusercontent.com');
    f.input('agy-google-login-client-secret', 'user-entered-client-secret');
    f.input('agy-google-login-label', 'New account');
    await f.click('Sign in with Google');
    expect(f.invoke).toHaveBeenCalledWith('storage:google-login', {
      authMode: 'custom',
      clientId: 'desktop.apps.googleusercontent.com',
      clientSecret: 'user-entered-client-secret',
      label: 'New account',
    });
    expect(f.input('agy-google-login-client-secret').value).toBe('');
    expect(f.document.getElementById('agy-google-accounts-list')!.textContent).toContain('New account');
    expect(f.document.getElementById('agy-google-accounts-list')!.textContent).not.toContain('********');
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain('within 10 minutes');
    f.input('agy-model-id', 'gemini-model');
    await f.click('Save model');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:save-custom-model',
      expect.objectContaining({
        googleAccounts: [
          expect.objectContaining({ id: 'pending-account', refreshToken: '********', accessToken: '********' }),
        ],
      }),
    );
  });

  it('defaults to Antigravity login without client fields and retains the prepared account metadata', async () => {
    const f = await fixture(undefined, []);
    await f.click('Add model');
    f.input('agy-provider', 'google-cloudcode').dispatchEvent(new f.dom.window.Event('change'));
    expect(f.input('agy-google-login-auth-mode').value).toBe('antigravity');
    expect(f.input('agy-google-login-client-id').closest('label')!.hidden).toBe(true);
    expect(f.input('agy-google-login-client-secret').closest('label')!.hidden).toBe(true);
    expect(f.invoke.mock.calls.some(([channel]) => channel === 'storage:google-login')).toBe(false);
    f.input('agy-google-login-label', 'Personal');
    await f.click('Sign in with Google');
    expect(f.invoke).toHaveBeenCalledWith('storage:google-login', { authMode: 'antigravity', label: 'Personal' });
    expect(f.document.getElementById('agy-google-accounts-list')!.textContent).toContain('prepared-project');
    await f.click('Edit account');
    f.input('agy-account-label', 'Prepared account');
    await f.click('Apply account');
    f.input('agy-model-id', 'gemini-model');
    await f.click('Save model');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:save-custom-model',
      expect.objectContaining({
        googleAccounts: [
          expect.objectContaining({
            authMode: 'antigravity',
            project: 'prepared-project',
            cloudCodeEndpoint: 'https://cloudcode-pa.googleapis.com',
            refreshToken: '********',
            accessToken: '********',
          }),
        ],
      }),
    );
  });

  it('prepares a saved account explicitly and retains masked credentials and the returned project', async () => {
    const f = await fixture(undefined, [
      {
        ...model,
        provider: 'google-cloudcode',
        googleAccounts: [
          { id: 'saved-account', clientId: 'desktop.apps.googleusercontent.com', refreshToken: '********' },
        ],
      },
    ]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.invoke.mock.calls.some(([channel]) => channel === 'storage:google-account-prepare')).toBe(false);
    await f.click('Prepare account');
    expect(f.invoke).toHaveBeenCalledWith('storage:google-account-prepare', {
      modelName: model.name,
      accountId: 'saved-account',
      allowOnboard: true,
    });
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain('Generation was not tested.');
    expect(f.document.getElementById('agy-google-accounts-list')!.textContent).not.toContain('********');
    await f.click('Test account');
    expect(f.invoke).toHaveBeenLastCalledWith('storage:google-test-account', {
      modelName: model.name,
      account: expect.objectContaining({ id: 'saved-account', refreshToken: '********', project: 'prepared-project' }),
    });
    await f.click('Save model');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:save-custom-model',
      expect.objectContaining({
        googleAccounts: [
          expect.objectContaining({
            id: 'saved-account',
            refreshToken: '********',
            project: 'prepared-project',
            cloudCodeEndpoint: 'https://cloudcode-pa.googleapis.com',
          }),
        ],
      }),
    );
  });

  it('imports user-owned account JSON without performing login or quota requests', async () => {
    const f = await fixture(undefined, []);
    await f.click('Add model');
    f.input('agy-provider', 'google-cloudcode').dispatchEvent(new f.dom.window.Event('change'));
    f.input(
      'agy-google-account-json',
      JSON.stringify({
        type: 'authorized_user',
        client_id: 'desktop.apps.googleusercontent.com',
        client_secret: 'entered-secret',
        refresh_token: 'entered-refresh',
        quota_project_id: 'owned-project',
        authMode: 'antigravity',
        cloudCodeEndpoint: 'https://cloudcode-pa.googleapis.com',
      }),
    );
    await f.click('Import accounts');
    expect(f.input('agy-google-account-json').value).toBe('');
    expect(
      f.invoke.mock.calls.some(([channel]) =>
        ['storage:google-login', 'storage:google-test-account', 'storage:google-account-prepare'].includes(channel),
      ),
    ).toBe(false);
    f.input('agy-model-id', 'gemini-model');
    await f.click('Save model');
    expect(f.invoke).toHaveBeenCalledWith(
      'storage:save-custom-model',
      expect.objectContaining({
        googleAccounts: [
          expect.objectContaining({
            clientId: 'desktop.apps.googleusercontent.com',
            refreshToken: 'entered-refresh',
            project: 'owned-project',
            authMode: 'antigravity',
            cloudCodeEndpoint: 'https://cloudcode-pa.googleapis.com',
          }),
        ],
      }),
    );
  });

  it('cancels an unfinished browser login when the model dialog closes', async () => {
    const f = await fixture(undefined, []);
    await f.click('Add model');
    f.input('agy-provider', 'google-cloudcode').dispatchEvent(new f.dom.window.Event('change'));
    let finishLogin!: (value: unknown) => void;
    f.handlers['storage:google-login'] = () => new Promise((resolve) => (finishLogin = resolve));
    f.handlers['storage:google-login-cancel'] = () => {
      finishLogin({ success: false, error: 'Google login cancelled' });
      return { success: true };
    };
    f.input('agy-google-login-client-id', 'desktop.apps.googleusercontent.com');
    await f.click('Sign in with Google');
    await f.click('Close');
    expect(f.invoke).toHaveBeenCalledWith('storage:google-login-cancel');
    expect(f.document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('cancels account preparation when the model dialog closes', async () => {
    const f = await fixture(undefined, [
      {
        ...model,
        provider: 'google-cloudcode',
        googleAccounts: [
          { id: 'saved-account', clientId: 'desktop.apps.googleusercontent.com', refreshToken: '********' },
        ],
      },
    ]);
    let finishPrepare!: (value: unknown) => void;
    f.handlers['storage:google-account-prepare'] = () => new Promise((resolve) => (finishPrepare = resolve));
    f.handlers['storage:google-login-cancel'] = () => {
      finishPrepare({ success: false, error: 'Account preparation cancelled' });
      return { success: true };
    };
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    await f.click('Prepare account');
    await f.click('Close');
    expect(f.invoke).toHaveBeenCalledWith('storage:google-login-cancel');
    expect(f.document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('ignores a late successful login response after cancellation', async () => {
    const f = await fixture(undefined, []);
    await f.click('Add model');
    f.input('agy-provider', 'google-cloudcode').dispatchEvent(new f.dom.window.Event('change'));
    let finishLogin!: (value: unknown) => void;
    f.handlers['storage:google-login'] = () => new Promise((resolve) => (finishLogin = resolve));
    await f.click('Sign in with Google');
    expect(f.input('agy-google-login-auth-mode').disabled).toBe(true);
    await f.click('Cancel Google login');
    finishLogin({ success: true, account: { id: 'late-account', accessToken: '********' } });
    await settle();
    expect(f.document.getElementById('agy-google-accounts-list')!.textContent).toContain(
      'No Google accounts configured.',
    );
    expect(f.input('agy-google-login-auth-mode').disabled).toBe(false);
  });

  it('surfaces an unavailable Antigravity installation without falling back to custom OAuth', async () => {
    const f = await fixture(undefined, []);
    await f.click('Add model');
    f.input('agy-provider', 'google-cloudcode').dispatchEvent(new f.dom.window.Event('change'));
    f.handlers['storage:google-login'] = () => ({
      success: false,
      error: 'No recognized Antigravity installation found.',
    });
    await f.click('Sign in with Google');
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain(
      'No recognized Antigravity installation found.',
    );
    expect(f.invoke.mock.calls.filter(([channel]) => channel === 'storage:google-login')).toHaveLength(1);
    expect(f.input('agy-google-login-auth-mode').value).toBe('antigravity');
    expect(f.document.getElementById('agy-google-accounts-list')!.textContent).toContain(
      'No Google accounts configured.',
    );
  });

  it.each(['MCP', 'MCP Servers', 'Models & Usage'])(
    'does not interpret chat text %s as a settings heading',
    async (text) => {
      const f = await fixture(
        `<main data-testid="conversation-view"><div data-testid="autoscroll-viewport"><div><div role="article"><p><span>${text}</span></p><h2>${text}</h2></div><div><div><button>Refresh</button><span>Model Context Protocol</span></div></div></div></main></main>`,
      );
      expect(f.document.querySelector('#agy-custom-models-section')).toBeNull();
    },
  );

  it('mounts in the Settings dialog even when the conversation contains MCP first', async () => {
    const f = await fixture(
      '<main data-testid="conversation-view"><div role="article"><span>MCP</span></div></main><div role="dialog" aria-label="Settings"><main class="overflow-y-auto"><div id="model-settings"><h2><span>Models &amp; Usage</span></h2></div></main></div>',
      [model],
      'http://127.0.0.1:54321/c/conversation?settingsOpen=true',
    );
    expect(f.document.querySelector('#model-settings > #agy-custom-models-section')).toBeTruthy();
    expect(f.document.querySelector('[data-testid="conversation-view"] #agy-custom-models-section')).toBeNull();
  });

  it('removes an existing panel moved into the conversation and remounts it in Settings', async () => {
    const f = await fixture(
      '<section id="settings"><h2>Models &amp; Usage</h2></section><main data-testid="conversation-view"></main>',
    );
    f.document
      .querySelector('[data-testid="conversation-view"]')!
      .append(f.document.getElementById('agy-custom-models-section')!);
    await vi.waitFor(() => expect(f.document.querySelector('#settings > #agy-custom-models-section')).toBeTruthy());
    expect(f.document.querySelector('[data-testid="conversation-view"] #agy-custom-models-section')).toBeNull();
    expect(f.document.querySelectorAll('#agy-custom-models-section')).toHaveLength(1);
  });

  it('removes the panel when its settings heading disappears without replacing the parent', async () => {
    const f = await fixture();
    f.document.querySelector('#settings h2')!.textContent = 'Appearance';
    await vi.waitFor(() => expect(f.document.querySelector('#agy-custom-models-section')).toBeNull());
  });

  it('requires a settings surface before accepting a generic Models & Usage heading', async () => {
    const f = await fixture(
      '<main><h2>Models &amp; Usage</h2></main>',
      [model],
      'http://127.0.0.1:54321/c/conversation',
    );
    expect(f.document.querySelector('#agy-custom-models-section')).toBeNull();
  });

  it('removes and restores the panel when the Settings dialog is hidden and shown', async () => {
    const f = await fixture(
      '<div role="dialog" aria-label="Settings"><section><h2>Models &amp; Usage</h2></section></div>',
      [model],
      'http://127.0.0.1:54321/c/conversation',
    );
    const dialog = f.document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.querySelector('#agy-custom-models-section')).toBeTruthy();
    dialog.style.display = 'none';
    await vi.waitFor(() => expect(f.document.querySelector('#agy-custom-models-section')).toBeNull());
    dialog.style.display = '';
    await vi.waitFor(() => expect(dialog.querySelector('#agy-custom-models-section')).toBeTruthy());
    expect(f.document.querySelectorAll('#agy-custom-models-section')).toHaveLength(1);
  });
});

describe('Google fleet and native picker search', () => {
  const pool = (name: string, id: string) => ({ ...model, name, provider:'google-cloudcode', googleAccounts:[{id,email:`${id}@example.com`,authMode:'antigravity'}] });
  const member = (document: Document, modelName: string, id?: string) =>
    [...document.querySelectorAll<HTMLElement>('.agy-fleet-pool')].find((node) =>
      node.dataset.modelName === modelName && (!id || node.dataset.accountId === id))!;
  const card = (document: Document, email: string) =>
    [...document.querySelectorAll<HTMLElement>('.agy-fleet-table tbody > tr')].find((node) =>
      node.dataset.accountIdentity === email)!;

  it('keeps quota requests and visible measurements scoped to each project even for matching IDs', async () => {
    const entries = ['one', 'two'].map((name) => ({ ...pool(`models/${name}`, 'shared'), googleAccounts: [{
      id: 'shared', email: 'shared@example.com', project: `project-${name}`, authMode: 'antigravity',
    }] }));
    const f = await fixture(undefined, entries);
    f.invoke.mockClear();
    f.handlers['storage:google-test-account'] = ({ modelName }) => ({ success: true, quota: {
      email: 'shared@example.com', planTier: modelName === entries[0].name ? 'Pro' : undefined,
      buckets: [{ id: 'weekly', groupName: 'Gemini Models', remainingFraction: modelName === entries[0].name ? 0.8 : 0,
        resetTime: new Date(Date.now() + 7_200_000).toISOString() }],
    } });
    await f.click('Refresh quotas');
    expect(f.invoke.mock.calls.filter(([channel]) => channel === 'storage:google-test-account')).toHaveLength(2);
    for (const [index, entry] of entries.entries()) {
      const scope = member(f.document, entry.name);
      const progress = scope.querySelector('progress')!;
      expect(progress.value).toBe(index === 0 ? 0.8 : 0);
      expect(progress.hidden).toBe(false);
      expect(progress.style.display).not.toBe('none');
      expect(scope.textContent).toContain(index === 0 ? '80% remaining' : '0% remaining');
      expect(scope.textContent).toContain(`project-${index === 0 ? 'one' : 'two'}`);
      expect(scope.textContent).toContain('Resets in');
    }
    expect(member(f.document, entries[1].name).textContent).not.toContain('Free');
  });

  it('never changes a known account identity using another pool quota response', async () => {
    const entries = ['one', 'two'].map((name) => ({ ...pool(`models/${name}`, 'shared'), googleAccounts: [{
      id: 'shared', email: `${name}@example.com`, authMode: 'antigravity',
    }] }));
    const f = await fixture(undefined, entries);
    f.handlers['storage:google-test-account'] = ({ modelName }) => ({ success: true, quota: {
      email: `${modelName.split('/')[1]}@example.com`, buckets: [],
    } });
    await f.click('Refresh quotas');
    expect(f.document.querySelectorAll('.agy-fleet-card')).toHaveLength(2);
    expect(card(f.document, 'one@example.com')).toBeTruthy();
    expect(card(f.document, 'two@example.com')).toBeTruthy();
    expect(f.invoke).toHaveBeenCalledWith('storage:google-test-account', { modelName: 'models/two', accountId: 'shared' });
  });

  it('keeps a model enabled through its other account and re-enables an empty disabled pool', async () => {
    const entry = { ...pool('models/multi', 'first'), googleAccounts: [
      { id: 'first', email: 'first@example.com', enabled: true, project: 'one' },
      { id: 'second', email: 'second@example.com', enabled: true, project: 'two' },
    ] };
    const f = await fixture(undefined, [entry]);
    await f.click('Disable account', card(f.document, 'first@example.com'));
    expect(f.getModels()[0]).toMatchObject({ enabled: true, googleAccounts: [
      { id: 'first', enabled: false, project: 'one' }, { id: 'second', enabled: true, project: 'two' },
    ] });
    await f.click('Disable account', card(f.document, 'second@example.com'));
    expect(f.getModels()[0].enabled).toBe(false);
    await f.click('Enable account', card(f.document, 'first@example.com'));
    expect(f.getModels()[0].enabled).toBe(true);
    expect((f.getModels()[0].googleAccounts as { enabled: boolean }[])[1].enabled).toBe(false);
  });

  it('edits all verified account labels without copying credentials, projects, IDs or endpoints', async () => {
    const entries = ['one', 'two', 'three'].map((name, index) => ({
      ...pool(`models/${name}`, index === 2 ? 'different-id' : 'shared-id'), googleAccounts: [{
        id: index === 2 ? 'different-id' : 'shared-id', email: 'shared@example.com', label: name,
        project: `project-${name}`, cloudCodeEndpoint: `https://${name}.example`, clientId: `client-${name}`,
        refreshToken: `refresh-${name}`, accessToken: `access-${name}`, enabled: index !== 1,
      }],
    }));
    const f = await fixture(undefined, entries);
    await f.click('Edit label', card(f.document, 'shared@example.com'));
    f.input('agy-fleet-account-label', 'New label');
    await f.click('Save account label', f.document.querySelector('[role="dialog"]')!);
    expect(f.getModels()).toEqual(entries.map((entry) => ({
      ...entry, googleAccounts: entry.googleAccounts.map((account) => ({ ...account, label: 'New label' })),
    })));
    expect(card(f.document, 'shared@example.com').textContent).toContain('New label');
  });

  it('detaches the selected account memberships without deleting model definitions or other accounts', async () => {
    const entries = [
      { ...pool('models/one', 'first'), googleAccounts: [
        { id: 'first', email: 'shared@example.com' }, { id: 'same-email-second', email: 'shared@example.com' },
        { id: 'standby', email: 'standby@example.com' },
      ] },
      { ...pool('models/two', 'last'), googleAccounts: [{ id: 'last', email: 'shared@example.com' }] },
    ];
    const f = await fixture(undefined, entries);
    await f.click('Remove from fleet', card(f.document, 'shared@example.com'));
    expect(f.invoke.mock.calls.filter(([channel]) => channel === 'storage:google-remove-account')).toHaveLength(0);
    await f.click('Remove from all pools', f.document.querySelector('[role="dialog"]')!);
    expect(f.getModels()).toHaveLength(2);
    expect(f.getModels()[0]).toMatchObject({ enabled: true, googleAccounts: [{ id: 'standby', email: 'standby@example.com' }] });
    expect(f.getModels()[1]).toMatchObject({ enabled: false, googleAccounts: [] });
    expect(f.invoke.mock.calls.some(([channel]) => channel === 'storage:delete-custom-model')).toBe(false);
  });

  it('reflects stored preference after A to B to A and clears it explicitly', async () => {
    const entry = { ...pool('models/preferred "quoted"', 'first'), googlePool: { preferredAccountId: 'first' }, googleAccounts: [
      { id: 'first', email: 'first@example.com' }, { id: 'second', email: 'second@example.com' },
    ] };
    const f = await fixture(undefined, [entry]);
    await f.click('Use preferred', member(f.document, entry.name, 'second'));
    await f.click('Use preferred', member(f.document, entry.name, 'first'));
    expect(member(f.document, entry.name, 'first').querySelector('.agy-pool-badge')!.textContent).toBe('Preferred');
    expect(member(f.document, entry.name, 'second').querySelector('.agy-pool-badge')!.textContent).toBe('Automatic');
    expect(f.getModels()[0].googlePool).toMatchObject({ preferredAccountId: 'first' });
    await f.click('Automatic', member(f.document, entry.name, 'first'));
    expect(f.invoke).toHaveBeenCalledWith('storage:google-select-account', { modelName: entry.name });
    expect((f.getModels()[0].googlePool as { preferredAccountId?: string }).preferredAccountId).toBeUndefined();
    expect(member(f.document, entry.name, 'first').querySelector('.agy-pool-badge')!.textContent).toBe('Automatic');
  });

  it('restores persisted state after a failed account mutation and keeps the error visible', async () => {
    const f = await fixture(undefined, [pool('models/failure', 'first')]);
    f.handlers['storage:save-custom-model'] = () => ({ success: false, error: 'Storage unavailable' });
    await f.click('Disable account');
    expect(f.getModels()[0].enabled).toBe(true);
    expect(card(f.document, 'first@example.com').textContent).toContain('Disable account');
    expect(f.document.getElementById('agy-google-account-pool-section')!.textContent).toContain('Storage unavailable');
  });

  it('blocks stale model, group and editor actions until a fleet save and reload finish', async () => {
    const entry = { ...pool('models/race', 'first'), googleAccounts: [
      { id: 'first', email: 'first@example.com', enabled: true },
      { id: 'standby', email: 'standby@example.com', enabled: true },
    ] };
    const f = await fixture(undefined, [entry]);
    const content = f.document.getElementById('agy-custom-models-content')!;
    const controls = [...content.querySelectorAll<HTMLButtonElement>('button')];
    const modelDisable = controls.find((button) => button.textContent === 'Disable')!;
    const groupDisable = controls.find((button) => button.textContent === 'Disable group')!;
    const edit = controls.find((button) => button.textContent === 'Edit')!;
    const save = f.handlers['storage:save-custom-model'];
    let finishSave!: () => void;
    f.handlers['storage:save-custom-model'] = (record) => {
      const result = save(record); // The main process has saved, but its reply is still pending.
      return new Promise((resolve) => { finishSave = () => resolve(result); });
    };
    await f.click('Disable account', card(f.document, 'first@example.com'));
    for (const control of [modelDisable, groupDisable, edit]) {
      expect(control.disabled).toBe(true);
      control.click();
    }
    expect(f.document.querySelector('[role="dialog"]')).toBeNull();
    expect(f.invoke.mock.calls.filter(([channel]) => channel === 'storage:save-custom-model')).toHaveLength(1);
    expect(f.getModels()[0]).toMatchObject({ enabled: true, googleAccounts: [
      { id: 'first', enabled: false }, { id: 'standby', enabled: true },
    ] });

    const read = f.handlers['storage:get-custom-models'];
    let finishReload!: () => void;
    f.handlers['storage:get-custom-models'] = () => new Promise((resolve) => {
      finishReload = () => resolve(read());
    });
    finishSave();
    await settle();
    expect(modelDisable.disabled).toBe(true);
    modelDisable.click();
    expect(f.invoke.mock.calls.filter(([channel]) => channel === 'storage:save-custom-model')).toHaveLength(1);
    f.handlers['storage:save-custom-model'] = save;
    f.handlers['storage:get-custom-models'] = read;
    finishReload();
    await settle();

    // After reload, the model action uses its new record and retains A's disabled state.
    await f.click('Disable', f.document.getElementById('agy-custom-models-content')!);
    expect(f.getModels()[0]).toMatchObject({ enabled: false, googleAccounts: [
      { id: 'first', enabled: false }, { id: 'standby', enabled: true },
    ] });
    expect(f.invoke.mock.calls.filter(([channel]) => channel === 'storage:save-custom-model')).toHaveLength(2);
  });

  it('preserves nested and document scroll throughout a persisted account change', async () => {
    const f = await fixture('<div id="nested" style="overflow:auto"><section id="settings"><h2>Models &amp; Usage</h2></section></div>',
      [pool('models/scroll', 'first')]);
    const nested = f.document.getElementById('nested')!;
    nested.scrollTop = 520;
    nested.scrollLeft = 18;
    f.document.documentElement.scrollTop = 120;
    for (const id of ['agy-custom-models-content', 'agy-google-account-pool-section']) {
      const target = f.document.getElementById(id)!;
      const original = target.replaceChildren.bind(target);
      vi.spyOn(target, 'replaceChildren').mockImplementation((...nodes) => {
        original(...nodes);
        nested.scrollTop = 0;
        nested.scrollLeft = 0;
        f.document.documentElement.scrollTop = 0;
      });
    }
    await f.click('Disable account');
    expect(f.getModels()[0].enabled).toBe(false);
    expect(nested.scrollTop).toBe(520);
    expect(nested.scrollLeft).toBe(18);
    expect(f.document.documentElement.scrollTop).toBe(120);
  });

  it('persists collapse, preserves target selection and reports an in-flight refresh', async () => {
    const f = await fixture(undefined, [pool('models/one', 'first'), pool('models/two', 'second')]);
    const select = f.document.getElementById('agy-fleet-target-pool') as HTMLSelectElement;
    select.value = 'models/two';
    select.dispatchEvent(new f.dom.window.Event('change'));
    f.document.getElementById('agy-fleet-collapse')!.click();
    expect(f.dom.window.localStorage.getItem('agy_google_fleet_collapsed')).toBe('true');
    expect(f.document.getElementById('agy-fleet-details')!.hidden).toBe(true);
    let finish!: (value: unknown) => void;
    f.handlers['storage:google-test-account'] = () => new Promise((resolve) => { finish = resolve; });
    await f.click('Refresh quotas');
    expect((f.document.getElementById('agy-fleet-refresh') as HTMLButtonElement).disabled).toBe(true);
    expect(f.document.getElementById('agy-google-account-pool-section')!.textContent).toContain('Checking each model pool');
    f.handlers['storage:google-test-account'] = () => ({ success: true, quota: { buckets: [] } });
    finish({ success: true, quota: { buckets: [] } });
    await settle();
    expect((f.document.getElementById('agy-fleet-target-pool') as HTMLSelectElement).value).toBe('models/two');
    expect(f.document.getElementById('agy-fleet-details')!.hidden).toBe(true);
    expect((f.document.getElementById('agy-fleet-refresh') as HTMLButtonElement).disabled).toBe(false);
  });

  it('toggles native fallback without replacing individual pool strategy or project settings', async () => {
    const entries = [
      { ...pool('models/one', 'first'), googlePool: { strategy: 'quota', preferredAccountId: 'first', nativeFailoverEnabled: true } },
      { ...pool('models/two', 'second'), googlePool: { strategy: 'round-robin', nativeFailoverEnabled: false } },
    ];
    const f = await fixture(undefined, entries);
    const toggle = f.document.getElementById('agy-fleet-native-failover') as HTMLInputElement;
    expect(toggle.indeterminate).toBe(true);
    toggle.checked = false;
    toggle.dispatchEvent(new f.dom.window.Event('change'));
    await settle();
    expect(f.getModels()).toEqual(entries.map((entry) => ({ ...entry, googlePool: { ...entry.googlePool, nativeFailoverEnabled: false } })));
  });
  it('groups a shared email once while preserving every model account, quota and action scope', async () => {
    const first = { ...pool('models/one', 'first-id'), displayName: 'First pool', googleAccounts: [
      { id: 'first-id', email: ' Shared@Example.com ', authMode: 'antigravity', project: 'project-one', cloudCodeEndpoint: 'https://one.example' },
    ] };
    const second = { ...pool('models/two', 'second-id'), displayName: 'Second pool', googlePool: { preferredAccountId: 'second-id' }, googleAccounts: [
      { id: 'second-id', email: 'shared@example.com', authMode: 'antigravity', project: 'project-two', cloudCodeEndpoint: 'https://two.example' },
    ] };
    const f = await fixture(undefined, [first, second]);
    f.handlers['storage:google-test-account'] = ({ modelName }) => ({ success: true, quota: {
      buckets: [{ id: modelName === first.name ? 'gemini' : 'claude', remainingFraction: modelName === first.name ? 0.2 : 0.8 }],
    } });
    await f.click('Refresh quotas');
    const fleet = f.document.getElementById('agy-google-account-pool-section')!;
    expect(fleet.querySelectorAll('tbody > tr')).toHaveLength(1);
    expect(fleet.textContent).toContain('Google account fleet · 1 account');
    expect(fleet.textContent).toContain('2 model pools');
    const member = (name: string) => [...fleet.querySelectorAll<HTMLElement>('.agy-fleet-pool')].find((node) => node.dataset.modelName === name)!;
    expect(member(first.name).textContent).toContain('project-one');
    expect(member(second.name).textContent).toContain('project-two');
    expect(member(first.name).querySelector('progress')?.value).toBe(0.2);
    expect(member(second.name).querySelector('progress')?.value).toBe(0.8);
    expect(member(first.name).querySelector('.agy-pool-badge')?.textContent).toBe('Automatic');
    expect(member(second.name).querySelector('.agy-pool-badge')?.textContent).toBe('Preferred');
    expect(f.invoke).toHaveBeenCalledWith('storage:google-test-account', { modelName: first.name, accountId: 'first-id' });
    expect(f.invoke).toHaveBeenCalledWith('storage:google-test-account', { modelName: second.name, accountId: 'second-id' });
    await f.click('Automatic', member(second.name));
    expect(f.invoke).toHaveBeenCalledWith('storage:google-select-account', { modelName: second.name });
    await f.click('Reconnect', member(second.name));
    await vi.waitFor(() => expect(f.invoke).toHaveBeenCalledWith('storage:google-link-account', {
      modelName: second.name, accountId: 'pending-account', replaceAccountId: 'second-id',
    }));
    await f.click('Remove', member(first.name));
    expect(f.document.querySelector('[role="dialog"]')?.textContent).toContain('from models/one');
    await f.click('Remove account', f.document.querySelector('[role="dialog"]')!);
    expect(f.invoke).toHaveBeenCalledWith('storage:google-remove-account', { modelName: first.name, accountId: 'first-id' });
    expect(f.invoke).not.toHaveBeenCalledWith('storage:google-remove-account', { modelName: second.name, accountId: 'first-id' });
  });

  it('keeps distinct known emails separate even when their account IDs match', async () => {
    const f = await fixture(undefined, ['one', 'two'].map((name) => ({ ...pool(`models/${name}`, 'same-id'),
      googleAccounts: [{ id: 'same-id', email: `${name}@example.com`, authMode: 'antigravity' }],
    })));
    expect(f.document.querySelectorAll('.agy-fleet-table tbody > tr')).toHaveLength(2);
  });

  it('keeps unknown identities separate until quota verifies a shared email', async () => {
    const f = await fixture(undefined, ['one', 'two', 'three'].map((name) => ({ ...pool(`models/${name}`, 'unused'),
      googleAccounts: [{ id: name === 'three' ? 'third-id' : 'shared-id', label: 'Account', authMode: 'antigravity' }],
    })));
    expect(f.document.querySelectorAll('.agy-fleet-table tbody > tr')).toHaveLength(3);
    f.handlers['storage:google-test-account'] = () => ({ success: true, quota: { email: 'verified@example.com', buckets: [] } });
    await f.click('Refresh quotas');
    expect(f.document.querySelectorAll('.agy-fleet-table tbody > tr')).toHaveLength(1);
    expect(f.document.querySelectorAll('.agy-fleet-pool')).toHaveLength(3);
    expect(f.document.querySelector('.agy-fleet-label')?.textContent).toBe('verified@example.com');
    expect(f.document.querySelectorAll('.agy-fleet-pool progress')).toHaveLength(0);
  });

  it('clears a deleted preference when editing an account pool', async () => {
    const configured = { ...pool('models/edit-pool', 'primary'), googlePool: { preferredAccountId: 'primary' }, googleAccounts: [
      { id: 'primary', accessToken: '********', authMode: 'antigravity' },
      { id: 'standby', accessToken: '********', authMode: 'antigravity' },
    ] };
    const f = await fixture(undefined, [configured]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    await f.click('Remove account');
    await f.click('Save model');
    const saved = f.getModels()[0];
    expect((saved.googlePool as { preferredAccountId?: string }).preferredAccountId).toBeUndefined();
    expect((saved.googleAccounts as { id: string }[]).map(value => value.id)).toEqual(['standby']);
  });
  it('queries each account through its owner model and displays missing/error quota honestly', async () => {
    const f = await fixture(undefined, [pool('models/one','account-one'), pool('models/two','account-two')]);
    await vi.waitFor(() => expect(f.invoke).toHaveBeenCalledWith('storage:google-test-account', {modelName:'models/two',accountId:'account-two'}));
    const fleet = f.document.getElementById('agy-google-account-pool-section')!;
    expect(fleet.textContent).toContain('Quota unavailable');
    expect(fleet.textContent).not.toContain('100%');
    f.handlers['storage:google-test-account'] = () => ({success:false,error:'Quota request denied'});
    await f.click('Refresh quotas');
    expect(fleet.textContent).toContain('Quota request denied');
    expect(fleet.textContent).not.toContain('100%');
  });
  it('uses backend preference, reconnect and confirmed deletion actions without masked save loops', async () => {
    const f = await fixture(undefined, [pool('models/one','saved-account')]);
    await f.click('Use preferred');
    expect(f.invoke).toHaveBeenCalledWith('storage:google-select-account',{modelName:'models/one',accountId:'saved-account'});
    await f.click('Reconnect');
    await vi.waitFor(() => expect(f.invoke).toHaveBeenCalledWith('storage:google-link-account',{modelName:'models/one',accountId:'pending-account',replaceAccountId:'saved-account'}));
    expect(f.invoke.mock.calls.some(([channel]) => channel === 'storage:save-custom-model')).toBe(false);
    await f.click('Remove');
    expect(f.invoke.mock.calls.some(([channel]) => channel === 'storage:google-remove-account')).toBe(false);
    await f.click('Remove account');
    expect(f.invoke).toHaveBeenCalledWith('storage:google-remove-account',{modelName:'models/one',accountId:'saved-account'});
  });
  it('filters picker rows, preserves vendor-hidden items, restores on close and reopens cleanly', async () => {
    const f = await fixture();
    const menu = f.document.createElement('div');
    menu.setAttribute('role','menu');
    menu.setAttribute('data-state','open');
    menu.innerHTML='<div>Model</div><button role="menuitem" data-model="gemini">Gemini</button><button role="menuitem" data-model="claude">Claude</button><button role="menuitem" style="display:none">Retired model</button><button role="menuitem">View Usage</button>';
    f.document.body.append(menu);
    await vi.waitFor(() => expect(menu.querySelector('.agy-model-search-input')).toBeTruthy());
    const input = menu.querySelector<HTMLInputElement>('.agy-model-search-input')!;
    input.value='claude'; input.dispatchEvent(new f.dom.window.Event('input'));
    expect(menu.querySelector<HTMLElement>('[data-model="gemini"]')?.style.display).toBe('none');
    let clicked=false; menu.querySelector('[data-model="claude"]')!.addEventListener('click',()=>{clicked=true});
    input.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    expect(clicked).toBe(true);
    menu.setAttribute('data-state','closed');
    await vi.waitFor(() => expect(menu.querySelector('.agy-model-search-input')).toBeNull());
    expect(menu.querySelector<HTMLElement>('[data-model="gemini"]')?.style.display).toBe('');
    expect([...menu.querySelectorAll('button')].find(node=>node.textContent==='Retired model')?.style.display).toBe('none');
    menu.setAttribute('data-state','open');
    await vi.waitFor(() => expect(menu.querySelector<HTMLInputElement>('.agy-model-search-input')?.value).toBe(''));
  });
  it('does not inject search into a usage submenu', async () => {
    const f=await fixture();
    const submenu=f.document.createElement('div'); submenu.setAttribute('role','menu'); submenu.setAttribute('data-radix-menu-sub-content','');
    submenu.innerHTML='<span>Model</span><button>Gemini</button><button>View Usage</button>';
    f.document.body.append(submenu); await new Promise(done=>setTimeout(done,250));
    expect(submenu.querySelector('.agy-model-search-input')).toBeNull();
  });

  it('matches native model picker row icons, hides duplicate chevron on selected row, and renders native Thinking effort submenu', async () => {
    const codexModel = {
      ...model,
      name: 'models/codex-astra',
      displayName: 'Codex 6.2 Astra',
      externalModelName: 'codex-6.2-astra',
      reasoningEffort: 'low',
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    };
    const deepseekModel = {
      ...model,
      name: 'models/deepseek-flash',
      displayName: 'DeepSeek V4.1 Flash',
      externalModelName: 'deepseek-v4.1-flash',
      reasoningEffort: 'low',
    };
    const f = await fixture('<section id="settings"><h2>Models &amp; Usage</h2></section>', [codexModel, deepseekModel]);
    await settle();

    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.style.borderRadius = '12px';
    menu.style.backgroundColor = 'rgb(20, 20, 22)';
    menu.style.fontSize = '16px';
    menu.innerHTML = `
      <div style="font-size:12px;color:rgb(138, 138, 144);font-weight:400">Model</div>
      <div role="menuitem" aria-haspopup="menu" class="flex items-center" style="font-size:13px;line-height:18px;padding:5px 10px;border-radius:6px;color:rgb(212, 212, 216);font-weight:400">
        <span style="font-size:13px;font-weight:400;color:rgb(212, 212, 216)">Gemini 4 Carbon</span>
        <span class="text-muted-foreground" style="font-size:13px;font-weight:400;color:rgb(212, 212, 216);opacity:0.5">Medium</span>
        <span class="badge-new">New <svg class="native-info" width="13" height="13" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle><path d="M12 16v-4"></path></svg></span>
        <svg class="native-chevron" width="14" height="14" viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"></path></svg>
      </div>
      <div role="menuitem" class="flex items-center" style="font-size:13px;font-weight:600;color:rgb(255, 255, 255)">
        <span style="font-size:13px;font-weight:600;color:rgb(255, 255, 255)">Orchestrator</span>
        <span class="ml-auto shrink-0"><svg class="native-orchestrator-check" width="14" height="14" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"></path></svg></span>
      </div>
      <div role="menuitem" class="flex items-center" data-model="models/codex-astra" style="font-size:13px;padding:5px 10px">
        <span>Codex 6.2 Astra</span>
        <span class="ml-auto shrink-0"><svg class="native-check" width="14" height="14" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"></path></svg></span>
      </div>
      <div role="menuitem" class="flex items-center" data-model="models/deepseek-flash" style="font-size:13px;padding:5px 10px">
        <span>DeepSeek V4.1 Flash</span>
      </div>
      <div role="menuitem" aria-haspopup="menu">View Usage</div>
    `;
    f.document.body.append(menu);

    // Must mount reasoning controls immediately from warm cache without waiting for 150ms debounce
    await vi.waitFor(() => {
      expect(menu.querySelector('[data-model="models/codex-astra"] .agy-reasoning-value')?.textContent).toBe('Low');
      expect(menu.querySelector('[data-model="models/deepseek-flash"] .agy-reasoning-value')?.textContent).toBe('Low');
    }, { timeout: 100 });

    const selectedRow = menu.querySelector<HTMLElement>('[data-model="models/codex-astra"]')!;
    const unselectedRow = menu.querySelector<HTMLElement>('[data-model="models/deepseek-flash"]')!;

    // Selected row marks native checkmark accessory and hides duplicate chevron trigger
    expect(selectedRow.querySelector('[data-agy-effort-accessory]')).toBeTruthy();
    expect(selectedRow.dataset.agyEffortSelected).toBe('true');

    // Unselected row clones native sibling chevron SVG geometry (24x24 viewBox) and exact muted effort opacity
    const clonedChevron = unselectedRow.querySelector('.agy-reasoning-trigger svg');
    expect(clonedChevron?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(clonedChevron?.classList.contains('native-chevron')).toBe(true);
    const effortValueEl = unselectedRow.querySelector<HTMLElement>('.agy-reasoning-value')!;
    expect(effortValueEl.style.opacity).toBe('0.5');
    expect(effortValueEl.style.fontSize).toBe('13px');

    // Clicking native checkmark accessory on selected row toggles the Thinking effort submenu
    const accessory = selectedRow.querySelector<HTMLElement>('[data-agy-effort-accessory]')!;
    accessory.click();
    expect(f.document.querySelector('.agy-reasoning-panel')).toBeTruthy();
    accessory.click();
    expect(f.document.querySelector('.agy-reasoning-panel')).toBeNull();

    // Hovering selected row still opens the native-styled Thinking effort submenu
    selectedRow.dispatchEvent(new f.dom.window.MouseEvent('mouseenter', { bubbles: true }));
    const panel = f.document.querySelector<HTMLElement>('.agy-reasoning-panel')!;
    expect(panel).toBeTruthy();
    expect(panel.querySelector('.agy-reasoning-header')?.textContent).toContain('Thinking effort');
    expect(panel.querySelector('.agy-reasoning-info svg')?.classList.contains('native-info')).toBe(true);
    expect(panel.style.borderRadius).toBe('12px');
    // Submenu must sample 13px from native menuitem row rather than 16px from menu container
    expect(panel.style.fontSize).toBe('13px');
    const panelHeader = panel.querySelector<HTMLElement>('.agy-reasoning-header')!;
    expect(panelHeader.style.fontSize).toBe('12px');
    const unselectedOpt = [...panel.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.getAttribute('aria-checked') === 'false',
    )!;
    expect(unselectedOpt.style.paddingTop).toBe('5px');
    expect(unselectedOpt.style.color).toBe('rgb(212, 212, 216)');
    const selectedOpt = [...panel.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.getAttribute('aria-checked') === 'true',
    )!;
    expect(selectedOpt.style.color).toBe('rgb(255, 255, 255)');

    // When no custom row is selected (only native Orchestrator has the checkmark), opening submenu clones native-orchestrator-check
    const customCheckWrap = selectedRow.querySelector(':scope > .ml-auto.shrink-0')!;
    customCheckWrap.remove();
    menu.setAttribute('data-state', 'closed');
    await vi.waitFor(() => expect(menu.querySelector('.agy-model-search-input')).toBeNull());
    menu.setAttribute('data-state', 'open');
    await vi.waitFor(() => {
      expect(menu.querySelector('[data-model="models/deepseek-flash"] .agy-reasoning-value')?.textContent).toBe('Low');
    }, { timeout: 100 });
    menu.querySelector<HTMLElement>('[data-model="models/deepseek-flash"]')!.dispatchEvent(
      new f.dom.window.MouseEvent('mouseenter', { bubbles: true }),
    );
    const panelWithNativeCheck = f.document.querySelector<HTMLElement>('.agy-reasoning-panel')!;
    expect(panelWithNativeCheck.querySelector('.agy-reasoning-check[data-selected="true"] svg')?.classList.contains('native-orchestrator-check')).toBe(true);
    // Restore custom checkmark wrap for remaining assertions
    menu.setAttribute('data-state', 'closed');
    await vi.waitFor(() => expect(menu.querySelector('.agy-model-search-input')).toBeNull());
    selectedRow.append(customCheckWrap);
    menu.setAttribute('data-state', 'open');
    await vi.waitFor(() => {
      expect(menu.querySelector('[data-model="models/codex-astra"] [data-agy-effort-accessory]')).toBeTruthy();
    }, { timeout: 100 });
    menu.querySelector<HTMLElement>('[data-model="models/codex-astra"]')!.dispatchEvent(
      new f.dom.window.MouseEvent('mouseenter', { bubbles: true }),
    );
    const activePanelAfterRestore = f.document.querySelector<HTMLElement>('.agy-reasoning-panel')!;

    const optionLabels = [...activePanelAfterRestore.querySelectorAll('.agy-reasoning-option-label')].map((el) => el.textContent);
    expect(optionLabels).toContain('Extra High');
    expect(optionLabels).not.toContain('XHigh');

    // Saving a new effort keeps cache warm and avoids extra IPC refetch on immediate reopen
    const getCallsBeforeSave = f.invoke.mock.calls.filter(([ch]) => ch === 'storage:get-custom-models').length;
    const highOption = [...activePanelAfterRestore.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.dataset.effort === 'high',
    )!;
    highOption.click();
    await vi.waitFor(() => {
      expect(f.invoke).toHaveBeenCalledWith(
        'storage:set-model-reasoning-effort',
        expect.objectContaining({ name: 'models/codex-astra' }),
        'high',
      );
      expect(selectedRow.querySelector('.agy-reasoning-value')?.textContent).toBe('High');
    });

    // Close and immediately reopen picker: renders cached 'High' synchronously without calling get-custom-models again
    menu.setAttribute('data-state', 'closed');
    await vi.waitFor(() => expect(menu.querySelector('.agy-model-search-input')).toBeNull());
    menu.setAttribute('data-state', 'open');
    await vi.waitFor(() => {
      expect(menu.querySelector('[data-model="models/codex-astra"] .agy-reasoning-value')?.textContent).toBe('High');
    }, { timeout: 100 });
    const getCallsAfterReopen = f.invoke.mock.calls.filter(([ch]) => ch === 'storage:get-custom-models').length;
    expect(getCallsAfterReopen).toBe(getCallsBeforeSave);

    // Cached sessionStorage payload must never include secrets
    const rawCache = f.dom.window.sessionStorage.getItem('agy_custom_models_picker_cache_v1') || '';
    expect(rawCache).toContain('Codex 6.2 Astra');
    expect(rawCache).not.toContain('apiKey');
    expect(rawCache).not.toContain('customHeaders');
  });

  it('matches reverse-engineered Antigravity CSS tokens, native Settings primitives, and real Material Symbols SVG geometry', async () => {
    const codexModel = {
      ...model,
      name: 'models/codex-native',
      displayName: 'Codex Native',
      externalModelName: 'codex-native',
      reasoningEffort: 'low',
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high'],
    };
    const deepseekModel = {
      ...model,
      name: 'models/deepseek-native',
      displayName: 'DeepSeek Native',
      externalModelName: 'deepseek-native',
      reasoningEffort: 'low',
    };
    const f = await fixture('<section id="settings"><h2>Models &amp; Usage</h2></section>', [codexModel, deepseekModel]);
    await settle();

    // 1. Settings UI & styles must use exact extracted Antigravity tokens & primitive classes
    const styleText = f.document.getElementById('agy-manager-style')?.textContent || '';
    for (const token of [
      'var(--text-base',
      'var(--text-sm',
      'var(--text-compact',
      'var(--font-weight-normal',
      'var(--font-weight-medium',
      'var(--border',
      'var(--secondary',
      'var(--secondary-foreground',
      'var(--muted-foreground',
      'var(--primary',
      'var(--primary-foreground',
    ]) {
      expect(styleText).toContain(token);
    }

    const addBtn = f.document.getElementById('agy-add-model')!;
    expect(addBtn.classList.contains('agy-button')).toBe(true);
    expect(addBtn.classList.contains('agy-button-sm')).toBe(true);
    expect(addBtn.classList.contains('agy-primary')).toBe(true);

    const updateCard = f.document.querySelector('#agy-custom-models-section .agy-update-card')!;
    expect(updateCard).toBeTruthy();
    expect(updateCard.classList.contains('agy-card')).toBe(true);
    expect(updateCard.textContent).toContain('antigravity-add-model');
    expect(updateCard.textContent).toContain('vahapogut/antigravity-add-model');
    expect(updateCard.querySelector('#agy-check-update')).toBeTruthy();

    const updateBanner = f.document.getElementById('agy-update-status')!;
    expect(updateBanner.classList.contains('agy-update-banner')).toBe(true);
    expect(updateCard.contains(updateBanner)).toBe(true);

    const groupCard = f.document.querySelector('#agy-custom-models-content .agy-group-card')!;
    expect(groupCard.classList.contains('agy-card')).toBe(true);

    const rowTitle = f.document.querySelector('#agy-custom-models-content .agy-row-title')!;
    expect(rowTitle.querySelector('.agy-row-dot')).toBeNull();
    expect(rowTitle.querySelector('strong')).toBeNull();
    expect(rowTitle.querySelector('.agy-row-name')?.textContent).toBe('Codex Native');

    const rowButtons = Array.from(f.document.querySelectorAll('#agy-custom-models-content .agy-row button'));
    expect(rowButtons.length).toBeGreaterThan(0);
    for (const btn of rowButtons) {
      expect(btn.classList.contains('agy-button')).toBe(true);
      expect(btn.classList.contains('agy-button-xs')).toBe(true);
    }

    await f.click('Add model');
    expect(f.document.getElementById('agy-modal-card')?.classList.contains('agy-dialog')).toBe(true);
    await f.click('Close');

    // 2. Real Antigravity FQ / xQ / info icon shape (no <circle> in InfoIcon, opacity:0.7 effort inheriting row color)
    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.style.fontSize = '14px';
    menu.innerHTML = `
      <div style="font-size:12px">Model</div>
      <div role="menuitem" aria-haspopup="menu" class="flex items-center text-compact" style="font-size:13px;line-height:18.57px;padding:4px 8px;border-radius:7px;color:rgb(188, 189, 198)">
        <span class="flex items-center min-w-0 flex-1">
          <span data-testid="model-selector-effort-group" style="font-size:12px;color:rgb(188, 189, 198)">Gemini 4 Hydrogen</span>
          <span style="font-size:12px;opacity:0.7;color:rgb(188, 189, 198)">Medium</span>
          <span class="badge-new">New <svg class="real-info-icon" width="12" height="12" viewBox="0 -960 960 960" fill="currentColor"><path d="M450-290h60V-520H450v230Z"></path></svg></span>
        </span>
        <span class="flex shrink-0 pl-1 opacity-50"><svg class="real-chevron" width="14" height="14" viewBox="0 -960 960 960" fill="currentColor"><path d="M517.85-480Z"></path></svg></span>
      </div>
      <div role="menuitem" class="flex items-center" data-model="models/codex-native" style="font-size:13px;padding:4px 8px;color:rgb(255, 255, 255)">
        <span>Codex Native</span>
        <span class="ml-auto shrink-0"><svg data-testid="menu-item-check" width="14" height="14" viewBox="0 -960 960 960" fill="currentColor"><path d="M382-339.38Z"></path></svg></span>
      </div>
      <div role="menuitem" class="flex items-center" data-model="models/deepseek-native" style="font-size:13px;padding:4px 8px;color:rgb(188, 189, 198)">
        <span>DeepSeek Native</span>
      </div>
      <div role="menuitem" aria-haspopup="menu">View Usage</div>
    `;
    f.document.body.append(menu);

    await vi.waitFor(() => {
      expect(menu.querySelector('[data-model="models/deepseek-native"] .agy-reasoning-value')?.textContent).toBe('Low');
    }, { timeout: 100 });

    const deepseekValue = menu.querySelector<HTMLElement>('[data-model="models/deepseek-native"] .agy-reasoning-value')!;
    expect(deepseekValue.style.opacity).toBe('0.7');
    expect(deepseekValue.style.color).toBe('');

    const selectedRow = menu.querySelector<HTMLElement>('[data-model="models/codex-native"]')!;
    selectedRow.dispatchEvent(new f.dom.window.MouseEvent('mouseenter', { bubbles: true }));
    const panel = f.document.querySelector<HTMLElement>('.agy-reasoning-panel')!;
    expect(panel).toBeTruthy();
    expect(panel.classList.contains('agy-overlay')).toBe(true);
    expect(panel.classList.contains('surface-glass')).toBe(true);
    expect(selectedRow.dataset.agyEffortOpen).toBe('true');
    expect(panel.querySelector('.agy-reasoning-info svg')?.classList.contains('real-info-icon')).toBe(true);
    for (const opt of panel.querySelectorAll<HTMLElement>('.agy-reasoning-option')) {
      expect(opt.classList.contains('agy-overlay-item')).toBe(true);
    }

    menu.dispatchEvent(new f.dom.window.MouseEvent('mouseover', { bubbles: true }));
    selectedRow.dispatchEvent(new f.dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    panel.dispatchEvent(new f.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(selectedRow.dataset.agyEffortOpen).toBeUndefined();

    // 3. Minimal menu with no sibling SVGs falls back to Antigravity 960x960 Material Symbols geometry
    menu.remove();
    const minMenu = f.document.createElement('div');
    minMenu.setAttribute('role', 'menu');
    minMenu.setAttribute('data-state', 'open');
    minMenu.innerHTML = `
      <div>Model</div>
      <div role="menuitem" class="flex items-center" data-model="models/deepseek-native"><span>DeepSeek Native</span></div>
      <div role="menuitem">View Usage</div>
    `;
    f.document.body.append(minMenu);
    await vi.waitFor(() => {
      expect(minMenu.querySelector('.agy-reasoning-trigger svg')).toBeTruthy();
    }, { timeout: 100 });
    const fallbackChevron = minMenu.querySelector('.agy-reasoning-trigger svg')!;
    expect(fallbackChevron.getAttribute('viewBox')).toBe('0 -960 960 960');
    expect(fallbackChevron.getAttribute('fill')).toBe('currentColor');

    minMenu.querySelector<HTMLElement>('[data-model="models/deepseek-native"]')!.dispatchEvent(
      new f.dom.window.MouseEvent('mouseenter', { bubbles: true }),
    );
    const fallbackPanel = f.document.querySelector<HTMLElement>('.agy-reasoning-panel')!;
    const fallbackInfo = fallbackPanel.querySelector('.agy-reasoning-info svg')!;
    const fallbackCheck = fallbackPanel.querySelector('.agy-reasoning-check[data-selected="true"] svg')!;
    expect(fallbackInfo.getAttribute('viewBox')).toBe('0 -960 960 960');
    expect(fallbackInfo.getAttribute('fill')).toBe('currentColor');
    expect(fallbackCheck.getAttribute('viewBox')).toBe('0 -960 960 960');
    expect(fallbackCheck.getAttribute('fill')).toBe('currentColor');
  });

  it('checks upstream updates from vahapogut/antigravity-add-model main and opens compare link on update available', async () => {
    const f = await fixture();
    const checkBtn = f.document.getElementById('agy-check-update') as HTMLButtonElement | null;
    expect(checkBtn).toBeTruthy();
    expect(checkBtn?.textContent).toBe('Check update');

    // Up-to-date path
    checkBtn!.click();
    await vi.waitFor(() => {
      expect(f.invoke).toHaveBeenCalledWith('storage:check-upstream-update');
      expect(f.document.getElementById('agy-update-status')?.textContent).toContain('Up to date');
      expect(f.document.getElementById('agy-update-status')?.textContent).toContain('0c5a962');
    });

    // Update-available path
    f.handlers['storage:check-upstream-update'] = () => ({
      success: true,
      repo: 'vahapogut/antigravity-add-model',
      branch: 'main',
      currentVersion: '2.0.1',
      currentCommit: '0c5a962',
      latestCommit: 'abc1234',
      latestCommitFull: 'abc1234567890abcdef1234567890abcdef12345',
      latestMessage: 'feat: polish native model picker',
      latestDate: '2026-12-03T01:00:00Z',
      commitUrl: 'https://github.com/vahapogut/antigravity-add-model/commit/abc1234567890abcdef1234567890abcdef12345',
      compareUrl: 'https://github.com/vahapogut/antigravity-add-model/compare/0c5a962...main',
      upToDate: false,
    });
    checkBtn!.click();
    await vi.waitFor(() => {
      expect(f.document.getElementById('agy-update-status')?.textContent).toContain('Update available');
      expect(f.document.getElementById('agy-update-status')?.textContent).toContain('abc1234');
    });
    const viewBtn = [...f.document.querySelectorAll<HTMLButtonElement>('#agy-update-status button')].find(
      (btn) => btn.textContent === 'View changes',
    );
    expect(viewBtn).toBeTruthy();
    viewBtn!.click();
    await vi.waitFor(() => {
      expect(f.invoke).toHaveBeenCalledWith(
        'storage:open-upstream-url',
        'https://github.com/vahapogut/antigravity-add-model/compare/0c5a962...main',
      );
    });

    // Error state path
    f.handlers['storage:check-upstream-update'] = () => ({
      success: false,
      error: 'GitHub API rate limit reached. Try again later.',
    });
    checkBtn!.click();
    await vi.waitFor(() => {
      const banner = f.document.getElementById('agy-update-status');
      expect(banner?.dataset.state).toBe('error');
      expect(banner?.textContent).toContain('rate limit');
    });
  });

  it('displays saved effort on composer model-selector-trigger, updates on change, and clears on native models', async () => {
    const codexModel = {
      ...model,
      name: 'models/codex-astra',
      displayName: 'Codex 6.2 Astra',
      externalModelName: 'codex-6.2-astra',
      reasoningEffort: 'low',
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high'],
    };
    const deepseekModel = {
      ...model,
      name: 'models/deepseek-flash',
      displayName: 'DeepSeek V4.1 Flash',
      externalModelName: 'deepseek-v4.1-flash',
      reasoningEffort: 'medium',
    };
    const f = await fixture(
      `<button type="button" data-testid="model-selector-trigger" data-model-label="Codex 6.2 Astra">
         <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">Codex 6.2 Astra</span>
       </button>
       <section id="settings"><h2>Models &amp; Usage</h2></section>`,
      [codexModel, deepseekModel],
    );
    await settle();

    const trigger = f.document.querySelector<HTMLElement>('[data-testid="model-selector-trigger"]')!;
    const labelSpan = trigger.querySelector<HTMLElement>('span')!;
    await vi.waitFor(() => {
      const effortEl = labelSpan.querySelector<HTMLElement>('.agy-trigger-effort');
      expect(effortEl).toBeTruthy();
      expect(effortEl?.textContent).toBe(' Low');
      expect(effortEl?.classList.contains('opacity-70')).toBe(true);
    });

    // Open picker menu, change Codex 6.2 Astra effort to High -> trigger updates immediately
    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.innerHTML = `
      <div>Model</div>
      <div role="menuitem" class="flex items-center" data-model="models/codex-astra"><span>Codex 6.2 Astra</span></div>
      <div role="menuitem">View Usage</div>
    `;
    f.document.body.append(menu);
    await vi.waitFor(() => expect(menu.querySelector('.agy-reasoning-value')).toBeTruthy());
    menu.querySelector<HTMLElement>('[data-model="models/codex-astra"]')!.dispatchEvent(
      new f.dom.window.MouseEvent('mouseenter', { bubbles: true }),
    );
    const highBtn = [...f.document.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.dataset.effort === 'high',
    )!;
    highBtn.click();
    await vi.waitFor(() => {
      expect(labelSpan.querySelector('.agy-trigger-effort')?.textContent).toBe(' High');
    });

    // Switch trigger to a native model with its own effort -> removes custom .agy-trigger-effort immediately
    trigger.setAttribute('data-model-label', 'Gemini 4 Neon Extra High');
    labelSpan.innerHTML = 'Gemini 4 Neon<span class="opacity-70"> Extra High</span>';
    await vi.waitFor(() => {
      expect(labelSpan.querySelector('.agy-trigger-effort')).toBeNull();
    });

    // Switch trigger to another custom reasoning model -> renders its saved effort immediately
    trigger.setAttribute('data-model-label', 'DeepSeek V4.1 Flash');
    labelSpan.textContent = 'DeepSeek V4.1 Flash';
    await vi.waitFor(() => {
      expect(labelSpan.querySelector('.agy-trigger-effort')?.textContent).toBe(' Medium');
    });
  });

  it('keeps Thinking effort unselected options muted even when the first native effort row is selected, and avoids inline color overrides under native CSS vars', async () => {
    const codexModel = {
      ...model,
      name: 'models/codex-terra',
      displayName: 'Codex 6.1 Terra',
      externalModelName: 'codex-6.1-terra',
      reasoningEffort: 'low',
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high'],
    };
    const f = await fixture('<section id="settings"><h2>Models &amp; Usage</h2></section>', [codexModel]);
    await settle();

    // Case A (no native CSS vars): FIRST native effort row (Gemini 4 Neon) IS SELECTED (white #fff)
    // and SECOND native effort row (Gemini 4 Carbon) is unselected (muted grey #bcbdc6)
    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.style.fontSize = '14px';
    menu.innerHTML = `
      <div style="font-size:12px">Model</div>
      <div role="menuitem" aria-haspopup="menu" class="flex items-center text-foreground" style="font-size:13px;padding:4px 8px;color:rgb(255, 255, 255)">
        <span class="flex items-center"><span data-testid="model-selector-effort-group" style="font-size:12px">Gemini 4 Neon</span><span style="font-size:12px;opacity:0.7">Extra High</span></span>
        <span class="ml-auto flex shrink-0 pl-1"><svg width="14" height="14" viewBox="0 -960 960 960"><path d="M382-339.38Z"></path></svg></span>
        <span class="flex shrink-0 pl-1 opacity-50"><svg width="14" height="14" viewBox="0 -960 960 960"><path d="M517.85-480Z"></path></svg></span>
      </div>
      <div role="menuitem" aria-haspopup="menu" class="flex items-center text-secondary-foreground" style="font-size:13px;padding:4px 8px;color:rgb(188, 189, 198)">
        <span class="flex items-center"><span data-testid="model-selector-effort-group" style="font-size:12px">Gemini 4 Carbon</span><span style="font-size:12px;opacity:0.7">Medium</span></span>
        <span class="flex shrink-0 pl-1 opacity-50"><svg width="14" height="14" viewBox="0 -960 960 960"><path d="M517.85-480Z"></path></svg></span>
      </div>
      <div role="menuitem" class="flex items-center text-secondary-foreground" data-model="models/codex-terra" style="font-size:13px;padding:4px 8px;color:rgb(188, 189, 198)">
        <span>Codex 6.1 Terra</span>
      </div>
      <div role="menuitem" aria-haspopup="menu">View Usage</div>
    `;
    f.document.body.append(menu);
    await vi.waitFor(() => expect(menu.querySelector('.agy-reasoning-value')).toBeTruthy());

    const terraRow = menu.querySelector<HTMLElement>('[data-model="models/codex-terra"]')!;
    terraRow.dispatchEvent(new f.dom.window.MouseEvent('mouseenter', { bubbles: true }));
    const panel = f.document.querySelector<HTMLElement>('.agy-reasoning-panel')!;
    const unselectedOpt = [...panel.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.getAttribute('aria-checked') === 'false',
    )!;
    const selectedOpt = [...panel.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.getAttribute('aria-checked') === 'true',
    )!;
    // Unselected options MUST NOT inherit rgb(255, 255, 255) from selected Gemini 4 Neon!
    expect(unselectedOpt.style.color).toBe('rgb(188, 189, 198)');
    expect(selectedOpt.style.color).toBe('rgb(255, 255, 255)');

    // Case B: When native Antigravity CSS vars exist on :root, do NOT stamp inline color/fontWeight onto options
    f.document.documentElement.style.setProperty('--secondary-foreground', '#BCBDC6');
    f.document.documentElement.style.setProperty('--foreground', '#FFFFFF');
    menu.setAttribute('data-state', 'closed');
    await vi.waitFor(() => expect(menu.querySelector('.agy-model-search-input')).toBeNull());
    menu.setAttribute('data-state', 'open');
    await vi.waitFor(() => expect(menu.querySelector('.agy-reasoning-value')).toBeTruthy());

    // Also test dynamic selected accessory binding when native check span is added after mount
    const dynamicCheck = f.document.createElement('span');
    dynamicCheck.className = 'ml-auto shrink-0';
    dynamicCheck.innerHTML = '<svg data-testid="menu-item-check" width="14" height="14" viewBox="0 -960 960 960"><path d="M382-339.38Z"></path></svg>';
    terraRow.append(dynamicCheck);
    await vi.waitFor(() => expect(dynamicCheck.hasAttribute('data-agy-effort-accessory')).toBe(true));
    dynamicCheck.click();
    const nativeVarsPanel = f.document.querySelector<HTMLElement>('.agy-reasoning-panel')!;
    expect(nativeVarsPanel).toBeTruthy();
    const nativeUnsel = [...nativeVarsPanel.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.getAttribute('aria-checked') === 'false',
    )!;
    const nativeSel = [...nativeVarsPanel.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.getAttribute('aria-checked') === 'true',
    )!;
    expect(nativeUnsel.style.color).toBe('');
    expect(nativeUnsel.style.fontWeight).toBe('');
    expect(nativeSel.style.color).toBe('');
    expect(nativeSel.style.fontWeight).toBe('');
    // Cloned SVGs must strip native `data-testid`/`id` and never freeze inline color on info icon or effort value under native theme.
    const clonedCheck = nativeSel.querySelector<SVGSVGElement>('.agy-reasoning-check svg')!;
    expect(clonedCheck).toBeTruthy();
    expect(clonedCheck.hasAttribute('data-testid')).toBe(false);
    expect(clonedCheck.hasAttribute('id')).toBe(false);
    const clonedInfo = nativeVarsPanel.querySelector<SVGSVGElement>('.agy-reasoning-info svg')!;
    expect(clonedInfo).toBeTruthy();
    expect(clonedInfo.style.color).toBe('');
    const effortValue = terraRow.querySelector<HTMLElement>('.agy-reasoning-value')!;
    expect(effortValue.style.color).toBe('');
    expect(effortValue.style.fontWeight).toBe('');

    // Overlay inputs/items and Settings inputs must carry native Antigravity `no-focus-ring`
    // so `body[data-agy-theme] :is(...):focus-visible:not(.no-focus-ring)` never stamps an outer blue ring.
    expect(menu.querySelector('.agy-model-search-input')?.classList.contains('no-focus-ring')).toBe(true);
    expect(terraRow.querySelector('.agy-reasoning-trigger')?.classList.contains('no-focus-ring')).toBe(true);
    expect(nativeUnsel.classList.contains('no-focus-ring')).toBe(true);
    expect(f.document.getElementById('agy-model-search')?.classList.contains('no-focus-ring')).toBe(true);
    const styleText = f.document.getElementById('agy-manager-style')?.textContent || '';
    expect(styleText).toContain('.agy-model-search-input:focus-visible');
    expect(styleText).toContain('#agy-custom-models-section :focus-visible:not(.no-focus-ring)');
  });

  it('shows inline error and re-enables options when saving reasoning effort fails, and applies no-focus-ring to diagnostics export textarea', async () => {
    const codexModel = {
      ...model,
      name: 'models/codex-err',
      displayName: 'Codex Err',
      externalModelName: 'codex-err',
      reasoningEffort: 'low',
    };
    const f = await fixture('<section id="settings"><h2>Models &amp; Usage</h2></section>', [codexModel]);
    f.handlers['storage:set-model-reasoning-effort'] = () => ({ success: false, error: 'Disk locked' });
    f.handlers['storage:get-diagnostics'] = () => ({
      success: true,
      active: 0,
      summary: {},
      recentModels: [],
      requests: [],
    });
    await settle();

    // Diagnostics textarea carries `no-focus-ring`
    const diagBtn = [...f.document.querySelectorAll<HTMLButtonElement>('#agy-custom-models-section button')].find(
      (btn) => btn.textContent === 'Diagnostics',
    )!;
    diagBtn.click();
    await vi.waitFor(() => expect(f.document.getElementById('agy-diagnostics-export')).toBeTruthy());
    expect(f.document.getElementById('agy-diagnostics-export')?.classList.contains('no-focus-ring')).toBe(true);
    f.document.getElementById('agy-modal-overlay')?.remove();

    // Failing reasoning effort save displays error text and re-enables controls
    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.innerHTML = `
      <div>Model</div>
      <div role="menuitem" data-model="models/codex-err"><span>Codex Err</span></div>
      <div role="menuitem" aria-haspopup="menu">View Usage</div>
    `;
    f.document.body.append(menu);
    await vi.waitFor(() => expect(menu.querySelector('.agy-reasoning-value')).toBeTruthy());
    const row = menu.querySelector<HTMLElement>('[data-model="models/codex-err"]')!;
    row.dispatchEvent(new f.dom.window.MouseEvent('mouseenter', { bubbles: true }));
    const highBtn = [...f.document.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.dataset.effort === 'high',
    )!;
    highBtn.click();
    await vi.waitFor(() => {
      expect(f.document.querySelector('.agy-reasoning-error')?.textContent).toContain('Disk locked');
    });
    expect(highBtn.disabled).toBe(false);
    expect(f.document.querySelector('.agy-reasoning-panel')?.hasAttribute('aria-busy')).toBe(false);
  });

  it('supports reasoning effort across OpenAI-compatible, Anthropic, and Google providers with valid default effort options', async () => {
    const models = [
      { ...model, name: 'models/claude-sonnet', displayName: 'Claude Sonnet', provider: 'anthropic', apiFormat: 'anthropic', externalModelName: 'claude-sonnet-4-6', reasoningEffort: 'max' },
      { ...model, name: 'models/gemini-pro', displayName: 'Gemini Custom', provider: 'google', apiFormat: 'google', externalModelName: 'gemini-2.5-pro', reasoningEffort: 'high' },
      { ...model, name: 'models/openrouter-r1', displayName: 'OpenRouter R1', provider: 'openrouter', apiFormat: 'openai', apiUrl: 'https://openrouter.ai/api/v1/chat/completions', externalModelName: 'deepseek/deepseek-r1', reasoningEffort: 'high' },
      { ...model, name: 'models/ollama-qwen', displayName: 'Ollama Qwen', provider: 'ollama', apiFormat: 'openai', apiUrl: 'http://127.0.0.1:11434/v1', externalModelName: 'qwen3:8b', reasoningEffort: 'medium' },
      { ...model, name: 'models/openai-gpt', displayName: 'OpenAI GPT', provider: 'openai', apiFormat: 'openai', externalModelName: 'o3', reasoningEffort: 'low' },
      { ...model, name: 'models/no-think', displayName: 'No Think', provider: 'anthropic', apiFormat: 'anthropic', externalModelName: 'claude-haiku', supportsThinking: false },
    ];
    const f = await fixture(
      `<button type="button" data-testid="model-selector-trigger" data-model-label="Claude Sonnet">
         <span>Claude Sonnet</span>
       </button>
       <section id="settings"><h2>Models &amp; Usage</h2></section>`,
      models,
    );
    await settle();

    // Trigger shows effort for Anthropic model
    const trigger = f.document.querySelector<HTMLElement>('[data-testid="model-selector-trigger"]')!;
    expect(trigger.querySelector('.agy-trigger-effort')?.textContent).toBe(' Max');

    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.innerHTML = `
      <div>Model</div>
      <div role="menuitem" data-model="models/claude-sonnet"><span>Claude Sonnet</span></div>
      <div role="menuitem" data-model="models/gemini-pro"><span>Gemini Custom</span></div>
      <div role="menuitem" data-model="models/openrouter-r1"><span>OpenRouter R1</span></div>
      <div role="menuitem" data-model="models/ollama-qwen"><span>Ollama Qwen</span></div>
      <div role="menuitem" data-model="models/openai-gpt"><span>OpenAI GPT</span></div>
      <div role="menuitem" data-model="models/no-think"><span>No Think</span></div>
      <div role="menuitem">View Usage</div>
    `;
    f.document.body.append(menu);

    await vi.waitFor(() => {
      expect(menu.querySelector('[data-model="models/claude-sonnet"] .agy-reasoning-value')?.textContent).toBe('Max');
      expect(menu.querySelector('[data-model="models/gemini-pro"] .agy-reasoning-value')?.textContent).toBe('High');
      expect(menu.querySelector('[data-model="models/openrouter-r1"] .agy-reasoning-value')?.textContent).toBe('High');
      expect(menu.querySelector('[data-model="models/ollama-qwen"] .agy-reasoning-value')?.textContent).toBe('Medium');
    });
    expect(menu.querySelector('[data-model="models/no-think"] .agy-reasoning-control')).toBeNull();

    // OpenAI Chat Completions must NOT show 'max' or 'ultra' by default
    menu.querySelector<HTMLElement>('[data-model="models/openai-gpt"]')!.dispatchEvent(
      new f.dom.window.MouseEvent('mouseenter', { bubbles: true }),
    );
    let panel = f.document.querySelector<HTMLElement>('.agy-reasoning-panel')!;
    let values = [...panel.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].map((b) => b.dataset.effort);
    expect(values).not.toContain('max');
    expect(values).not.toContain('ultra');

    // Anthropic and OpenRouter allow 'max' (but not 'ultra') when unset
    menu.querySelector<HTMLElement>('[data-model="models/claude-sonnet"]')!.dispatchEvent(
      new f.dom.window.MouseEvent('mouseenter', { bubbles: true }),
    );
    panel = f.document.querySelector<HTMLElement>('.agy-reasoning-panel')!;
    values = [...panel.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].map((b) => b.dataset.effort);
    expect(values).toContain('max');
    expect(values).not.toContain('ultra');

    menu.querySelector<HTMLElement>('[data-model="models/openrouter-r1"]')!.dispatchEvent(
      new f.dom.window.MouseEvent('mouseenter', { bubbles: true }),
    );
    panel = f.document.querySelector<HTMLElement>('.agy-reasoning-panel')!;
    values = [...panel.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].map((b) => b.dataset.effort);
    expect(values).toContain('max');
    expect(values).not.toContain('ultra');
  });

  it('edits supportsThinking, supportedReasoningEfforts, and defaultReasoningEffort in the Settings modal', async () => {
    const f = await fixture(undefined, [model]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);

    // Standard OpenAI modal defaults exclude max/ultra
    const effortSelect = f.document.getElementById('agy-reasoning-effort') as HTMLSelectElement;
    const defaultSelect = f.document.getElementById('agy-default-reasoning-effort') as HTMLSelectElement;
    expect(effortSelect).toBeTruthy();
    expect(defaultSelect).toBeTruthy();
    expect([...effortSelect.options].map((o) => o.value)).not.toContain('max');
    expect([...effortSelect.options].map((o) => o.value)).not.toContain('ultra');

    const thinkingSelect = f.input('agy-supports-thinking', 'true') as unknown as HTMLSelectElement;
    expect(thinkingSelect.value).toBe('true');

    for (const val of ['low', 'medium', 'high']) {
      const box = f.document.querySelector<HTMLInputElement>(`#agy-supported-reasoning-efforts input[value="${val}"]`)!;
      expect(box).toBeTruthy();
      box.checked = true;
      box.dispatchEvent(new f.dom.window.Event('change', { bubbles: true }));
    }
    expect([...effortSelect.options].map((o) => o.value)).toEqual(['', 'low', 'medium', 'high']);
    expect([...defaultSelect.options].map((o) => o.value)).toEqual(['', 'low', 'medium', 'high']);

    defaultSelect.value = 'medium';
    defaultSelect.dispatchEvent(new f.dom.window.Event('change', { bubbles: true }));
    effortSelect.value = 'high';
    await f.click('Save model');

    expect(f.getModels()[0]).toMatchObject({
      supportsThinking: true,
      supportedReasoningEfforts: ['low', 'medium', 'high'],
      defaultReasoningEffort: 'medium',
      reasoningEffort: 'high',
    });

    // Re-open Edit and verify persisted controls
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    expect(f.input('agy-supports-thinking').value).toBe('true');
    expect(f.input('agy-default-reasoning-effort').value).toBe('medium');
    expect(
      [...f.document.querySelectorAll<HTMLInputElement>('#agy-supported-reasoning-efforts input:checked')].map((i) => i.value),
    ).toEqual(['low', 'medium', 'high']);
  });

  it('preserves legacy anthropic apiFormat for deepseek/kimi/fireworks/lmstudio/llamacpp when apiFormat is omitted', async () => {
    for (const provider of ['deepseek', 'kimi', 'fireworks', 'lmstudio', 'llamacpp']) {
      const legacyModel = {
        name: `models/legacy-${provider}`,
        displayName: `Legacy ${provider}`,
        provider,
        apiUrl: 'https://legacy.example/v1/messages',
        apiKey: '********',
        externalModelName: `${provider}-chat`,
        enabled: true,
      };
      const f = await fixture(undefined, [legacyModel]);
      await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
      expect(f.input('agy-api-format').value).toBe('anthropic');
      await f.click('Save model');
      expect(f.getModels()[0].apiFormat).toBe('anthropic');
    }
  });

  it('prevents Edit -> Fetch -> Add Selected from leaking model A hidden fields onto model B, and preserves hidden fields on Duplicate', async () => {
    const modelA = {
      ...model,
      name: 'models/model-a',
      displayName: 'Model A',
      externalModelName: 'model-a',
      supportsThinking: false,
      supportsVision: false,
      idleTimeout: 12000,
      retryBudgetMs: 90000,
      gateway: true,
      contextWindow: 32000,
      description: 'Secret Model A description',
      supportedReasoningEfforts: ['low'],
      defaultReasoningEffort: 'low',
    };
    const f = await fixture(undefined, [modelA]);
    f.handlers['storage:discover-models'] = () => ({
      success: true,
      models: [{ id: 'model-b', displayName: 'Model B', contextWindow: 128000, maxOutputTokens: 16384, supportsVision: true, supportsThinking: true }],
    });

    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    await f.click('Fetch provider models');
    await f.click('Select all');
    await f.click('Add selected');

    const modelB = f.getModels().find((entry) => entry.externalModelName === 'model-b')!;
    expect(modelB).toBeTruthy();
    expect(modelB.supportsThinking).toBe(true);
    expect(modelB.supportsVision).toBe(true);
    expect(modelB.contextWindow).toBe(128000);
    expect(modelB.gateway).toBeUndefined();
    expect(modelB.idleTimeout).toBeUndefined();
    expect(modelB.retryBudgetMs).toBeUndefined();
    expect(modelB.supportedReasoningEfforts).toBeUndefined();
    expect(modelB.defaultReasoningEffort).toBeUndefined();
    expect(modelB.description || '').toBe('');
    await f.click('Close');

    // Duplicate MUST preserve supportsThinking, idleTimeout, retryBudgetMs, gateway
    const rowA = f.document.querySelector<HTMLElement>('[data-model-name="models/model-a"]')!;
    await f.click('Duplicate', rowA);
    await f.click('Save model');
    const dupA = f.getModels().find((entry) => entry.name === 'models/model-a-copy')!;
    expect(dupA).toMatchObject({
      copyFrom: 'models/model-a',
      supportsThinking: false,
      idleTimeout: 12000,
      retryBudgetMs: 90000,
      gateway: true,
    });
    expect(dupA).not.toHaveProperty('originalName');
  });

  it('aligns Google account masked secret detection with ModelStore without false positives on tokens containing ***', async () => {
    const f = await fixture(undefined, [
      {
        ...model,
        provider: 'google-cloudcode',
        apiFormat: 'google',
        apiKey: '',
        googleAccounts: [
          {
            id: 'acc-1',
            clientId: 'desktop.apps.googleusercontent.com',
            refreshToken: '********',
            accessToken: '********',
            authMode: 'antigravity',
          },
        ],
      },
    ]);
    await f.click('Edit', f.document.getElementById('agy-custom-models-content')!);
    await f.click('Edit account');
    f.input('agy-account-id', 'acc-renamed');
    await f.click('Apply account');
    expect(f.document.querySelector('[role="dialog"]')!.textContent).toContain('Keep the account ID unchanged');

    // Real credential containing *** or ... must be allowed when changing account ID
    f.input('agy-account-refresh-token', '1//0g_real***token...value');
    f.input('agy-account-access-token', 'ya29.real***access');
    await f.click('Apply account');
    expect(f.document.getElementById('agy-google-accounts-list')!.textContent).toContain('acc-renamed');
  });

  it('handles duplicate displayName collision between native and custom models in picker and composer trigger', async () => {
    const customOpus = {
      ...model,
      name: 'models/my-opus',
      displayName: 'Claude Opus 4.5',
      provider: 'anthropic',
      apiFormat: 'anthropic',
      externalModelName: 'claude-opus-4-5',
      reasoningEffort: 'high',
    };
    const f = await fixture(
      `<button type="button" data-testid="model-selector-trigger" data-model-label="Claude Opus 4.5">
         <span>Claude Opus 4.5</span>
       </button>
       <section id="settings"><h2>Models &amp; Usage</h2></section>`,
      [customOpus],
    );
    await settle();

    // Feed native + disambiguated custom catalog through fetch so preload sees the collision
    const catalogPayload = {
      models: {
        native_opus: { displayName: 'Claude Opus 4.5', model: 'MODEL_NATIVE_OPUS' },
      },
    };
    f.nativeFetch.mockResolvedValueOnce(
      new Response(JSON.stringify(catalogPayload), { headers: { 'content-type': 'application/json' } }),
    );
    const catalogRes = await (await f.dom.window.fetch('http://127.0.0.1:50999/fetchAvailableModels')).json();
    expect(catalogRes.models['custom-claude-opus-4-5'].displayName).toBe('Claude Opus 4.5 (my-opus)');

    // Native trigger MUST NOT display .agy-trigger-effort even before opening the menu
    const trigger = f.document.querySelector<HTMLElement>('[data-testid="model-selector-trigger"]')!;
    expect(trigger.querySelector('.agy-trigger-effort')).toBeNull();

    // Trigger open menu containing BOTH native row and disambiguated custom row
    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.innerHTML = `
      <div>Model</div>
      <div role="menuitem" class="flex items-center"><span>Claude Opus 4.5</span></div>
      <div role="menuitem" class="flex items-center"><span>Claude Opus 4.5 (my-opus)</span></div>
      <div role="menuitem">View Usage</div>
    `;
    f.document.body.append(menu);

    await vi.waitFor(() => {
      const rows = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      const nativeRow = rows.find((r) => r.textContent?.trim() === 'Claude Opus 4.5')!;
      const customRow = rows.find((r) => r.textContent?.includes('Claude Opus 4.5 (my-opus)'))!;
      expect(nativeRow.querySelector('.agy-reasoning-control')).toBeNull();
      expect(customRow.querySelector('.agy-reasoning-value')?.textContent).toBe('High');
    });

    // Disambiguated custom trigger DOES display .agy-trigger-effort
    trigger.setAttribute('data-model-label', 'Claude Opus 4.5 (my-opus)');
    trigger.querySelector('span')!.textContent = 'Claude Opus 4.5 (my-opus)';
    await vi.waitFor(() => {
      expect(trigger.querySelector('.agy-trigger-effort')?.textContent).toBe(' High');
    });
  });

  it('does not overwrite full customModelsCache with stripped pickerModels on cold save and refreshes on stale-target error', async () => {
    const richModel = {
      ...model,
      name: 'models/cold-rich',
      displayName: 'Cold Rich',
      externalModelName: 'cold-rich',
      contextWindow: 128000,
      maxOutputTokens: 16384,
      supportsVision: true,
      supportsThinking: true,
      reasoningEffort: 'low',
    };
    const f = await fixture('<div>No settings here</div>', [richModel], 'http://127.0.0.1:54321/c/conv');
    // Seed ONLY sessionStorage picker cache (customModelsCache remains cold/empty)
    f.dom.window.sessionStorage.setItem(
      'agy_custom_models_picker_cache_v1',
      JSON.stringify([
        {
          name: richModel.name,
          displayName: richModel.displayName,
          provider: richModel.provider,
          apiUrl: richModel.apiUrl,
          externalModelName: richModel.externalModelName,
          apiFormat: richModel.apiFormat,
          enabled: true,
          supportsThinking: true,
          reasoningEffort: 'low',
        },
      ]),
    );
    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.innerHTML = `
      <div>Model</div>
      <div role="menuitem" data-model="models/cold-rich"><span>Cold Rich</span></div>
      <div role="menuitem">View Usage</div>
    `;
    f.document.body.append(menu);
    await vi.waitFor(() => expect(menu.querySelector('.agy-reasoning-value')).toBeTruthy());

    const row = menu.querySelector<HTMLElement>('[data-model="models/cold-rich"]')!;
    row.dispatchEvent(new f.dom.window.MouseEvent('mouseenter', { bubbles: true }));
    const highBtn = [...f.document.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.dataset.effort === 'high',
    )!;
    highBtn.click();
    await vi.waitFor(() => expect(row.querySelector('.agy-reasoning-value')?.textContent).toBe('High'));

    // Fetch fallback must NOT use stripped pickerModels (must fetch full richModel from IPC!)
    const resp = await f.dom.window.fetch('http://127.0.0.1:50999/fetchAvailableModels');
    const json = await resp.json();
    expect(json.models['custom-cold-rich']).toMatchObject({
      maxTokens: 128000,
      maxOutputTokens: 16384,
      supportsImages: true,
      supportsThinking: true,
    });

    // Now simulate stale-target error from backend -> surfaces exact error and refreshes models
    const callsBeforeStale = f.invoke.mock.calls.filter(([ch]) => ch === 'storage:get-custom-models').length;
    f.handlers['storage:set-model-reasoning-effort'] = () => ({
      success: false,
      error: 'The selected model changed or is unavailable',
    });
    row.dispatchEvent(new f.dom.window.MouseEvent('mouseenter', { bubbles: true }));
    const medBtn = [...f.document.querySelectorAll<HTMLButtonElement>('.agy-reasoning-option')].find(
      (btn) => btn.dataset.effort === 'medium',
    )!;
    medBtn.click();
    await vi.waitFor(() => {
      expect(f.document.querySelector('.agy-reasoning-error')?.textContent).toContain(
        'The selected model changed or is unavailable',
      );
      expect(f.invoke.mock.calls.filter(([ch]) => ch === 'storage:get-custom-models').length).toBeGreaterThan(
        callsBeforeStale,
      );
    });
  });

  it('mounts panel on document.body without nested role=button inside button rows, and keeps Popover top-layer when available', async () => {
    const f = await fixture(undefined, [{ ...model, reasoningEffort: 'low' }]);
    await settle();

    // Case 1: <button role="menuitem"> row without Popover API
    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.innerHTML = `
      <div>Model</div>
      <button type="button" role="menuitem" data-model="models/primary"><span>Primary</span></button>
      <div role="menuitem">View Usage</div>
    `;
    f.document.body.append(menu);
    await vi.waitFor(() => expect(menu.querySelector('.agy-reasoning-trigger')).toBeTruthy());

    const btnRow = menu.querySelector<HTMLElement>('[data-model="models/primary"]')!;
    const triggerSpan = btnRow.querySelector<HTMLElement>('.agy-reasoning-trigger')!;
    expect(triggerSpan.tagName).toBe('SPAN');
    expect(triggerSpan.hasAttribute('role')).toBe(false);
    expect(triggerSpan.hasAttribute('tabindex')).toBe(false);

    triggerSpan.click();
    const bodyPanel = f.document.body.querySelector<HTMLElement>(':scope > .agy-reasoning-panel')!;
    expect(bodyPanel).toBeTruthy();
    expect(menu.querySelector('.agy-reasoning-panel')).toBeNull();
    expect(bodyPanel.hasAttribute('popover')).toBe(false);

    // Case 2: Popover API available on HTMLElement -> mounts inside menu with popover="manual"
    menu.remove();
    const showPopover = vi.fn();
    const hidePopover = vi.fn();
    Object.defineProperty(f.dom.window.HTMLElement.prototype, 'showPopover', { value: showPopover, configurable: true });
    Object.defineProperty(f.dom.window.HTMLElement.prototype, 'hidePopover', { value: hidePopover, configurable: true });

    const topMenu = f.document.createElement('div');
    topMenu.setAttribute('role', 'menu');
    topMenu.setAttribute('data-state', 'open');
    topMenu.innerHTML = `
      <div>Model</div>
      <div role="menuitem" data-model="models/primary"><span>Primary</span></div>
      <div role="menuitem">View Usage</div>
    `;
    f.document.body.append(topMenu);
    await vi.waitFor(() => expect(topMenu.querySelector('.agy-reasoning-trigger')).toBeTruthy());
    topMenu.querySelector<HTMLElement>('[data-model="models/primary"]')!.dispatchEvent(
      new f.dom.window.MouseEvent('mouseenter', { bubbles: true }),
    );
    const popoverPanel = topMenu.querySelector<HTMLElement>('.agy-reasoning-panel')!;
    expect(popoverPanel).toBeTruthy();
    expect(popoverPanel.getAttribute('popover')).toBe('manual');
    expect(showPopover).toHaveBeenCalledOnce();
  });

  it('does not reset the 150ms MutationObserver debounce timer on own injected mutations', async () => {
    const f = await fixture();
    await settle();
    const clearSpy = vi.spyOn(f.dom.window, 'clearTimeout');
    const setSpy = vi.spyOn(f.dom.window, 'setTimeout');

    // Open menu -> initial external mutation schedules 150ms debounce once
    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.innerHTML = `
      <div>Model</div>
      <div role="menuitem" data-model="models/primary"><span>Primary</span></div>
      <div role="menuitem">View Usage</div>
    `;
    f.document.body.append(menu);
    await vi.waitFor(() => expect(menu.querySelector('.agy-reasoning-trigger')).toBeTruthy());
    await settle();

    clearSpy.mockClear();
    setSpy.mockClear();

    // Trigger own injected DOM mutations inside .agy-reasoning-control and .agy-model-search-box
    const valueEl = menu.querySelector<HTMLElement>('.agy-reasoning-value')!;
    valueEl.textContent = 'Medium';
    const searchBox = menu.querySelector<HTMLElement>('.agy-model-search-box')!;
    searchBox.append(f.document.createElement('span'));
    await settle();

    const debounceCalls = setSpy.mock.calls.filter(([, delay]) => delay === 150);
    expect(debounceCalls).toHaveLength(0);
    expect(clearSpy).not.toHaveBeenCalled();
  });

  it('uses [data-agy-reasoning-row] instead of global .flex:has(...) selectors and cleans up the attribute on close', async () => {
    const codexModel = {
      ...model,
      name: 'models/codex-perf',
      displayName: 'Codex Perf',
      externalModelName: 'codex-perf',
      reasoningEffort: 'medium',
    };
    const f = await fixture('<section id="settings"><h2>Models &amp; Usage</h2></section>', [codexModel]);
    await settle();

    const styleText = f.document.getElementById('agy-manager-style')?.textContent || '';
    expect(styleText).not.toContain(':has(');
    expect(styleText).toContain('[data-agy-reasoning-row]');

    const menu = f.document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-state', 'open');
    menu.innerHTML = `
      <div>Model</div>
      <div role="menuitem" class="flex items-center" data-model="models/codex-perf"><span>Codex Perf</span></div>
      <div role="menuitem" aria-haspopup="menu">View Usage</div>
    `;
    f.document.body.append(menu);
    await vi.waitFor(() => expect(menu.querySelector('.agy-reasoning-value')).toBeTruthy());
    const row = menu.querySelector<HTMLElement>('[data-model="models/codex-perf"]')!;
    expect(row.getAttribute('data-agy-reasoning-row')).toBe('1');

    menu.setAttribute('data-state', 'closed');
    await vi.waitFor(() => expect(menu.querySelector('.agy-reasoning-value')).toBeNull());
    expect(row.hasAttribute('data-agy-reasoning-row')).toBe(false);
  });

  it('narrows document.body MutationObserver options (no characterData/style) and ignores Powertools, markdown, composer, and self-injected effort mutations', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <button type="button" data-testid="model-selector-trigger" data-model-label="Codex Opt">
          <span class="whitespace-nowrap">Codex Opt</span>
        </button>
        <div data-agy-powertools-root="true"><div class="pt-tip-pop"></div></div>
        <div data-markdown-root="true"></div>
        <div data-testid="planner-response-text"></div>
        <div contenteditable="true"></div>
      </body></html>`,
      { url: 'http://127.0.0.1:54321/', runScripts: 'outside-only', pretendToBeVisual: true },
    );
    openWindows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
    const recorded: { isBody: boolean; options?: MutationObserverInit }[] = [];
    const realObs = dom.window.MutationObserver.prototype.observe;
    dom.window.MutationObserver.prototype.observe = function (target: Node, options?: MutationObserverInit) {
      recorded.push({ isBody: target === dom.window.document.body, options });
      return realObs.call(this, target, options);
    };
    const rafSpy = vi.fn((cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0));
    dom.window.requestAnimationFrame = rafSpy as unknown as typeof dom.window.requestAnimationFrame;
    const codex = { ...model, name: 'models/codex-opt', displayName: 'Codex Opt', externalModelName: 'codex-opt', reasoningEffort: 'low' };
    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: (id: string) => {
        if (id !== 'electron') throw new Error(`Unexpected dep ${id}`);
        return { ipcRenderer: { invoke: vi.fn().mockResolvedValue([codex]) } };
      },
    });
    runInContext(preload, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.agy-trigger-effort')?.textContent).toBe(' Low');
    });

    const bodyObs = recorded.find((entry) => entry.isBody);
    expect(bodyObs).toBeDefined();
    expect(bodyObs!.options?.characterData).not.toBe(true);
    expect(bodyObs!.options?.attributeFilter).not.toContain('style');
    expect(bodyObs!.options?.attributeFilter).not.toContain('class');
    expect(bodyObs!.options?.attributeFilter).toEqual(
      expect.arrayContaining(['hidden', 'aria-hidden', 'data-state', 'data-model-label']),
    );

    // Wait a tick for initial setup to settle, then mutate ignored zones + self-injected effort
    await new Promise((done) => setTimeout(done, 25));
    rafSpy.mockClear();
    dom.window.document.querySelector('[data-agy-powertools-root]')!.append(dom.window.document.createElement('span'));
    dom.window.document.querySelector('[data-markdown-root]')!.append(dom.window.document.createElement('p'));
    dom.window.document.querySelector('[data-testid="planner-response-text"]')!.append(dom.window.document.createElement('span'));
    dom.window.document.querySelector('[contenteditable="true"]')!.append(dom.window.document.createElement('span'));
    // Re-appending a .agy-trigger-effort span inside trigger must be ignored (no self-trigger loop)
    const triggerSpan = dom.window.document.querySelector('[data-testid="model-selector-trigger"] > span')!;
    const existingEffort = triggerSpan.querySelector('.agy-trigger-effort')!;
    existingEffort.remove();
    triggerSpan.append(existingEffort);
    await new Promise((done) => setTimeout(done, 25));
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it('skips 30s background fleet quota polling when document.hidden is true and catches up on visibilitychange', async () => {
    const dom = new JSDOM(
      '<!doctype html><html><head></head><body><section id="settings"><h2>Models &amp; Usage</h2></section></body></html>',
      { url: 'http://127.0.0.1:54321/settings', runScripts: 'outside-only', pretendToBeVisual: true },
    );
    openWindows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));

    let hidden = false;
    let fakeNow = 1_000_000;
    const intervals: (() => void)[] = [];
    Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => hidden });
    dom.window.Date.now = () => fakeNow;
    dom.window.setInterval = ((cb: () => void) => {
      intervals.push(cb);
      return intervals.length;
    }) as unknown as typeof dom.window.setInterval;

    const fleetModel = pool('models/hidden-fleet', 'acct-1');
    const invoke = vi.fn((channel: string) => {
      if (channel === 'storage:get-custom-models') return Promise.resolve([fleetModel]);
      if (channel === 'storage:get-provider-presets') return Promise.resolve(presets);
      if (channel === 'storage:google-pool-status') return Promise.resolve({ success: true, accounts: [] });
      if (channel === 'storage:google-test-account') return Promise.resolve({ success: true, quota: { buckets: [] } });
      return Promise.resolve({ success: true });
    });
    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: (id: string) => {
        if (id !== 'electron') throw new Error(`Unexpected dep ${id}`);
        return { ipcRenderer: { invoke } };
      },
    });
    runInContext(preload, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));

    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('storage:google-test-account', {
        modelName: 'models/hidden-fleet',
        accountId: 'acct-1',
      }),
    );
    expect(intervals.length).toBeGreaterThanOrEqual(1);
    invoke.mockClear();

    // While hidden, firing the 30s interval even past the 120s TTL must NOT poll quotas
    hidden = true;
    fakeNow += 125_000;
    for (const tick of intervals) tick();
    await settle();
    expect(invoke.mock.calls.filter(([ch]) => ch === 'storage:google-test-account')).toHaveLength(0);

    // Restoring visibility triggers a single catch-up quota refresh
    hidden = false;
    dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
    await vi.waitFor(() =>
      expect(invoke.mock.calls.filter(([ch]) => ch === 'storage:google-test-account')).toHaveLength(1),
    );
  });

  it('capitalizes headings, sorts active groups first, renders role/effort pills, and persists config, disabled, and group-collapse toggles', async () => {
    const disabledOpenAi = {
      ...model,
      name: 'models/gpt-4o',
      displayName: 'GPT-4o',
      provider: 'openai',
      apiUrl: 'https://api.openai.com/v1/chat/completions',
      externalModelName: 'gpt-4o',
      enabled: false,
    };
    const disabledOllama = {
      ...model,
      name: 'models/llama3',
      displayName: 'Llama 3',
      provider: 'ollama',
      apiUrl: 'http://localhost:11434/v1/chat/completions',
      externalModelName: 'llama3',
      enabled: false,
    };
    const activeCustom = {
      ...model,
      name: 'models/cockpit-gpt-6.2-astra',
      displayName: 'Codex 6.2 Astra',
      provider: 'custom',
      apiFormat: 'openai',
      apiUrl: 'http://localhost:57756/v1',
      externalModelName: 'gpt-6.2-astra',
      reasoningEffort: 'high',
      nativeRoles: ['orchestrator', 'executor'],
      enabled: true,
    };
    const unknownProvider = {
      ...model,
      name: 'models/custom-gateway',
      displayName: 'Gateway Alpha',
      provider: 'my-gateway',
      apiUrl: 'https://gw.example/v1',
      externalModelName: 'alpha-1',
      enabled: false,
    };

    const f = await fixture('<section id="settings"><h2>Models &amp; Usage</h2></section>', [
      disabledOpenAi,
      disabledOllama,
      activeCustom,
      unknownProvider,
    ]);

    // 1. Capitalized update title and provider group headings
    const updateCard = f.document.querySelector('#agy-custom-models-section .agy-update-card')!;
    expect(updateCard.querySelector('.agy-row-name')?.textContent).toBe('Antigravity Add Model');
    expect(updateCard.textContent).toContain('vahapogut/antigravity-add-model');

    const groupNames = Array.from(
      f.document.querySelectorAll('#agy-custom-models-content .agy-group-name'),
    ).map((el) => el.textContent);
    expect(groupNames).toEqual(['Custom Endpoint', 'OpenAI', 'Ollama', 'My Gateway']);

    // Active custom row preserves exact .agy-row-title contract and shows crisp effort + role pills
    const activeRow = f.document.querySelector<HTMLElement>('[data-model-name="models/cockpit-gpt-6.2-astra"]')!;
    expect(activeRow.querySelector('.agy-row-title .agy-row-dot')).toBeNull();
    expect(activeRow.querySelector('.agy-row-title strong')).toBeNull();
    expect(activeRow.querySelector('.agy-row-meta')?.textContent).toContain('Enabled');
    expect(activeRow.querySelector('.agy-row-meta')?.textContent).toContain('Effort: High');
    expect(activeRow.querySelector('.agy-row-meta')?.textContent).toContain('Orchestrator');
    expect(activeRow.querySelector('.agy-row-meta')?.textContent).toContain('Executor');

    // 2. Native role="switch" toggles for Configuration tools and Show disabled models
    const configSwitch = f.document.getElementById('agy-toggle-config') as HTMLButtonElement;
    const disabledSwitch = f.document.getElementById('agy-toggle-disabled') as HTMLButtonElement;
    expect(configSwitch?.getAttribute('role')).toBe('switch');
    expect(configSwitch?.getAttribute('aria-checked')).toBe('true');
    expect(disabledSwitch?.getAttribute('role')).toBe('switch');
    expect(disabledSwitch?.getAttribute('aria-checked')).toBe('true');

    const configPanel = f.document.getElementById('agy-config-tools-panel') as HTMLElement;
    expect(configPanel.hidden).toBe(false);
    configSwitch.click();
    await settle();
    expect(configSwitch.getAttribute('aria-checked')).toBe('false');
    expect(configPanel.hidden).toBe(true);
    expect(f.document.getElementById('agy-custom-models-section')?.dataset.configOpen).toBe('false');
    expect(activeRow.querySelector<HTMLElement>('.agy-row-secondary')?.hidden).toBe(true);
    expect(f.document.querySelector<HTMLElement>('.agy-group-actions')?.hidden).toBe(true);

    // Toggle Show disabled models OFF -> only the active Custom Endpoint group remains visible
    disabledSwitch.click();
    await settle();
    expect(disabledSwitch.getAttribute('aria-checked')).toBe('false');
    const visibleGroupNames = Array.from(
      f.document.querySelectorAll('#agy-custom-models-content .agy-group-name'),
    ).map((el) => el.textContent);
    expect(visibleGroupNames).toEqual(['Custom Endpoint']);
    expect(f.document.getElementById('agy-toggle-disabled-desc')?.textContent).toContain('3 hidden');

    // Persisted preferences survive a settings pane replacement/remount
    const rawPrefs = f.dom.window.localStorage.getItem('agy_custom_models_ui_prefs_v1');
    expect(rawPrefs).toBeTruthy();
    const section = f.document.getElementById('settings')!;
    section.innerHTML = '<h2>Models &amp; Usage</h2>';
    await vi.waitFor(() => {
      const remountedConfig = f.document.getElementById('agy-toggle-config');
      const remountedDisabled = f.document.getElementById('agy-toggle-disabled');
      expect(remountedConfig?.getAttribute('aria-checked')).toBe('false');
      expect(remountedDisabled?.getAttribute('aria-checked')).toBe('false');
    });
    expect(f.document.querySelectorAll('#agy-custom-models-content .agy-group-name')).toHaveLength(1);

    // 3. Group collapse toggle collapses card and persists
    const groupToggle = f.document.querySelector<HTMLButtonElement>('#agy-custom-models-content .agy-group-toggle')!;
    const groupCard = f.document.querySelector<HTMLElement>('#agy-custom-models-content .agy-group-card')!;
    expect(groupToggle.getAttribute('aria-expanded')).toBe('true');
    expect(groupCard.id).toBeTruthy();
    expect(groupToggle.getAttribute('aria-controls')).toBe(groupCard.id);
    expect(groupCard.hidden).toBe(false);
    groupToggle.click();
    await settle();
    expect(groupToggle.getAttribute('aria-expanded')).toBe('false');
    expect(groupCard.hidden).toBe(true);
    groupToggle.click();
    await settle();
    expect(groupToggle.getAttribute('aria-expanded')).toBe('true');
    expect(groupCard.hidden).toBe(false);

    // Re-enable disabled models switch and verify all groups return
    f.document.getElementById('agy-toggle-disabled')!.click();
    await settle();
    expect(f.document.querySelectorAll('#agy-custom-models-content .agy-group-name')).toHaveLength(4);
  });

  it('shows disabled empty state when all models are disabled and show-disabled is toggled off, and restores via Show all models', async () => {
    const disabledOpenAi = {
      ...model,
      name: 'models/gpt-4o',
      displayName: 'GPT-4o',
      provider: 'openai',
      apiUrl: 'https://api.openai.com/v1/chat/completions',
      externalModelName: 'gpt-4o',
      enabled: false,
    };
    const disabledAnthropic = {
      ...model,
      name: 'models/claude-3-5-sonnet-latest',
      displayName: 'Claude 3.5 Sonnet',
      provider: 'anthropic',
      apiUrl: 'https://api.anthropic.com/v1/messages',
      externalModelName: 'claude-3-5-sonnet-latest',
      enabled: false,
    };

    const f = await fixture('<section id="settings"><h2>Models &amp; Usage</h2></section>', [
      disabledOpenAi,
      disabledAnthropic,
    ]);

    const disabledSwitch = f.document.getElementById('agy-toggle-disabled') as HTMLButtonElement;
    disabledSwitch.click();
    await settle();

    const emptyState = f.document.getElementById('agy-disabled-empty-state');
    expect(emptyState).not.toBeNull();
    expect(emptyState?.textContent).toContain('2 disabled models hidden.');
    expect(f.document.querySelectorAll('#agy-custom-models-content .agy-group-name')).toHaveLength(0);

    const showAllBtn = Array.from(emptyState?.querySelectorAll('button') || []).find(
      (btn) => btn.textContent === 'Show all models',
    );
    expect(showAllBtn).toBeTruthy();
    showAllBtn!.click();
    await settle();

    expect(disabledSwitch.getAttribute('aria-checked')).toBe('true');
    expect(f.document.getElementById('agy-disabled-empty-state')).toBeNull();
    expect(f.document.querySelectorAll('#agy-custom-models-content .agy-group-name')).toHaveLength(2);
  });
});
