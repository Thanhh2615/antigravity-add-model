"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
/** Independent sandbox-safe preload; deployment appends this module beside the settings preload. */
const electron_1 = require("electron");
window.addEventListener('DOMContentLoaded', () => {
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    const POWERTOOLS_RING_ATTR = 'data-agy-powertools-context-ring';
    const POWERTOOLS_RING_TRIGGER_SELECTOR = '[data-testid="agy-context-ring-trigger"]';
    const IGNORED_MUTATION_SELECTOR = '[data-agy-context-ring], [data-agy-powertools-root], .pt-tip-pop, [data-markdown-root], ' +
        '[data-testid="planner-response-text"], [contenteditable="true"], .agy-trigger-effort';
    const composerSelector = '[data-testid="agent-input-box"], .no-focus-agent-input, ' +
        '[role="combobox"][contenteditable="true"][aria-label="Message input"]';
    const triggerSelector = '[data-testid="model-selector-trigger"], button[aria-label*="Select model" i], ' +
        'button[aria-label*="Choose model" i], button[aria-label*="Switch model" i]';
    const states = new Map();
    const toolbarParents = new Set();
    const style = document.createElement('style');
    style.textContent = '[data-agy-context-toolbar]{display:inline-flex!important;align-items:center;gap:2px;max-width:100%}' +
        '[data-agy-context-toolbar]>[data-testid="model-selector-trigger"]{min-width:0;flex:0 1 auto}';
    document.head.append(style);
    const limits = new Map();
    let stopped = false;
    let yielded = false;
    let bodyObserving = false;
    let debounce;
    let poll;
    let customNames = [];
    let namesAt = 0;
    let namesPending = false;
    const isPowertoolsRingActive = () => document.documentElement?.getAttribute(POWERTOOLS_RING_ATTR) === 'active' ||
        Boolean(document.querySelector(POWERTOOLS_RING_TRIGGER_SELECTOR));
    const visible = (element) => {
        for (let current = element; current; current = current.parentElement) {
            if (current.hidden || current.getAttribute('aria-hidden') === 'true')
                return false;
            const computed = window.getComputedStyle(current);
            if (computed.display === 'none' || computed.visibility === 'hidden')
                return false;
        }
        return true;
    };
    const cleanText = (raw) => raw.replace(/[▾▲▼◂▸◀▶]/g, '').replace(/\s+/g, ' ').trim();
    const readFilteredText = (node, includeOpacity70) => {
        let out = '';
        for (const child of Array.from(node.childNodes)) {
            if (child.nodeType === 3)
                out += child.textContent || '';
            else if (child.nodeType === 1) {
                const el = child;
                if (el.classList?.contains('agy-trigger-effort') || (!includeOpacity70 && el.classList?.contains('opacity-70'))) {
                    continue;
                }
                out += readFilteredText(el, includeOpacity70);
            }
        }
        return out;
    };
    const text = (element) => cleanText(readFilteredText(element, false)) || cleanText(readFilteredText(element, true));
    const idFrom = (value) => typeof value === 'string' && uuid.test(value) ? value : undefined;
    const titleFrom = (value) => {
        if (typeof value !== 'string')
            return undefined;
        const trimmed = value.replace(/\s+/g, ' ').trim();
        return trimmed && trimmed.length <= 512 ? trimmed : undefined;
    };
    const composers = () => {
        // Native 2.23 also puts .no-focus-agent-input on the model toolbar itself.
        // A composer must contain an editor; a styling class alone is not an editor.
        const editorSelector = 'textarea, [role="combobox"][contenteditable="true"]';
        const candidates = Array.from(document.querySelectorAll(composerSelector))
            .filter((candidate) => visible(candidate) && (candidate.matches(editorSelector) || candidate.querySelector(editorSelector)));
        return candidates
            .filter((candidate) => !candidates.some((other) => other !== candidate && candidate.contains(other)))
            .sort((a, b) => Number(b.matches(editorSelector)) - Number(a.matches(editorSelector)));
    };
    function conversationIdentity(element) {
        for (const attr of ['data-conversation-id', 'data-cascade-id']) {
            const id = idFrom(element.getAttribute(attr));
            if (id)
                return id;
        }
        // Under contextIsolation:true, own enumerable keys on native DOM nodes are empty [],
        // so skip immediately when absent while retaining support for test/same-world fiber props.
        const ownKeys = Object.keys(element);
        if (!ownKeys.length)
            return undefined;
        try {
            const key = ownKeys.find((name) => name.startsWith('__reactFiber') || name.startsWith('__reactInternalInstance'));
            let fiber = key ? element[key] : undefined;
            for (let depth = 0; fiber && depth < 80; depth++, fiber = fiber.return) {
                const props = fiber.memoizedProps;
                if (!props || typeof props !== 'object')
                    continue;
                for (const value of [
                    props.conversationId, props.cascadeId, props.activeConversationId, props.currentConversationId,
                    props.conversation?.id, props.cascade?.id,
                ]) {
                    const id = idFrom(value);
                    if (id)
                        return id;
                }
            }
        }
        catch {
            /* Unknown React layout: leave identity unavailable. */
        }
        return undefined;
    }
    function conversationTitle(element) {
        for (const attr of ['data-conversation-title', 'data-cascade-title']) {
            const value = titleFrom(element.getAttribute(attr));
            if (value)
                return value;
        }
        try {
            const key = Object.keys(element).find((name) => name.startsWith('__reactFiber') || name.startsWith('__reactInternalInstance'));
            let fiber = key ? element[key] : undefined;
            for (let depth = 0; fiber && depth < 80; depth++, fiber = fiber.return) {
                const props = fiber.memoizedProps;
                if (!props || typeof props !== 'object')
                    continue;
                for (const value of [props.conversationTitle, props.cascadeTitle, props.conversation?.title, props.cascade?.title]) {
                    const title = titleFrom(value);
                    if (title)
                        return title;
                }
            }
        }
        catch {
            /* Unknown React layout: leave title unavailable. */
        }
        return undefined;
    }
    function readTarget(composer, composerCount) {
        if (!composer.isConnected || !visible(composer))
            return undefined;
        let scope = composer;
        let trigger = scope.querySelector(triggerSelector);
        // Standalone 2.23 uses a Lexical contenteditable. Its model toolbar is a sibling,
        // so stop at the closest container with one model control instead of searching the page.
        if (composer.matches('[data-lexical-editor], [contenteditable="true"]')) {
            for (let depth = 0; !trigger && depth < 6 && scope.parentElement && scope.parentElement !== document.body; depth++) {
                scope = scope.parentElement;
                const controls = Array.from(scope.querySelectorAll(triggerSelector)).filter(visible);
                if (controls.length > 1)
                    break;
                if (controls.length === 1)
                    trigger = controls[0];
            }
        }
        if (!trigger) {
            trigger = Array.from(scope.querySelectorAll('button, [role="button"]')).find((button) => {
                if (button.hasAttribute('data-agy-context-ring') || !visible(button))
                    return false;
                const name = text(button);
                if (!name || name.length > 120 || /attach|add context|mention|send|submit/i.test(button.getAttribute('aria-label') || ''))
                    return false;
                return customNames.includes(name.toLowerCase()) ||
                    (/\b(gemini|claude|sonnet|opus|haiku|gpt|deepseek|qwen|llama|mistral)\b/i.test(name) &&
                        !!button.querySelector('svg, .codicon-chevron-down'));
            });
        }
        if (!trigger || !visible(trigger))
            return undefined;
        const modelName = text(trigger);
        if (!modelName)
            return undefined;
        let conversationId = conversationIdentity(composer) || conversationIdentity(trigger);
        const panel = composer.closest('[data-testid="conversation-view"], [data-testid="cascade-view"], [data-conversation-id], [data-cascade-id], [data-conversation-title], [data-cascade-title]');
        if (!conversationId && panel)
            conversationId = conversationIdentity(panel);
        // A route identifies only the sole composer; multi-pane/subagent views need their own IDs.
        if (!conversationId && (composerCount ?? composers().length) === 1) {
            const route = `${window.location.pathname} ${window.location.hash}`;
            conversationId = idFrom(route.match(/(?:\/c\/|\/conversation\/)([a-f0-9-]{36})(?:[/?#\s]|$)/i)?.[1]);
        }
        const title = conversationTitle(composer) ||
            conversationTitle(trigger) ||
            (panel ? conversationTitle(panel) : undefined) ||
            titleFrom(panel?.querySelector('[data-testid="conversation-title"], [data-testid="cascade-title"]')?.textContent);
        return {
            trigger,
            modelName,
            conversationId,
            ...(title ? { title } : {}),
            key: `${conversationId || ''}\n${title || ''}\n${modelName}`,
        };
    }
    function render(state) {
        if (stopped || yielded)
            return;
        const { usage, target, ring } = state;
        const limit = usage?.maxTokens;
        const hasCount = (usage?.source === 'measured' || usage?.source === 'estimated') &&
            typeof usage.currentTokens === 'number' &&
            Number.isFinite(usage.currentTokens);
        const measured = hasCount && usage?.source === 'measured';
        const estimated = hasCount && usage?.source === 'estimated';
        const count = hasCount ? usage.currentTokens : 0;
        let description = measured
            ? `Measured context usage: ${count.toLocaleString('en-US')} input tokens`
            : estimated
                ? `Visible transcript estimate: ~${count.toLocaleString('en-US')} tokens`
                : 'Context usage unavailable';
        if (limit)
            description += ` / ${limit.toLocaleString('en-US')} context limit (${usage?.limitSource === 'configured' ? 'configured' : 'public catalog'})`;
        if (measured) {
            description += '. Measured from latest provider response.';
        }
        else {
            description += '. Hidden prompts, tool definitions and images are not included; actual usage can be higher.';
        }
        if (!target.conversationId && !usage?.conversationId)
            description += ' The open conversation could not be identified.';
        if (!limit)
            description += ' Click to look up the model limit in the public catalog.';
        if (ring.title !== description) {
            ring.title = description;
            ring.setAttribute('aria-label', description);
        }
        // Estimates are visibly marked with '~'; measured usage shows the arc without '~' or '?'.
        const fraction = hasCount && limit ? Math.max(0, Math.min(1, count / limit)) : 0;
        const glyph = measured ? '' : estimated ? '~' : '?';
        const svg = `<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" opacity=".25" stroke-width="2"/><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="44" stroke-dashoffset="${(44 * (1 - fraction)).toFixed(2)}"/>${glyph ? `<text x="10" y="14" text-anchor="middle" font-size="12" fill="currentColor">${glyph}</text>` : ''}</svg>`;
        if (ring.innerHTML !== svg)
            ring.innerHTML = svg;
        const parent = target.trigger.parentElement;
        if (parent) {
            if (!parent.hasAttribute('data-agy-context-toolbar'))
                parent.setAttribute('data-agy-context-toolbar', '');
            toolbarParents.add(parent);
        }
        if (target.trigger.nextElementSibling !== ring)
            target.trigger.insertAdjacentElement('afterend', ring);
    }
    function cleanupToolbarParents() {
        for (const parent of Array.from(toolbarParents)) {
            if (!parent.isConnected || !parent.querySelector('[data-agy-context-ring]')) {
                parent.removeAttribute('data-agy-context-toolbar');
                toolbarParents.delete(parent);
            }
        }
    }
    async function request(state, force = false) {
        if (stopped || yielded || document.hidden || states.get(state.composer) !== state)
            return;
        if (state.inFlight) {
            if (force)
                state.queued = true;
            return;
        }
        if (!force && Date.now() - state.lastRequest < 3000)
            return;
        const requested = state.target;
        const discoverLimit = state.discover;
        state.discover = false;
        state.inFlight = true;
        state.lastRequest = Date.now();
        try {
            const usage = await electron_1.ipcRenderer.invoke('storage:get-chat-context-usage', {
                conversationId: requested.conversationId,
                ...(requested.title ? { title: requested.title } : {}),
                modelName: requested.modelName,
                discoverLimit,
            });
            if (stopped || yielded)
                return;
            const current = readTarget(state.composer);
            if (stopped || yielded || !current || states.get(state.composer) !== state)
                return;
            if (current.key !== requested.key) {
                state.target = current;
                state.usage = undefined;
                state.lastRequest = 0;
                state.queued = true;
                render(state);
                return;
            }
            if (requested.conversationId && usage.conversationId && usage.conversationId !== requested.conversationId)
                return;
            state.target = current;
            if (typeof usage.maxTokens === 'number' && Number.isSafeInteger(usage.maxTokens) && usage.maxTokens > 0) {
                if (usage.limitSource === 'public-catalog')
                    limits.set(requested.modelName, { maxTokens: usage.maxTokens, limitSource: usage.limitSource, expires: Date.now() + 300000 });
            }
            else {
                const cached = limits.get(requested.modelName);
                if (cached && Date.now() < cached.expires)
                    Object.assign(usage, { maxTokens: cached.maxTokens, limitSource: cached.limitSource });
            }
            const hasValidCurrent = (usage.source === 'measured' || usage.source === 'estimated') &&
                typeof usage.currentTokens === 'number' &&
                Number.isFinite(usage.currentTokens);
            const hasValidPrevious = (state.usage?.source === 'measured' || state.usage?.source === 'estimated') &&
                typeof state.usage.currentTokens === 'number' &&
                Number.isFinite(state.usage.currentTokens);
            const sameConversation = !usage.conversationId ||
                !state.usage?.conversationId ||
                usage.conversationId === state.usage.conversationId;
            if (!hasValidCurrent && hasValidPrevious && sameConversation) {
                state.usage = {
                    ...state.usage,
                    ...(usage.conversationId ? { conversationId: usage.conversationId } : {}),
                    ...(typeof usage.maxTokens === 'number' && Number.isSafeInteger(usage.maxTokens) && usage.maxTokens > 0
                        ? { maxTokens: usage.maxTokens, limitSource: usage.limitSource }
                        : {}),
                };
            }
            else {
                state.usage = usage;
            }
            render(state);
        }
        catch {
            if (stopped || yielded)
                return;
            const current = readTarget(state.composer);
            if (states.get(state.composer) === state && current && current.key === requested.key) {
                if (!state.usage || state.usage.source === 'unavailable')
                    state.usage = undefined;
                render(state);
            }
        }
        finally {
            state.inFlight = false;
            if (state.queued && !stopped && !yielded && !document.hidden && states.get(state.composer) === state) {
                state.queued = false;
                void request(state, true);
            }
        }
    }
    function refresh(force = false) {
        if (stopped)
            return;
        syncCoexistenceState();
        if (yielded || document.hidden)
            return;
        if (!namesPending && Date.now() - namesAt > 30000) {
            namesAt = Date.now();
            namesPending = true;
            void electron_1.ipcRenderer.invoke('storage:get-custom-models').then((models) => {
                if (stopped || yielded)
                    return;
                customNames = Array.isArray(models) ? models.flatMap((model) => [model.displayName, model.name])
                    .filter((name) => typeof name === 'string').map((name) => name.toLowerCase()) : [];
                schedule();
            }).catch(() => { }).finally(() => { namesPending = false; });
        }
        // One trigger owns one ring, even if future native DOM changes provide
        // several plausible composer containers for the same model control.
        const activeComposers = composers();
        const targets = new Map();
        const triggers = new Set();
        for (const composer of activeComposers) {
            const target = readTarget(composer, activeComposers.length);
            if (target && !triggers.has(target.trigger)) {
                targets.set(composer, target);
                triggers.add(target.trigger);
            }
        }
        for (const [composer, state] of states) {
            if (!targets.has(composer)) {
                state.ring.remove();
                states.delete(composer);
            }
        }
        cleanupToolbarParents();
        for (const [composer, target] of targets) {
            let state = states.get(composer);
            let changed = false;
            if (!state) {
                const ring = document.createElement('button');
                ring.type = 'button';
                ring.dataset.agyContextRing = '';
                ring.className = 'agy-context-usage';
                ring.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;flex:none;background:transparent;border:0;color:inherit;opacity:.75;padding:3px;cursor:help;';
                state = { composer, target, ring, inFlight: false, queued: false, discover: false, lastRequest: 0 };
                const ownState = state;
                ring.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    ownState.discover = !ownState.usage?.maxTokens;
                    void request(ownState, true);
                });
                ring.addEventListener('mousedown', (event) => event.stopPropagation());
                states.set(composer, state);
                changed = true;
            }
            else if (state.target.key !== target.key) {
                state.usage = undefined;
                state.lastRequest = 0;
                changed = true;
            }
            state.target = target;
            render(state);
            void request(state, force || changed);
        }
    }
    function schedule() {
        if (stopped || yielded || document.hidden || debounce)
            return;
        debounce = setTimeout(() => { debounce = undefined; refresh(); }, 100);
    }
    const observer = new MutationObserver((records) => {
        if (stopped || yielded || document.hidden)
            return;
        if (isPowertoolsRingActive()) {
            yieldToPowertools();
            return;
        }
        const relevant = records.some((record) => {
            const target = record.target instanceof Element
                ? record.target
                : record.target instanceof Node
                    ? record.target.parentElement
                    : null;
            if (!target)
                return false;
            return !target.closest(IGNORED_MUTATION_SELECTOR);
        });
        if (relevant)
            schedule();
    });
    function startBodyMonitoring() {
        if (stopped || yielded)
            return;
        if (!bodyObserving && document.body) {
            observer.observe(document.body, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: [
                    'class',
                    'hidden',
                    'aria-hidden',
                    'data-conversation-id',
                    'data-cascade-id',
                    'data-conversation-title',
                    'data-cascade-title',
                    'data-model-label',
                ],
            });
            bodyObserving = true;
        }
        if (!poll) {
            // Polling also catches transcript appends with no renderer DOM change and missed SPA route events.
            poll = setInterval(() => {
                if (!document.hidden && !yielded)
                    refresh();
            }, 5000);
        }
    }
    function teardownActiveRing() {
        if (bodyObserving) {
            observer.disconnect();
            bodyObserving = false;
        }
        if (debounce) {
            clearTimeout(debounce);
            debounce = undefined;
        }
        if (poll) {
            clearInterval(poll);
            poll = undefined;
        }
        for (const state of states.values())
            state.ring.remove();
        states.clear();
        for (const ring of Array.from(document.querySelectorAll('[data-agy-context-ring]')))
            ring.remove();
        for (const parent of toolbarParents)
            parent.removeAttribute('data-agy-context-toolbar');
        toolbarParents.clear();
        for (const toolbar of Array.from(document.querySelectorAll('[data-agy-context-toolbar]'))) {
            toolbar.removeAttribute('data-agy-context-toolbar');
        }
    }
    function yieldToPowertools() {
        if (yielded)
            return;
        yielded = true;
        teardownActiveRing();
    }
    function resumeFromPowertools() {
        if (!yielded || stopped)
            return;
        yielded = false;
        startBodyMonitoring();
        if (!document.hidden)
            refresh(true);
    }
    function syncCoexistenceState() {
        if (stopped)
            return;
        const active = isPowertoolsRingActive();
        if (active && !yielded)
            yieldToPowertools();
        else if (!active && yielded)
            resumeFromPowertools();
    }
    const coexistenceObserver = new MutationObserver(() => syncCoexistenceState());
    if (document.documentElement) {
        coexistenceObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: [POWERTOOLS_RING_ATTR],
        });
    }
    const focus = () => {
        syncCoexistenceState();
        if (!yielded && !document.hidden)
            refresh(true);
    };
    const route = () => {
        syncCoexistenceState();
        if (!yielded && !document.hidden)
            refresh(true);
    };
    const onVisibilityChange = () => {
        if (document.hidden || stopped)
            return;
        syncCoexistenceState();
        if (!yielded)
            refresh(true);
    };
    window.addEventListener('focus', focus);
    window.addEventListener('popstate', route);
    window.addEventListener('hashchange', route);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', () => {
        stopped = true;
        coexistenceObserver.disconnect();
        teardownActiveRing();
        window.removeEventListener('focus', focus);
        window.removeEventListener('popstate', route);
        window.removeEventListener('hashchange', route);
        document.removeEventListener('visibilitychange', onVisibilityChange);
        style.remove();
    }, { once: true });
    if (isPowertoolsRingActive()) {
        yielded = true;
    }
    else {
        startBodyMonitoring();
        refresh();
    }
});
//# sourceMappingURL=contextUsagePreload.js.map