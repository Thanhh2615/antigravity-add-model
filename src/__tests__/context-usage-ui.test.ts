import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const preload = ts.transpileModule(readFileSync(resolve('src/contextUsagePreload.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const idA = 'aaaaaaaa-1111-2222-3333-444444444444';
const idB = 'bbbbbbbb-1111-2222-3333-444444444444';
const composer = '<div data-testid="agent-input-box"><textarea></textarea><button data-testid="model-selector-trigger">Exact model</button></div>';
const windows: JSDOM[] = [];
const settle = () => new Promise<void>((done) => setImmediate(done));
afterEach(() => {
  for (const dom of windows.splice(0)) {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    dom.window.close();
  }
});
async function fixture(html = composer, route = `/c/${idA}`) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: `https://app.example${route}`, runScripts: 'outside-only', pretendToBeVisual: true,
  });
  windows.push(dom);
  await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
  const requests: { payload: any; resolve: (value: any) => void }[] = [];
  const invoke = vi.fn((channel: string, payload?: unknown) => {
    if (channel === 'storage:get-custom-models') return Promise.resolve([]);
    if (channel === 'storage:get-chat-context-usage') return new Promise((resolve) => requests.push({ payload, resolve }));
    throw new Error(`Unexpected IPC ${channel}`);
  });
  Object.assign(dom.getInternalVMContext(), {
    exports: {}, require: (name: string) => {
      if (name !== 'electron') throw new Error(`Sandbox dependency ${name}`);
      return { ipcRenderer: { invoke } };
    },
  });
  runInContext(preload, dom.getInternalVMContext());
  dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  await settle();
  return { dom, requests, invoke, ring: () => dom.window.document.querySelector<HTMLButtonElement>('[data-agy-context-ring]')! };
}
describe('reactive context ring', () => {
  it('mounts after native renderer hydration and identifies estimates honestly', async () => {
    const f = await fixture('');
    expect(f.ring()).toBeNull();
    f.dom.window.document.body.innerHTML = composer;
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 1234, maxTokens: 85000, limitSource: 'configured' });
    await settle();
    expect(f.ring().title).toContain('Visible transcript estimate: ~1,234 tokens');
    expect(f.ring().title).toContain('85,000 context limit (configured)');
    expect(f.ring().title).toContain('actual usage can be higher');
    expect(f.ring().textContent).toBe('~');
  });

  it('discards an old chat response and immediately requests the queued new chat', async () => {
    const f = await fixture();
    expect(f.requests).toHaveLength(1);
    f.dom.window.history.pushState({}, '', `/c/${idB}`);
    f.dom.window.dispatchEvent(new f.dom.window.PopStateEvent('popstate'));
    expect(f.requests).toHaveLength(1);
    f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 110000 });
    await settle();
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].payload.conversationId).toBe(idB);
    expect(f.ring().title).not.toContain('110,000');
    f.requests[1].resolve({ conversationId: idB, source: 'estimated', currentTokens: 200 });
    await settle();
    expect(f.ring().title).toContain('~200 tokens');
  });

  it('rejects an old model limit when switching models during a request', async () => {
    const f = await fixture();
    f.dom.window.document.querySelector('[data-testid="model-selector-trigger"]')!.textContent = 'Different model';
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 500, maxTokens: 999999 });
    await settle();
    expect(f.requests[1].payload.modelName).toBe('Different model');
    expect(f.ring().title).not.toContain('999,999');
    f.requests[1].resolve({ conversationId: idA, source: 'estimated', currentTokens: 500, maxTokens: 42000, limitSource: 'configured' });
    await settle();
    expect(f.ring().title).toContain('42,000');
  });

  it('never treats arbitrary React UUIDs or last-used storage as the open conversation', async () => {
    const f = await fixture(composer, '/');
    const box = f.dom.window.document.querySelector('[data-testid="agent-input-box"]') as any;
    box.__reactFiberFixture = { memoizedProps: { toolId: idA, item: { id: idB } } };
    f.dom.window.localStorage.setItem(`antigravity-multi-conversation-layout-v3-${idA}`, idA);
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    await settle();
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].payload.conversationId).toBeUndefined();
    expect(f.ring().title).toContain('could not be identified');
    f.requests[0].resolve({ conversationId: '', source: 'unavailable' });
    await settle();
    // The focus refresh was queued behind the initial request.
    f.requests.at(-1)!.resolve({ conversationId: '', source: 'unavailable' });
    await settle();
    f.ring().click();
    expect(f.requests.at(-1)!.payload).toMatchObject({ modelName: 'Exact model', discoverLimit: true });
    expect(f.requests.every((request) => request.payload.conversationId === undefined)).toBe(true);
  });

  it('uses named native composer conversation properties in multiple panes', async () => {
    const f = await fixture(composer + composer, '/');
    const boxes = [...f.dom.window.document.querySelectorAll('[data-testid="agent-input-box"]')] as any[];
    boxes[0].__reactFiberFixture = { memoizedProps: { conversationId: idA } };
    boxes[1].__reactFiberFixture = { memoizedProps: { cascadeId: idB } };
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    f.requests[0].resolve({ conversationId: '', source: 'unavailable' });
    f.requests[1].resolve({ conversationId: '', source: 'unavailable' });
    await settle();
    expect(f.requests.slice(2).map((request) => request.payload.conversationId)).toEqual([idA, idB]);
    f.dom.window.dispatchEvent(new f.dom.window.Event('pagehide'));
    expect(f.dom.window.document.querySelector('[data-agy-context-ring]')).toBeNull();
  });

  it('locates the actual 2.23 Lexical composer and its sibling model toolbar after hydration', async () => {
    const f = await fixture('');
    f.dom.window.document.body.innerHTML = '<main><section><div class="relative w-full">' +
      '<div role="combobox" contenteditable="true" aria-label="Message input" data-lexical-editor="true"></div></div>' +
      '<div class="toolbar"><button data-testid="model-selector-trigger" aria-label="Select model, current: Exact model">' +
      '<span>Exact model</span></button></div></section></main>';
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    expect(f.requests[0].payload).toMatchObject({ conversationId: idA, modelName: 'Exact model' });
    expect(f.ring().previousElementSibling?.getAttribute('data-testid')).toBe('model-selector-trigger');
    expect(f.ring().style.flex).toBe('0 0 auto');
  });

  it('creates one inline ring when native 2.23 marks both the editor and model toolbar no-focus-agent-input', async () => {
    const native = '<main><div class="no-focus-agent-input"><div data-testid="agent-input-box">' +
      '<div class="relative w-full"><div role="combobox" contenteditable="true" aria-label="Message input" data-lexical-editor="true"></div></div>' +
      '<div class="min-w-0 no-focus-agent-input"><div class="min-w-0">' +
      '<button data-testid="model-selector-trigger" aria-label="Select model, current: Exact model" class="flex"><span>Exact model</span></button>' +
      '</div></div></div></div></main>';
    const f = await fixture(native);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].payload.conversationId).toBe(idA);
    expect(f.dom.window.document.querySelectorAll('[data-agy-context-ring]')).toHaveLength(1);
    expect(f.ring().parentElement?.hasAttribute('data-agy-context-toolbar')).toBe(true);
    expect(f.dom.window.getComputedStyle(f.ring().parentElement!).display).toBe('inline-flex');
    expect(f.dom.window.getComputedStyle(f.ring().parentElement!).alignItems).toBe('center');
    const input = f.dom.window.document.querySelector('[role="combobox"]') as any;
    input.__reactFiberFixture = { memoizedProps: { conversationId: idB } };
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 100 });
    await settle();
    expect(f.requests.at(-1)!.payload.conversationId).toBe(idB);
    expect(f.dom.window.document.querySelectorAll('[data-agy-context-ring]')).toHaveLength(1);
  });

  it('does not resurrect an old ring after a composer hides and remounts while IPC is pending', async () => {
    const f = await fixture();
    const box = f.dom.window.document.querySelector<HTMLElement>('[data-testid="agent-input-box"]')!;
    box.hidden = true;
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    expect(f.ring()).toBeNull();
    box.hidden = false;
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    expect(f.requests).toHaveLength(2);
    f.requests[1].resolve({ conversationId: idA, source: 'estimated', currentTokens: 200 });
    await settle();
    f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 90000 });
    await settle();
    expect(f.dom.window.document.querySelectorAll('[data-agy-context-ring]')).toHaveLength(1);
    expect(f.ring().title).toContain('~200 tokens');
    expect(f.ring().title).not.toContain('90,000');
  });

  it('yields completely when data-agy-powertools-context-ring="active" is present before startup and resumes when removed', async () => {
    const dom = new JSDOM(`<!doctype html><html data-agy-powertools-context-ring="active"><body>${composer}</body></html>`, {
      url: `https://app.example/c/${idA}`, runScripts: 'outside-only', pretendToBeVisual: true,
    });
    windows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
    const invoke = vi.fn((channel: string) =>
      channel === 'storage:get-custom-models'
        ? Promise.resolve([])
        : Promise.resolve({ conversationId: idA, source: 'estimated', currentTokens: 500 }),
    );
    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error(`Sandbox dependency ${name}`);
        return { ipcRenderer: { invoke } };
      },
    });
    runInContext(preload, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await settle();

    // Must not mount ring, stamp toolbar attr, or issue any IPC while Powertools owns the ring
    expect(dom.window.document.querySelector('[data-agy-context-ring]')).toBeNull();
    expect(dom.window.document.querySelector('[data-agy-context-toolbar]')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();

    // Removing the coexistence attribute must resume cleanly and mount the ring
    dom.window.document.documentElement.removeAttribute('data-agy-powertools-context-ring');
    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('[data-agy-context-ring]')).toBeTruthy();
      expect(invoke).toHaveBeenCalledWith('storage:get-chat-context-usage', expect.objectContaining({ conversationId: idA }));
    });
  });

  it('tears down an active ring immediately when Powertools activates mid-session or mounts agy-context-ring-trigger', async () => {
    const f = await fixture();
    expect(f.ring()).toBeTruthy();
    expect(f.dom.window.document.querySelector('[data-agy-context-toolbar]')).toBeTruthy();
    const callsBefore = f.invoke.mock.calls.length;

    // Activate Powertools via shared DOM attribute
    f.dom.window.document.documentElement.setAttribute('data-agy-powertools-context-ring', 'active');
    await vi.waitFor(() => {
      expect(f.ring()).toBeNull();
      expect(f.dom.window.document.querySelector('[data-agy-context-toolbar]')).toBeNull();
    });

    // Focus/DOM mutations while yielded must NOT issue any IPC calls
    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    await settle();
    expect(f.invoke.mock.calls.length).toBe(callsBefore);

    // Fallback DOM marker detection ([data-testid="agy-context-ring-trigger"]) also keeps it yielded
    const ptRing = f.dom.window.document.createElement('button');
    ptRing.setAttribute('data-testid', 'agy-context-ring-trigger');
    f.dom.window.document.body.append(ptRing);
    f.dom.window.document.documentElement.removeAttribute('data-agy-powertools-context-ring');
    await settle();
    expect(f.ring()).toBeNull();
    expect(f.invoke.mock.calls.length).toBe(callsBefore);
  });

  it('strips .agy-trigger-effort text from model-selector-trigger when requesting context usage', async () => {
    const html =
      '<div data-testid="agent-input-box"><textarea></textarea>' +
      '<button data-testid="model-selector-trigger"><span>Codex 6.2 Astra<span class="opacity-70 agy-trigger-effort"> High</span></span></button></div>';
    const f = await fixture(html);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].payload.modelName).toBe('Codex 6.2 Astra');
  });

  it('skips refresh while document.hidden is true and catches up on visibilitychange', async () => {
    const dom = new JSDOM(`<!doctype html><html><body>${composer}</body></html>`, {
      url: `https://app.example/c/${idA}`, runScripts: 'outside-only', pretendToBeVisual: true,
    });
    windows.push(dom);
    Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => hidden });
    let hidden = true;
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
    const invoke = vi.fn((channel: string) =>
      channel === 'storage:get-custom-models'
        ? Promise.resolve([])
        : Promise.resolve({ conversationId: idA, source: 'estimated', currentTokens: 300 }),
    );
    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error(`Sandbox dependency ${name}`);
        return { ipcRenderer: { invoke } };
      },
    });
    runInContext(preload, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await settle();
    expect(invoke).not.toHaveBeenCalled();

    hidden = false;
    dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('storage:get-chat-context-usage', expect.objectContaining({ conversationId: idA }));
    });
  });

  it('strips .agy-trigger-effort and native .opacity-70 effort spans from model trigger labels', async () => {
    const customHtml = '<div data-testid="agent-input-box"><textarea></textarea>' +
      '<button data-testid="model-selector-trigger"><span>Claude Opus 4.6<span class="opacity-70 agy-trigger-effort"> High</span></span></button></div>';
    const f1 = await fixture(customHtml);
    expect(f1.requests[0].payload.modelName).toBe('Claude Opus 4.6');

    const nativeHtml = '<div data-testid="agent-input-box"><textarea></textarea>' +
      '<button data-testid="model-selector-trigger"><span>Claude Sonnet 4.6</span><span class="opacity-70"> Medium</span></button></div>';
    const f2 = await fixture(nativeHtml);
    expect(f2.requests[0].payload.modelName).toBe('Claude Sonnet 4.6');
  });

  it('retains last valid usage during transient unavailable transcript hiccups and renders measured usage', async () => {
    const f = await fixture();
    f.requests[0].resolve({
      conversationId: idA,
      source: 'measured',
      currentTokens: 18_500,
      maxTokens: 200_000,
      limitSource: 'configured',
    });
    await settle();
    expect(f.ring().title).toContain('18,500');
    expect(f.ring().title).toContain('200,000');
    expect(f.ring().textContent).toBe('');

    f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
    await settle();
    expect(f.requests).toHaveLength(2);
    f.requests[1].resolve({
      conversationId: idA,
      source: 'unavailable',
      maxTokens: 200_000,
      limitSource: 'configured',
    });
    await settle();
    expect(f.ring().title).toContain('18,500');
    expect(f.ring().title).not.toContain('unavailable');
    expect(f.ring().textContent).toBe('');
  });

  it('passes conversation title and accepts backend-resolved conversationId when DOM omits ID', async () => {
    const titled = '<div data-testid="conversation-view" data-conversation-title="Refactor Auth">' +
      '<div data-testid="agent-input-box"><textarea></textarea><button data-testid="model-selector-trigger">Exact model</button></div></div>';
    const f = await fixture(titled, '/');
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].payload).toMatchObject({ title: 'Refactor Auth', modelName: 'Exact model' });
    expect(f.requests[0].payload.conversationId).toBeUndefined();
    f.requests[0].resolve({
      conversationId: idA,
      source: 'estimated',
      currentTokens: 2400,
      maxTokens: 100000,
      limitSource: 'configured',
    });
    await settle();
    expect(f.ring().title).toContain('~2,400 tokens');
    expect(f.ring().title).not.toContain('could not be identified');
  });
});
