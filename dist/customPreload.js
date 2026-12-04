"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
/** Custom-model UI, appended to the vendor preload. Sandboxed preloads require Electron only. */
const electron_1 = require("electron");
const storageAPI = {
    getCustomModels: () => electron_1.ipcRenderer.invoke('storage:get-custom-models'),
    saveCustomModel: (model) => electron_1.ipcRenderer.invoke('storage:save-custom-model', model),
    setReasoningEffort: ({ name, provider, apiUrl, externalModelName, apiFormat }, effort) => electron_1.ipcRenderer.invoke('storage:set-model-reasoning-effort', { name, provider, apiUrl, externalModelName, apiFormat }, effort),
    deleteCustomModel: (name) => electron_1.ipcRenderer.invoke('storage:delete-custom-model', name),
    testModelConnection: (model) => electron_1.ipcRenderer.invoke('storage:test-model-connection', model),
    testModelGeneration: (model) => electron_1.ipcRenderer.invoke('storage:test-model-generation', model),
    getPresets: () => electron_1.ipcRenderer.invoke('storage:get-provider-presets'),
    discoverModels: (params) => electron_1.ipcRenderer.invoke('storage:discover-models', params),
    checkUpstreamUpdate: () => electron_1.ipcRenderer.invoke('storage:check-upstream-update'),
    openUpstreamUrl: (url) => electron_1.ipcRenderer.invoke('storage:open-upstream-url', url),
};
window.addEventListener('DOMContentLoaded', () => {
    let modelList = [];
    let renderVersion = 0;
    let searchTerm = '';
    let cancelModalOperation;
    const requireSuccess = (result) => {
        if (!result?.success)
            throw new Error(result?.error || 'The operation could not be completed.');
        return result;
    };
    const PICKER_CACHE_KEY = 'agy_custom_models_picker_cache_v1';
    const UI_PREFS_KEY = 'agy_custom_models_ui_prefs_v1';
    const PROVIDER_DISPLAY_LABELS = {
        openai: 'OpenAI',
        anthropic: 'Anthropic',
        google: 'Google Gemini',
        'google-cloudcode': 'Google Cloud Code',
        openrouter: 'OpenRouter',
        'workers-ai': 'Cloudflare Workers AI',
        together: 'Together AI',
        huggingface: 'Hugging Face',
        sambanova: 'SambaNova',
        siliconflow: 'SiliconFlow',
        novita: 'Novita AI',
        dashscope: 'Alibaba Cloud Model Studio',
        deepseek: 'DeepSeek',
        kimi: 'Moonshot / Kimi',
        fireworks: 'Fireworks AI',
        groq: 'Groq',
        mistral: 'Mistral',
        codestral: 'Codestral',
        cerebras: 'Cerebras',
        nvidia: 'NVIDIA NIM',
        minimax: 'MiniMax',
        opencode: 'OpenCode',
        zen: 'OpenCode Zen',
        'opencode-go': 'OpenCode Go',
        wafer: 'Wafer',
        zai: 'Z.AI',
        xai: 'xAI',
        ollama: 'Ollama',
        lmstudio: 'LM Studio',
        llamacpp: 'llama.cpp',
        vllm: 'vLLM',
        localai: 'LocalAI',
        tabby: 'TabbyAPI',
        textgen: 'Text Generation WebUI',
        litellm: 'LiteLLM',
        aphrodite: 'Aphrodite',
        custom: 'Custom Endpoint',
    };
    function formatProviderDisplayName(provider) {
        const raw = String(provider || 'custom').trim();
        if (!raw)
            return 'Custom Endpoint';
        const known = PROVIDER_DISPLAY_LABELS[raw.toLowerCase()];
        if (known)
            return known;
        return raw
            .split(/[-_\s]+/)
            .filter(Boolean)
            .map((part) => (/^[A-Z0-9]{2,}$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
            .join(' ');
    }
    function readUiPrefs() {
        const defaults = { showConfig: true, showDisabled: true, collapsedGroups: [] };
        try {
            const raw = window.localStorage?.getItem(UI_PREFS_KEY);
            if (!raw)
                return defaults;
            const parsed = JSON.parse(raw);
            return {
                showConfig: typeof parsed.showConfig === 'boolean' ? parsed.showConfig : true,
                showDisabled: typeof parsed.showDisabled === 'boolean' ? parsed.showDisabled : true,
                collapsedGroups: Array.isArray(parsed.collapsedGroups)
                    ? parsed.collapsedGroups.filter((value) => typeof value === 'string')
                    : [],
            };
        }
        catch {
            return defaults;
        }
    }
    function writeUiPrefs(prefs) {
        try {
            window.localStorage?.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
        }
        catch {
            /* ignore localStorage quota/privacy errors */
        }
    }
    function syncConfigToolsVisibility(section, showConfig) {
        section.dataset.configOpen = String(showConfig);
        const panel = document.getElementById('agy-config-tools-panel');
        if (panel)
            panel.hidden = !showConfig;
        for (const node of section.querySelectorAll('.agy-group-actions, .agy-row-secondary')) {
            node.hidden = !showConfig;
        }
    }
    function nativeSwitchRow(id, labelText, descriptionText, checked, onToggle) {
        const row = element('div', 'agy-control-row');
        row.id = `${id}-row`;
        const copy = element('div', 'agy-control-copy');
        const label = element('span', 'agy-control-label', labelText);
        label.id = `${id}-label`;
        const desc = element('span', 'agy-muted agy-control-desc', descriptionText);
        desc.id = `${id}-desc`;
        copy.append(label, desc);
        const toggle = element('button', 'agy-switch no-focus-ring');
        toggle.id = id;
        toggle.type = 'button';
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-checked', String(checked));
        toggle.setAttribute('aria-labelledby', label.id);
        toggle.setAttribute('aria-describedby', desc.id);
        const thumb = element('span', 'agy-switch-thumb');
        thumb.setAttribute('aria-hidden', 'true');
        toggle.append(thumb);
        toggle.addEventListener('click', () => {
            const next = toggle.getAttribute('aria-checked') !== 'true';
            toggle.setAttribute('aria-checked', String(next));
            onToggle(next);
        });
        row.append(copy, toggle);
        return { row, button: toggle, desc };
    }
    const NORMAL_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const STANDARD_DEFAULT_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
    const LEGACY_ANTHROPIC_PROVIDERS = new Set(['deepseek', 'kimi', 'fireworks', 'lmstudio', 'llamacpp']);
    const STATIC_ANTHROPIC_PROVIDERS = new Set(['anthropic', 'minimax', 'wafer', 'zai', ...LEGACY_ANTHROPIC_PROVIDERS]);
    const STATIC_GOOGLE_PROVIDERS = new Set(['google', 'google-cloudcode']);
    const THINKING_NAME_PATTERN = /thinking|reasoning|reasoner|(?:^|[^a-z0-9])(?:o[134]|r1|gpt-[5-9]|codex|gemini-(?:2\.5|[34])|qwen[-_]?3(?![.\d]))(?=$|[^a-z0-9])|opus-[45]|sonnet-[45]|claude-[45]|3-7|4-7|3\.7|4\.7/i;
    const IMAGE_NAME_PATTERN = /gpt-4o|gpt-4-turbo|claude|gemini|vision|llava|qwenvl|pixtral|yi-vision|cogvlm|kimi|moonshot/i;
    const DEEPSEEK_IMAGE_PATTERN = /(?:^|[\s/])(?:deepseek[-_ ]?vl2?|janus(?:[-_ ]?pro)?|deepseek-flash|deepseek-v4\.1-flash)(?=$|[-_:/\s])/i;
    const REASONING_EFFORT_DISPLAY = {
        '': 'Default',
        none: 'None',
        minimal: 'Minimal',
        low: 'Low',
        medium: 'Medium',
        high: 'High',
        xhigh: 'Extra High',
        max: 'Max',
        ultra: 'Ultra',
    };
    function isMaskedSecret(value) {
        return typeof value === 'string' && (value === '********' || /^\*{3,}$/.test(value));
    }
    function resolveModelApiFormat(model, presets) {
        const explicit = typeof model?.apiFormat === 'string' ? model.apiFormat.trim().toLowerCase() : '';
        if (explicit === 'openai' || explicit === 'anthropic' || explicit === 'google')
            return explicit;
        const provider = typeof model?.provider === 'string' ? model.provider.trim().toLowerCase() : '';
        if (LEGACY_ANTHROPIC_PROVIDERS.has(provider))
            return 'anthropic';
        const presetFormat = presets?.find((p) => p.id === provider)?.apiFormat?.trim().toLowerCase();
        if (presetFormat === 'openai' || presetFormat === 'anthropic' || presetFormat === 'google')
            return presetFormat;
        if (STATIC_ANTHROPIC_PROVIDERS.has(provider))
            return 'anthropic';
        if (STATIC_GOOGLE_PROVIDERS.has(provider))
            return 'google';
        return 'openai';
    }
    function isOpenRouterModel(model) {
        const provider = typeof model?.provider === 'string' ? model.provider.trim().toLowerCase() : '';
        if (provider === 'openrouter')
            return true;
        const url = typeof model?.apiUrl === 'string' ? model.apiUrl.trim() : '';
        return /^https:\/\/openrouter\.ai(?:\/|$)/i.test(url);
    }
    function reasoningEffortLabel(effort) {
        const value = typeof effort === 'string' ? effort.trim() : '';
        return REASONING_EFFORT_DISPLAY[value.toLowerCase()] || value || 'Default';
    }
    function reasoningEffortLevels(model, presets) {
        const declared = Array.isArray(model?.supportedReasoningEfforts) ? model.supportedReasoningEfforts : undefined;
        if (declared?.length) {
            return [...new Set(declared)].filter((value) => typeof value === 'string' && value.length > 0 && Object.prototype.hasOwnProperty.call(REASONING_EFFORT_DISPLAY, value));
        }
        const format = resolveModelApiFormat(model, presets);
        const allowMax = format === 'anthropic' || isOpenRouterModel(model);
        return Object.keys(REASONING_EFFORT_DISPLAY).filter((value) => value &&
            (STANDARD_DEFAULT_EFFORTS.has(value) ||
                (allowMax && value === 'max') ||
                model?.reasoningEffort === value ||
                model?.defaultReasoningEffort === value));
    }
    function reasoningOptions(model, presets) {
        const declared = Array.isArray(model?.supportedReasoningEfforts) ? model.supportedReasoningEfforts : undefined;
        const levels = reasoningEffortLevels(model, presets);
        return [
            [
                '',
                model?.defaultReasoningEffort
                    ? `Default (${reasoningEffortLabel(model.defaultReasoningEffort)})`
                    : 'Provider default',
            ],
            ...levels.map((value) => [value, value === 'none' && declared?.length ? 'Off' : reasoningEffortLabel(value)]),
        ];
    }
    function savedEffortLabel(model) {
        const current = model.reasoningEffort || model.defaultReasoningEffort;
        return current === 'none' && model.supportedReasoningEfforts?.length ? 'Off' : reasoningEffortLabel(current);
    }
    function renderReasoningLabel(value, trigger, model) {
        const label = savedEffortLabel(model);
        if (value.dataset.effortLabel !== label) {
            value.dataset.effortLabel = label;
            value.textContent = label;
        }
        if (trigger instanceof HTMLButtonElement) {
            trigger.setAttribute('aria-label', `Thinking effort for ${model.displayName || model.name}: ${label}`);
        }
        else {
            trigger.removeAttribute('aria-label');
        }
    }
    const NATIVE_CHEVRON_RIGHT_PATH = 'M517.85-480l-184-184L376-706.15L602.15-480L376-253.85L333.85-296l184-184Z';
    const NATIVE_CHECK_PATH = 'M382-339.38L727.54-684.92q8.92-8.92 20.88-9.12t21.27,9.12T779-663.54t-9.31,21.38l-362.38,363Q396.46-268.31 382-268.31t-25.31-10.85l-167-167q-8.92-8.92-8.81-21.19t9.42-21.58t21.38-9.31t21.38,9.31L382-339.38Z';
    const NATIVE_INFO_PATH = 'M450-290h60V-520H450v230Zm52.92-307.75q9.38-9.29 9.38-23.02t-9.29-23.02T480-653.07t-23.02,9.29t-9.29,23.02t9.38,23.02T480-588.46t22.92-9.29ZM480.07-100q-78.84,0-148.2-29.92T211.18-211.13T129.93-331.76T100-479.93t29.92-148.2t81.21-120.68t120.63-81.25T479.93-860t148.2,29.92t120.68,81.21t81.25,120.63T860-480.07t-29.92,148.2T748.87-211.18T628.24-129.93T480.07-100ZM480-160q134,0 227-93t93-227T707-707T480-800T253-707T160-480t93,227t227,93Zm0-320Z';
    function createNativeSvg(pathData, size = 14) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', String(size));
        svg.setAttribute('height', String(size));
        svg.setAttribute('viewBox', '0 -960 960 960');
        svg.setAttribute('fill', 'currentColor');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', pathData);
        svg.append(path);
        return svg;
    }
    function hasNativeAntigravityTheme() {
        const rootStyle = window.getComputedStyle(document.documentElement);
        const bodyStyle = document.body ? window.getComputedStyle(document.body) : null;
        const secondaryFg = rootStyle.getPropertyValue('--secondary-foreground').trim() ||
            bodyStyle?.getPropertyValue('--secondary-foreground').trim() ||
            '';
        const foreground = rootStyle.getPropertyValue('--foreground').trim() ||
            bodyStyle?.getPropertyValue('--foreground').trim() ||
            '';
        return Boolean(secondaryFg && foreground);
    }
    function isNativeMenuRowSelected(row) {
        if (row.getAttribute('aria-checked') === 'true' || row.hasAttribute('data-checked'))
            return true;
        if (row.classList.contains('text-foreground'))
            return true;
        if (row.querySelector(':scope > .ml-auto.shrink-0 svg, [data-testid="menu-item-check"]'))
            return true;
        const trailingIconSpans = Array.from(row.querySelectorAll(':scope > span')).filter((span) => !span.textContent?.trim() && Boolean(span.querySelector('svg')));
        return trailingIconSpans.length >= 2;
    }
    function findNativeEffortRow(menu, requireUnselected = false) {
        const effortGroupRows = Array.from(menu.querySelectorAll('[data-testid="model-selector-effort-group"]'))
            .map((el) => el.closest('[role="menuitem"], [role="menuitemradio"]'))
            .filter((row) => Boolean(row && !row.closest('.agy-reasoning-control, .agy-reasoning-panel')));
        const unselectedGroupRow = effortGroupRows.find((row) => !isNativeMenuRowSelected(row));
        if (unselectedGroupRow)
            return unselectedGroupRow;
        const popupRows = Array.from(menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')).filter((node) => !node.closest('.agy-reasoning-control, .agy-reasoning-panel') &&
            node.getAttribute('aria-haspopup') === 'menu' &&
            !/^(?:View\s+Usage|Main\s+Agent|Orchestrator)$/i.test(rowOriginalText(node).trim()));
        const unselectedPopupRow = popupRows.find((row) => !isNativeMenuRowSelected(row));
        if (unselectedPopupRow)
            return unselectedPopupRow;
        if (requireUnselected)
            return undefined;
        return effortGroupRows[0] || popupRows[0];
    }
    function cloneNativeSvg(source) {
        const svg = source.tagName.toLowerCase() === 'svg' ? source : source.querySelector('svg');
        if (!svg)
            return null;
        const clone = svg.cloneNode(true);
        clone.setAttribute('aria-hidden', 'true');
        clone.removeAttribute('id');
        clone.removeAttribute('data-testid');
        for (const descendant of clone.querySelectorAll('[id], [data-testid]')) {
            descendant.removeAttribute('id');
            descendant.removeAttribute('data-testid');
        }
        return clone;
    }
    function createChevronIcon(menu) {
        const nativeSubRow = findNativeEffortRow(menu) ||
            Array.from(menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')).find((node) => !node.closest('.agy-reasoning-control, .agy-reasoning-panel') &&
                (node.getAttribute('aria-haspopup') === 'menu' || /^View\s+Usage/i.test(rowOriginalText(node).trim())));
        const nativeSvgs = nativeSubRow ? Array.from(nativeSubRow.querySelectorAll('svg')) : [];
        const candidate = nativeSvgs[nativeSvgs.length - 1];
        const cloned = candidate ? cloneNativeSvg(candidate) : null;
        return cloned || createNativeSvg(NATIVE_CHEVRON_RIGHT_PATH, 14);
    }
    function createCheckIcon(menu) {
        const testIdCheck = Array.from(menu.querySelectorAll('[data-testid="menu-item-check"]')).find((node) => !node.closest('.agy-reasoning-control, .agy-reasoning-panel'));
        const clonedTestId = testIdCheck ? cloneNativeSvg(testIdCheck) : null;
        if (clonedTestId)
            return clonedTestId;
        const accessoryCheck = menu.querySelector('[data-agy-effort-accessory] svg');
        if (accessoryCheck && !accessoryCheck.closest('.agy-reasoning-control, .agy-reasoning-panel')) {
            const clonedAccessory = cloneNativeSvg(accessoryCheck);
            if (clonedAccessory)
                return clonedAccessory;
        }
        const nativeSelectedRow = Array.from(menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')).find((node) => {
            if (node.closest('.agy-reasoning-control, .agy-reasoning-panel'))
                return false;
            if (node.querySelector('.agy-reasoning-control'))
                return false;
            const hasPopup = node.getAttribute('aria-haspopup');
            if (hasPopup && hasPopup !== 'false')
                return false;
            const text = rowOriginalText(node).trim();
            if (/^(?:View\s+Usage|Main\s+Agent)$/i.test(text))
                return false;
            return Boolean(node.querySelector(':scope > .ml-auto.shrink-0 svg') || node.querySelector(':scope > svg:last-child'));
        });
        const nativeRowCheck = nativeSelectedRow?.querySelector(':scope > .ml-auto.shrink-0 svg') ||
            nativeSelectedRow?.querySelector(':scope > svg:last-child');
        if (nativeRowCheck) {
            const clonedRow = cloneNativeSvg(nativeRowCheck);
            if (clonedRow)
                return clonedRow;
        }
        const checkedRow = Array.from(menu.querySelectorAll('[aria-checked="true"]')).find((node) => !node.closest('.agy-reasoning-control, .agy-reasoning-panel'));
        const trailingWrap = checkedRow?.querySelector(':scope > .ml-auto.shrink-0');
        const trailingCheck = trailingWrap?.querySelector('svg');
        if (trailingCheck) {
            const clonedTrailing = cloneNativeSvg(trailingCheck);
            if (clonedTrailing)
                return clonedTrailing;
        }
        return createNativeSvg(NATIVE_CHECK_PATH, 14);
    }
    function findFirstTextLeafBefore(root, stopAt) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let current = walker.nextNode();
        while (current) {
            const el = current;
            if (el === stopAt)
                break;
            if (!el.children.length && (el.textContent || '').trim()) {
                return el;
            }
            current = walker.nextNode();
        }
        return null;
    }
    function sampleNativeMutedEffortStyle(menu) {
        const nativeSubRow = findNativeEffortRow(menu);
        if (!nativeSubRow)
            return {};
        const effortSpan = Array.from(nativeSubRow.querySelectorAll('span, div')).find((el) => !el.children.length &&
            /^(Minimal|Low|Medium|High|Extra High|Extra|XHigh|Max|Ultra|Off)$/i.test(el.textContent?.trim() || ''));
        if (!effortSpan)
            return {};
        const computed = window.getComputedStyle(effortSpan);
        const rowComputed = window.getComputedStyle(nativeSubRow);
        let effectiveOpacity = 1;
        for (let node = effortSpan; node && node !== nativeSubRow; node = node.parentElement) {
            const rawOpacity = Number(window.getComputedStyle(node).opacity);
            if (!Number.isNaN(rawOpacity)) {
                effectiveOpacity *= rawOpacity;
            }
        }
        const result = {};
        // Preserve color inheritance on custom rows unless the native effort label explicitly sets a distinct color.
        if (computed.color && rowComputed.color && computed.color !== rowComputed.color) {
            result.color = computed.color;
        }
        if (effectiveOpacity < 0.99) {
            result.opacity = String(Number(effectiveOpacity.toFixed(3)));
        }
        if (computed.fontSize)
            result.fontSize = computed.fontSize;
        if (computed.fontWeight)
            result.fontWeight = computed.fontWeight;
        if (computed.fontFamily)
            result.fontFamily = computed.fontFamily;
        if (computed.lineHeight)
            result.lineHeight = computed.lineHeight;
        if (computed.letterSpacing && computed.letterSpacing !== 'normal')
            result.letterSpacing = computed.letterSpacing;
        const nameLeaf = findFirstTextLeafBefore(nativeSubRow, effortSpan);
        if (nameLeaf) {
            const effortRect = effortSpan.getBoundingClientRect();
            const nameRect = nameLeaf.getBoundingClientRect();
            if (effortRect.width > 0 && nameRect.width > 0) {
                result.gapPx = Math.max(0, Math.min(20, Math.round(effortRect.left - nameRect.right)));
            }
        }
        return result;
    }
    function sampleNativeMenuTokens(menu, headerEl) {
        const tokens = {};
        const menuStyle = window.getComputedStyle(menu);
        const allRows = Array.from(menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')).filter((node) => !node.closest('.agy-reasoning-control, .agy-reasoning-panel') &&
            !node.querySelector('.agy-reasoning-control') &&
            !/^(?:View\s+Usage|Main\s+Agent)$/i.test(rowOriginalText(node).trim()));
        const unselectedRow = findNativeEffortRow(menu, true) ||
            allRows.find((node) => !isNativeMenuRowSelected(node) && node.getAttribute('aria-haspopup') === 'menu') ||
            allRows.find((node) => !isNativeMenuRowSelected(node));
        if (unselectedRow) {
            const rowStyle = window.getComputedStyle(unselectedRow);
            if (rowStyle.paddingTop && rowStyle.paddingTop !== '0px')
                tokens.itemPaddingTop = rowStyle.paddingTop;
            if (rowStyle.paddingRight && rowStyle.paddingRight !== '0px')
                tokens.itemPaddingRight = rowStyle.paddingRight;
            if (rowStyle.paddingBottom && rowStyle.paddingBottom !== '0px')
                tokens.itemPaddingBottom = rowStyle.paddingBottom;
            if (rowStyle.paddingLeft && rowStyle.paddingLeft !== '0px')
                tokens.itemPaddingLeft = rowStyle.paddingLeft;
            if (rowStyle.borderRadius && rowStyle.borderRadius !== '0px')
                tokens.itemBorderRadius = rowStyle.borderRadius;
            const firstLeaf = Array.from(unselectedRow.querySelectorAll('span, div')).find((el) => !el.children.length && (el.textContent || '').trim());
            const leafStyle = firstLeaf ? window.getComputedStyle(firstLeaf) : null;
            const rowHasOwnFontSize = Boolean(rowStyle.fontSize && rowStyle.fontSize !== menuStyle.fontSize);
            tokens.itemFontSize =
                (rowHasOwnFontSize ? rowStyle.fontSize : leafStyle?.fontSize || rowStyle.fontSize) || undefined;
            tokens.itemLineHeight =
                (rowHasOwnFontSize ? rowStyle.lineHeight : leafStyle?.lineHeight || rowStyle.lineHeight) || undefined;
            tokens.itemFontFamily = rowStyle.fontFamily || leafStyle?.fontFamily || undefined;
            tokens.itemFontWeight = rowStyle.fontWeight || leafStyle?.fontWeight || undefined;
            tokens.itemColor = rowStyle.color || leafStyle?.color || undefined;
        }
        const selectedRow = allRows.find((node) => isNativeMenuRowSelected(node));
        if (selectedRow) {
            const selStyle = window.getComputedStyle(selectedRow);
            const firstLeaf = Array.from(selectedRow.querySelectorAll('span, div')).find((el) => !el.children.length && (el.textContent || '').trim());
            const leafStyle = firstLeaf ? window.getComputedStyle(firstLeaf) : null;
            tokens.selectedColor = leafStyle?.color || selStyle.color || undefined;
        }
        if (headerEl) {
            const hStyle = window.getComputedStyle(headerEl);
            if (hStyle.fontSize)
                tokens.headerFontSize = hStyle.fontSize;
            if (hStyle.fontWeight)
                tokens.headerFontWeight = hStyle.fontWeight;
            if (hStyle.fontFamily)
                tokens.headerFontFamily = hStyle.fontFamily;
            if (hStyle.lineHeight)
                tokens.headerLineHeight = hStyle.lineHeight;
            if (hStyle.color)
                tokens.headerColor = hStyle.color;
            if (hStyle.opacity && hStyle.opacity !== '1')
                tokens.headerOpacity = hStyle.opacity;
        }
        return tokens;
    }
    function createInfoIcon(menu) {
        const allSvgs = Array.from(menu.querySelectorAll('svg')).filter((svg) => !svg.closest('.agy-reasoning-control, .agy-reasoning-panel'));
        const nativeBadgeInfo = allSvgs.find((svg) => {
            if (svg.closest('[data-tooltip-id]'))
                return true;
            const parent = svg.parentElement;
            return Boolean(parent && /\bNew\b/i.test(parent.textContent || ''));
        });
        const nativeCircleSvg = nativeBadgeInfo || allSvgs.find((svg) => Boolean(svg.querySelector('circle')));
        const cloned = nativeCircleSvg ? cloneNativeSvg(nativeCircleSvg) : null;
        if (cloned) {
            // Let .agy-reasoning-info inherit native muted/hover CSS tokens rather than freezing inline color.
            cloned.style.removeProperty('color');
            return cloned;
        }
        return createNativeSvg(NATIVE_INFO_PATH, 13);
    }
    function projectPickerModel(model) {
        return {
            name: model.name,
            displayName: model.displayName,
            provider: model.provider,
            apiUrl: model.apiUrl,
            externalModelName: model.externalModelName,
            apiFormat: model.apiFormat,
            enabled: model.enabled,
            supportsThinking: model.supportsThinking,
            thinkingBudget: typeof model.thinkingBudget === 'number' ? model.thinkingBudget : undefined,
            reasoningEffort: model.reasoningEffort,
            defaultReasoningEffort: model.defaultReasoningEffort,
            supportedReasoningEfforts: Array.isArray(model.supportedReasoningEfforts)
                ? model.supportedReasoningEfforts.filter((value) => typeof value === 'string')
                : undefined,
            nativeCatalogId: model.nativeCatalogId,
            nativeModelId: model.nativeModelId,
            nativePickerAvailable: model.nativePickerAvailable,
        };
    }
    function readPickerModelCache() {
        try {
            const raw = window.sessionStorage?.getItem(PICKER_CACHE_KEY);
            if (!raw)
                return [];
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed))
                return [];
            const valid = [];
            for (const item of parsed) {
                if (!item || typeof item !== 'object' || Array.isArray(item))
                    continue;
                const record = item;
                if (typeof record.name !== 'string' || !record.name.trim())
                    continue;
                if (typeof record.provider !== 'string' || typeof record.apiUrl !== 'string' || typeof record.externalModelName !== 'string')
                    continue;
                valid.push({
                    name: record.name,
                    displayName: typeof record.displayName === 'string' ? record.displayName : undefined,
                    provider: record.provider,
                    apiKey: '',
                    apiUrl: record.apiUrl,
                    externalModelName: record.externalModelName,
                    apiFormat: typeof record.apiFormat === 'string' ? record.apiFormat : undefined,
                    enabled: typeof record.enabled === 'boolean' ? record.enabled : undefined,
                    supportsThinking: typeof record.supportsThinking === 'boolean' ? record.supportsThinking : undefined,
                    thinkingBudget: typeof record.thinkingBudget === 'number' ? record.thinkingBudget : undefined,
                    reasoningEffort: typeof record.reasoningEffort === 'string' ? record.reasoningEffort : undefined,
                    defaultReasoningEffort: typeof record.defaultReasoningEffort === 'string' ? record.defaultReasoningEffort : undefined,
                    supportedReasoningEfforts: Array.isArray(record.supportedReasoningEfforts)
                        ? record.supportedReasoningEfforts.filter((value) => typeof value === 'string')
                        : undefined,
                    nativeCatalogId: typeof record.nativeCatalogId === 'string' ? record.nativeCatalogId : undefined,
                    nativeModelId: typeof record.nativeModelId === 'string' ? record.nativeModelId : undefined,
                    nativePickerAvailable: typeof record.nativePickerAvailable === 'boolean' ? record.nativePickerAvailable : undefined,
                });
            }
            return valid;
        }
        catch {
            return [];
        }
    }
    function writePickerModelCache(models) {
        try {
            const projected = models
                .filter((entry) => entry && entry.enabled !== false)
                .map((entry) => projectPickerModel(entry));
            window.sessionStorage?.setItem(PICKER_CACHE_KEY, JSON.stringify(projected));
        }
        catch {
            /* ignore sessionStorage quota/privacy errors */
        }
    }
    function syncPickerCache(models) {
        const enabled = models.filter((entry) => entry && entry.enabled !== false);
        const byName = new Map(enabled.map((entry) => [entry.name, entry]));
        for (const [name, label] of customCatalogLabels) {
            const entry = byName.get(name);
            const baseLabel = entry ? String(entry.displayName || entry.name).trim() : '';
            if (!entry || (label !== baseLabel && !label.startsWith(`${baseLabel} (`))) {
                customCatalogLabels.delete(name);
            }
        }
        customModelsCache.models = enabled;
        customModelsCache.ts = Date.now();
        writePickerModelCache(enabled);
        syncModelTriggerEffort(enabled);
    }
    function element(tag, className = '', text = '') {
        const node = document.createElement(tag);
        node.className = className;
        if (text)
            node.textContent = text;
        return node;
    }
    function setStatus(target, text, error = false) {
        target.textContent = text;
        target.className = `agy-status${error ? ' agy-error' : ''}`;
    }
    function statusNode() {
        const node = element('div', 'agy-status');
        node.setAttribute('role', 'status');
        node.setAttribute('aria-live', 'polite');
        return node;
    }
    function button(label, action, status, primary = false, size = 'sm') {
        const node = element('button', `agy-btn agy-button agy-button-${size}${primary ? ' agy-primary' : ''}`, label);
        node.type = 'button';
        node.addEventListener('click', async () => {
            // Fleet saves read and replace complete model records. Other settings
            // actions must not submit an older record while that transaction is pending.
            if (node.disabled || fleetBusy)
                return;
            node.disabled = true;
            try {
                await action();
            }
            catch (error) {
                const target = status || document.getElementById('agy-main-status');
                if (target)
                    setStatus(target, error instanceof Error ? error.message : String(error), true);
            }
            finally {
                node.disabled = false;
            }
        });
        return node;
    }
    function field(parent, title, id, value = '', type = 'text') {
        const label = element('label', 'agy-field');
        label.htmlFor = id;
        label.append(element('span', '', title));
        const input = element('input', 'no-focus-ring');
        input.id = id;
        input.type = type;
        input.value = value;
        input.autocomplete = 'off';
        label.append(input);
        parent.append(label);
        return input;
    }
    function selectField(parent, title, id, options, value) {
        const label = element('label', 'agy-field');
        label.htmlFor = id;
        label.append(element('span', '', title));
        const select = element('select', 'no-focus-ring');
        select.id = id;
        for (const [key, caption] of options) {
            const option = element('option', '', caption);
            option.value = key;
            select.append(option);
        }
        select.value = value;
        label.append(select);
        parent.append(label);
        return select;
    }
    function jsonField(parent, title, id, value) {
        const label = element('label', 'agy-field');
        label.htmlFor = id;
        label.append(element('span', '', title));
        const input = element('textarea', 'no-focus-ring');
        input.id = id;
        input.rows = 3;
        input.spellcheck = false;
        input.value = value ? JSON.stringify(value, null, 2) : '';
        input.placeholder = '{}';
        label.append(input);
        parent.append(label);
        return input;
    }
    function textAreaField(parent, title, id, value, placeholder) {
        const label = element('label', 'agy-field');
        label.htmlFor = id;
        label.append(element('span', '', title));
        const input = element('textarea', 'no-focus-ring');
        input.id = id;
        input.rows = 3;
        input.value = typeof value === 'string' ? value : '';
        input.placeholder = placeholder;
        label.append(input);
        parent.append(label);
        return input;
    }
    function readJson(input, title) {
        if (!input.value.trim())
            return undefined;
        try {
            const value = JSON.parse(input.value);
            if (!value || Array.isArray(value) || typeof value !== 'object')
                throw new Error();
            return value;
        }
        catch {
            throw new Error(`${title} must be a JSON object.`);
        }
    }
    function readNumber(input, title, minimum = 0) {
        if (!input.value.trim())
            return undefined;
        const value = Number(input.value);
        if (!Number.isSafeInteger(value) || value < minimum)
            throw new Error(`${title} must be a whole number of at least ${minimum}.`);
        return value;
    }
    function validUrl(value) {
        let url;
        try {
            url = new URL(value.trim());
        }
        catch {
            throw new Error('Enter a complete http:// or https:// API URL.');
        }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
            throw new Error('Use an HTTP or HTTPS URL. Enter credentials in the API key field.');
        return value.trim();
    }
    function installStyles() {
        if (document.getElementById('agy-manager-style'))
            return;
        const style = element('style');
        style.id = 'agy-manager-style';
        style.textContent = `
      #agy-custom-models-section,#agy-modal-overlay{font-family:var(--font-sans,inherit);font-size:var(--text-base,14px);line-height:var(--text-base--line-height,1.428571);font-weight:var(--font-weight-normal,400);color:var(--foreground,inherit);box-sizing:border-box}
      #agy-custom-models-section *,#agy-modal-overlay *{box-sizing:border-box}
      #agy-custom-models-section [hidden],#agy-modal-overlay [hidden]{display:none!important}
      #agy-custom-models-section{margin:16px 0 0;padding:0;border:none;border-radius:0;background:transparent;min-width:0;display:flex;flex-direction:column;gap:14px}
      .agy-section-header{display:flex;flex-direction:column;gap:4px}
      #agy-custom-models-section h2,#agy-custom-models-section h3{font-size:var(--text-base,14px);line-height:var(--text-base--line-height,1.428571);margin:0;color:var(--foreground,inherit);font-weight:var(--font-weight-medium,500);letter-spacing:-0.008em;--agy-gsf-wdth:94}
      #agy-modal-overlay h2{font-size:var(--text-lg,16px);line-height:var(--text-lg--line-height,1.5);margin:0;color:var(--foreground,inherit);font-weight:var(--font-weight-medium,500);letter-spacing:-0.015em}
      .agy-toolbar,.agy-actions,.agy-group-heading,.agy-row,.agy-row-top{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
      .agy-toolbar{justify-content:space-between;margin:0}
      .agy-section-subtitle{margin:0;color:var(--muted-foreground,#87888f);font-size:var(--text-sm,12px);line-height:var(--text-sm--line-height,1.333333);font-weight:var(--font-weight-normal,400)}
      .agy-actions{margin:0;gap:6px}
      #agy-custom-models-section>.agy-actions{margin:0}
      .agy-muted{margin:0;color:var(--muted-foreground,#87888f);font-size:var(--text-sm,12px);line-height:var(--text-sm--line-height,1.333333);font-weight:var(--font-weight-normal,400);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
      .agy-controls-card,.agy-group-card,.agy-update-card,.agy-empty-card{border:1px solid var(--card-border,var(--border,rgb(255 255 255 / 0.1)));border-radius:var(--radius-xl,12px);background:color-mix(in srgb,var(--card,#191919) 55%,transparent);overflow:hidden}
      .agy-control-row{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:10px 14px;border-top:1px solid var(--border,rgb(255 255 255 / 0.06))}
      .agy-controls-card>.agy-control-row:first-child{border-top:none}
      .agy-control-copy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}
      .agy-control-label{font-size:var(--text-base,14px);line-height:var(--text-base--line-height,1.428571);font-weight:var(--font-weight-normal,400);color:var(--foreground,inherit)}
      .agy-control-desc{font-size:var(--text-sm,12px);line-height:var(--text-sm--line-height,1.333333)}
      .agy-switch{appearance:none;position:relative;display:inline-flex;align-items:center;width:32px;height:18px;padding:0;border:none;border-radius:9999px;background-color:var(--secondary,rgb(255 255 255 / 0.14));cursor:pointer;flex-shrink:0;transition:background-color 150ms cubic-bezier(0.4,0,0.2,1)}
      .agy-switch[aria-checked="true"]{background-color:var(--primary,#2f71e3)}
      .agy-switch-thumb{display:inline-block;width:14px;height:14px;border-radius:9999px;background-color:#ffffff;box-shadow:0 1px 2px rgb(0 0 0 / 0.24);transform:translateX(2px);transition:transform 150ms cubic-bezier(0.4,0,0.2,1)}
      .agy-switch[aria-checked="true"] .agy-switch-thumb{transform:translateX(16px)}
      #agy-config-tools-panel{display:flex;flex-direction:column;gap:10px}
      .agy-tools-bar{padding:2px 0}
      #agy-custom-models-section[data-config-open="false"] .agy-group-actions,#agy-custom-models-section[data-config-open="false"] .agy-row-secondary{display:none!important}
      #agy-custom-models-content{display:flex;flex-direction:column;gap:14px}
      .agy-group{display:flex;flex-direction:column;gap:8px;margin:0;border-top:none;padding-top:0}
      .agy-group-heading{justify-content:space-between;align-items:flex-start;margin:0;gap:12px}
      .agy-group-header-info{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 220px}
      .agy-group-title-line{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      .agy-group-toggle{appearance:none;display:inline-flex;align-items:center;gap:6px;padding:0;margin:0;border:none;background:transparent;color:var(--foreground,inherit);cursor:pointer;text-align:left}
      .agy-group-chevron{color:var(--muted-foreground,#87888f);transition:transform 150ms cubic-bezier(0.4,0,0.2,1);transform:rotate(90deg);flex-shrink:0}
      .agy-group-toggle[aria-expanded="false"] .agy-group-chevron{transform:rotate(0deg)}
      .agy-group-endpoint{padding-left:22px}
      .agy-badge{display:inline-flex;align-items:center;padding:2px 7px;border-radius:9999px;border:1px solid var(--border,rgb(255 255 255 / 0.08));background:var(--secondary,rgb(255 255 255 / 0.075));color:var(--secondary-foreground,#bcbdc6);font-size:11px;line-height:1.2;font-weight:var(--font-weight-medium,500);font-variant-numeric:tabular-nums}
      .agy-group-count{color:var(--secondary-foreground,#bcbdc6)}
      .agy-empty-card{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 14px;flex-wrap:wrap}
      #agy-custom-models-content .agy-row{flex-direction:column;align-items:stretch;gap:8px;border:none;border-top:1px solid var(--border,rgb(255 255 255 / 0.06));border-radius:0;padding:12px 14px;margin:0;background:transparent;transition:background-color 150ms cubic-bezier(0.4,0,0.2,1)}
      .agy-update-card>.agy-row{justify-content:space-between;align-items:center;gap:8px 16px;border:none;border-radius:0;padding:10px 14px;margin:0;background:transparent}
      .agy-row-top{justify-content:space-between;align-items:flex-start;gap:10px 16px}
      .agy-group-card>.agy-row:first-child{border-top:none}
      .agy-row:hover{background:color-mix(in srgb,var(--foreground,currentColor) 2.5%,transparent)}
      #agy-modal-overlay .agy-row{border:1px solid var(--border,rgb(255 255 255 / 0.08));border-radius:var(--radius-lg,8px);padding:8px 12px;margin-top:8px;background:var(--muted,rgb(255 255 255 / 0.042))}
      .agy-row-info{flex:1 1 220px;min-width:150px;display:flex;flex-direction:column;gap:4px;overflow-wrap:anywhere}
      .agy-row-title{display:flex;align-items:center;gap:6px;font-size:var(--text-base,14px);font-weight:var(--font-weight-medium,500);line-height:var(--text-base--line-height,1.428571);color:var(--foreground,inherit)}
      .agy-row-name{font-weight:var(--font-weight-medium,500);color:inherit}
      .agy-row[data-enabled="false"] .agy-row-title{color:var(--muted-foreground,#87888f);font-weight:var(--font-weight-normal,400)}
      .agy-row[data-enabled="false"] .agy-row-name{font-weight:var(--font-weight-normal,400)}
      .agy-row-sub{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      .agy-row-id{font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:var(--text-sm,12px);line-height:var(--text-sm--line-height,1.333333);margin:0;color:var(--muted-foreground,#87888f)}
      .agy-row-meta{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
      .agy-pill{display:inline-flex;align-items:center;padding:1px 7px;border-radius:9999px;font-size:11px;line-height:1.35;font-weight:var(--font-weight-medium,500);border:1px solid var(--border,rgb(255 255 255 / 0.08));background:color-mix(in srgb,var(--secondary,rgb(255 255 255 / 0.075)) 75%,transparent);color:var(--secondary-foreground,#bcbdc6);font-variant-numeric:tabular-nums}
      .agy-pill-status[data-enabled="true"]{color:var(--success,#7aae66);border-color:color-mix(in srgb,var(--success,#7aae66) 28%,transparent);background:color-mix(in srgb,var(--success,#7aae66) 10%,transparent)}
      .agy-pill-accent{color:var(--primary,#2f71e3);border-color:color-mix(in srgb,var(--primary,#2f71e3) 30%,transparent);background:color-mix(in srgb,var(--primary,#2f71e3) 10%,transparent)}
      .agy-row-primary{flex-shrink:0}
      .agy-row-secondary{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-top:8px;border-top:1px solid color-mix(in srgb,var(--border,rgb(255 255 255 / 0.06)) 80%,transparent)}
      :where(#agy-custom-models-section,#agy-modal-overlay) .agy-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;font-family:var(--font-sans,inherit);font-size:var(--text-base,14px);font-weight:var(--font-weight-medium,500);line-height:var(--text-base--line-height,1.428571);height:28px;padding:0 10px;color:var(--secondary-foreground,#bcbdc6);background-color:var(--secondary,rgb(255 255 255 / 0.075));border:none;border-radius:var(--radius-md,6px);cursor:pointer;white-space:nowrap;user-select:none;transition:background-color 150ms cubic-bezier(0.4,0,0.2,1),color 150ms cubic-bezier(0.4,0,0.2,1),opacity 150ms cubic-bezier(0.4,0,0.2,1)}
      :where(#agy-custom-models-section,#agy-modal-overlay) .agy-btn.agy-button-xs{height:24px;padding:0 10px;font-size:var(--text-sm,12px);line-height:var(--text-sm--line-height,1.333333);gap:4px}
      :where(#agy-custom-models-section,#agy-modal-overlay) .agy-btn.agy-btn-ghost{background-color:transparent;border:1px solid var(--border,rgb(255 255 255 / 0.08));color:var(--muted-foreground,#87888f)}
      :where(#agy-custom-models-section,#agy-modal-overlay) .agy-btn.agy-btn-state-on{background-color:color-mix(in srgb,var(--success,#7aae66) 14%,transparent);color:var(--foreground,inherit)}
      .agy-row-secondary .agy-btn-danger{margin-left:auto}
      :where(#agy-custom-models-section,#agy-modal-overlay) .agy-btn:hover{color:var(--foreground,inherit);background-color:color-mix(in srgb,var(--foreground,currentColor) 11%,transparent)}
      :where(#agy-custom-models-section,#agy-modal-overlay) .agy-btn-danger:hover{color:var(--error,#de5555)!important;background-color:color-mix(in srgb,var(--error,#de5555) 14%,transparent)!important}
      :where(#agy-custom-models-section,#agy-modal-overlay) .agy-primary{background-color:var(--primary,#2f71e3);color:var(--primary-foreground,#ffffff);box-shadow:var(--shadow-sm,0 1px 2px rgb(0 0 0 / 0.1))}
      :where(#agy-custom-models-section,#agy-modal-overlay) .agy-primary:hover{background-color:var(--primary,#2f71e3);color:var(--primary-foreground,#ffffff);opacity:0.9}
      :where(#agy-custom-models-section,#agy-modal-overlay) .agy-btn:disabled{opacity:0.5;cursor:wait}
      #agy-custom-models-section :focus-visible:not(.no-focus-ring),#agy-modal-overlay :focus-visible:not(.no-focus-ring){outline:2px solid var(--nux-focus-ring,var(--focus-ring-color,color-mix(in srgb,var(--primary,#2f71e3) 45%,transparent)));outline-offset:2px}
      .agy-status{color:var(--success,#7aae66);font-size:var(--text-sm,12px);line-height:var(--text-sm--line-height,1.333333);margin-top:4px;white-space:pre-wrap;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}.agy-status:empty{display:none;margin:0}.agy-error{color:var(--error,#de5555)}
      .agy-update-card>.agy-row:first-child{border-top:none}
      .agy-update-banner{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin:0;padding:8px 14px;border:none;border-top:1px solid var(--border,rgb(255 255 255 / 0.06));border-radius:0;background:transparent;font-size:var(--text-sm,12px);line-height:var(--text-sm--line-height,1.333333)}
      .agy-update-banner:empty{display:none}
      .agy-update-banner[data-state="available"]{background:color-mix(in srgb,var(--primary,#2f71e3) 8%,transparent)}
      .agy-update-banner[data-state="error"]{background:color-mix(in srgb,var(--error,#de5555) 8%,transparent);color:var(--error,#de5555)}
      .agy-update-summary{display:flex;align-items:center;gap:8px;flex:1 1 240px;min-width:0}
      .agy-update-dot{width:6px;height:6px;border-radius:999px;flex-shrink:0;background:var(--success,#7aae66)}
      .agy-update-banner[data-state="available"] .agy-update-dot{background:var(--primary,#2f71e3)}
      .agy-update-banner[data-state="error"] .agy-update-dot{background:var(--error,#de5555)}
      .agy-update-sha{font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:var(--text-xs,11px);color:var(--muted-foreground,#87888f)}
      #agy-custom-models-section label.agy-field,#agy-modal-overlay label.agy-field{display:flex;flex-direction:column;gap:6px;margin-bottom:0;min-width:0;color:var(--muted-foreground,#87888f);font-size:var(--text-sm,12px);font-weight:var(--font-weight-medium,500);border-radius:0}
      #agy-modal-overlay label.agy-field{margin-bottom:12px}
      #agy-custom-models-section input,#agy-modal-overlay input,#agy-modal-overlay select,#agy-modal-overlay textarea{font-family:var(--font-sans,inherit);font-size:var(--text-sm,12px);line-height:var(--text-sm--line-height,1.333333);font-weight:var(--font-weight-normal,400);width:100%;height:32px;background-color:transparent;border:1px solid var(--border,rgb(255 255 255 / 0.08));border-radius:var(--radius-lg,8px);color:var(--foreground,inherit);padding:0 10px;min-width:0;transition:border-color 150ms ease,box-shadow 150ms ease}
      #agy-custom-models-section input:focus,#agy-custom-models-section select:focus,#agy-modal-overlay input:focus,#agy-modal-overlay select:focus,#agy-modal-overlay textarea:focus{outline:none;border-color:var(--primary,#2f71e3);box-shadow:0 0 0 1px var(--focus-ring-color,color-mix(in srgb,var(--primary,#2f71e3) 38%,transparent))}
      #agy-custom-models-section input::placeholder,#agy-modal-overlay input::placeholder{color:var(--placeholder,var(--muted-foreground,#87888f))}
      #agy-modal-overlay input,#agy-modal-overlay select,#agy-modal-overlay textarea{color:var(--foreground,#ffffff);background-color:var(--muted,rgb(255 255 255 / 0.042));border-color:var(--border,rgb(255 255 255 / 0.08))}
      #agy-modal-overlay select option{background-color:var(--card,#131317);color:var(--foreground,#ffffff)}
      #agy-modal-overlay textarea{height:auto;padding:8px 10px;font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);resize:vertical}
      #agy-modal-overlay input[type=checkbox]{width:auto;height:auto;accent-color:var(--primary,#2f71e3)}
      #agy-modal-overlay{position:fixed;inset:0;z-index:999999;background:var(--scrim,rgb(0 0 0 / 0.64));backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:20px;color:var(--foreground,#ffffff)}
      :where(#agy-modal-card){width:680px;max-width:100%;max-height:90vh;overflow:auto;background-color:var(--card,#131317);border:1px solid var(--border,rgb(255 255 255 / 0.08));border-radius:var(--radius-xl,12px);padding:16px;box-shadow:var(--shadow-lg,0 10px 15px -3px rgb(0 0 0 / 0.35))}
      .agy-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}.agy-discovery{max-height:240px;overflow:auto;margin:12px 0}
      .agy-choice{display:flex;gap:10px;align-items:center;padding:6px 0;overflow-wrap:anywhere}.agy-choice span{min-width:0}
      .agy-effort-field{display:flex;flex-direction:column;gap:6px;margin-bottom:12px;color:var(--muted-foreground,#87888f);font-size:var(--text-sm,12px);font-weight:var(--font-weight-medium,500)}
      .agy-effort-checks{display:flex;flex-wrap:wrap;gap:6px 12px}
      .agy-effort-check{display:inline-flex;align-items:center;gap:6px;color:var(--foreground,inherit);font-weight:var(--font-weight-normal,400);cursor:pointer}
      #agy-modal-overlay details{border:1px solid var(--border,rgb(255 255 255 / 0.08));border-radius:var(--radius-xl,12px);margin:12px 0;padding:10px 12px}#agy-modal-overlay summary{cursor:pointer;margin-bottom:8px;font-weight:var(--font-weight-medium,500)}
      .agy-fleet{margin:0;border:1px solid var(--border,rgb(255 255 255 / 0.06));border-radius:var(--radius-xl,12px);padding:12px;background:transparent;min-width:0}.agy-fleet-table{width:100%;border-collapse:separate;border-spacing:0 8px;text-align:left;table-layout:fixed}.agy-fleet-table td{padding:0}.agy-fleet-card{background:transparent;border:1px solid var(--border,rgb(255 255 255 / 0.06));border-radius:var(--radius-lg,8px);padding:12px;min-width:0}.agy-fleet-card-header{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.agy-fleet-card-header .agy-actions{margin:0}.agy-fleet-label{font-size:var(--text-base,14px);font-weight:var(--font-weight-medium,500);overflow-wrap:anywhere}.agy-fleet-pools{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:8px;margin-top:10px}.agy-fleet-pool{border:1px solid var(--border,rgb(255 255 255 / 0.06));border-radius:var(--radius-lg,8px);padding:10px 12px;background:transparent;min-width:0}.agy-fleet-pool .agy-actions{margin-bottom:0}.agy-fleet-account-state{margin-top:4px}.agy-pool-badge{display:inline-block;padding:2px 7px;border-radius:9999px;background:var(--secondary,rgb(255 255 255 / 0.075));color:var(--secondary-foreground,#bcbdc6);font-size:var(--text-xs,11px);font-weight:var(--font-weight-medium,500)}.agy-pool-preferred,.agy-plan-pro{color:var(--success,#7aae66)}.agy-pool-disabled{color:var(--error,#de5555)}.agy-fleet-quotas{display:grid;gap:8px;margin:10px 0}.agy-quota-group{display:grid;gap:6px}.agy-quota-group-title{font-size:var(--text-xs,11px);font-weight:var(--font-weight-medium,500);color:var(--secondary-foreground,#bcbdc6)}.agy-quota-bucket{min-width:0}.agy-quota-heading{display:flex;justify-content:space-between;gap:8px;font-size:var(--text-sm,12px);flex-wrap:wrap;font-variant-numeric:tabular-nums}.agy-quota-bucket progress{display:block;width:100%;height:6px;margin:4px 0;accent-color:var(--success,#7aae66)}.agy-quota-bucket[data-exhausted="true"] progress{accent-color:var(--error,#de5555)}.agy-quota-bucket[data-exhausted="true"] .agy-quota-value{color:var(--error,#de5555)}.agy-quota-reset{font-size:var(--text-xs,11px);color:var(--muted-foreground,#87888f)}.agy-fleet-fallback{display:flex;align-items:center;gap:8px;font-size:var(--text-sm,12px)}.agy-fleet-fallback input{width:auto!important;accent-color:var(--success,#7aae66)}.agy-fleet-details[hidden]{display:none}
      #agy-fleet-target-pool{font:inherit;color:inherit;background:var(--muted,rgb(255 255 255 / 0.042));border:1px solid var(--border,rgb(255 255 255 / 0.08));border-radius:var(--radius-lg,8px);padding:4px 8px;max-width:240px}#agy-fleet-target-pool option{background:var(--card,#131317);color:var(--foreground,#ffffff)}
      .agy-model-search-box{padding:4px 4px 6px}
      .agy-model-search-input{box-sizing:border-box;width:100%;font-family:var(--font-sans,inherit);font-size:var(--text-compact,13px);line-height:var(--text-compact--line-height,1.428571);color:var(--foreground,inherit);background:var(--muted,rgb(255 255 255 / 0.042));border:1px solid var(--border,rgb(255 255 255 / 0.08));border-radius:var(--radius-lg,8px);padding:5px 10px;outline:none;box-shadow:none;transition:border-color 150ms ease}
      .agy-model-search-input::placeholder{color:var(--placeholder,var(--muted-foreground,#87888f))}
      .agy-model-search-input:focus,.agy-model-search-input:focus-visible{outline:none;box-shadow:none;border-color:color-mix(in srgb,var(--foreground,#ffffff) 20%,transparent)}
      .agy-model-no-results{padding:6px 8px;color:var(--muted-foreground,#87888f);font-size:var(--text-sm,12px)}
      .agy-trigger-effort{opacity:0.7;font-weight:inherit}
      .agy-reasoning-control{display:inline-flex;align-items:center;flex:1 1 auto;min-width:0;margin-left:0;gap:6px;pointer-events:none}
      .agy-reasoning-value{flex:none;margin-left:0;font-size:var(--text-sm,12px);font-weight:var(--font-weight-normal,400);line-height:var(--text-sm--line-height,1.333333);color:inherit;opacity:0.7;white-space:nowrap;pointer-events:none}
      .flex[data-agy-reasoning-row]>:first-child{flex:0 1 auto;min-width:0;overflow:hidden}
      .flex[data-agy-reasoning-row]>.agy-reasoning-control{display:contents}
      .flex[data-agy-reasoning-row]>[data-agy-effort-accessory]{order:2;margin-inline-start:auto;display:inline-flex;align-items:center;justify-content:center}
      .flex[data-agy-reasoning-row]>.agy-reasoning-control>.agy-reasoning-trigger{order:2;margin-inline-start:auto}
      [data-agy-effort-selected="true"]>.agy-reasoning-control>.agy-reasoning-trigger{display:none}
      [data-agy-effort-selected="true"]:is(:hover,:focus,:focus-visible,:focus-within,[data-highlighted],[data-agy-effort-open="true"])>[data-agy-effort-accessory]{display:none!important}
      [data-agy-effort-selected="true"]:is(:hover,:focus,:focus-visible,:focus-within,[data-highlighted],[data-agy-effort-open="true"])>.agy-reasoning-control>.agy-reasoning-trigger{display:inline-flex!important}
      .agy-reasoning-trigger{appearance:none;display:inline-flex;align-items:center;justify-content:center;margin-left:auto;padding:0 0 0 4px;width:auto;height:14px;border:none;border-radius:4px;background:transparent;color:inherit;opacity:0.5;cursor:pointer;flex-shrink:0;pointer-events:auto;outline:none;transition:opacity 120ms ease}
      .agy-reasoning-trigger:hover,.agy-reasoning-trigger[aria-expanded="true"],.agy-reasoning-trigger[data-expanded="true"],.agy-reasoning-trigger:focus-visible{opacity:0.85}
      .agy-reasoning-trigger[aria-disabled="true"],.agy-reasoning-trigger[data-disabled="true"],.agy-reasoning-trigger:disabled,.agy-reasoning-option:disabled{opacity:.45;cursor:wait}
      .agy-reasoning-panel{box-sizing:border-box;position:fixed;inset:auto;margin:0;z-index:6000;display:flex;flex-direction:column;gap:1px;min-width:160px;max-width:224px;padding:4px;border:1px solid var(--glass-border,var(--border,rgb(255 255 255 / 0.085)));border-radius:10px;background-color:var(--glass,var(--card,#131317));color:var(--foreground,inherit);font-family:var(--font-sans,inherit);font-size:var(--text-compact,13px);line-height:var(--text-compact--line-height,1.428571);font-weight:var(--font-weight-normal,400);box-shadow:inset 0 1px 0 var(--glass-highlight,rgb(255 255 255 / 0.085)),var(--glass-shadow,0 4px 6px -1px rgb(0 0 0 / 0.25));outline:none;overflow:visible}
      .agy-reasoning-panel::before{content:"";position:absolute;top:0;bottom:0;width:10px}
      .agy-reasoning-panel[data-side="right"]::before{left:-10px}
      .agy-reasoning-panel[data-side="left"]::before{right:-10px}
      .agy-reasoning-header{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-shrink:0;padding:4px 8px;font-size:var(--text-sm,12px);font-weight:var(--font-weight-medium,500);line-height:var(--text-sm--line-height,1.333333);color:var(--muted-foreground,#87888f);user-select:none}
      .agy-reasoning-info{display:inline-flex;align-items:center;justify-content:center;width:13px;height:13px;flex-shrink:0;color:var(--muted-foreground,#87888f);cursor:default;transition:color 150ms ease}
      .agy-reasoning-info:hover{color:var(--foreground,#ffffff)}
      .agy-reasoning-options{display:flex;flex-direction:column;gap:1px;overflow-y:auto;min-height:0}
      .agy-reasoning-option{appearance:none;display:flex;align-items:center;justify-content:space-between;gap:6px;width:100%;box-sizing:border-box;font-family:inherit;font-size:var(--text-compact,1em);font-weight:var(--font-weight-normal,400);line-height:var(--text-compact--line-height,1.428571);color:var(--secondary-foreground,#bcbdc6);background:transparent;border:none;border-radius:var(--radius-md,6px);padding:4px 8px;cursor:pointer;text-align:left;white-space:nowrap;user-select:none;outline:none;transition:background-color 150ms cubic-bezier(0.4,0,0.2,1),color 150ms cubic-bezier(0.4,0,0.2,1)}
      .agy-reasoning-option:hover,.agy-reasoning-option:focus-visible{background-color:var(--secondary,rgb(255 255 255 / 0.075));color:var(--foreground,#ffffff)}
      .agy-reasoning-option[aria-checked="true"]{color:var(--foreground,#ffffff)}
      .agy-reasoning-check{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;margin-left:16px;flex-shrink:0;color:inherit;opacity:0}
      .agy-reasoning-check[data-selected="true"]{opacity:1}
      .agy-reasoning-error{flex-shrink:0;padding:4px 8px 2px;font-size:var(--text-sm,12px);color:var(--error,#de5555);overflow-wrap:anywhere}.agy-reasoning-error:empty{display:none}
      @media(max-width:600px){.agy-grid{grid-template-columns:1fr}:where(#agy-modal-card){padding:14px}.agy-row .agy-actions{width:100%}}
    `;
        document.head.append(style);
    }
    function openModal(title) {
        cancelModalOperation?.();
        cancelModalOperation = undefined;
        document.getElementById('agy-modal-overlay')?.remove();
        const previousFocus = document.activeElement;
        const overlay = element('div');
        overlay.id = 'agy-modal-overlay';
        const card = element('div', 'agy-dialog');
        card.id = 'agy-modal-card';
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.setAttribute('aria-labelledby', 'agy-modal-title');
        const header = element('div', 'agy-toolbar');
        const heading = element('h2', '', title);
        heading.id = 'agy-modal-title';
        const close = () => {
            if (!overlay.isConnected)
                return;
            cancelModalOperation?.();
            cancelModalOperation = undefined;
            overlay.remove();
            if (previousFocus?.isConnected)
                previousFocus.focus({ preventScroll: true });
        };
        header.append(heading, button('Close', close));
        const body = element('div');
        const status = statusNode();
        card.append(header, body, status);
        overlay.append(card);
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay)
                close();
        });
        overlay.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                close();
            }
            if (event.key !== 'Tab')
                return;
            const controls = Array.from(card.querySelectorAll('button:not(:disabled),input:not(:disabled),select,textarea,summary'));
            const first = controls[0], last = controls[controls.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
            }
            else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
            }
        });
        document.body.append(overlay);
        header.querySelector('button')?.focus();
        return { body, status, close };
    }
    function createGoogleAccountPanel(parent, initialAccounts, modelName) {
        let accounts = initialAccounts.map((account) => ({ ...account }));
        const locallyEdited = new Set();
        let accountOperationAttempt = 0;
        let accountOperationPending = false;
        const panel = element('details');
        panel.open = true;
        panel.append(element('summary', '', 'Google accounts'));
        panel.append(element('p', 'agy-muted', 'Add up to 50 accounts you own using Antigravity sign-in, your Desktop OAuth client, or a credential file. Save the model to retain changes. Existing secrets stay masked. Prepare account checks the Cloud Code project and may activate the available free tier.'));
        const list = element('div');
        list.id = 'agy-google-accounts-list';
        const editor = element('div');
        const status = statusNode();
        const randomId = () => `account-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const addAccount = (account) => {
            if (!account.id || (!account.refreshToken && !account.accessToken))
                throw new Error('An account needs an ID and a refresh token or access token.');
            if (account.refreshToken && !account.clientId)
                throw new Error('An OAuth client ID is required with a refresh token.');
            const index = accounts.findIndex((value) => value.id === account.id);
            if (index < 0) {
                if (accounts.length >= 50)
                    throw new Error('A model can contain at most 50 Google accounts.');
                accounts.push(account);
            }
            else
                accounts[index] = account;
            locallyEdited.add(account.id);
            renderAccounts();
        };
        function editAccount(account) {
            editor.replaceChildren();
            editor.append(element('h3', '', account ? 'Edit account' : 'Add account credentials'));
            const accountGrid = element('div', 'agy-grid');
            const id = field(accountGrid, 'Account ID', 'agy-account-id', account?.id || randomId());
            const label = field(accountGrid, 'Label', 'agy-account-label', account?.label || '');
            const clientId = field(accountGrid, 'Desktop OAuth client ID', 'agy-account-client-id', account?.clientId || '');
            const clientSecret = field(accountGrid, 'OAuth client secret (if required)', 'agy-account-client-secret', account?.clientSecret || '', 'password');
            const refresh = field(accountGrid, 'Refresh token', 'agy-account-refresh-token', account?.refreshToken || '', 'password');
            const access = field(accountGrid, 'Access token (optional with refresh token)', 'agy-account-access-token', account?.accessToken || '', 'password');
            const expires = field(accountGrid, 'Access token expiry (Unix milliseconds)', 'agy-account-expires-at', account?.expiresAt != null ? String(account.expiresAt) : '', 'number');
            const project = field(accountGrid, 'Cloud project (optional)', 'agy-account-project', account?.project || '');
            editor.append(accountGrid);
            const actions = element('div', 'agy-actions');
            actions.append(button('Apply account', () => {
                const accountId = id.value.trim();
                if (account && accountId !== account.id && accounts.some((value) => value.id === accountId))
                    throw new Error('That account ID already exists.');
                const updated = {
                    id: accountId,
                    label: label.value.trim(),
                    clientId: clientId.value.trim(),
                    clientSecret: clientSecret.value.trim(),
                    refreshToken: refresh.value.trim(),
                    accessToken: access.value.trim(),
                    expiresAt: readNumber(expires, 'Token expiry', 1),
                    project: project.value.trim(),
                    authMode: account?.authMode,
                    cloudCodeEndpoint: account?.cloudCodeEndpoint,
                    enabled: account?.enabled !== false,
                };
                // IDs bind masked secrets to their stored record, so changing an existing ID requires fresh credentials.
                if (account &&
                    accountId !== account.id &&
                    [updated.refreshToken, updated.accessToken, updated.clientSecret].some(isMaskedSecret))
                    throw new Error('Keep the account ID unchanged when using masked credentials.');
                addAccount(updated);
                if (account && accountId !== account.id)
                    accounts = accounts.filter((value) => value.id !== account.id);
                editor.replaceChildren();
                renderAccounts();
                setStatus(status, 'Account updated. Save the model to keep these changes.');
            }, status), button('Cancel account edit', () => editor.replaceChildren(), status));
            editor.append(actions);
        }
        function renderAccounts() {
            list.replaceChildren();
            if (!accounts.length)
                list.append(element('p', 'agy-muted', 'No Google accounts configured.'));
            for (const account of accounts) {
                const row = element('div', 'agy-row');
                const info = element('div', 'agy-row-info');
                info.append(element('strong', '', account.label || account.id), element('div', 'agy-muted', `${account.id} · ${account.enabled === false ? 'Disabled' : 'Enabled'}${account.project ? ` · ${account.project}` : ''}`));
                const actions = element('div', 'agy-actions');
                actions.append(button('Edit account', () => editAccount(account), status), button(account.enabled === false ? 'Enable account' : 'Disable account', () => {
                    account.enabled = account.enabled === false;
                    renderAccounts();
                }, status), button('Test account', async () => {
                    setStatus(status, 'Checking account access and quota…');
                    const result = await electron_1.ipcRenderer.invoke('storage:google-test-account', modelName && !locallyEdited.has(account.id)
                        ? { modelName, accountId: account.id }
                        : { account, ...(modelName ? { modelName } : {}) });
                    requireSuccess(result);
                    setStatus(status, result.message ||
                        (result.quota
                            ? `Account verified. Quota: ${JSON.stringify(result.quota)}`
                            : 'Account verified. Generation was not tested.'));
                }, status), button('Prepare account', async () => {
                    if (accountOperationPending)
                        throw new Error('Wait for the current Google account operation or cancel it.');
                    accountOperationPending = true;
                    const attempt = ++accountOperationAttempt;
                    const cancel = () => {
                        accountOperationAttempt++;
                        void electron_1.ipcRenderer.invoke('storage:google-login-cancel').catch(() => { });
                    };
                    cancelModalOperation = cancel;
                    try {
                        setStatus(status, 'Preparing account access and Cloud Code project…');
                        const result = await electron_1.ipcRenderer.invoke('storage:google-account-prepare', {
                            ...(modelName && !locallyEdited.has(account.id)
                                ? { modelName, accountId: account.id }
                                : { account, ...(modelName ? { modelName } : {}) }),
                            allowOnboard: true,
                        });
                        if (!panel.isConnected || accountOperationAttempt !== attempt)
                            return;
                        requireSuccess(result);
                        if (!accounts.some((value) => value.id === account.id))
                            return;
                        if (!result.account || result.account.id !== account.id)
                            throw new Error('Account preparation did not return the selected account.');
                        addAccount({ ...account, ...result.account });
                        setStatus(status, result.message ||
                            'Account prepared. Save the model to retain the project. Generation was not tested.');
                    }
                    finally {
                        accountOperationPending = false;
                        if (cancelModalOperation === cancel)
                            cancelModalOperation = undefined;
                    }
                }, status), button('Remove account', () => {
                    accounts = accounts.filter((value) => value.id !== account.id);
                    locallyEdited.delete(account.id);
                    renderAccounts();
                }, status));
                row.append(info, actions);
                list.append(row);
            }
        }
        const actions = element('div', 'agy-actions');
        actions.append(button('Add account', () => editAccount(), status), button('Pool status', async () => {
            const result = await electron_1.ipcRenderer.invoke('storage:google-pool-status');
            if (result?.success === false)
                requireSuccess(result);
            setStatus(status, JSON.stringify(result, null, 2));
        }, status));
        const login = element('details');
        login.append(element('summary', '', 'Sign in with Google'));
        const loginMode = selectField(login, 'Sign-in method', 'agy-google-login-auth-mode', [
            ['antigravity', 'Antigravity account'],
            ['custom', 'My Desktop OAuth client'],
        ], 'antigravity');
        const loginHelp = element('p', 'agy-muted');
        login.append(loginHelp);
        const loginLabel = field(login, 'Account label', 'agy-google-login-label');
        const loginClient = field(login, 'Desktop OAuth client ID', 'agy-google-login-client-id');
        const loginSecret = field(login, 'OAuth client secret (if required)', 'agy-google-login-client-secret', '', 'password');
        const updateLoginMode = () => {
            const native = loginMode.value === 'antigravity';
            loginClient.closest('label').hidden = native;
            loginSecret.closest('label').hidden = native;
            loginHelp.textContent = native
                ? 'Sign in through your browser using the installed Antigravity app’s OAuth client. This prepares your Cloud Code project and may activate the available free tier. A recognized Antigravity installation is required. Repeat for each account, then save the model. Generation must be tested separately.'
                : 'Enter a Desktop OAuth client from your Google Cloud project. Your project and account must have access to the configured Cloud Code service. Repeat Sign in with Google for each account, then save the model.';
        };
        loginMode.addEventListener('change', updateLoginMode);
        updateLoginMode();
        const loginActions = element('div', 'agy-actions');
        loginActions.append(button('Sign in with Google', async () => {
            const authMode = loginMode.value === 'custom' ? 'custom' : 'antigravity';
            if (authMode === 'custom' && !loginClient.value.trim())
                throw new Error('Enter your Desktop OAuth client ID.');
            if (accountOperationPending)
                throw new Error('Wait for the current Google account operation or cancel it.');
            accountOperationPending = true;
            const attempt = ++accountOperationAttempt;
            const cancel = () => {
                accountOperationAttempt++;
                void electron_1.ipcRenderer.invoke('storage:google-login-cancel').catch(() => { });
            };
            cancelModalOperation = cancel;
            for (const input of [loginMode, loginLabel, loginClient, loginSecret])
                input.disabled = true;
            setStatus(status, authMode === 'antigravity'
                ? 'Complete consent in your browser, then wait for account preparation. Browser login expires after two minutes.'
                : 'Complete consent in your browser. This login expires after two minutes.');
            try {
                const result = await electron_1.ipcRenderer.invoke('storage:google-login', {
                    authMode,
                    ...(authMode === 'custom'
                        ? { clientId: loginClient.value.trim(), clientSecret: loginSecret.value.trim() || undefined }
                        : {}),
                    label: loginLabel.value.trim() || undefined,
                });
                if (!panel.isConnected || accountOperationAttempt !== attempt)
                    return;
                requireSuccess(result);
                if (!result.account)
                    throw new Error('Google login did not return an account.');
                addAccount(result.account);
                loginSecret.value = '';
                setStatus(status, 'Account authorized. Save the model within 10 minutes to retain it; otherwise sign in again. Use Test account to check service access and quota, then Test generation to verify a model response.');
            }
            finally {
                accountOperationPending = false;
                for (const input of [loginMode, loginLabel, loginClient, loginSecret])
                    input.disabled = false;
                if (cancelModalOperation === cancel)
                    cancelModalOperation = undefined;
            }
        }, status), button('Cancel Google login', async () => {
            accountOperationAttempt++;
            requireSuccess(await electron_1.ipcRenderer.invoke('storage:google-login-cancel'));
            cancelModalOperation = undefined;
            setStatus(status, 'Google login cancelled.');
        }, status));
        login.append(loginActions);
        const importer = element('details');
        importer.append(element('summary', '', 'Import account credentials'));
        importer.append(element('p', 'agy-muted', 'Import your own authorized_user JSON, an account object, or an accounts array. Importing does not open a browser or make network requests.'));
        const accountJson = jsonField(importer, 'Account JSON', 'agy-google-account-json', undefined);
        const file = field(importer, 'Credential JSON file', 'agy-google-account-file', '', 'file');
        file.accept = '.json,application/json';
        file.addEventListener('change', async () => {
            try {
                const selected = file.files?.[0];
                if (!selected)
                    return;
                if (selected.size > 512 * 1024)
                    throw new Error('Account files must be smaller than 512 KB.');
                accountJson.value = await selected.text();
            }
            catch (error) {
                setStatus(status, String(error), true);
            }
        });
        importer.append(button('Import accounts', () => {
            let data;
            try {
                data = JSON.parse(accountJson.value);
            }
            catch {
                throw new Error('Account credentials must be valid JSON.');
            }
            const root = data;
            const values = Array.isArray(data) ? data : root?.accounts || root?.googleAccounts || [data];
            if (!Array.isArray(values) || !values.length || values.length + accounts.length > 50)
                throw new Error('Import between 1 and 50 accounts.');
            const incoming = values.map((value) => {
                if (!value || typeof value !== 'object' || Array.isArray(value))
                    throw new Error('Each account must be a JSON object.');
                const entry = value;
                const text = (key, alternate = key) => String(entry[key] || entry[alternate] || '');
                const account = {
                    id: text('id') || randomId(),
                    label: text('label', 'accountEmail') || 'Imported account',
                    refreshToken: text('refreshToken', 'refresh_token'),
                    accessToken: text('accessToken', 'access_token'),
                    clientId: text('clientId', 'client_id'),
                    clientSecret: text('clientSecret', 'client_secret'),
                    project: text('project', 'quota_project_id'),
                    ...(entry.authMode === 'custom' || entry.authMode === 'antigravity' ? { authMode: entry.authMode } : {}),
                    ...(entry.cloudCodeEndpoint ? { cloudCodeEndpoint: text('cloudCodeEndpoint') } : {}),
                    enabled: entry.enabled !== false,
                    ...(entry.expiresAt != null ? { expiresAt: Number(entry.expiresAt) } : {}),
                };
                if (!account.refreshToken && !account.accessToken)
                    throw new Error('An imported account must contain a refresh token or access token.');
                if (account.refreshToken && !account.clientId)
                    throw new Error('An imported refresh token requires its OAuth client ID.');
                return account;
            });
            for (const account of incoming)
                addAccount(account);
            accountJson.value = '';
            file.value = '';
            setStatus(status, `Imported ${incoming.length} accounts. Save the model to encrypt and retain them.`);
        }, status));
        panel.append(list, actions, editor, login, importer, status);
        parent.append(panel);
        renderAccounts();
        return () => accounts.map((account) => ({ ...account }));
    }
    const nonSettingsContent = '#agy-custom-models-section,#agy-modal-overlay,button,nav,[role="tablist"],article,[role="article"],pre,code,' +
        '[data-testid="conversation-view"],[data-testid="autoscroll-viewport"],[role="log"]';
    function isSettingsContent(node) {
        if (node.closest(nonSettingsContent))
            return false;
        for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
            if (ancestor.hidden || ancestor.getAttribute('aria-hidden') === 'true')
                return false;
            const style = window.getComputedStyle(ancestor);
            if (style.display === 'none' || style.visibility === 'hidden')
                return false;
        }
        return true;
    }
    function findRefreshButton(root) {
        return (Array.from(root.querySelectorAll('button')).find((node) => !node.closest('#agy-custom-models-section') &&
            isSettingsContent(node.parentElement || node) &&
            (node.textContent?.trim() === 'Refresh' ||
                /refresh quota/i.test(`${node.getAttribute('aria-label') || ''} ${node.title || ''}`))) || null);
    }
    async function modelsChanged() {
        const restore = captureScrollPosition(document.getElementById('agy-custom-models-section') || document.body);
        fleetEpoch++;
        quotaCache.clear();
        await renderCustomModelsList();
        const mount = findSettingsMount();
        if (mount)
            findRefreshButton(mount)?.click();
        restore();
    }
    function uniqueName(base) {
        let name = base, index = 2;
        while (modelList.some((model) => model.name === name))
            name = `${base}-${index++}`;
        return name;
    }
    function captureScrollPosition(node) {
        const positions = new Map();
        for (let parent = node; parent; parent = parent.parentElement)
            positions.set(parent, { top: parent.scrollTop, left: parent.scrollLeft });
        const scrollingElement = document.scrollingElement;
        if (scrollingElement && !positions.has(scrollingElement))
            positions.set(scrollingElement, { top: scrollingElement.scrollTop, left: scrollingElement.scrollLeft });
        return () => {
            for (const [element, position] of positions) {
                if (!element.isConnected)
                    continue;
                element.scrollTop = position.top;
                element.scrollLeft = position.left;
            }
        };
    }
    function openDeleteModelModal(model) {
        const { body, status, close } = openModal('Delete model');
        body.append(element('p', '', `Delete “${model.displayName || model.name}”?`), element('p', 'agy-muted', 'This removes the saved model configuration from this app.'));
        const actions = element('div', 'agy-actions');
        actions.append(button('Cancel', close), button('Delete model', async () => {
            const visibleRows = Array.from(document.querySelectorAll('#agy-custom-models-content [data-model-name]'));
            const deletedIndex = visibleRows.findIndex((row) => row.dataset.modelName === model.name);
            const adjacentNames = [...visibleRows.slice(deletedIndex + 1), ...visibleRows.slice(0, deletedIndex).reverse()]
                .map((row) => row.dataset.modelName);
            setStatus(status, 'Deleting model…');
            requireSuccess(await storageAPI.deleteCustomModel(model.name));
            // The user may have closed this dialog while storage was updating.
            const dialogStillOpen = body.isConnected;
            if (dialogStillOpen)
                close();
            const focusAfterClose = document.activeElement;
            await modelsChanged();
            if (dialogStillOpen && !document.getElementById('agy-modal-overlay') &&
                (document.activeElement === document.body || document.activeElement === focusAfterClose)) {
                const remainingRows = Array.from(document.querySelectorAll('#agy-custom-models-content [data-model-name]'));
                const adjacentRow = adjacentNames.map((name) => remainingRows.find((row) => row.dataset.modelName === name)).find(Boolean);
                const nextFocus = Array.from(adjacentRow?.querySelectorAll('button') || [])
                    .find((button) => button.textContent === 'Delete') || document.getElementById('agy-add-model');
                nextFocus?.focus({ preventScroll: true });
            }
        }, status, true));
        body.append(actions);
    }
    const quotaCache = new Map();
    let fleetEpoch = 0;
    let fleetBusy = false;
    let fleetError = '';
    let fleetCollapsed = false;
    let fleetTargetPool = '';
    try {
        fleetCollapsed = localStorage.getItem('agy_google_fleet_collapsed') === 'true';
    }
    catch { }
    let fleetRefreshing = false;
    let fleetTimer;
    function fleetMembers(models) {
        const members = [];
        for (const model of models) {
            if (model.provider !== 'google-cloudcode' || !Array.isArray(model.googleAccounts))
                continue;
            for (const account of model.googleAccounts) {
                if (!account?.id)
                    continue;
                members.push({ account, owner: model });
            }
        }
        return members;
    }
    function fleetAccounts(models) {
        const rows = new Map();
        for (const member of fleetMembers(models)) {
            const { owner, account } = member;
            const email = (account.email || quotaCache.get(quotaKey(owner, account))?.quota?.email)?.trim();
            // Only a known email identifies a shared account. Unknown memberships stay
            // separate, and grouping never replaces the original owner/account used by actions.
            const key = email ? `email:${email.toLowerCase()}` : `member:${owner.name}:${account.id}`;
            const row = rows.get(key);
            if (row)
                row.members.push(member);
            else
                rows.set(key, { identity: email || account.label || account.id, members: [member] });
        }
        return [...rows.values()];
    }
    function quotaKey(model, account) {
        return JSON.stringify([model.name, model.apiUrl, model.externalModelName, account.id, account.email, account.clientId, account.project, account.authMode, account.cloudCodeEndpoint]);
    }
    async function connectFleetAccount(modelName, replaceAccountId) {
        const { body, status, close } = openModal(replaceAccountId ? 'Reconnect Google account' : 'Add Google account');
        body.append(element('p', 'agy-muted', `Complete Google sign-in in your browser. The account is saved to ${modelName}.`));
        cancelModalOperation = () => { void electron_1.ipcRenderer.invoke('storage:google-login-cancel'); };
        setStatus(status, 'Waiting for Google sign-in…');
        try {
            const result = await electron_1.ipcRenderer.invoke('storage:google-login', { authMode: 'antigravity' });
            if (!body.isConnected)
                return;
            requireSuccess(result);
            if (!result.account)
                throw new Error('Google did not return an account.');
            requireSuccess(await electron_1.ipcRenderer.invoke('storage:google-link-account', { modelName, accountId: result.account.id, ...(replaceAccountId ? { replaceAccountId } : {}) }));
            quotaCache.clear();
            cancelModalOperation = undefined;
            close();
            await modelsChanged();
        }
        catch (error) {
            if (body.isConnected)
                setStatus(status, error instanceof Error ? error.message : String(error), true);
        }
    }
    function removeFleetAccount(account, modelName) {
        const { body, status, close } = openModal('Remove Google account');
        body.append(element('p', '', `Remove ${account.email || account.label || account.id} from ${modelName}? This model will be disabled if no enabled account remains. Other model pools and your IDE login are preserved.`));
        body.append(button('Remove account', async () => {
            requireSuccess(await electron_1.ipcRenderer.invoke('storage:google-remove-account', { modelName, accountId: account.id }));
            quotaCache.clear();
            close();
            await modelsChanged();
        }, status), button('Cancel', close));
    }
    async function runFleetAction(action) {
        if (fleetBusy)
            throw new Error('Wait for the current account change to finish.');
        fleetBusy = true;
        fleetError = '';
        renderGoogleFleet();
        const disabledStates = new Map();
        const roots = document.querySelectorAll('#agy-custom-models-section, #agy-modal-overlay');
        for (const root of roots) {
            for (const control of root.querySelectorAll('button,input,select,textarea')) {
                disabledStates.set(control, control.disabled);
                control.disabled = true;
            }
        }
        try {
            await action();
        }
        catch (error) {
            fleetError = error instanceof Error ? error.message : String(error);
            throw error;
        }
        finally {
            // Keep the lock until fresh records replace the old model/group closures.
            // The button helper also guards controls created during an async rerender.
            try {
                await modelsChanged();
            }
            finally {
                fleetBusy = false;
                for (const [control, wasDisabled] of disabledStates) {
                    if (control.isConnected)
                        control.disabled = wasDisabled;
                }
                renderGoogleFleet();
                void refreshFleetQuotas();
            }
        }
    }
    async function updateFleetAccounts(members, update, updateAvailability = false) {
        // Read current records and save each owner once. A card is a display grouping;
        // its members retain their original IDs, credentials, projects and endpoints.
        const current = await storageAPI.getCustomModels();
        for (const owner of current) {
            const selected = new Set(members.filter((m) => m.owner.name === owner.name).map((m) => m.account.id));
            if (!selected.size || !Array.isArray(owner.googleAccounts))
                continue;
            const accounts = owner.googleAccounts;
            const updated = accounts.map((account) => selected.has(account.id) ? update(account) : account);
            const hadEnabled = accounts.some((account) => account.enabled !== false);
            const hasEnabled = updated.some((account) => account.enabled !== false);
            requireSuccess(await storageAPI.saveCustomModel({
                ...owner,
                googleAccounts: updated,
                ...(updateAvailability ? { enabled: hasEnabled ? (hadEnabled ? owner.enabled : true) : false } : {}),
            }));
        }
    }
    function editFleetLabel(identity, members) {
        const { body, status, close } = openModal('Edit account label');
        body.append(element('p', 'agy-muted', `Update the label for ${identity}. Use a model pool's account editor to change its credentials or project.`));
        const label = field(body, 'Account label', 'agy-fleet-account-label', members[0]?.account.label || '');
        body.append(button('Save account label', async () => {
            await runFleetAction(() => updateFleetAccounts(members, (account) => ({ ...account, label: label.value.trim() })));
            close();
        }, status, true), button('Cancel', close));
    }
    function removeFleetMemberships(identity, members) {
        const { body, status, close } = openModal('Remove account from fleet');
        body.append(element('p', '', `Remove ${identity} from ${members.length} assigned model pool${members.length === 1 ? '' : 's'}?`), element('p', 'agy-muted', 'Model definitions and other accounts are preserved. Pools without enabled accounts will be disabled.'));
        body.append(button('Remove from all pools', async () => {
            await runFleetAction(async () => {
                for (const { owner, account } of members) {
                    requireSuccess(await electron_1.ipcRenderer.invoke('storage:google-remove-account', { modelName: owner.name, accountId: account.id }));
                }
            });
            close();
        }, status), button('Cancel', close));
    }
    function relativeQuotaReset(value) {
        const diff = Date.parse(value) - Date.now();
        if (!Number.isFinite(diff))
            return '';
        if (diff <= 0)
            return 'Reset due · refresh quota';
        const minutes = Math.ceil(diff / 60000);
        if (minutes >= 1440)
            return `Resets in ${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
        if (minutes >= 60)
            return `Resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
        return `Resets in ${minutes}m`;
    }
    function renderPoolQuota(quota, cached) {
        if (cached?.quota?.planTier) {
            const tier = cached.quota.planTier;
            quota.append(element('span', `agy-pool-badge${/\bpro\b/i.test(tier) ? ' agy-plan-pro' : ''}`, tier));
        }
        if (cached?.error) {
            quota.append(element('div', 'agy-status agy-error', cached.error));
            return;
        }
        if (!cached) {
            quota.append(element('span', 'agy-muted', 'Loading quota…'));
            return;
        }
        // The flat snapshot contains every parsed bucket, including groups. Never
        // deduplicate across projects, model pools, or distinct model buckets.
        const buckets = cached.quota?.buckets || [];
        if (!buckets.length) {
            quota.append(element('span', 'agy-muted', 'Quota unavailable — Google returned no buckets.'));
            return;
        }
        const groups = new Map();
        for (const bucket of buckets) {
            const title = bucket.groupName || 'Reported quota';
            groups.set(title, [...(groups.get(title) || []), bucket]);
        }
        for (const [title, buckets] of groups) {
            const group = element('div', 'agy-quota-group');
            group.append(element('div', 'agy-quota-group-title', title));
            for (const bucket of buckets) {
                const block = element('div', 'agy-quota-bucket');
                const fraction = bucket.remainingFraction;
                const known = typeof fraction === 'number' && Number.isFinite(fraction);
                block.dataset.exhausted = String(known && fraction <= 0);
                const title = bucket.displayName || { weekly: 'Weekly limit', five_hour: 'Five-hour limit', daily: 'Daily limit' }[bucket.id] || bucket.id;
                const heading = element('div', 'agy-quota-heading');
                heading.append(element('span', 'agy-muted', title), element('span', 'agy-quota-value', known ? `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}% remaining` : 'Remaining quota unknown'));
                block.append(heading);
                if (known) {
                    const progress = element('progress');
                    progress.max = 1;
                    progress.value = Math.max(0, Math.min(1, fraction));
                    progress.setAttribute('aria-label', `${bucket.groupName || ''} ${title} remaining quota`.trim());
                    block.append(progress);
                }
                if (bucket.resetTime) {
                    const text = relativeQuotaReset(bucket.resetTime);
                    if (text) {
                        const reset = element('div', 'agy-quota-reset', text);
                        reset.title = new Date(bucket.resetTime).toLocaleString();
                        block.append(reset);
                    }
                }
                group.append(block);
            }
            quota.append(group);
        }
    }
    async function refreshFleetQuotas(force = false) {
        if (fleetRefreshing || fleetBusy)
            return;
        const container = document.getElementById('agy-google-account-pool-section');
        if (!container?.isConnected || container.hidden)
            return;
        const members = fleetMembers(modelList).filter(({ owner, account }) => force || Date.now() - (quotaCache.get(quotaKey(owner, account))?.at || 0) >= 120000);
        if (!members.length)
            return;
        const epoch = fleetEpoch;
        fleetRefreshing = true;
        renderGoogleFleet();
        try {
            // A small sequential queue avoids a login or quota request burst on large fleets.
            for (const { account, owner } of members) {
                if (!container.isConnected || fleetEpoch !== epoch || fleetBusy)
                    break;
                const key = quotaKey(owner, account);
                if (!force && Date.now() - (quotaCache.get(key)?.at || 0) < 120000)
                    continue;
                try {
                    const result = await electron_1.ipcRenderer.invoke('storage:google-test-account', { modelName: owner.name, accountId: account.id });
                    requireSuccess(result);
                    if (fleetEpoch === epoch)
                        quotaCache.set(key, { quota: result.quota, at: Date.now() });
                }
                catch (error) {
                    if (fleetEpoch === epoch)
                        quotaCache.set(key, { error: error instanceof Error ? error.message : String(error), at: Date.now() });
                }
            }
        }
        finally {
            fleetRefreshing = false;
            if (container.isConnected)
                renderGoogleFleet();
            if (fleetEpoch !== epoch)
                void refreshFleetQuotas();
        }
    }
    function renderGoogleFleet() {
        const container = document.getElementById('agy-google-account-pool-section');
        if (!container)
            return;
        const restoreScroll = captureScrollPosition(container);
        const rows = fleetAccounts(modelList);
        const hasGoogleModels = modelList.some((model) => model.provider === 'google-cloudcode');
        container.hidden = !hasGoogleModels;
        if (!hasGoogleModels) {
            container.replaceChildren();
            restoreScroll();
            return;
        }
        const keys = new Set(fleetMembers(modelList).map(({ account, owner }) => quotaKey(owner, account)));
        for (const key of quotaCache.keys())
            if (!keys.has(key))
                quotaCache.delete(key);
        const header = element('div', 'agy-toolbar');
        const collapse = button(`${fleetCollapsed ? '▸' : '▾'} Google account fleet · ${rows.length} account${rows.length === 1 ? '' : 's'}`, () => {
            fleetCollapsed = !fleetCollapsed;
            try {
                localStorage.setItem('agy_google_fleet_collapsed', String(fleetCollapsed));
            }
            catch { }
            renderGoogleFleet();
            document.getElementById('agy-fleet-collapse')?.focus({ preventScroll: true });
        });
        collapse.id = 'agy-fleet-collapse';
        collapse.setAttribute('aria-expanded', String(!fleetCollapsed));
        collapse.setAttribute('aria-controls', 'agy-fleet-details');
        header.append(collapse);
        const actions = element('div', 'agy-actions');
        const targetPool = element('select', 'no-focus-ring');
        targetPool.id = 'agy-fleet-target-pool';
        targetPool.setAttribute('aria-label', 'Pool for new Google account');
        for (const model of modelList.filter((model) => model.provider === 'google-cloudcode')) {
            const option = element('option', '', model.displayName || model.name);
            option.value = model.name;
            targetPool.append(option);
        }
        if (Array.from(targetPool.options).some((option) => option.value === fleetTargetPool))
            targetPool.value = fleetTargetPool;
        targetPool.onchange = () => { fleetTargetPool = targetPool.value; };
        actions.append(targetPool);
        const add = button('+ Add Account', () => connectFleetAccount(targetPool.value));
        add.id = 'agy-pool-add-account-btn';
        const refresh = button(fleetRefreshing ? 'Refreshing quotas…' : 'Refresh quotas', () => refreshFleetQuotas(true));
        refresh.id = 'agy-fleet-refresh';
        refresh.disabled = fleetRefreshing;
        actions.append(add, refresh);
        header.append(actions);
        const wrap = element('div', 'agy-fleet-details');
        wrap.id = 'agy-fleet-details';
        wrap.hidden = fleetCollapsed;
        const fallback = element('label', 'agy-fleet-fallback');
        const fallbackInput = element('input', 'no-focus-ring');
        fallbackInput.type = 'checkbox';
        fallbackInput.id = 'agy-fleet-native-failover';
        const googleModels = modelList.filter((model) => model.provider === 'google-cloudcode');
        const enabledFallbacks = googleModels.filter((model) => model.googlePool?.nativeFailoverEnabled === true).length;
        fallbackInput.checked = enabledFallbacks > 0;
        fallbackInput.indeterminate = enabledFallbacks > 0 && enabledFallbacks < googleModels.length;
        fallback.append(fallbackInput, element('span', '', 'Native Google request fallback'), element('span', 'agy-muted', fallbackInput.indeterminate ? 'Some pools enabled' : fallbackInput.checked ? 'Enabled' : 'Disabled'));
        fallbackInput.addEventListener('change', async () => {
            const enabled = fallbackInput.checked;
            try {
                await runFleetAction(async () => {
                    for (const model of await storageAPI.getCustomModels()) {
                        if (model.provider !== 'google-cloudcode')
                            continue;
                        requireSuccess(await storageAPI.saveCustomModel({
                            ...model, googlePool: { ...(model.googlePool || {}), nativeFailoverEnabled: enabled },
                        }));
                    }
                });
            }
            catch { /* runFleetAction displays the persisted result and error. */ }
        });
        wrap.append(fallback, element('p', 'agy-muted', 'Each model pool keeps its own credentials, project and reported quotas. Preferred accounts are used when eligible; unknown limits are not available credit.'));
        const table = element('table', 'agy-fleet-table');
        table.setAttribute('aria-label', 'Google account fleet');
        const tbody = element('tbody');
        for (const { identity: accountIdentity, members } of rows) {
            const row = element('tr');
            row.dataset.accountIdentity = accountIdentity;
            const cell = element('td');
            const card = element('article', 'agy-fleet-card');
            const cardHeader = element('div', 'agy-fleet-card-header');
            const identity = element('div');
            identity.append(element('div', 'agy-fleet-label', accountIdentity), element('div', 'agy-muted', `${members.length} model pool${members.length === 1 ? '' : 's'}`));
            const labels = [...new Set(members.map(({ account }) => account.label?.trim()).filter((label) => !!label && label !== accountIdentity))];
            if (labels.length)
                identity.append(element('div', 'agy-muted', labels.join(' · ')));
            const activeCount = members.filter(({ account }) => account.enabled !== false).length;
            identity.append(element('span', `agy-fleet-account-state agy-pool-badge${activeCount === 0 ? ' agy-pool-disabled' : ''}`, activeCount === 0 ? 'Disabled' : activeCount === members.length ? 'Enabled' : 'Partially enabled'));
            const accountActions = element('div', 'agy-actions agy-fleet-account-actions');
            accountActions.append(button(activeCount ? 'Disable account' : 'Enable account', async () => {
                await runFleetAction(() => updateFleetAccounts(members, (account) => ({ ...account, enabled: activeCount === 0 }), true));
            }), button('Edit label', () => editFleetLabel(accountIdentity, members)), button('Remove from fleet', () => removeFleetMemberships(accountIdentity, members)));
            cardHeader.append(identity, accountActions);
            card.append(cardHeader);
            const pools = element('div', 'agy-fleet-pools');
            for (const { account, owner } of members) {
                const cached = quotaCache.get(quotaKey(owner, account));
                const pool = element('section', 'agy-fleet-pool');
                pool.setAttribute('role', 'group');
                pool.setAttribute('aria-label', `${owner.displayName || owner.name} account ${account.id}`);
                pool.dataset.modelName = owner.name;
                pool.dataset.accountId = account.id;
                const poolHeading = element('div', 'agy-group-heading');
                const poolIdentity = element('div');
                poolIdentity.append(element('h3', '', owner.displayName || owner.name), element('div', 'agy-muted', [owner.name, `Account: ${account.id}`, account.project ? `Project: ${account.project}` : ''].filter(Boolean).join(' · ')));
                const preferred = owner.googlePool?.preferredAccountId === account.id;
                const enabled = owner.enabled !== false && account.enabled !== false;
                poolHeading.append(poolIdentity, element('span', `agy-pool-badge${preferred ? ' agy-pool-preferred' : ''}`, !enabled ? 'Disabled' : preferred ? 'Preferred' : 'Automatic'));
                pool.append(poolHeading);
                const quota = element('div', 'agy-fleet-quotas');
                renderPoolQuota(quota, cached);
                const rowActions = element('div', 'agy-actions');
                const choose = button(preferred ? 'Automatic' : 'Use preferred', async () => {
                    await runFleetAction(async () => {
                        requireSuccess(await electron_1.ipcRenderer.invoke('storage:google-select-account', { modelName: owner.name, ...(preferred ? {} : { accountId: account.id }) }));
                    });
                });
                choose.disabled = !enabled;
                rowActions.append(choose, account.authMode === 'antigravity' ? button('Reconnect', () => connectFleetAccount(owner.name, account.id)) : button('Edit account', () => openModelModal(owner)), button('Remove', () => removeFleetAccount(account, owner.name)));
                pool.append(quota, rowActions);
                pools.append(pool);
            }
            card.append(pools);
            cell.append(card);
            row.append(cell);
            tbody.append(row);
        }
        table.append(tbody);
        wrap.append(table);
        const status = statusNode();
        setStatus(status, fleetError || (fleetRefreshing ? 'Checking each model pool’s quota…' : ''), !!fleetError);
        container.setAttribute('aria-busy', String(fleetBusy || fleetRefreshing));
        container.replaceChildren(header, status, wrap);
        if (fleetBusy) {
            for (const control of container.querySelectorAll('button,input,select')) {
                if (control !== collapse)
                    control.disabled = true;
            }
        }
        restoreScroll();
    }
    async function renderCustomModelsList() {
        const target = document.getElementById('agy-custom-models-content');
        if (!target)
            return;
        const version = ++renderVersion;
        try {
            const models = await storageAPI.getCustomModels();
            if (version !== renderVersion || !target.isConnected)
                return;
            const restoreScroll = captureScrollPosition(target);
            modelList = models;
            syncPickerCache(models);
            renderGoogleFleet();
            void refreshFleetQuotas();
            const prefs = readUiPrefs();
            const sectionEl = document.getElementById('agy-custom-models-section');
            if (sectionEl)
                sectionEl.dataset.configOpen = String(prefs.showConfig);
            const content = document.createDocumentFragment();
            const groups = new Map();
            let hiddenDisabledCount = 0;
            let matchingCount = 0;
            for (const model of models) {
                if (searchTerm &&
                    !`${model.displayName} ${model.name} ${model.externalModelName} ${model.provider}`
                        .toLowerCase()
                        .includes(searchTerm))
                    continue;
                matchingCount++;
                if (!prefs.showDisabled && model.enabled === false) {
                    hiddenDisabledCount++;
                    continue;
                }
                const key = `${model.provider}\n${model.apiUrl}`;
                groups.set(key, [...(groups.get(key) || []), model]);
            }
            const disabledDesc = document.getElementById('agy-toggle-disabled-desc');
            if (disabledDesc) {
                disabledDesc.textContent =
                    !prefs.showDisabled && hiddenDisabledCount > 0
                        ? `Display disabled presets and inactive provider groups · ${hiddenDisabledCount} hidden`
                        : 'Display disabled presets and inactive provider groups';
            }
            if (!groups.size) {
                if (!prefs.showDisabled && hiddenDisabledCount > 0) {
                    const emptyCard = element('div', 'agy-card agy-empty-card');
                    emptyCard.id = 'agy-disabled-empty-state';
                    emptyCard.append(element('p', 'agy-muted', `${hiddenDisabledCount} disabled model${hiddenDisabledCount === 1 ? '' : 's'} hidden.`), button('Show all models', () => {
                        const nextPrefs = { ...readUiPrefs(), showDisabled: true };
                        writeUiPrefs(nextPrefs);
                        const disabledBtn = document.getElementById('agy-toggle-disabled');
                        disabledBtn?.setAttribute('aria-checked', 'true');
                        void renderCustomModelsList();
                    }, undefined, false, 'xs'));
                    content.append(emptyCard);
                }
                else {
                    content.append(element('p', 'agy-muted', matchingCount || models.length
                        ? 'No models match this search.'
                        : 'Add a provider model, discover a local server, or import a configuration to get started.'));
                }
            }
            const orderedGroups = [...groups.entries()].sort(([, a], [, b]) => {
                const aHasEnabled = a.some((entry) => entry.enabled !== false) ? 0 : 1;
                const bHasEnabled = b.some((entry) => entry.enabled !== false) ? 0 : 1;
                return aHasEnabled - bHasEnabled;
            });
            let groupIndex = 0;
            for (const [groupKey, groupModels] of orderedGroups) {
                const first = groupModels[0];
                const groupCardId = `agy-group-card-${groupIndex++}`;
                const group = element('section', 'agy-group');
                group.dataset.groupKey = groupKey;
                const header = element('div', 'agy-group-heading');
                const heading = element('div', 'agy-group-header-info');
                const enabledCount = groupModels.filter((model) => model.enabled !== false).length;
                const isCollapsed = prefs.collapsedGroups.includes(groupKey);
                const titleLine = element('div', 'agy-group-title-line');
                const toggleBtn = element('button', 'agy-group-toggle no-focus-ring');
                toggleBtn.type = 'button';
                toggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
                toggleBtn.setAttribute('aria-controls', groupCardId);
                const chevron = createNativeSvg(NATIVE_CHEVRON_RIGHT_PATH, 16);
                chevron.classList.add('agy-group-chevron');
                const groupTitle = element('h3', 'agy-group-name', formatProviderDisplayName(first.provider));
                const groupCount = element('span', 'agy-badge agy-group-count', `${enabledCount}/${groupModels.length} enabled`);
                toggleBtn.append(chevron, groupTitle, groupCount);
                titleLine.append(toggleBtn);
                heading.append(titleLine, element('div', 'agy-muted agy-group-endpoint', first.apiUrl));
                const groupStatus = statusNode();
                const actions = element('div', 'agy-actions agy-group-actions');
                actions.hidden = !prefs.showConfig;
                actions.append(button('Discover models', () => openModelModal(first, 'discover'), groupStatus, false, 'xs'));
                const allEnabled = groupModels.every((model) => model.enabled !== false);
                actions.append(button(allEnabled ? 'Disable group' : 'Enable group', async () => {
                    for (const model of groupModels)
                        requireSuccess(await storageAPI.saveCustomModel({ ...model, enabled: !allEnabled }));
                    await modelsChanged();
                }, groupStatus, false, 'xs'));
                header.append(heading, actions);
                const card = element('div', 'agy-card agy-group-card');
                card.id = groupCardId;
                card.hidden = isCollapsed;
                toggleBtn.addEventListener('click', () => {
                    const current = readUiPrefs();
                    const set = new Set(current.collapsedGroups);
                    const nextCollapsed = !set.has(groupKey);
                    if (nextCollapsed)
                        set.add(groupKey);
                    else
                        set.delete(groupKey);
                    writeUiPrefs({ ...current, collapsedGroups: [...set] });
                    card.hidden = nextCollapsed;
                    toggleBtn.setAttribute('aria-expanded', String(!nextCollapsed));
                    toggleBtn.focus({ preventScroll: true });
                });
                group.append(header, groupStatus, card);
                for (const model of groupModels) {
                    const isEnabled = model.enabled !== false;
                    const row = element('div', 'agy-row');
                    row.dataset.modelName = model.name;
                    row.dataset.enabled = String(isEnabled);
                    const rowTop = element('div', 'agy-row-top');
                    const info = element('div', 'agy-row-info');
                    const titleRow = element('div', 'agy-row-title');
                    titleRow.append(element('span', 'agy-row-name', model.displayName || model.name));
                    const subRow = element('div', 'agy-row-sub');
                    subRow.append(element('span', 'agy-muted agy-row-id', model.externalModelName));
                    const metaRow = element('span', 'agy-row-meta');
                    const statePill = element('span', 'agy-pill agy-pill-status', isEnabled ? 'Enabled' : 'Disabled');
                    statePill.dataset.enabled = String(isEnabled);
                    metaRow.append(statePill);
                    if (model.reasoningEffort || model.defaultReasoningEffort) {
                        metaRow.append(element('span', 'agy-pill', `Effort: ${savedEffortLabel(model)}`));
                    }
                    if (Array.isArray(model.nativeRoles)) {
                        if (model.nativeRoles.includes('orchestrator')) {
                            metaRow.append(element('span', 'agy-pill agy-pill-accent', 'Orchestrator'));
                        }
                        if (model.nativeRoles.includes('executor')) {
                            metaRow.append(element('span', 'agy-pill agy-pill-accent', 'Executor'));
                        }
                    }
                    subRow.append(metaRow);
                    info.append(titleRow, subRow);
                    if (model.nativePickerAvailable === false)
                        info.append(element('div', 'agy-muted', typeof model.nativePickerError === 'string' ? model.nativePickerError :
                            'Not currently available in the native model picker. Direct API access remains available.'));
                    const rowStatus = statusNode();
                    info.append(rowStatus);
                    const primaryActions = element('div', 'agy-actions agy-row-primary');
                    const toggleEnabledBtn = button(isEnabled ? 'Disable' : 'Enable', async () => {
                        requireSuccess(await storageAPI.saveCustomModel({ ...model, enabled: !isEnabled }));
                        await modelsChanged();
                    }, rowStatus, false, 'xs');
                    toggleEnabledBtn.setAttribute('aria-pressed', String(isEnabled));
                    if (isEnabled)
                        toggleEnabledBtn.classList.add('agy-btn-state-on');
                    primaryActions.append(toggleEnabledBtn, button('Edit', () => openModelModal(model, 'edit'), rowStatus, false, 'xs'));
                    rowTop.append(info, primaryActions);
                    const secondaryActions = element('div', 'agy-actions agy-row-secondary');
                    secondaryActions.hidden = !prefs.showConfig;
                    const testBtn = button('Test', async () => {
                        setStatus(rowStatus, 'Testing…');
                        const result = requireSuccess(await storageAPI.testModelConnection(model));
                        setStatus(rowStatus, result.message || 'Connection successful.');
                    }, rowStatus, false, 'xs');
                    testBtn.classList.add('agy-btn-ghost');
                    const testGenBtn = button('Test generation', () => openGenerationTest(model), rowStatus, false, 'xs');
                    testGenBtn.classList.add('agy-btn-ghost');
                    const dupBtn = button('Duplicate', () => openModelModal(model, 'duplicate'), rowStatus, false, 'xs');
                    dupBtn.classList.add('agy-btn-ghost');
                    const deleteBtn = button('Delete', () => openDeleteModelModal(model), rowStatus, false, 'xs');
                    deleteBtn.classList.add('agy-btn-ghost', 'agy-btn-danger');
                    const effortButtons = model.supportsThinking === false
                        ? []
                        : [
                            (() => {
                                const effortBtn = button('Effort variants', () => {
                                    const { body, status, close } = openModal('Create reasoning variants');
                                    const declaredOpenAi = resolveModelApiFormat(model) === 'openai' &&
                                        supportsReasoningEffort(model) &&
                                        !!model.supportedReasoningEfforts?.length;
                                    body.append(element('p', 'agy-muted', declaredOpenAi
                                        ? 'Creates up to three copies using thinking levels declared for this model.'
                                        : 'Creates three copies with low, medium and high reasoning effort. The provider must support reasoning. For Google and Anthropic formats the thinking budgets are 1,024 / 4,096 / 8,192 tokens; output limits increase if needed to fit the budget. Existing models and credentials are preserved.'));
                                    body.append(button(declaredOpenAi ? 'Create variants' : 'Create three variants', async () => {
                                        requireSuccess(await electron_1.ipcRenderer.invoke('storage:create-effort-variants', model.name));
                                        close();
                                        await modelsChanged();
                                    }, status, true));
                                }, rowStatus, false, 'xs');
                                effortBtn.classList.add('agy-btn-ghost');
                                return effortBtn;
                            })(),
                        ];
                    secondaryActions.append(testBtn, testGenBtn, dupBtn, ...effortButtons, deleteBtn);
                    row.append(rowTop, secondaryActions);
                    card.append(row);
                }
                content.append(group);
            }
            if (groups.size > 0 && !prefs.showDisabled && hiddenDisabledCount > 0) {
                content.append(element('p', 'agy-muted', `${hiddenDisabledCount} disabled model${hiddenDisabledCount === 1 ? '' : 's'} hidden.`));
            }
            target.replaceChildren(content);
            restoreScroll();
        }
        catch (error) {
            setStatus(target, error instanceof Error ? error.message : 'Could not load custom models.', true);
        }
    }
    async function openModelModal(existing, mode = 'edit') {
        const { body, status, close } = openModal(mode === 'duplicate'
            ? 'Duplicate model'
            : mode === 'discover'
                ? 'Discover provider models'
                : existing
                    ? 'Edit model'
                    : 'Add custom model');
        try {
            const presets = await storageAPI.getPresets();
            if (!body.isConnected)
                return;
            const providers = [...presets];
            if (existing && !providers.some((preset) => preset.id === existing.provider))
                providers.push({
                    id: existing.provider,
                    label: existing.provider,
                    defaultUrl: existing.apiUrl,
                    apiFormat: resolveModelApiFormat(existing, presets),
                    keyRequired: false,
                });
            if (!providers.length)
                throw new Error('Provider presets are unavailable. Close this dialog and try again.');
            const seedModel = mode === 'discover' ? undefined : existing;
            const stripTransientNativeFields = (entry) => {
                const copy = { ...entry };
                delete copy.originalName;
                delete copy.copyFrom;
                delete copy.nativeCatalogId;
                delete copy.nativeModelId;
                delete copy.nativePickerAvailable;
                delete copy.nativePickerError;
                delete copy.nativeContextWindow;
                delete copy.nativeMaxOutputTokens;
                delete copy.nativeModelExperiments;
                return copy;
            };
            const provider = selectField(body, 'Provider', 'agy-provider', providers.map((preset) => [preset.id, preset.label]), existing?.provider || providers[0].id);
            const preset = () => providers.find((value) => value.id === provider.value) || providers[0];
            const apiUrl = field(body, 'API URL', 'agy-api-url', existing?.apiUrl || preset().defaultUrl, 'url');
            const workersHint = element('p', 'agy-muted', 'Cloudflare: replace ACCOUNT_ID in the API URL with your 32-character Account ID. Use the Workers AI API token template, or keep your existing authentication headers. Model discovery verifies catalog access; generation is not tested.');
            body.append(workersHint);
            function workersConnection() {
                if (provider.value === 'workers-ai')
                    return true;
                try {
                    const url = new URL(apiUrl.value);
                    return url.origin === 'https://api.cloudflare.com' && /^\/client\/v4\/accounts\//.test(url.pathname);
                }
                catch {
                    return false;
                }
            }
            const updateWorkersHint = () => {
                workersHint.hidden = !workersConnection();
            };
            apiUrl.addEventListener('input', updateWorkersHint);
            updateWorkersHint();
            const apiKey = field(body, 'API key', 'agy-api-key', existing?.apiKey === 'none' ? '' : existing?.apiKey || '', 'password');
            apiKey.placeholder = preset().keyRequired ? 'Enter provider API key' : 'Optional for local servers';
            const opencodeAuth = selectField(body, 'OpenCode authentication', 'agy-opencode-auth', [['auth', 'API key'], ['noAuth', 'Keyless request']], existing?.apiKey && existing.apiKey !== 'none' ? 'auth' : 'noAuth');
            const opencodeHint = element('p', 'agy-muted', 'OpenCode may restrict keyless free models to its own app. If the service rejects this client, add an API key or choose another model/provider.');
            body.append(opencodeHint);
            const isOpencode = () => ['opencode', 'zen'].includes(provider.value) || (() => {
                try {
                    const url = new URL(apiUrl.value);
                    return url.origin === 'https://opencode.ai' && !/\/(?:zen|inference)\/go\//.test(url.pathname);
                }
                catch {
                    return false;
                }
            })();
            const keylessOpencode = () => isOpencode() && opencodeAuth.value === 'noAuth';
            const updateOpencodeAuth = () => {
                opencodeAuth.closest('label').hidden = !isOpencode();
                opencodeHint.hidden = !isOpencode();
                apiKey.closest('label').hidden = provider.value === 'google-cloudcode' || keylessOpencode();
            };
            opencodeAuth.addEventListener('change', updateOpencodeAuth);
            apiUrl.addEventListener('input', updateOpencodeAuth);
            updateOpencodeAuth();
            const initialResolvedFormat = existing ? resolveModelApiFormat(existing, providers) : preset().apiFormat;
            const apiFormat = selectField(body, 'API format', 'agy-api-format', [
                ['openai', 'OpenAI compatible'],
                ['anthropic', 'Anthropic Messages'],
                ['google', 'Google Gemini'],
            ], initialResolvedFormat);
            const grid = element('div', 'agy-grid');
            const modelId = field(grid, 'Provider model ID', 'agy-model-id', seedModel?.externalModelName || '');
            const displayName = field(grid, 'Display name', 'agy-display-name', mode === 'duplicate'
                ? `${existing?.displayName || existing?.externalModelName || ''} copy`
                : seedModel?.displayName || '');
            body.append(grid);
            const name = field(body, 'Configuration name (unique)', 'agy-model-name', mode === 'duplicate' ? uniqueName(`${existing?.name}-copy`) : seedModel?.name || '');
            name.placeholder = 'Generated from provider and model ID when left blank';
            const description = field(body, 'Description', 'agy-description', String(seedModel?.description || ''));
            const googleConfig = element('div');
            googleConfig.id = 'agy-google-account-config';
            const googleProject = field(googleConfig, 'Default Cloud Code project (optional)', 'agy-google-project', String(existing?.googleProject || ''));
            const initialPool = existing?.googlePool;
            const poolGrid = element('div', 'agy-grid');
            const poolStrategy = selectField(poolGrid, 'Account selection', 'agy-google-pool-strategy', [
                ['round-robin', 'Round robin'],
                ['least-loaded', 'Least loaded'],
                ['quota', 'Remaining quota'],
                ['adaptive', 'Adaptive health and load'],
            ], initialPool?.strategy || 'least-loaded');
            const poolConcurrency = field(poolGrid, 'Maximum requests per account', 'agy-google-pool-concurrency', String(initialPool?.maxConcurrency || 2), 'number');
            const poolCooldown = field(poolGrid, 'Account cooldown (milliseconds)', 'agy-google-pool-cooldown', String(initialPool?.cooldownMs || 60000), 'number');
            const nativeFailover = selectField(poolGrid, 'Native Google request fallback', 'agy-google-native-failover', [['false', 'Off'], ['true', 'Use this pool for matching native models']], String(initialPool?.nativeFailoverEnabled === true));
            googleConfig.append(poolGrid);
            googleConfig.append(element('p', 'agy-muted', 'Optional fallback uses this saved Google account pool only when a native request for the exact provider model fails. It does not change your signed-in IDE account.'));
            const readAccounts = createGoogleAccountPanel(googleConfig, Array.isArray(existing?.googleAccounts) ? existing.googleAccounts : [], existing?.name);
            const updateGoogleVisibility = () => {
                const isGoogle = provider.value === 'google-cloudcode';
                googleConfig.hidden = !isGoogle;
                updateOpencodeAuth();
                apiFormat.closest('label').hidden = isGoogle;
            };
            updateGoogleVisibility();
            body.append(googleConfig);
            const advanced = element('details');
            advanced.append(element('summary', '', 'Advanced settings'));
            const advancedGrid = element('div', 'agy-grid');
            const thinkingSupport = selectField(advancedGrid, 'Reasoning / thinking', 'agy-supports-thinking', [
                ['', 'Auto detect'],
                ['true', 'Supported'],
                ['false', 'Unsupported'],
            ], seedModel?.supportsThinking == null ? '' : String(seedModel.supportsThinking));
            const effort = selectField(advancedGrid, 'Reasoning effort', 'agy-reasoning-effort', reasoningOptions(seedModel || { provider: provider.value, apiUrl: apiUrl.value.trim(), apiFormat: apiFormat.value }, providers), String(seedModel?.reasoningEffort || ''));
            const defaultEffort = selectField(advancedGrid, 'Default reasoning effort', 'agy-default-reasoning-effort', [
                ['', 'Provider default'],
                ...reasoningEffortLevels(seedModel || { provider: provider.value, apiUrl: apiUrl.value.trim(), apiFormat: apiFormat.value }, providers).map((value) => [value, reasoningEffortLabel(value)]),
            ], String(seedModel?.defaultReasoningEffort || ''));
            const supportedEffortsField = element('div', 'agy-effort-field');
            const supportedEffortsLabel = element('span', '', 'Supported reasoning efforts (optional)');
            supportedEffortsLabel.id = 'agy-supported-reasoning-efforts-label';
            const supportedEffortsBox = element('div', 'agy-effort-checks');
            supportedEffortsBox.id = 'agy-supported-reasoning-efforts';
            supportedEffortsBox.setAttribute('role', 'group');
            supportedEffortsBox.setAttribute('aria-labelledby', supportedEffortsLabel.id);
            const initialSupported = new Set(Array.isArray(seedModel?.supportedReasoningEfforts) ? seedModel.supportedReasoningEfforts : []);
            const supportedCheckboxes = [];
            for (const level of NORMAL_REASONING_EFFORTS) {
                const choice = element('label', 'agy-effort-check');
                const checkbox = element('input', 'no-focus-ring');
                checkbox.type = 'checkbox';
                checkbox.id = `agy-supported-effort-${level}`;
                checkbox.value = level;
                checkbox.checked = initialSupported.has(level);
                choice.append(checkbox, element('span', '', reasoningEffortLabel(level)));
                supportedEffortsBox.append(choice);
                supportedCheckboxes.push(checkbox);
            }
            const readSupportedEfforts = () => {
                const checked = supportedCheckboxes.filter((box) => box.checked).map((box) => box.value);
                if (!checked.length)
                    return undefined;
                if (Array.isArray(seedModel?.supportedReasoningEfforts)) {
                    const seedSet = new Set(seedModel.supportedReasoningEfforts);
                    if (checked.length === seedSet.size && checked.every((value) => seedSet.has(value))) {
                        return seedModel.supportedReasoningEfforts.filter((value) => typeof value === 'string');
                    }
                }
                return checked;
            };
            supportedEffortsField.append(supportedEffortsLabel, supportedEffortsBox, element('p', 'agy-muted', 'Leave all unchecked to use provider defaults.'));
            const isExistingTarget = (id) => !!seedModel &&
                provider.value === seedModel.provider &&
                apiUrl.value.trim() === seedModel.apiUrl &&
                apiFormat.value === resolveModelApiFormat(seedModel, providers) &&
                id.trim() === seedModel.externalModelName;
            const updateEffortOptions = () => {
                const declared = readSupportedEfforts();
                const currentTarget = {
                    provider: provider.value,
                    apiUrl: apiUrl.value.trim(),
                    apiFormat: apiFormat.value,
                    externalModelName: modelId.value.trim(),
                    supportedReasoningEfforts: declared,
                    defaultReasoningEffort: defaultEffort.value || undefined,
                    reasoningEffort: isExistingTarget(modelId.value) ? seedModel?.reasoningEffort : undefined,
                };
                const levels = reasoningEffortLevels(currentTarget, providers);
                const defaultChoices = [
                    ['', 'Provider default'],
                    ...levels.map((value) => [
                        value,
                        value === 'none' && declared?.length ? 'Off' : reasoningEffortLabel(value),
                    ]),
                ];
                const previousDefault = defaultEffort.value;
                defaultEffort.replaceChildren(...defaultChoices.map(([value, caption]) => {
                    const option = element('option', '', caption);
                    option.value = value;
                    return option;
                }));
                defaultEffort.value = defaultChoices.some(([value]) => value === previousDefault) ? previousDefault : '';
                const previousEffort = effort.value;
                const effortChoices = reasoningOptions({ ...currentTarget, defaultReasoningEffort: defaultEffort.value || undefined }, providers);
                effort.replaceChildren(...effortChoices.map(([value, caption]) => {
                    const option = element('option', '', caption);
                    option.value = value;
                    return option;
                }));
                effort.value = effortChoices.some(([value]) => value === previousEffort) ? previousEffort : '';
            };
            updateEffortOptions();
            for (const controlInput of [apiUrl, apiFormat, modelId, defaultEffort, ...supportedCheckboxes]) {
                controlInput.addEventListener('input', updateEffortOptions);
                controlInput.addEventListener('change', updateEffortOptions);
            }
            const thinking = field(advancedGrid, 'Thinking budget (tokens)', 'agy-thinking-budget', seedModel?.thinkingBudget != null ? String(seedModel.thinkingBudget) : '', 'number');
            const compactionEffort = selectField(advancedGrid, 'Compaction reasoning effort', 'agy-compaction-effort', ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'].map((value) => [
                value,
                value || 'Use normal model settings',
            ]), String(seedModel?.compactionReasoningEffort || ''));
            advancedGrid.append(element('p', 'agy-muted', 'Only recognized IDE continuation summaries use this effort. Choose low for faster summaries, or none if your model supports disabling reasoning. Normal chat keeps its settings.'));
            const maxOutput = field(advancedGrid, 'Maximum output tokens', 'agy-max-output', seedModel?.maxOutputTokens != null ? String(seedModel.maxOutputTokens) : '', 'number');
            const context = field(advancedGrid, 'Context window (tokens)', 'agy-context-window', seedModel?.contextWindow != null ? String(seedModel.contextWindow) : '', 'number');
            const compactionThreshold = field(advancedGrid, 'IDE compaction threshold (%)', 'agy-compaction-threshold', seedModel?.compactionThresholdPercent != null ? String(seedModel.compactionThresholdPercent) : '', 'number');
            compactionThreshold.min = '10';
            compactionThreshold.max = '90';
            compactionThreshold.placeholder = 'IDE default';
            advancedGrid.append(element('p', 'agy-muted', 'Optional, 10–90% of the actual context window in new tokens since the previous checkpoint. Native counts may differ from provider totals. With many tools, start at 50%; higher values can trim older history before a full checkpoint. Leave blank for IDE defaults. The threshold is capped to reserve the model output limit plus 1,024 tokens. Set accurate context and output limits, then fully quit and reopen the IDE; the model cache may take an additional turn to refresh.'));
            advancedGrid.append(element('p', 'agy-muted', 'IDE 2.5.5 needs at least 50,000 input tokens after those reserves. Its native picker may show a compatibility context, for example 90,000 for a real 85,000-token model. Your saved context and provider limit remain 85,000 in that example, and the custom checkpoint policy uses that real limit.'));
            const timeout = field(advancedGrid, 'Request timeout (milliseconds)', 'agy-timeout', seedModel?.timeout != null ? String(seedModel.timeout) : '', 'number');
            const retries = field(advancedGrid, 'Maximum retries (0–5)', 'agy-max-retries', seedModel?.maxRetries != null ? String(seedModel.maxRetries) : '', 'number');
            retries.max = '5';
            const vision = selectField(advancedGrid, 'Image input', 'agy-vision', [
                ['', 'Auto detect'],
                ['true', 'Supported'],
                ['false', 'Unsupported'],
            ], seedModel?.supportsVision == null ? '' : String(seedModel.supportsVision));
            const rawUrl = selectField(advancedGrid, 'Endpoint path', 'agy-raw-url', [
                ['false', 'Normalize for provider'],
                ['true', 'Use exactly as entered'],
            ], String(existing?.rawUrl === true));
            const tls = selectField(advancedGrid, 'TLS certificates', 'agy-tls', [
                ['false', 'Verify certificates'],
                ['true', 'Allow self-signed certificates'],
            ], String(existing?.allowUnauthorized === true));
            const enabled = selectField(advancedGrid, 'Model state', 'agy-enabled', [
                ['true', 'Enabled'],
                ['false', 'Disabled'],
            ], String(seedModel?.enabled !== false));
            const initialNativeRoles = Array.isArray(seedModel?.nativeRoles) ? seedModel.nativeRoles : [];
            const initialHasOrch = initialNativeRoles.includes('orchestrator');
            const initialHasExec = initialNativeRoles.includes('executor');
            const nativeRoles = selectField(advancedGrid, 'Orchestrator / Executor dropdowns', 'agy-native-roles', [
                ['', 'Off (default)'],
                ['orchestrator', 'Orchestrator only'],
                ['executor', 'Executor only'],
                ['orchestrator,executor', 'Orchestrator and Executor'],
            ], initialHasOrch && initialHasExec
                ? 'orchestrator,executor'
                : initialHasOrch
                    ? 'orchestrator'
                    : initialHasExec
                        ? 'executor'
                        : '');
            advancedGrid.append(element('p', 'agy-muted', 'Optional opt-in to advertise this model in the native Orchestrator Model and/or Executor Model dropdowns on CCPA-routed accounts. Accounts routed to AICode do not list custom models in those dropdowns.'));
            advanced.append(advancedGrid, supportedEffortsField);
            const fallbacks = field(advanced, 'Fallback model configuration names (comma separated)', 'agy-fallback-models', Array.isArray(seedModel?.fallbackModels) ? seedModel.fallbackModels.join(', ') : '');
            const headers = jsonField(advanced, 'Custom headers (JSON)', 'agy-custom-headers', existing?.customHeaders);
            const extraBody = jsonField(advanced, 'Additional request fields (JSON)', 'agy-extra-body', seedModel?.extraBody);
            const systemPrompt = textAreaField(advanced, 'System prompt (added after Antigravity’s own instructions)', 'agy-system-prompt', seedModel?.systemPrompt, 'For example: Always answer in Turkish.');
            const breaker = seedModel?.circuitBreaker;
            const breakerGrid = element('div', 'agy-grid');
            const breakerEnabled = selectField(breakerGrid, 'Circuit breaker', 'agy-breaker-enabled', [
                ['', 'Default'],
                ['true', 'Enabled'],
                ['false', 'Disabled'],
            ], breaker?.enabled == null ? '' : String(breaker.enabled));
            const breakerThreshold = field(breakerGrid, 'Failures before cooldown', 'agy-breaker-threshold', breaker?.failureThreshold != null ? String(breaker.failureThreshold) : '', 'number');
            const breakerCooldown = field(breakerGrid, 'Cooldown (milliseconds)', 'agy-breaker-cooldown', breaker?.cooldownMs != null ? String(breaker.cooldownMs) : '', 'number');
            advanced.append(breakerGrid);
            body.append(advanced);
            const discovery = element('div', 'agy-discovery');
            const discoveryFilter = element('div');
            discoveryFilter.hidden = true;
            const discoverySearch = field(discoveryFilter, 'Search provider models', 'agy-discovery-search', '', 'search');
            discoverySearch.placeholder = 'Filter by model name or ID';
            discoverySearch.addEventListener('input', () => showChoices());
            let choices = [];
            const selected = new Set();
            function hasWorkersAuthentication(customHeaders) {
                const authentication = Object.fromEntries(Object.entries(customHeaders || {}).map(([key, value]) => [
                    key.toLowerCase(),
                    typeof value === 'string' ? value.trim() : '',
                ]));
                return !!((apiKey.value.trim() && apiKey.value.trim() !== 'none') ||
                    authentication.authorization ||
                    (authentication['x-auth-key'] && authentication['x-auth-email']));
            }
            function connection() {
                const endpoint = validUrl(apiUrl.value);
                const customHeaders = readJson(headers, 'Custom headers');
                if (workersConnection()) {
                    if (!/^\/client\/v4\/accounts\/[a-f0-9]{32}\/ai\/v1(?:\/chat\/completions)?\/?$/i.test(new URL(endpoint).pathname))
                        throw new Error('Replace ACCOUNT_ID in the Cloudflare API URL with your 32-character Account ID.');
                    if (apiFormat.value !== 'openai')
                        throw new Error('Cloudflare Workers AI requires the OpenAI compatible API format.');
                    if (!hasWorkersAuthentication(customHeaders))
                        throw new Error('Enter a Cloudflare Workers AI API token or authentication headers.');
                }
                return {
                    provider: provider.value,
                    apiUrl: endpoint,
                    apiKey: keylessOpencode() ? 'none' : apiKey.value.trim() || 'none',
                    apiFormat: apiFormat.value,
                    name: existing?.name,
                    allowUnauthorized: tls.value === 'true',
                    externalModelName: modelId.value.trim(),
                    customHeaders,
                    rawUrl: rawUrl.value === 'true',
                    ...(provider.value === 'google-cloudcode'
                        ? {
                            googleAccounts: readAccounts(),
                            googleProject: googleProject.value.trim(),
                            googlePool: {
                                ...initialPool,
                                preferredAccountId: readAccounts().some((account) => account.id === initialPool?.preferredAccountId) ? initialPool?.preferredAccountId : undefined,
                                strategy: poolStrategy.value,
                                nativeFailoverEnabled: nativeFailover.value === 'true',
                                maxConcurrency: readNumber(poolConcurrency, 'Account concurrency', 1),
                                cooldownMs: readNumber(poolCooldown, 'Account cooldown', 1),
                            },
                        }
                        : {}),
                };
            }
            function validateModelFormInputs() {
                if (preset().keyRequired && !keylessOpencode() && !apiKey.value.trim() && !workersConnection())
                    throw new Error('Enter an API key for this provider.');
                if (provider.value === 'google-cloudcode' && !readAccounts().some((account) => account.enabled !== false))
                    throw new Error('Add and enable at least one Google account.');
                const maxRetries = readNumber(retries, 'Maximum retries');
                if (maxRetries != null && maxRetries > 5)
                    throw new Error('Maximum retries cannot exceed 5.');
                const compactionThresholdPercent = readNumber(compactionThreshold, 'IDE compaction threshold', 10);
                if (compactionThresholdPercent != null && compactionThresholdPercent > 90)
                    throw new Error('IDE compaction threshold cannot exceed 90%.');
                if (compactionThresholdPercent != null && !context.value.trim())
                    throw new Error('Set the actual context window before configuring the IDE compaction threshold.');
                const customHeaders = readJson(headers, 'Custom headers');
                if (customHeaders && Object.values(customHeaders).some((value) => typeof value !== 'string'))
                    throw new Error('Custom header values must be strings.');
                return { maxRetries, compactionThresholdPercent, customHeaders };
            }
            function modelConfig(id, title, localName) {
                if (!id.trim() || /\s/.test(id.trim()))
                    throw new Error('Enter a model ID without spaces.');
                const { maxRetries, compactionThresholdPercent, customHeaders } = validateModelFormInputs();
                const preservedHidden = mode === 'edit' && existing
                    ? stripTransientNativeFields(existing)
                    : mode === 'duplicate' && existing
                        ? {
                            ...(existing.idleTimeout !== undefined ? { idleTimeout: existing.idleTimeout } : {}),
                            ...(existing.retryBudgetMs !== undefined ? { retryBudgetMs: existing.retryBudgetMs } : {}),
                            ...(existing.gateway !== undefined ? { gateway: existing.gateway } : {}),
                        }
                        : {};
                return {
                    ...preservedHidden,
                    ...connection(),
                    name: localName || name.value.trim() || uniqueName(`models/${provider.value}/${id}`),
                    provider: provider.value,
                    apiUrl: apiUrl.value.trim(),
                    apiKey: keylessOpencode() ? 'none' : apiKey.value.trim() || 'none',
                    externalModelName: id.trim(),
                    displayName: title || id.trim(),
                    description: description.value.trim(),
                    enabled: enabled.value === 'true',
                    nativeRoles: nativeRoles.value
                        ? nativeRoles.value.split(',')
                        : undefined,
                    apiFormat: apiFormat.value,
                    googleAccounts: provider.value === 'google-cloudcode' ? readAccounts() : undefined,
                    googleProject: provider.value === 'google-cloudcode' ? googleProject.value.trim() || undefined : undefined,
                    googlePool: provider.value === 'google-cloudcode'
                        ? {
                            ...initialPool,
                            preferredAccountId: readAccounts().some((account) => account.id === initialPool?.preferredAccountId) ? initialPool?.preferredAccountId : undefined,
                            strategy: poolStrategy.value,
                            nativeFailoverEnabled: nativeFailover.value === 'true',
                            maxConcurrency: readNumber(poolConcurrency, 'Account concurrency', 1),
                            cooldownMs: readNumber(poolCooldown, 'Account cooldown', 1),
                        }
                        : undefined,
                    supportsThinking: thinkingSupport.value === '' ? undefined : thinkingSupport.value === 'true',
                    reasoningEffort: effort.value || undefined,
                    supportedReasoningEfforts: readSupportedEfforts(),
                    defaultReasoningEffort: defaultEffort.value || undefined,
                    pricing: isExistingTarget(id) ? existing?.pricing : undefined,
                    compactionReasoningEffort: compactionEffort.value || undefined,
                    compactionThresholdPercent,
                    thinkingBudget: readNumber(thinking, 'Thinking budget'),
                    maxOutputTokens: readNumber(maxOutput, 'Maximum output tokens', 1),
                    contextWindow: readNumber(context, 'Context window', 1),
                    timeout: readNumber(timeout, 'Timeout', 1),
                    maxRetries,
                    fallbackModels: fallbacks.value
                        .split(',')
                        .map((value) => value.trim())
                        .filter(Boolean),
                    customHeaders,
                    extraBody: readJson(extraBody, 'Additional request fields'),
                    systemPrompt: systemPrompt.value.trim() || undefined,
                    supportsVision: vision.value === '' ? undefined : vision.value === 'true',
                    rawUrl: rawUrl.value === 'true',
                    allowUnauthorized: tls.value === 'true',
                    circuitBreaker: breakerEnabled.value || breakerThreshold.value || breakerCooldown.value
                        ? {
                            enabled: breakerEnabled.value !== 'false',
                            failureThreshold: readNumber(breakerThreshold, 'Failure threshold', 1),
                            cooldownMs: readNumber(breakerCooldown, 'Cooldown', 1),
                        }
                        : undefined,
                    ...(existing?.name && mode === 'edit'
                        ? { originalName: existing.name }
                        : existing?.name
                            ? { copyFrom: existing.name }
                            : {}),
                };
            }
            function selectedChoiceConfig(choice, prior) {
                const localName = prior?.name || uniqueName(`models/${provider.value}/${choice.id}`);
                if (prior && mode === 'edit' && existing && prior.name === existing.name) {
                    return modelConfig(choice.id, choice.displayName || choice.id, prior.name);
                }
                const conn = connection();
                delete conn.name;
                const base = prior ? stripTransientNativeFields(prior) : {};
                const formValues = mode === 'discover' ? modelConfig(choice.id, choice.displayName || choice.id, localName) : undefined;
                const config = {
                    ...base,
                    ...conn,
                    ...(formValues || {}),
                    name: localName,
                    provider: provider.value,
                    apiUrl: apiUrl.value.trim(),
                    apiKey: keylessOpencode() ? 'none' : apiKey.value.trim() || 'none',
                    apiFormat: apiFormat.value,
                    externalModelName: choice.id.trim(),
                    displayName: choice.displayName || choice.id.trim(),
                    enabled: formValues ? formValues.enabled : prior ? prior.enabled !== false : true,
                };
                if (config.contextWindow === undefined && choice.contextWindow !== undefined)
                    config.contextWindow = choice.contextWindow;
                if (config.maxOutputTokens === undefined && choice.maxOutputTokens !== undefined)
                    config.maxOutputTokens = choice.maxOutputTokens;
                if (config.supportsVision === undefined && choice.supportsVision !== undefined)
                    config.supportsVision = choice.supportsVision;
                if (config.supportsThinking === undefined && choice.supportsThinking !== undefined)
                    config.supportsThinking = choice.supportsThinking;
                if (config.pricing === undefined) {
                    if (prior?.pricing !== undefined)
                        config.pricing = prior.pricing;
                    else if (choice.pricing !== undefined)
                        config.pricing = choice.pricing;
                }
                if (typeof config.contextWindow === 'number' &&
                    typeof config.maxOutputTokens === 'number' &&
                    config.maxOutputTokens >= config.contextWindow &&
                    (mode !== 'discover' || !maxOutput.value.trim())) {
                    config.maxOutputTokens = config.contextWindow > 1 ? config.contextWindow - 1 : undefined;
                }
                delete config.originalName;
                delete config.copyFrom;
                if (prior)
                    config.originalName = prior.name;
                else if (existing?.name)
                    config.copyFrom = existing.name;
                return config;
            }
            function showChoices() {
                discovery.replaceChildren();
                discoveryFilter.hidden = !choices.length;
                if (!choices.length)
                    return;
                const query = discoverySearch.value.trim().toLowerCase();
                const visible = choices.filter((model) => `${model.displayName || ''} ${model.id}`.toLowerCase().includes(query));
                const toolbar = element('div', 'agy-actions');
                const count = element('span', 'agy-muted', `${visible.length} of ${choices.length} models · ${selected.size} selected`);
                toolbar.append(count, button(query ? 'Select filtered' : 'Select all', () => {
                    for (const model of visible)
                        selected.add(model.id);
                    showChoices();
                }, status), button('Clear selection', () => {
                    selected.clear();
                    showChoices();
                }, status));
                discovery.append(toolbar);
                if (!visible.length)
                    discovery.append(element('p', 'agy-muted', 'No provider models match this search.'));
                for (const model of visible) {
                    const label = element('label', 'agy-choice');
                    const checkbox = element('input', 'no-focus-ring');
                    checkbox.type = 'checkbox';
                    checkbox.checked = selected.has(model.id);
                    checkbox.addEventListener('change', () => {
                        if (checkbox.checked)
                            selected.add(model.id);
                        else
                            selected.delete(model.id);
                        count.textContent = `${visible.length} of ${choices.length} models · ${selected.size} selected`;
                    });
                    label.append(checkbox, element('span', '', model.displayName && model.displayName !== model.id ? `${model.displayName} · ${model.id}` : model.id));
                    discovery.append(label);
                }
            }
            const actions = element('div', 'agy-actions');
            actions.append(button('Test connection', async () => {
                setStatus(status, 'Testing…');
                const result = requireSuccess(await storageAPI.testModelConnection(connection()));
                setStatus(status, result.message || 'Connection successful.');
            }, status), button('Test generation (may incur charges)', async () => {
                setStatus(status, 'Sending a short generation test…');
                const result = requireSuccess(await storageAPI.testModelGeneration(connection()));
                setStatus(status, result.message || 'Generation succeeded.');
            }, status), button('Fetch provider models', async () => {
                setStatus(status, 'Fetching models…');
                const result = await storageAPI.discoverModels(connection());
                requireSuccess(result);
                choices = result.models || [];
                discoverySearch.value = '';
                selected.clear();
                showChoices();
                setStatus(status, choices.length
                    ? 'Select models below, then choose Add selected.'
                    : 'This provider returned no models. You can enter a model ID manually.');
            }, status), button('Save model', async () => {
                requireSuccess(await storageAPI.saveCustomModel(modelConfig(modelId.value, displayName.value.trim())));
                await modelsChanged();
                close();
            }, status, true));
            body.append(actions, discoveryFilter, discovery);
            body.append(button('Add selected', async () => {
                if (!selected.size)
                    throw new Error('Select at least one model from the fetched list.');
                if (mode !== 'discover')
                    validateModelFormInputs();
                let saved = 0;
                for (const choice of choices.filter((model) => selected.has(model.id))) {
                    const prior = modelList.find((model) => model.provider === provider.value &&
                        model.apiUrl === apiUrl.value.trim() &&
                        model.externalModelName === choice.id);
                    const config = selectedChoiceConfig(choice, prior);
                    requireSuccess(await storageAPI.saveCustomModel(config));
                    saved++;
                }
                await modelsChanged();
                setStatus(status, `Saved ${saved} models.`);
            }, status));
            provider.addEventListener('change', () => {
                apiUrl.value = preset().defaultUrl;
                apiFormat.value = preset().apiFormat;
                updateEffortOptions();
                apiKey.value = '';
                apiKey.placeholder = preset().keyRequired ? 'Enter provider API key' : 'Optional for local servers';
                updateWorkersHint();
                choices = [];
                selected.clear();
                discoverySearch.value = '';
                showChoices();
                updateGoogleVisibility();
            });
        }
        catch (error) {
            setStatus(status, error instanceof Error ? error.message : 'Could not open model settings.', true);
        }
    }
    async function openImportExport(kind) {
        const { body, status } = openModal(kind === 'export' ? 'Export models' : 'Import models');
        body.append(element('p', 'agy-muted', kind === 'export'
            ? 'Credentials are removed from this export. Add API keys on the destination device.'
            : 'Paste a model configuration as JSON or an exported base64 string. Existing configurations are merged by name.'));
        const input = jsonField(body, 'Configuration', 'agy-config-json', undefined);
        input.rows = 14;
        if (kind === 'export') {
            input.readOnly = true;
            try {
                input.value = JSON.stringify(await electron_1.ipcRenderer.invoke('storage:export-custom-models'), null, 2);
            }
            catch (error) {
                setStatus(status, String(error), true);
            }
            const actions = element('div', 'agy-actions');
            actions.append(button('Select all', () => {
                input.focus();
                input.select();
            }, status), button('Copy JSON', async () => {
                await navigator.clipboard.writeText(input.value);
                setStatus(status, 'Configuration copied.');
            }, status));
            body.append(actions);
        }
        else {
            const file = field(body, 'Or choose a JSON file', 'agy-import-file', '', 'file');
            file.accept = '.json,application/json';
            file.addEventListener('change', async () => {
                try {
                    const selected = file.files?.[0];
                    if (!selected)
                        return;
                    if (selected.size > 2 * 1024 * 1024)
                        throw new Error('Configuration files must be smaller than 2 MB.');
                    input.value = await selected.text();
                }
                catch (error) {
                    setStatus(status, String(error), true);
                }
            });
            body.append(button('Import configuration', async () => {
                if (!input.value.trim())
                    throw new Error('Paste a configuration or choose a file first.');
                const result = requireSuccess(await electron_1.ipcRenderer.invoke('storage:import-custom-models', input.value.trim()));
                await modelsChanged();
                setStatus(status, `Imported ${result.count ?? 0} models. Add any missing API keys before use.`);
            }, status, true));
        }
    }
    async function discoverLocal() {
        const { body, status } = openModal('Local model servers');
        setStatus(status, 'Checking Ollama, LM Studio and llama.cpp on this computer…');
        try {
            const result = (await electron_1.ipcRenderer.invoke('storage:discover-local'));
            requireSuccess(result);
            if (!body.isConnected)
                return;
            setStatus(status, result.servers?.length
                ? 'Choose a server to configure its models.'
                : 'No local model servers were found. Start a server or add its URL manually.');
            for (const server of result.servers || []) {
                const row = element('div', 'agy-row');
                row.append(element('span', '', `${server.provider} · ${server.models.length} models`), element('div', 'agy-muted', server.apiUrl), button('Configure', () => openModelModal({
                    name: '',
                    provider: server.provider,
                    apiUrl: server.apiUrl,
                    apiFormat: 'openai',
                    apiKey: 'none',
                    externalModelName: '',
                }, 'discover'), status));
                body.append(row);
            }
        }
        catch (error) {
            setStatus(status, String(error), true);
        }
    }
    function openGenerationTest(model) {
        const { body, status } = openModal('Test model generation');
        body.append(element('p', '', `Model: ${model.displayName || model.externalModelName || model.name}`));
        body.append(element('p', 'agy-muted', 'Sends one “Reply with OK.” request with a 1024-token output limit using this model’s saved settings. Your provider may charge for the request. No conversation content is sent.'));
        body.append(button('Run generation test', async () => {
            setStatus(status, 'Sending a short generation test…');
            const result = requireSuccess(await storageAPI.testModelGeneration(model));
            setStatus(status, result.message || 'Generation succeeded.');
        }, status, true));
    }
    async function openDiagnostics() {
        const { body, status } = openModal('Proxy diagnostics');
        body.append(element('p', 'agy-muted', 'Measured requests from this proxy process only; restarting clears the history. Up to 200 completed requests are retained. Prompts, responses, URLs and credentials are not recorded. Gateway requests have separate history in its dashboard.'));
        const summary = element('div');
        summary.id = 'agy-diagnostics-summary';
        const search = field(body, 'Filter by model or provider', 'agy-diagnostics-search');
        const recent = element('div');
        const list = element('div');
        list.id = 'agy-diagnostics-requests';
        const output = element('textarea', 'no-focus-ring');
        output.id = 'agy-diagnostics-export';
        output.readOnly = true;
        output.rows = 8;
        output.hidden = true;
        output.setAttribute('aria-label', 'Exported diagnostic metadata');
        let snapshot;
        const token = (value) => (typeof value === 'number' ? value.toLocaleString() : 'unknown');
        const render = () => {
            if (!snapshot)
                return;
            const s = snapshot.summary;
            summary.replaceChildren(element('p', '', `${s.requests} completed · ${snapshot.active} active · ${s.succeeded} succeeded · ${s.failed} failed · ${s.cancelled} cancelled`));
            summary.append(element('p', 'agy-muted', s.measuredRequests
                ? `Provider-reported tokens: ${token(s.measuredInputRequests ? s.inputTokens : undefined)} input · ${token(s.measuredOutputRequests ? s.outputTokens : undefined)} output · ${token(s.measuredCachedRequests ? s.cachedTokens : undefined)} cached. Usage received for ${s.measuredRequests} of ${s.requests} requests; totals exclude unknown usage.`
                : 'Token usage: unknown. No provider-reported usage received yet.'));
            recent.replaceChildren();
            if (snapshot.recentModels.length)
                recent.append(element('p', 'agy-muted', `Recently used: ${snapshot.recentModels.join(' · ')}`));
            list.replaceChildren();
            const query = search.value.trim().toLowerCase();
            const rows = snapshot.requests.filter((r) => `${r.model} ${r.provider}`.toLowerCase().includes(query));
            if (!rows.length)
                list.append(element('p', 'agy-muted', 'No matching requests recorded.'));
            for (const r of rows) {
                const row = element('div', 'agy-row');
                row.append(element('strong', '', `${r.model} · ${r.provider}`));
                row.append(element('div', 'agy-muted', `${new Date(r.timestamp).toLocaleTimeString()} · ${r.outcome}${r.status ? ` (HTTP ${r.status})` : ''} · ${r.latencyMs} ms · ${r.kind === 'generation-test' ? 'generation test' : r.stream ? 'streaming' : 'request'}`));
                row.append(element('div', 'agy-muted', `Tokens: ${token(r.inputTokens)} input · ${token(r.outputTokens)} output · ${token(r.cachedTokens)} cached`));
                list.append(row);
            }
        };
        const refresh = async () => {
            snapshot = await electron_1.ipcRenderer.invoke('storage:get-diagnostics');
            requireSuccess(snapshot);
            if (body.isConnected)
                render();
        };
        search.addEventListener('input', render);
        const actions = element('div', 'agy-actions');
        actions.append(button('Refresh diagnostics', refresh, status), button('Export diagnostics', () => {
            output.value = JSON.stringify(snapshot, null, 2);
            output.hidden = false;
            output.focus();
            output.select();
        }, status), button('Clear diagnostic history', async () => {
            requireSuccess(await electron_1.ipcRenderer.invoke('storage:clear-diagnostics'));
            output.value = '';
            output.hidden = true;
            await refresh();
        }, status));
        body.append(summary, recent, actions, output, list);
        await refresh();
    }
    async function openGateway() {
        const { body, status } = openModal('Remote gateway');
        try {
            const saved = (await electron_1.ipcRenderer.invoke('storage:get-gateway'));
            if (!body.isConnected)
                return;
            body.append(element('p', 'agy-muted', 'Connect to your proxy gateway to import its model aliases and open its management dashboard.'));
            const url = field(body, 'Gateway URL', 'agy-gateway-url', saved?.url || '', 'url');
            const token = field(body, 'Gateway token', 'agy-gateway-token', saved?.token || '', 'password');
            const dashboard = field(body, 'Dashboard URL (optional)', 'agy-dashboard-url', saved?.dashboardUrl || '', 'url');
            const config = () => ({
                url: validUrl(url.value),
                token: token.value.trim(),
                dashboardUrl: dashboard.value.trim() ? validUrl(dashboard.value) : '',
            });
            const save = async () => {
                requireSuccess(await electron_1.ipcRenderer.invoke('storage:save-gateway', config()));
            };
            const actions = element('div', 'agy-actions');
            actions.append(button('Save connection', async () => {
                await save();
                setStatus(status, 'Gateway connection saved.');
            }, status, true), button('Test gateway', async () => {
                setStatus(status, 'Connecting…');
                const result = requireSuccess(await electron_1.ipcRenderer.invoke('storage:test-gateway', config()));
                setStatus(status, result.message || 'Gateway reachable and authentication accepted.');
            }, status), button('Import model aliases', async () => {
                await save();
                const result = requireSuccess(await electron_1.ipcRenderer.invoke('storage:import-gateway-models'));
                await modelsChanged();
                setStatus(status, `Imported ${result.count ?? 0} gateway models.`);
            }, status), button('Open dashboard', async () => {
                await save();
                requireSuccess(await electron_1.ipcRenderer.invoke('storage:open-gateway-dashboard'));
            }, status));
            body.append(actions);
        }
        catch (error) {
            setStatus(status, String(error), true);
        }
    }
    function findSettingsMount() {
        // Desktop settings are a modal over /c/...; older layouts use a settings route.
        // A chat span saying "MCP" is not evidence that the settings page is open.
        const settingsRoot = Array.from(document.querySelectorAll('[role="dialog"][aria-label="Settings"],.settings-modal-container,[data-testid="settings-view"],[data-testid="settings-panel"]')).find(isSettingsContent);
        const settingsRoute = /^\/settings(?:\/|$)/i.test(window.location.pathname) || /^#\/?settings(?:\/|\?|$)/i.test(window.location.hash);
        const root = settingsRoot || (settingsRoute ? document.body : null);
        if (!root)
            return null;
        const headings = Array.from(root.querySelectorAll('h1,h2,h3,h4,[role="heading"],div,span'));
        const heading = headings.find((node) => node.children.length === 0 &&
            /^(Models\s*(?:&|and)\s*Usage|Model Settings|MCP Servers|MCP)$/i.test(node.textContent?.trim() || '') &&
            isSettingsContent(node));
        if (heading) {
            const section = heading.closest('section');
            if (section && root.contains(section))
                return section;
            const panel = heading.closest('[role="tabpanel"]');
            if (panel && root.contains(panel))
                return panel;
            let content = heading;
            while (content.parentElement && content.parentElement !== root) {
                if (content.parentElement.classList.contains('overflow-y-auto'))
                    return content;
                content = content.parentElement;
            }
            const fallback = heading.parentElement?.parentElement || heading.parentElement;
            return fallback && root.contains(fallback) ? fallback : root;
        }
        const refresh = findRefreshButton(root);
        const legacy = refresh?.parentElement?.parentElement?.parentElement;
        if (legacy &&
            root.contains(legacy) &&
            isSettingsContent(legacy) &&
            /MCP|Model Context Protocol/i.test(legacy.textContent || ''))
            return legacy;
        return null;
    }
    function formatUpdateDate(iso) {
        if (!iso)
            return '';
        const parsed = new Date(iso);
        if (Number.isNaN(parsed.getTime()))
            return '';
        return parsed.toISOString().slice(0, 10);
    }
    function renderUpdateBanner(banner, result) {
        banner.replaceChildren();
        banner.dataset.state = result.upToDate ? 'current' : 'available';
        const summary = element('div', 'agy-update-summary');
        const dot = element('span', 'agy-update-dot');
        dot.setAttribute('aria-hidden', 'true');
        const textWrap = element('div');
        const repoRef = `${result.repo || 'vahapogut/antigravity-add-model'}@${result.branch || 'main'}`;
        const shortSha = result.latestCommit || result.currentCommit || '';
        const dateLabel = formatUpdateDate(result.latestDate);
        const meta = [shortSha, dateLabel].filter(Boolean).join(' · ');
        if (result.upToDate) {
            textWrap.append(element('span', '', `Up to date with ${repoRef} (`), element('span', 'agy-update-sha', meta || shortSha), element('span', '', ')'));
        }
        else {
            const headline = element('div');
            headline.append(element('span', '', `Update available on ${repoRef}`));
            textWrap.append(headline);
            const detail = element('div', 'agy-muted');
            detail.append(element('span', 'agy-update-sha', meta || shortSha), element('span', '', result.latestMessage ? ` — ${result.latestMessage}` : ''));
            textWrap.append(detail);
        }
        summary.append(dot, textWrap);
        const linkActions = element('div', 'agy-actions');
        const mainStatus = document.getElementById('agy-main-status') || undefined;
        const compareUrl = result.compareUrl;
        if (!result.upToDate && compareUrl) {
            linkActions.append(button('View changes', async () => {
                requireSuccess(await storageAPI.openUpstreamUrl(compareUrl));
            }, mainStatus, false, 'xs'));
        }
        const repoLink = result.repoUrl || 'https://github.com/vahapogut/antigravity-add-model';
        linkActions.append(button('Open repo', async () => {
            requireSuccess(await storageAPI.openUpstreamUrl(repoLink));
        }, mainStatus, false, 'xs'));
        banner.append(summary, linkActions);
    }
    function renderUpdateError(banner, message) {
        banner.replaceChildren();
        banner.dataset.state = 'error';
        const summary = element('div', 'agy-update-summary');
        const dot = element('span', 'agy-update-dot');
        dot.setAttribute('aria-hidden', 'true');
        summary.append(dot, element('span', '', message));
        banner.append(summary);
    }
    function injectCustomModelsSection() {
        const mount = findSettingsMount();
        const existing = document.getElementById('agy-custom-models-section');
        if (existing && mount && existing.parentElement === mount)
            return;
        existing?.remove();
        if (!mount)
            return;
        installStyles();
        const uiPrefs = readUiPrefs();
        const section = element('section');
        section.id = 'agy-custom-models-section';
        section.setAttribute('aria-label', 'Custom Models');
        section.dataset.configOpen = String(uiPrefs.showConfig);
        const header = element('div', 'agy-toolbar');
        const addModel = button('Add model', () => openModelModal(), undefined, true);
        addModel.id = 'agy-add-model';
        header.append(element('h2', '', 'Custom Models'), addModel);
        const sectionHeader = element('div', 'agy-section-header');
        sectionHeader.append(header, element('p', 'agy-section-subtitle', 'Provider connections, local models, and remote gateways'));
        const controlsCard = element('div', 'agy-card agy-controls-card');
        controlsCard.id = 'agy-controls-card';
        const configSwitch = nativeSwitchRow('agy-toggle-config', 'Configuration tools', 'Show update check, discovery, import/export, and per-model utility controls', uiPrefs.showConfig, (next) => {
            const updated = { ...readUiPrefs(), showConfig: next };
            writeUiPrefs(updated);
            syncConfigToolsVisibility(section, next);
        });
        const disabledSwitch = nativeSwitchRow('agy-toggle-disabled', 'Show disabled models', 'Display disabled presets and inactive provider groups', uiPrefs.showDisabled, (next) => {
            const updated = { ...readUiPrefs(), showDisabled: next };
            writeUiPrefs(updated);
            void renderCustomModelsList();
        });
        controlsCard.append(configSwitch.row, disabledSwitch.row);
        const updateBanner = element('div', 'agy-update-banner');
        updateBanner.id = 'agy-update-status';
        updateBanner.setAttribute('role', 'status');
        updateBanner.setAttribute('aria-live', 'polite');
        const checkUpdateBtn = button('Check update', async () => {
            const originalLabel = checkUpdateBtn.textContent || 'Check update';
            checkUpdateBtn.textContent = 'Checking…';
            try {
                const result = await storageAPI.checkUpstreamUpdate();
                requireSuccess(result);
                if (updateBanner.isConnected)
                    renderUpdateBanner(updateBanner, result);
            }
            catch (error) {
                if (updateBanner.isConnected) {
                    renderUpdateError(updateBanner, error instanceof Error ? error.message : 'Could not check upstream updates.');
                }
            }
            finally {
                if (checkUpdateBtn.isConnected)
                    checkUpdateBtn.textContent = originalLabel;
            }
        });
        checkUpdateBtn.id = 'agy-check-update';
        const updateCard = element('div', 'agy-card agy-update-card');
        const updateRow = element('div', 'agy-row agy-update-row');
        const updateInfo = element('div', 'agy-row-info');
        const updateTitle = element('div', 'agy-row-title');
        updateTitle.append(element('span', 'agy-row-name', 'Antigravity Add Model'));
        updateInfo.append(updateTitle, element('div', 'agy-row-id', 'Upstream: vahapogut/antigravity-add-model (main)'));
        const updateActions = element('div', 'agy-actions');
        updateActions.append(checkUpdateBtn);
        updateRow.append(updateInfo, updateActions);
        updateCard.append(updateRow, updateBanner);
        const actions = element('div', 'agy-actions agy-tools-bar');
        actions.append(button('Discover local', discoverLocal, undefined, false, 'xs'), button('Import', () => openImportExport('import'), undefined, false, 'xs'), button('Export', () => openImportExport('export'), undefined, false, 'xs'), button('Remote gateway', openGateway, undefined, false, 'xs'), button('Diagnostics', openDiagnostics, undefined, false, 'xs'));
        const configPanel = element('div');
        configPanel.id = 'agy-config-tools-panel';
        configPanel.hidden = !uiPrefs.showConfig;
        configPanel.append(updateCard, actions);
        const search = field(section, 'Search models', 'agy-model-search', searchTerm, 'search');
        search.placeholder = 'Search by name, model ID or provider';
        search.addEventListener('input', () => {
            searchTerm = search.value.trim().toLowerCase();
            void renderCustomModelsList();
        });
        const content = element('div');
        content.id = 'agy-custom-models-content';
        const fleet = element('div', 'agy-fleet');
        fleet.id = 'agy-google-account-pool-section';
        fleet.setAttribute('aria-label', 'Google account fleet and quotas');
        fleet.hidden = true;
        const status = statusNode();
        status.id = 'agy-main-status';
        section.prepend(sectionHeader, controlsCard, configPanel);
        section.append(status, fleet, content);
        mount.append(section);
        void renderCustomModelsList();
    }
    let pickerSearch;
    let pickerSessionSeq = 0;
    function pickerVisible(menu) {
        if (!menu.isConnected)
            return false;
        for (let node = menu; node; node = node.parentElement) {
            if (node.hidden || node.getAttribute('aria-hidden') === 'true' || node.getAttribute('data-state') === 'closed')
                return false;
            const style = window.getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden')
                return false;
        }
        return true;
    }
    const knownNativeLabels = new Set();
    const customCatalogLabels = new Map();
    function supportsReasoningEffort(model) {
        if (model.enabled === false || model.nativePickerAvailable === false || model.supportsThinking === false)
            return false;
        const format = resolveModelApiFormat(model);
        return format === 'openai' || format === 'anthropic' || format === 'google';
    }
    function hasExplicitPreloadThinkingConfig(model) {
        if (typeof model.thinkingBudget === 'number' && Number.isFinite(model.thinkingBudget) && model.thinkingBudget > 0) {
            return true;
        }
        const activeEffort = (value) => typeof value === 'string' && value.trim() !== '' && value.trim() !== 'none';
        if (activeEffort(model.reasoningEffort) || activeEffort(model.defaultReasoningEffort)) {
            return true;
        }
        return (Array.isArray(model.supportedReasoningEfforts) && model.supportedReasoningEfforts.some(activeEffort));
    }
    function detectPreloadCapabilities(model) {
        const format = resolveModelApiFormat(model);
        const nameLower = String(model.name || '').toLowerCase();
        const extLower = String(model.externalModelName || '').toLowerCase();
        const displayLower = String(model.displayName || '').toLowerCase();
        const allNames = `${nameLower} ${extLower} ${displayLower}`;
        const isDeepSeek = /deepseek/i.test(allNames);
        const isClaude = model.provider === 'anthropic' || /claude|opus|sonnet/i.test(`${nameLower} ${extLower}`);
        const supportsThinking = typeof model.supportsThinking === 'boolean'
            ? model.supportsThinking
            : hasExplicitPreloadThinkingConfig(model) ||
                model.provider === 'anthropic' ||
                model.provider === 'openai' ||
                model.provider === 'openrouter' ||
                THINKING_NAME_PATTERN.test(allNames);
        const positiveTokenLimit = (value) => {
            if (typeof value !== 'number' && typeof value !== 'string')
                return 0;
            if (typeof value === 'string' && !value.trim())
                return 0;
            const parsed = Number(value);
            return Number.isFinite(parsed) && parsed >= 1 ? Math.min(2147483647, Math.floor(parsed)) : 0;
        };
        const supportsImages = typeof model.supportsImages === 'boolean'
            ? model.supportsImages
            : typeof model.supportsVision === 'boolean'
                ? model.supportsVision
                : model.provider === 'anthropic' ||
                    format === 'google' ||
                    model.provider === 'google-cloudcode' ||
                    IMAGE_NAME_PATTERN.test(allNames) ||
                    DEEPSEEK_IMAGE_PATTERN.test(allNames);
        const supportsPdf = format === 'anthropic' || format === 'google';
        const maxTokens = positiveTokenLimit(model.nativeContextWindow) ||
            positiveTokenLimit(model.contextWindow) ||
            (isClaude ? 200000 : 1048576);
        const maxOutputTokens = positiveTokenLimit(model.nativeMaxOutputTokens) ||
            positiveTokenLimit(model.maxOutputTokens) ||
            (isDeepSeek || supportsThinking ? 32768 : 16384);
        const nativeGoogle = !model.gateway && format === 'google';
        const supportedMimeTypes = {
            ...(supportsImages
                ? {
                    'image/png': true,
                    'image/jpeg': true,
                    'image/webp': true,
                    'image/gif': true,
                    ...(nativeGoogle ? { 'image/heic': true, 'image/heif': true } : {}),
                }
                : {}),
            'text/plain': true,
            'text/markdown': true,
            'text/html': true,
            'text/css': true,
            'text/xml': true,
            'text/csv': true,
            'application/json': true,
            ...(supportsPdf ? { 'application/pdf': true } : {}),
            'text/javascript': true,
            'text/x-typescript': true,
            'text/x-python': true,
            'application/x-javascript': true,
            'application/x-typescript': true,
            'application/x-python-code': true,
            'application/x-ipynb+json': true,
        };
        return {
            format,
            supportsImages,
            supportsThinking,
            supportsPdf,
            maxTokens,
            maxOutputTokens,
            supportedMimeTypes,
        };
    }
    function legacyModelSlug(model) {
        return ('custom-' +
            String(model.externalModelName || model.name || '')
                .replace(/^models\//, '')
                .replace(/[^a-zA-Z0-9]+/g, '-')
                .replace(/^-+|-+$/g, '')
                .toLowerCase());
    }
    function readTextExcluding(node, shouldSkip) {
        let text = '';
        for (const child of Array.from(node.childNodes)) {
            if (child.nodeType === Node.TEXT_NODE) {
                text += child.textContent || '';
            }
            else if (child.nodeType === Node.ELEMENT_NODE) {
                const el = child;
                if (shouldSkip(el))
                    continue;
                text += readTextExcluding(el, shouldSkip);
            }
        }
        return text;
    }
    function rowOriginalText(node) {
        return readTextExcluding(node, (el) => el.classList.contains('agy-reasoning-control') || el.classList.contains('agy-reasoning-panel'));
    }
    function rowLeafLabel(row) {
        const directElements = Array.from(row.children).filter((child) => !child.classList.contains('agy-reasoning-control') && !child.classList.contains('agy-reasoning-panel'));
        if (!directElements.length) {
            const label = rowOriginalText(row).trim();
            return label || null;
        }
        const leaves = [];
        const stack = [...directElements];
        while (stack.length) {
            const current = stack.pop();
            if (!current)
                continue;
            const childEls = Array.from(current.children).filter((child) => !child.classList.contains('agy-reasoning-control') && !child.classList.contains('agy-reasoning-panel'));
            if (childEls.length) {
                for (const child of childEls)
                    stack.push(child);
            }
            else {
                const text = (current.textContent || '').trim();
                if (text)
                    leaves.push(text);
            }
        }
        return leaves.length === 1 ? leaves[0] : null;
    }
    function rowNativeIdentifier(row) {
        for (const attr of ['data-model', 'data-model-id', 'data-catalog-id', 'data-item-id', 'data-value']) {
            const value = row.getAttribute(attr)?.trim();
            if (value)
                return value;
        }
        return null;
    }
    function isRowEligibleForReasoning(row, menu) {
        if (row.closest('.agy-model-search-box, .agy-reasoning-control, .agy-reasoning-panel'))
            return false;
        if (row.parentElement?.closest('[role="menu"], [role="listbox"]') !== menu)
            return false;
        if (row.getAttribute('aria-disabled') === 'true' ||
            row.hasAttribute('disabled') ||
            row.disabled ||
            row.getAttribute('data-disabled') === '' ||
            row.getAttribute('data-disabled') === 'true') {
            return false;
        }
        const hasPopup = row.getAttribute('aria-haspopup');
        if ((hasPopup && hasPopup !== 'false') || row.hasAttribute('aria-expanded'))
            return false;
        return !/^View\s+Usage/i.test(rowOriginalText(row).trim());
    }
    function buildUniqueCustomIdMap(enabledModels) {
        const idCandidates = new Map();
        const addIdCandidate = (key, entry) => {
            if (typeof key !== 'string' || !key.trim())
                return;
            const trimmed = key.trim();
            const list = idCandidates.get(trimmed) || [];
            if (!list.includes(entry))
                list.push(entry);
            idCandidates.set(trimmed, list);
        };
        for (const entry of enabledModels) {
            addIdCandidate(entry.name, entry);
            addIdCandidate(entry.nativeCatalogId, entry);
            addIdCandidate(entry.nativeModelId, entry);
            addIdCandidate(legacyModelSlug(entry), entry);
        }
        const uniqueById = new Map();
        for (const [id, list] of idCandidates) {
            if (list.length === 1)
                uniqueById.set(id, list[0]);
        }
        return uniqueById;
    }
    function matchPickerRows(rows, enabledModels, menu) {
        const uniqueById = buildUniqueCustomIdMap(enabledModels);
        let learnedNativeLabel = false;
        const recordNativeLabel = (label) => {
            const clean = label?.trim();
            if (clean && !knownNativeLabels.has(clean)) {
                knownNativeLabels.add(clean);
                learnedNativeLabel = true;
            }
        };
        for (const row of rows) {
            if (row.closest('.agy-model-search-box, .agy-reasoning-control, .agy-reasoning-panel'))
                continue;
            if (row.parentElement?.closest('[role="menu"], [role="listbox"]') !== menu)
                continue;
            const effortGroup = row.querySelector('[data-testid="model-selector-effort-group"]');
            if (effortGroup) {
                recordNativeLabel(effortGroup.textContent);
                continue;
            }
            const hasPopup = row.getAttribute('aria-haspopup');
            if (hasPopup && hasPopup !== 'false') {
                const label = rowLeafLabel(row);
                if (label && !/^View\s+Usage/i.test(label))
                    recordNativeLabel(label);
            }
        }
        const baseLabelCounts = new Map();
        const disambigCounts = new Map();
        for (const entry of enabledModels) {
            const baseLabel = String(entry.displayName || entry.name).trim();
            if (baseLabel)
                baseLabelCounts.set(baseLabel, (baseLabelCounts.get(baseLabel) || 0) + 1);
            const disambig = `${baseLabel} (${String(entry.name).replace(/^models\//, '')})`;
            disambigCounts.set(disambig, (disambigCounts.get(disambig) || 0) + 1);
        }
        const uniqueBaseByLabel = new Map();
        const uniqueDisambigByLabel = new Map();
        for (const entry of enabledModels) {
            const baseLabel = String(entry.displayName || entry.name).trim();
            const disambig = `${baseLabel} (${String(entry.name).replace(/^models\//, '')})`;
            if (disambigCounts.get(disambig) === 1 && !baseLabelCounts.has(disambig)) {
                uniqueDisambigByLabel.set(disambig, entry);
            }
            const catalogLabel = customCatalogLabels.get(entry.name);
            if (catalogLabel && catalogLabel !== baseLabel && !knownNativeLabels.has(catalogLabel)) {
                uniqueDisambigByLabel.set(catalogLabel, entry);
            }
            else if (baseLabel && baseLabelCounts.get(baseLabel) === 1) {
                uniqueBaseByLabel.set(baseLabel, entry);
            }
        }
        const candidates = [];
        const rowCounts = new Map();
        const matchedEntries = new Set();
        const pendingPlainRows = [];
        for (const row of rows) {
            if (!isRowEligibleForReasoning(row, menu))
                continue;
            const nativeId = rowNativeIdentifier(row);
            if (nativeId) {
                const matched = uniqueById.get(nativeId);
                if (matched) {
                    candidates.push([row, matched]);
                    rowCounts.set(matched.name, (rowCounts.get(matched.name) || 0) + 1);
                    matchedEntries.add(matched.name);
                }
                else {
                    recordNativeLabel(rowLeafLabel(row));
                }
                continue;
            }
            const label = rowLeafLabel(row);
            if (!label)
                continue;
            const disambigMatched = uniqueDisambigByLabel.get(label);
            if (disambigMatched) {
                candidates.push([row, disambigMatched]);
                rowCounts.set(disambigMatched.name, (rowCounts.get(disambigMatched.name) || 0) + 1);
                matchedEntries.add(disambigMatched.name);
                const baseLabel = String(disambigMatched.displayName || disambigMatched.name).trim();
                if (baseLabel && label !== baseLabel) {
                    customCatalogLabels.set(disambigMatched.name, label);
                    recordNativeLabel(baseLabel);
                }
                continue;
            }
            pendingPlainRows.push([row, label]);
        }
        for (const [row, label] of pendingPlainRows) {
            if (knownNativeLabels.has(label))
                continue;
            const matched = uniqueBaseByLabel.get(label);
            if (!matched || matchedEntries.has(matched.name)) {
                if (matched)
                    recordNativeLabel(label);
                continue;
            }
            candidates.push([row, matched]);
            rowCounts.set(matched.name, (rowCounts.get(matched.name) || 0) + 1);
        }
        if (learnedNativeLabel)
            syncModelTriggerEffort(enabledModels);
        const result = new Map();
        for (const [row, entry] of candidates) {
            if (rowCounts.get(entry.name) === 1 && supportsReasoningEffort(entry)) {
                result.set(row, entry);
            }
        }
        return result;
    }
    function checkModelPickerSearch() {
        if (pickerSearch) {
            if (pickerVisible(pickerSearch.menu)) {
                pickerSearch.update();
                return;
            }
            pickerSearch.cleanup();
            pickerSearch = undefined;
        }
        const menus = Array.from(document.querySelectorAll('[role="menu"], [role="listbox"]'));
        const menu = menus.find((candidate) => {
            if (!pickerVisible(candidate) ||
                candidate.closest('#agy-modal-overlay, #agy-custom-models-section') ||
                candidate.parentElement?.closest('[role="menu"], [role="listbox"]') ||
                candidate.matches('[data-radix-menu-sub-content], [data-radix-dropdown-menu-sub-content]'))
                return false;
            const trigger = document.getElementById(candidate.getAttribute('aria-labelledby') || '');
            if (trigger?.closest('[role="menuitem"], [role="menuitemradio"]'))
                return false;
            if (trigger?.matches('[data-testid="model-selector-trigger"][aria-expanded="true"]') &&
                candidate.id &&
                trigger.getAttribute('aria-controls') === candidate.id)
                return true;
            const leaves = Array.from(candidate.querySelectorAll('*')).filter((node) => !node.children.length);
            const labels = leaves.map((node) => node.textContent?.trim() || '').filter(Boolean);
            return labels.slice(0, 2).includes('Model') && labels.some((label) => /^View\s+Usage$/i.test(label));
        });
        if (!menu)
            return;
        installStyles();
        const sessionId = ++pickerSessionSeq;
        const box = element('div', 'agy-model-search-box');
        const input = element('input', 'agy-model-search-input no-focus-ring');
        input.type = 'search';
        input.placeholder = 'Search models…';
        input.setAttribute('aria-label', 'Search models');
        const empty = element('div', 'agy-model-no-results', 'No matching models');
        empty.hidden = true;
        box.append(input);
        const header = Array.from(menu.querySelectorAll('*')).find((node) => !node.children.length && node.textContent?.trim() === 'Model');
        (header || menu).insertAdjacentElement(header ? 'afterend' : 'afterbegin', box);
        box.after(empty);
        const displays = new Map();
        const items = () => Array.from(menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], button')).filter((node) => !node.parentElement?.closest('[role="menuitem"], [role="menuitemradio"], [role="option"]') &&
            !node.closest('.agy-model-search-box, .agy-reasoning-control, .agy-reasoning-panel, [data-testid="model-selector-view-usage"]') &&
            !/^View\s+Usage/i.test(rowOriginalText(node).trim()));
        const restore = (node) => {
            const old = displays.get(node);
            if (!old)
                return;
            if (old.value)
                node.style.setProperty('display', old.value, old.priority);
            else
                node.style.removeProperty('display');
            displays.delete(node);
        };
        const cachedModels = customModelsCache.models.length
            ? customModelsCache.models.filter((entry) => entry && entry.enabled !== false)
            : readPickerModelCache();
        let pickerModels = cachedModels.length ? cachedModels : null;
        let activePanel = null;
        let savingReasoning = false;
        let hoverCloseTimer;
        const rowDisposers = new Map();
        const setTriggerDisabled = (trigger, disabled) => {
            if (trigger instanceof HTMLButtonElement) {
                trigger.disabled = disabled;
            }
            else if (disabled) {
                trigger.dataset.disabled = 'true';
            }
            else {
                delete trigger.dataset.disabled;
            }
        };
        const setTriggerExpanded = (trigger, expanded) => {
            if (trigger instanceof HTMLButtonElement) {
                trigger.setAttribute('aria-expanded', String(expanded));
            }
            else if (expanded) {
                trigger.dataset.expanded = 'true';
            }
            else {
                delete trigger.dataset.expanded;
            }
        };
        const ensureBodyPanelZIndex = (panel) => {
            let maxZ = 0;
            for (let node = menu; node && node !== document.body; node = node.parentElement) {
                const z = Number(window.getComputedStyle(node).zIndex);
                if (Number.isFinite(z) && z > maxZ)
                    maxZ = z;
            }
            if (maxZ >= 6000)
                panel.style.zIndex = String(maxZ + 1);
        };
        const cancelHoverClose = () => {
            if (hoverCloseTimer) {
                clearTimeout(hoverCloseTimer);
                hoverCloseTimer = undefined;
            }
        };
        const applyPanelTheme = (panel, panelHeader, optionButtons) => {
            if (hasNativeAntigravityTheme()) {
                // Real Antigravity already provides authoritative CSS custom properties
                // (--glass, --glass-border, --secondary-foreground, --foreground, --muted-foreground,
                // --font-weight-normal/medium) and .agy-overlay/.surface-glass/.agy-overlay-item rules.
                // Avoid inline color/fontWeight overrides that would freeze unselected colors or break :hover.
                return;
            }
            let current = menu;
            while (current) {
                const bg = window.getComputedStyle(current).backgroundColor;
                if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
                    panel.style.backgroundColor = bg;
                    break;
                }
                current = current.parentElement;
            }
            const menuStyle = window.getComputedStyle(menu);
            const tokens = sampleNativeMenuTokens(menu, header);
            if (menuStyle.color)
                panel.style.color = menuStyle.color;
            panel.style.fontFamily = tokens.itemFontFamily || menuStyle.fontFamily || '';
            panel.style.fontSize = tokens.itemFontSize || '13px';
            if (tokens.itemLineHeight)
                panel.style.lineHeight = tokens.itemLineHeight;
            if (menuStyle.padding && menuStyle.padding !== '0px') {
                panel.style.padding = menuStyle.padding;
            }
            if (menuStyle.borderRadius && menuStyle.borderRadius !== '0px') {
                panel.style.borderRadius = menuStyle.borderRadius;
            }
            if (menuStyle.borderColor && menuStyle.borderColor !== 'transparent' && menuStyle.borderColor !== 'rgba(0, 0, 0, 0)') {
                panel.style.borderColor = menuStyle.borderColor;
            }
            if (menuStyle.boxShadow && menuStyle.boxShadow !== 'none') {
                panel.style.boxShadow = menuStyle.boxShadow;
            }
            if (tokens.headerFontSize)
                panelHeader.style.fontSize = tokens.headerFontSize;
            if (tokens.headerFontWeight)
                panelHeader.style.fontWeight = tokens.headerFontWeight;
            if (tokens.headerFontFamily)
                panelHeader.style.fontFamily = tokens.headerFontFamily;
            if (tokens.headerLineHeight)
                panelHeader.style.lineHeight = tokens.headerLineHeight;
            if (tokens.headerColor)
                panelHeader.style.color = tokens.headerColor;
            if (tokens.headerOpacity)
                panelHeader.style.opacity = tokens.headerOpacity;
            if (tokens.itemPaddingLeft)
                panelHeader.style.paddingLeft = tokens.itemPaddingLeft;
            if (tokens.itemPaddingRight)
                panelHeader.style.paddingRight = tokens.itemPaddingRight;
            for (const optionButton of optionButtons) {
                if (tokens.itemPaddingTop)
                    optionButton.style.paddingTop = tokens.itemPaddingTop;
                if (tokens.itemPaddingRight)
                    optionButton.style.paddingRight = tokens.itemPaddingRight;
                if (tokens.itemPaddingBottom)
                    optionButton.style.paddingBottom = tokens.itemPaddingBottom;
                if (tokens.itemPaddingLeft)
                    optionButton.style.paddingLeft = tokens.itemPaddingLeft;
                if (tokens.itemBorderRadius)
                    optionButton.style.borderRadius = tokens.itemBorderRadius;
                if (tokens.itemLineHeight)
                    optionButton.style.lineHeight = tokens.itemLineHeight;
                if (optionButton.getAttribute('aria-checked') === 'true') {
                    if (tokens.selectedColor)
                        optionButton.style.color = tokens.selectedColor;
                }
                else {
                    if (tokens.itemColor)
                        optionButton.style.color = tokens.itemColor;
                    if (tokens.itemFontWeight)
                        optionButton.style.fontWeight = tokens.itemFontWeight;
                }
            }
        };
        const positionReasoningPanel = (panel, row) => {
            const margin = 8;
            const gap = 4;
            const menuRect = menu.getBoundingClientRect();
            const rowRect = row.getBoundingClientRect();
            const panelRect = panel.getBoundingClientRect();
            const panelWidth = panelRect.width > 0 ? panelRect.width : 176;
            const panelHeight = panelRect.height > 0 ? panelRect.height : 240;
            const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1024;
            const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 768;
            const rightX = menuRect.right + gap;
            const leftX = menuRect.left - gap - panelWidth;
            let side = 'right';
            let left = rightX;
            if (rightX + panelWidth <= viewportWidth - margin) {
                side = 'right';
                left = rightX;
            }
            else if (leftX >= margin) {
                side = 'left';
                left = leftX;
            }
            else {
                side = viewportWidth - menuRect.right >= menuRect.left ? 'right' : 'left';
                left = Math.max(margin, Math.min(viewportWidth - margin - panelWidth, side === 'right' ? rightX : leftX));
            }
            const maxHeight = Math.max(120, viewportHeight - margin * 2);
            const effectiveHeight = Math.min(panelHeight, maxHeight);
            const top = Math.max(margin, Math.min(viewportHeight - margin - effectiveHeight, rowRect.top - 5));
            const nextLeft = `${Math.round(left)}px`;
            const nextTop = `${Math.round(top)}px`;
            const nextMaxHeight = `${Math.round(maxHeight)}px`;
            if (panel.dataset.side !== side)
                panel.dataset.side = side;
            if (panel.style.left !== nextLeft)
                panel.style.left = nextLeft;
            if (panel.style.top !== nextTop)
                panel.style.top = nextTop;
            if (panel.style.maxHeight !== nextMaxHeight)
                panel.style.maxHeight = nextMaxHeight;
        };
        const closeReasoningPanel = (restoreFocus = false) => {
            cancelHoverClose();
            if (!activePanel)
                return;
            const { row, trigger, panel, returnFocusTarget } = activePanel;
            activePanel = null;
            delete row.dataset.agyEffortOpen;
            const popoverPanel = panel;
            if (typeof popoverPanel.hidePopover === 'function') {
                try {
                    popoverPanel.hidePopover();
                }
                catch {
                    // Ignore if popover was already closed or disconnected.
                }
            }
            panel.remove();
            setTriggerExpanded(trigger, false);
            if (restoreFocus && returnFocusTarget.isConnected)
                returnFocusTarget.focus({ preventScroll: true });
        };
        const scheduleHoverClose = (relatedTarget) => {
            cancelHoverClose();
            if (!activePanel || savingReasoning)
                return;
            const nextNode = relatedTarget instanceof Node ? relatedTarget : null;
            if (nextNode && (activePanel.panel.contains(nextNode) || activePanel.row.contains(nextNode)))
                return;
            hoverCloseTimer = setTimeout(() => {
                hoverCloseTimer = undefined;
                if (!activePanel || savingReasoning)
                    return;
                if (document.activeElement && activePanel.panel.contains(document.activeElement))
                    return;
                closeReasoningPanel(false);
            }, 160);
        };
        const saveReasoningEffort = async (modelName, effortValue, row, valueNode, trigger, panel, errorNode) => {
            if (savingReasoning)
                return;
            savingReasoning = true;
            const optionButtons = Array.from(panel.querySelectorAll('.agy-reasoning-option'));
            for (const optionButton of optionButtons)
                optionButton.disabled = true;
            setTriggerDisabled(trigger, true);
            panel.setAttribute('aria-busy', 'true');
            errorNode.textContent = '';
            try {
                const model = pickerModels?.find((entry) => entry.name === modelName);
                if (!model)
                    throw new Error('The selected model is unavailable');
                const nextEffort = effortValue || undefined;
                requireSuccess(await storageAPI.setReasoningEffort(model, nextEffort));
                const updated = { ...model, reasoningEffort: nextEffort };
                const updateModel = (entry) => entry.name === modelName ? { ...entry, reasoningEffort: nextEffort } : entry;
                modelList = modelList.map(updateModel);
                pickerModels = pickerModels?.map(updateModel) ?? null;
                if (customModelsCache.models.length) {
                    syncPickerCache(customModelsCache.models.map(updateModel));
                }
                else {
                    writePickerModelCache(pickerModels || []);
                    syncModelTriggerEffort(pickerModels || []);
                }
                if (sessionId !== pickerSessionSeq)
                    void pickerSearch?.refresh();
                if (sessionId === pickerSessionSeq && pickerSearch?.menu === menu) {
                    if (trigger.isConnected)
                        renderReasoningLabel(valueNode, trigger, updated);
                    closeReasoningPanel(false);
                    if (pickerVisible(menu) && row.isConnected && pickerVisible(row)) {
                        row.click();
                    }
                }
            }
            catch (error) {
                const message = error instanceof Error && error.message.trim()
                    ? error.message.trim()
                    : 'Could not save thinking effort. Try again.';
                if (sessionId === pickerSessionSeq && errorNode.isConnected) {
                    errorNode.textContent = message;
                }
                if (/changed|unavailable|not found|no longer exists|stale/i.test(message)) {
                    customModelsCache.ts = 0;
                    if (sessionId === pickerSessionSeq && pickerSearch?.menu === menu) {
                        void pickerSearch.refresh();
                    }
                }
            }
            finally {
                savingReasoning = false;
                if (panel.isConnected) {
                    panel.removeAttribute('aria-busy');
                    for (const optionButton of optionButtons)
                        optionButton.disabled = false;
                }
                if (trigger.isConnected)
                    setTriggerDisabled(trigger, false);
            }
        };
        const openReasoningPanel = (row, valueNode, trigger, modelName, focusOption, returnFocusTarget) => {
            cancelHoverClose();
            if (activePanel?.row === row) {
                activePanel.returnFocusTarget = returnFocusTarget;
                if (focusOption) {
                    const currentButtons = Array.from(activePanel.panel.querySelectorAll('.agy-reasoning-option'));
                    const target = currentButtons.find((btn) => btn.getAttribute('aria-checked') === 'true') || currentButtons[0];
                    target?.focus({ preventScroll: true });
                }
                return;
            }
            closeReasoningPanel(false);
            const entry = pickerModels?.find((item) => item.name === modelName);
            if (!entry)
                return;
            const currentEffort = typeof entry.reasoningEffort === 'string' ? entry.reasoningEffort.trim() : '';
            const panel = element('div', 'agy-overlay surface-glass agy-reasoning-panel');
            panel.style.position = 'fixed';
            panel.setAttribute('role', 'menu');
            panel.setAttribute('aria-label', `Thinking effort for ${entry.displayName || entry.name}`);
            const popoverPanel = panel;
            const canUsePopover = typeof popoverPanel.showPopover === 'function';
            if (canUsePopover) {
                panel.setAttribute('popover', 'manual');
            }
            for (const evt of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
                panel.addEventListener(evt, (e) => e.stopPropagation());
            }
            panel.addEventListener('mouseenter', cancelHoverClose);
            panel.addEventListener('mouseleave', (e) => scheduleHoverClose(e.relatedTarget));
            const panelHeader = element('div', 'agy-reasoning-header');
            const headerTitle = element('span', '', 'Thinking effort');
            const infoIcon = element('span', 'agy-reasoning-info');
            infoIcon.title = 'Controls how much reasoning effort the model uses before responding.';
            infoIcon.append(createInfoIcon(menu));
            panelHeader.append(headerTitle, infoIcon);
            const optionsWrap = element('div', 'agy-reasoning-options');
            const errorNode = element('div', 'agy-reasoning-error');
            errorNode.setAttribute('role', 'status');
            errorNode.setAttribute('aria-live', 'polite');
            const optionButtons = [];
            for (const [value, caption] of reasoningOptions(entry)) {
                const isSelected = currentEffort === value;
                const optionButton = element('button', 'agy-overlay-item agy-reasoning-option no-focus-ring');
                optionButton.type = 'button';
                optionButton.setAttribute('role', 'menuitemradio');
                optionButton.dataset.effort = value;
                optionButton.setAttribute('aria-checked', String(isSelected));
                const optionLabel = value || entry.defaultReasoningEffort ? caption : 'Default';
                const labelSpan = element('span', 'agy-reasoning-option-label', optionLabel);
                const checkSpan = element('span', 'agy-reasoning-check');
                checkSpan.setAttribute('aria-hidden', 'true');
                checkSpan.dataset.selected = String(isSelected);
                if (isSelected)
                    checkSpan.append(createCheckIcon(menu));
                optionButton.append(labelSpan, checkSpan);
                const activate = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    void saveReasoningEffort(modelName, value, row, valueNode, trigger, panel, errorNode);
                };
                optionButton.addEventListener('click', activate);
                optionButton.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ')
                        activate(e);
                });
                optionButtons.push(optionButton);
                optionsWrap.append(optionButton);
            }
            panel.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' || e.key === 'ArrowLeft') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeReasoningPanel(true);
                    return;
                }
                if ((e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') && optionButtons.length) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.key === 'Home') {
                        optionButtons[0]?.focus({ preventScroll: true });
                        return;
                    }
                    if (e.key === 'End') {
                        optionButtons[optionButtons.length - 1]?.focus({ preventScroll: true });
                        return;
                    }
                    const currentIndex = optionButtons.indexOf(document.activeElement);
                    const delta = e.key === 'ArrowDown' ? 1 : -1;
                    const nextIndex = currentIndex < 0 ? 0 : (currentIndex + delta + optionButtons.length) % optionButtons.length;
                    optionButtons[nextIndex]?.focus({ preventScroll: true });
                }
            });
            panel.append(panelHeader, optionsWrap, errorNode);
            if (canUsePopover) {
                menu.append(panel);
            }
            else {
                (document.body || menu).append(panel);
            }
            applyPanelTheme(panel, panelHeader, optionButtons);
            if (canUsePopover) {
                try {
                    popoverPanel.showPopover();
                }
                catch {
                    // Remove popover attribute so UA `[popover]:not(:popover-open)` never hides the fixed fallback,
                    // and move to document.body so transformed or overflow-clipped menus cannot clip it.
                    panel.removeAttribute('popover');
                    if (document.body && panel.parentElement !== document.body) {
                        document.body.append(panel);
                    }
                }
            }
            if (panel.parentElement === document.body) {
                ensureBodyPanelZIndex(panel);
            }
            positionReasoningPanel(panel, row);
            setTriggerExpanded(trigger, true);
            row.dataset.agyEffortOpen = 'true';
            activePanel = { row, valueNode, trigger, panel, modelName, returnFocusTarget };
            if (focusOption) {
                const initialFocus = optionButtons.find((btn) => btn.getAttribute('aria-checked') === 'true') || optionButtons[0];
                initialFocus?.focus({ preventScroll: true });
            }
        };
        const toggleReasoningPanel = (row, valueNode, trigger, modelName, returnFocusTarget) => {
            if (activePanel?.row === row && activePanel.returnFocusTarget === returnFocusTarget) {
                closeReasoningPanel(true);
                return;
            }
            openReasoningPanel(row, valueNode, trigger, modelName, true, returnFocusTarget);
        };
        let nativeEffortStyle = sampleNativeMutedEffortStyle(menu);
        let sampledRowColGap;
        const applyEffortValueStyle = (valueNode, row) => {
            if (!hasNativeAntigravityTheme()) {
                if (nativeEffortStyle.color && valueNode.style.color !== nativeEffortStyle.color)
                    valueNode.style.color = nativeEffortStyle.color;
                if (nativeEffortStyle.opacity && valueNode.style.opacity !== nativeEffortStyle.opacity)
                    valueNode.style.opacity = nativeEffortStyle.opacity;
                if (nativeEffortStyle.fontSize && valueNode.style.fontSize !== nativeEffortStyle.fontSize)
                    valueNode.style.fontSize = nativeEffortStyle.fontSize;
                if (nativeEffortStyle.fontWeight && valueNode.style.fontWeight !== nativeEffortStyle.fontWeight)
                    valueNode.style.fontWeight = nativeEffortStyle.fontWeight;
                if (nativeEffortStyle.fontFamily && valueNode.style.fontFamily !== nativeEffortStyle.fontFamily)
                    valueNode.style.fontFamily = nativeEffortStyle.fontFamily;
                if (nativeEffortStyle.lineHeight && valueNode.style.lineHeight !== nativeEffortStyle.lineHeight)
                    valueNode.style.lineHeight = nativeEffortStyle.lineHeight;
                if (nativeEffortStyle.letterSpacing && valueNode.style.letterSpacing !== nativeEffortStyle.letterSpacing)
                    valueNode.style.letterSpacing = nativeEffortStyle.letterSpacing;
            }
            if (typeof nativeEffortStyle.gapPx === 'number') {
                if (sampledRowColGap === undefined) {
                    sampledRowColGap = parseFloat(window.getComputedStyle(row).columnGap) || 0;
                }
                const nextMarginLeft = `${Math.max(0, nativeEffortStyle.gapPx - sampledRowColGap)}px`;
                if (valueNode.style.marginLeft !== nextMarginLeft)
                    valueNode.style.marginLeft = nextMarginLeft;
            }
        };
        const accessoryDisposers = new Map();
        const pruneDetachedAccessories = () => {
            for (const [node, dispose] of accessoryDisposers) {
                if (!node.isConnected) {
                    dispose();
                    accessoryDisposers.delete(node);
                }
            }
        };
        const disposeRowAccessories = (row) => {
            row.querySelectorAll(':scope > [data-agy-effort-accessory]').forEach((node) => {
                accessoryDisposers.get(node)?.();
                accessoryDisposers.delete(node);
            });
        };
        const syncSelectedAccessory = (row) => {
            const accessory = row.querySelector(':scope > .ml-auto.shrink-0');
            const hasNativeCheck = !!accessory && !accessory.textContent?.trim() && !!accessory.querySelector('svg');
            if (hasNativeCheck && accessory) {
                accessory.setAttribute('data-agy-effort-accessory', '');
                row.dataset.agyEffortSelected = 'true';
                return accessory;
            }
            disposeRowAccessories(row);
            delete row.dataset.agyEffortSelected;
            return null;
        };
        const bindAccessoryToggle = (accessory, row, valueNode, trigger, modelName) => {
            if (!accessory || accessoryDisposers.has(accessory))
                return;
            const onAccessoryClick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!savingReasoning)
                    toggleReasoningPanel(row, valueNode, trigger, modelName, row);
            };
            const stopAccessoryPointer = (e) => e.stopPropagation();
            for (const evt of ['pointerdown', 'mousedown', 'mouseup']) {
                accessory.addEventListener(evt, stopAccessoryPointer);
            }
            accessory.addEventListener('click', onAccessoryClick);
            accessoryDisposers.set(accessory, () => {
                for (const evt of ['pointerdown', 'mousedown', 'mouseup']) {
                    accessory.removeEventListener(evt, stopAccessoryPointer);
                }
                accessory.removeEventListener('click', onAccessoryClick);
                accessory.removeAttribute('data-agy-effort-accessory');
            });
        };
        const syncReasoningControls = () => {
            if (!pickerModels || !pickerVisible(menu))
                return;
            pruneDetachedAccessories();
            if (!Object.keys(nativeEffortStyle).length) {
                nativeEffortStyle = sampleNativeMutedEffortStyle(menu);
            }
            const matched = matchPickerRows(items(), pickerModels, menu);
            for (const [row, dispose] of rowDisposers) {
                const entry = matched.get(row);
                if (entry && row.querySelector(':scope > .agy-reasoning-control')?.getAttribute('data-model-name') === entry.name)
                    continue;
                if (activePanel?.row === row)
                    closeReasoningPanel();
                dispose();
                rowDisposers.delete(row);
            }
            for (const [row, entry] of matched) {
                if (row.getAttribute('data-agy-reasoning-row') !== '1')
                    row.setAttribute('data-agy-reasoning-row', '1');
                const selectedAccessory = syncSelectedAccessory(row);
                const existingControl = row.querySelector(':scope > .agy-reasoning-control');
                if (existingControl && existingControl.dataset.modelName === entry.name) {
                    const valueNode = existingControl.querySelector('.agy-reasoning-value');
                    const trigger = existingControl.querySelector('.agy-reasoning-trigger');
                    if (valueNode && trigger) {
                        bindAccessoryToggle(selectedAccessory, row, valueNode, trigger, entry.name);
                        if (!savingReasoning) {
                            applyEffortValueStyle(valueNode, row);
                            renderReasoningLabel(valueNode, trigger, entry);
                        }
                    }
                    continue;
                }
                const control = element('span', 'agy-reasoning-control');
                control.dataset.modelName = entry.name;
                const valueNode = element('span', 'agy-reasoning-value');
                applyEffortValueStyle(valueNode, row);
                const insideNativeButton = row.tagName === 'BUTTON' || Boolean(row.closest('button'));
                const trigger = insideNativeButton
                    ? element('span', 'agy-reasoning-trigger no-focus-ring')
                    : element('button', 'agy-reasoning-trigger no-focus-ring');
                if (trigger instanceof HTMLButtonElement) {
                    trigger.type = 'button';
                    trigger.setAttribute('aria-haspopup', 'menu');
                    trigger.setAttribute('aria-expanded', 'false');
                }
                else {
                    // Never nest interactive role="button" / tabindex inside a native <button>;
                    // mouse clicks still hit this trigger while the outer <button> owns keyboard focus (ArrowRight).
                    trigger.setAttribute('aria-hidden', 'true');
                }
                renderReasoningLabel(valueNode, trigger, entry);
                trigger.append(createChevronIcon(menu));
                for (const evt of ['pointerdown', 'mousedown', 'mouseup']) {
                    trigger.addEventListener(evt, (e) => e.stopPropagation());
                }
                trigger.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!savingReasoning)
                        toggleReasoningPanel(row, valueNode, trigger, entry.name, trigger);
                });
                bindAccessoryToggle(selectedAccessory, row, valueNode, trigger, entry.name);
                trigger.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!savingReasoning)
                            toggleReasoningPanel(row, valueNode, trigger, entry.name, trigger);
                    }
                    else if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!savingReasoning)
                            openReasoningPanel(row, valueNode, trigger, entry.name, true, trigger);
                    }
                    else if ((e.key === 'Escape' || e.key === 'ArrowLeft') && activePanel?.row === row) {
                        e.preventDefault();
                        e.stopPropagation();
                        closeReasoningPanel(true);
                    }
                });
                const onRowMouseEnter = () => {
                    cancelHoverClose();
                    if (!savingReasoning)
                        openReasoningPanel(row, valueNode, trigger, entry.name, false, row);
                };
                const onRowMouseLeave = (e) => {
                    if (!savingReasoning && activePanel?.row === row)
                        scheduleHoverClose(e.relatedTarget);
                };
                const onRowKeyDown = (e) => {
                    if (e.key === 'ArrowRight' && !savingReasoning) {
                        e.preventDefault();
                        e.stopPropagation();
                        openReasoningPanel(row, valueNode, trigger, entry.name, true, row);
                    }
                };
                row.addEventListener('mouseenter', onRowMouseEnter);
                row.addEventListener('mouseleave', onRowMouseLeave);
                row.addEventListener('keydown', onRowKeyDown);
                rowDisposers.set(row, () => {
                    row.removeEventListener('mouseenter', onRowMouseEnter);
                    row.removeEventListener('mouseleave', onRowMouseLeave);
                    row.removeEventListener('keydown', onRowKeyDown);
                    disposeRowAccessories(row);
                    row.removeAttribute('data-agy-reasoning-row');
                    delete row.dataset.agyEffortSelected;
                    delete row.dataset.agyEffortOpen;
                    control.remove();
                });
                control.append(valueNode, trigger);
                row.append(control);
            }
        };
        const onMenuMouseOver = (e) => {
            if (!activePanel || savingReasoning)
                return;
            const target = e.target instanceof HTMLElement ? e.target : null;
            if (!target || activePanel.panel.contains(target) || activePanel.row.contains(target))
                return;
            const otherItem = target.closest('[role="menuitem"], [role="menuitemradio"], [role="option"]');
            if (otherItem && otherItem !== activePanel.row)
                closeReasoningPanel(false);
        };
        const onDocumentPointerDown = (e) => {
            if (!activePanel || savingReasoning)
                return;
            const target = e.target instanceof Node ? e.target : null;
            if (target && (activePanel.panel.contains(target) || activePanel.row.contains(target)))
                return;
            closeReasoningPanel(false);
        };
        const onViewportChange = () => {
            if (!activePanel)
                return;
            if (!activePanel.row.isConnected || !pickerVisible(activePanel.row) || !pickerVisible(menu)) {
                closeReasoningPanel(false);
                return;
            }
            positionReasoningPanel(activePanel.panel, activePanel.row);
        };
        menu.addEventListener('mouseover', onMenuMouseOver);
        document.addEventListener('pointerdown', onDocumentPointerDown);
        window.addEventListener('resize', onViewportChange);
        window.addEventListener('scroll', onViewportChange, true);
        const update = () => {
            const query = input.value.trim().toLowerCase();
            let matches = 0;
            for (const node of items()) {
                const matched = !query || rowOriginalText(node).toLowerCase().includes(query);
                if (matched) {
                    if (displays.has(node))
                        restore(node);
                    if (pickerVisible(node))
                        matches++;
                }
                else if (!displays.has(node)) {
                    displays.set(node, {
                        value: node.style.getPropertyValue('display'),
                        priority: node.style.getPropertyPriority('display'),
                    });
                    node.style.setProperty('display', 'none', 'important');
                }
            }
            if (activePanel && (!activePanel.row.isConnected || !pickerVisible(activePanel.row))) {
                closeReasoningPanel(false);
            }
            const hidden = !query || matches > 0;
            if (empty.hidden !== hidden)
                empty.hidden = hidden;
            syncReasoningControls();
            if (activePanel)
                positionReasoningPanel(activePanel.panel, activePanel.row);
        };
        for (const event of ['pointerdown', 'mousedown', 'click'])
            box.addEventListener(event, (e) => e.stopPropagation());
        input.addEventListener('input', update);
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && !input.value)
                return;
            event.stopPropagation();
            if (event.key === 'Escape') {
                event.preventDefault();
                input.value = '';
                update();
            }
            else if (event.key === 'Enter' || event.key === 'ArrowDown') {
                event.preventDefault();
                const first = items().find((node) => pickerVisible(node) && node.getAttribute('aria-disabled') !== 'true' && !node.disabled);
                if (event.key === 'Enter')
                    first?.click();
                else
                    first?.focus();
            }
        });
        const refresh = async () => {
            const models = await getCustomModelsForInjection();
            if (sessionId !== pickerSessionSeq || pickerSearch?.menu !== menu || !pickerVisible(menu))
                return;
            pickerModels = models.filter((entry) => entry && entry.enabled !== false);
            syncReasoningControls();
        };
        let focusTimer;
        pickerSearch = {
            menu,
            update,
            refresh,
            cleanup: () => {
                pickerSessionSeq++;
                if (focusTimer) {
                    clearTimeout(focusTimer);
                    focusTimer = undefined;
                }
                closeReasoningPanel(false);
                menu.removeEventListener('mouseover', onMenuMouseOver);
                document.removeEventListener('pointerdown', onDocumentPointerDown);
                window.removeEventListener('resize', onViewportChange);
                window.removeEventListener('scroll', onViewportChange, true);
                for (const dispose of rowDisposers.values())
                    dispose();
                rowDisposers.clear();
                for (const dispose of accessoryDisposers.values())
                    dispose();
                accessoryDisposers.clear();
                for (const node of displays.keys())
                    restore(node);
                box.remove();
                empty.remove();
            },
        };
        // Mount reasoning controls synchronously from warm cache to eliminate visible pop-in flicker.
        if (pickerModels)
            syncReasoningControls();
        if (!customModelsCache.ts || Date.now() - customModelsCache.ts >= 30000) {
            void refresh();
        }
        focusTimer = setTimeout(() => {
            focusTimer = undefined;
            if (box.isConnected &&
                pickerVisible(menu) &&
                !activePanel &&
                !document.activeElement?.closest('.agy-reasoning-control, .agy-reasoning-panel')) {
                input.focus();
            }
        }, 0);
    }
    function buildUniqueCustomLabelMap(enabledModels) {
        const baseLabelCounts = new Map();
        const disambigCounts = new Map();
        for (const entry of enabledModels) {
            const baseLabel = String(entry.displayName || entry.name).trim();
            if (baseLabel)
                baseLabelCounts.set(baseLabel, (baseLabelCounts.get(baseLabel) || 0) + 1);
            const disambig = `${baseLabel} (${String(entry.name).replace(/^models\//, '')})`;
            disambigCounts.set(disambig, (disambigCounts.get(disambig) || 0) + 1);
        }
        const uniqueByLabel = new Map();
        for (const entry of enabledModels) {
            const baseLabel = String(entry.displayName || entry.name).trim();
            const resolved = customCatalogLabels.get(entry.name);
            if (baseLabel &&
                baseLabelCounts.get(baseLabel) === 1 &&
                !knownNativeLabels.has(baseLabel) &&
                (!resolved || resolved === baseLabel)) {
                uniqueByLabel.set(baseLabel, entry);
            }
        }
        for (const entry of enabledModels) {
            const baseLabel = String(entry.displayName || entry.name).trim();
            const disambig = `${baseLabel} (${String(entry.name).replace(/^models\//, '')})`;
            if (disambigCounts.get(disambig) === 1 && !baseLabelCounts.has(disambig) && !knownNativeLabels.has(disambig)) {
                uniqueByLabel.set(disambig, entry);
            }
            const resolved = customCatalogLabels.get(entry.name);
            if (resolved && resolved !== baseLabel && !knownNativeLabels.has(resolved) && !uniqueByLabel.has(resolved)) {
                uniqueByLabel.set(resolved, entry);
            }
        }
        return uniqueByLabel;
    }
    function triggerOriginalText(node) {
        return readTextExcluding(node, (el) => el.classList.contains('agy-trigger-effort'));
    }
    function syncModelTriggerEffort(sourceModels) {
        const triggers = Array.from(document.querySelectorAll('[data-testid="model-selector-trigger"]')).filter((node) => !node.closest('#agy-modal-overlay, #agy-custom-models-section'));
        if (!triggers.length)
            return;
        const rawModels = sourceModels ??
            (customModelsCache.models.length
                ? customModelsCache.models
                : readPickerModelCache());
        const enabledModels = rawModels.filter((entry) => entry && entry.enabled !== false);
        if (!enabledModels.length && !customModelsCache.ts && !sourceModels)
            return;
        const uniqueById = buildUniqueCustomIdMap(enabledModels);
        const uniqueByLabel = buildUniqueCustomLabelMap(enabledModels);
        for (const trigger of triggers) {
            const labelHost = trigger.querySelector(':scope > span.whitespace-nowrap') ||
                trigger.querySelector(':scope > span:not([data-icon]):not(.google-symbols)') ||
                trigger.querySelector(':scope > span') ||
                trigger;
            const existingEffort = trigger.querySelector('.agy-trigger-effort');
            const hasNativeEffort = Array.from(labelHost.querySelectorAll('.opacity-70')).some((el) => !el.classList.contains('agy-trigger-effort'));
            if (hasNativeEffort) {
                existingEffort?.remove();
                continue;
            }
            const triggerNativeId = rowNativeIdentifier(trigger);
            const attrLabel = trigger.getAttribute('data-model-label')?.trim() || '';
            const textLabel = triggerOriginalText(labelHost).trim();
            let matched;
            if (triggerNativeId) {
                matched = uniqueById.get(triggerNativeId);
            }
            else if (!(attrLabel && knownNativeLabels.has(attrLabel)) &&
                !(textLabel && knownNativeLabels.has(textLabel))) {
                matched =
                    (attrLabel ? uniqueByLabel.get(attrLabel) : undefined) ||
                        (textLabel ? uniqueByLabel.get(textLabel) : undefined);
            }
            if (!matched || !supportsReasoningEffort(matched)) {
                existingEffort?.remove();
                continue;
            }
            installStyles();
            const effortText = ` ${savedEffortLabel(matched)}`;
            const effortEl = existingEffort && existingEffort.parentElement === labelHost
                ? existingEffort
                : element('span', 'opacity-70 agy-trigger-effort');
            if (existingEffort && existingEffort !== effortEl)
                existingEffort.remove();
            if (effortEl.textContent !== effortText)
                effortEl.textContent = effortText;
            if (effortEl.parentElement !== labelHost)
                labelHost.append(effortEl);
        }
    }
    const IGNORED_MUTATION_SELECTOR = '[data-agy-powertools-root], .pt-tip-pop, [data-markdown-root], [data-testid="planner-response-text"], ' +
        '[contenteditable="true"], .agy-trigger-effort, .agy-reasoning-control, .agy-reasoning-panel, .agy-model-search-box, .agy-model-no-results';
    function mutationTargetElement(record) {
        return record.target instanceof HTMLElement
            ? record.target
            : record.target instanceof Node
                ? record.target.parentElement
                : null;
    }
    function isOnlyTriggerEffortMutation(record) {
        if (record.type !== 'childList')
            return false;
        const added = Array.from(record.addedNodes);
        const removed = Array.from(record.removedNodes);
        if (!added.length && !removed.length)
            return false;
        return [...added, ...removed].every((node) => node instanceof HTMLElement && node.classList.contains('agy-trigger-effort'));
    }
    function isIgnoredMutationRecord(record) {
        if (isOnlyTriggerEffortMutation(record))
            return true;
        const target = mutationTargetElement(record);
        if (!target || target.closest(IGNORED_MUTATION_SELECTOR))
            return true;
        if (record.type === 'childList') {
            const nodes = [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)];
            if (nodes.length > 0 &&
                nodes.every((node) => node instanceof HTMLElement && Boolean(node.closest(IGNORED_MUTATION_SELECTOR)))) {
                return true;
            }
        }
        return false;
    }
    function mutationTouchesTrigger(mutations) {
        for (const record of mutations) {
            const target = mutationTargetElement(record);
            if (target?.closest('[data-testid="model-selector-trigger"]'))
                return true;
            if (record.type === 'childList') {
                for (const node of Array.from(record.addedNodes)) {
                    if (!(node instanceof HTMLElement) || node.classList.contains('agy-trigger-effort'))
                        continue;
                    if (node.matches('[data-testid="model-selector-trigger"]') ||
                        node.querySelector('[data-testid="model-selector-trigger"]')) {
                        return true;
                    }
                }
            }
        }
        return false;
    }
    function mutationTouchesPicker(mutations) {
        const activeMenu = pickerSearch?.menu;
        for (const record of mutations) {
            const target = mutationTargetElement(record);
            if (activeMenu) {
                if (!activeMenu.isConnected)
                    return true;
                if (target && (activeMenu.contains(target) || target.contains(activeMenu)))
                    return true;
                if (record.type === 'childList') {
                    for (const node of Array.from(record.removedNodes)) {
                        if (node === activeMenu || (node instanceof HTMLElement && node.contains(activeMenu)))
                            return true;
                    }
                }
                continue;
            }
            if (target?.closest('[role="menu"], [role="listbox"]'))
                return true;
            if (record.type === 'attributes') {
                if (target?.matches('[role="menu"], [role="listbox"]'))
                    return true;
                if ((record.attributeName === 'hidden' ||
                    record.attributeName === 'aria-hidden' ||
                    record.attributeName === 'data-state') &&
                    target?.querySelector('[role="menu"], [role="listbox"]')) {
                    return true;
                }
            }
            else if (record.type === 'childList') {
                for (const node of Array.from(record.addedNodes)) {
                    if (!(node instanceof HTMLElement))
                        continue;
                    if (node.matches('[role="menu"], [role="listbox"]') || node.querySelector('[role="menu"], [role="listbox"]')) {
                        return true;
                    }
                }
            }
        }
        return false;
    }
    function setupInjectionObserver() {
        injectCustomModelsSection();
        if (!document.body)
            return;
        syncModelTriggerEffort();
        if (!customModelsCache.ts && !document.getElementById('agy-custom-models-section')) {
            void getCustomModelsForInjection();
        }
        checkModelPickerSearch();
        let pending;
        let dirtyTrigger = false;
        let dirtyPicker = false;
        let pendingSectionCatchUp = false;
        let fleetRefreshDeferred = false;
        let fastSyncFrame;
        let fastSyncTimer;
        const observedStyleTargets = new Set();
        const scheduleSectionCheck = () => {
            if (document.hidden) {
                pendingSectionCatchUp = true;
                return;
            }
            if (pending)
                clearTimeout(pending);
            pending = setTimeout(() => {
                pending = undefined;
                if (document.hidden) {
                    pendingSectionCatchUp = true;
                    return;
                }
                injectCustomModelsSection();
                syncSettingsStyleWatchers();
                syncModelTriggerEffort();
                checkModelPickerSearch();
            }, 150);
        };
        const styleObserver = new MutationObserver(() => {
            scheduleSectionCheck();
        });
        const syncSettingsStyleWatchers = () => {
            const section = document.getElementById('agy-custom-models-section');
            const dialog = section?.closest('[role="dialog"]');
            if (dialog && !observedStyleTargets.has(dialog)) {
                observedStyleTargets.add(dialog);
                styleObserver.observe(dialog, { attributes: true, attributeFilter: ['style'] });
            }
            for (const node of Array.from(observedStyleTargets)) {
                if (!node.isConnected)
                    observedStyleTargets.delete(node);
            }
        };
        syncSettingsStyleWatchers();
        const flushFastSync = () => {
            fastSyncFrame = undefined;
            fastSyncTimer = undefined;
            if (document.hidden)
                return;
            const runTrigger = dirtyTrigger;
            const runPicker = dirtyPicker;
            dirtyTrigger = false;
            dirtyPicker = false;
            if (runTrigger)
                syncModelTriggerEffort();
            if (runPicker)
                checkModelPickerSearch();
        };
        const scheduleFastSync = (touchTrigger, touchPicker) => {
            if (touchTrigger)
                dirtyTrigger = true;
            if (touchPicker)
                dirtyPicker = true;
            if ((!dirtyTrigger && !dirtyPicker) || document.hidden || fastSyncFrame !== undefined || fastSyncTimer !== undefined) {
                return;
            }
            if (typeof window.requestAnimationFrame === 'function') {
                fastSyncFrame = window.requestAnimationFrame(() => flushFastSync());
            }
            else {
                fastSyncTimer = setTimeout(() => flushFastSync(), 16);
            }
        };
        fleetTimer = setInterval(() => {
            if (document.hidden) {
                fleetRefreshDeferred = true;
                return;
            }
            void refreshFleetQuotas();
        }, 30000);
        const observer = new MutationObserver((mutations) => {
            const relevant = mutations.filter((record) => !isIgnoredMutationRecord(record));
            if (!relevant.length)
                return;
            if (document.hidden) {
                dirtyTrigger = true;
                dirtyPicker = true;
                pendingSectionCatchUp = true;
                return;
            }
            const touchTrigger = mutationTouchesTrigger(relevant);
            const touchPicker = mutationTouchesPicker(relevant);
            if (touchTrigger || touchPicker) {
                scheduleFastSync(touchTrigger, touchPicker);
            }
            scheduleSectionCheck();
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['hidden', 'aria-hidden', 'data-state', 'data-model-label'],
        });
        const onVisibilityChange = () => {
            if (document.hidden)
                return;
            if (pendingSectionCatchUp) {
                pendingSectionCatchUp = false;
                injectCustomModelsSection();
                syncSettingsStyleWatchers();
            }
            if (dirtyTrigger || dirtyPicker)
                flushFastSync();
            if (fleetRefreshDeferred) {
                fleetRefreshDeferred = false;
                void refreshFleetQuotas();
            }
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        window.addEventListener('pagehide', () => {
            observer.disconnect();
            styleObserver.disconnect();
            observedStyleTargets.clear();
            document.removeEventListener('visibilitychange', onVisibilityChange);
            if (fastSyncFrame !== undefined && typeof window.cancelAnimationFrame === 'function') {
                window.cancelAnimationFrame(fastSyncFrame);
                fastSyncFrame = undefined;
            }
            if (fastSyncTimer !== undefined) {
                clearTimeout(fastSyncTimer);
                fastSyncTimer = undefined;
            }
            if (pending)
                clearTimeout(pending);
            if (fleetTimer)
                clearInterval(fleetTimer);
            pickerSearch?.cleanup();
            pickerSearch = undefined;
        }, { once: true });
    }
    // --- Network Interceptor for Model Injection --------------------------
    function isSafeToIntercept(url) {
        // Never touch the internal Connect-RPC LanguageServerService channel —
        // those responses are protocol-framed, not plain JSON, and rewriting
        // them corrupts the renderer's RPC client / store hydration.
        if (url.includes('exa.language_server_pb.'))
            return false;
        if (url.includes('/LanguageServerService/'))
            return false;
        return true;
    }
    function isJsonResponse(contentType) {
        return contentType?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
    }
    const customModelsCache = { models: [], ts: 0 };
    function injectMissingCustomModels(parsed, customModels) {
        const key = ['models', 'availableModels', 'available_models'].find((name) => parsed[name] !== undefined) || 'models';
        const collection = parsed[key];
        // Preserve list/protocol shapes we do not own; the proxy handles array catalogs.
        if (collection !== undefined && (!collection || typeof collection !== 'object' || Array.isArray(collection)))
            return false;
        const modelsObj = (collection || {});
        const usedLabels = new Set(Object.values(modelsObj).map((entry) => entry?.displayName).filter((label) => typeof label === 'string'));
        const customSpecs = customModels.map((model) => {
            const authoritative = typeof model.nativeCatalogId === 'string' && typeof model.nativeModelId === 'string';
            const slug = authoritative ? model.nativeCatalogId : legacyModelSlug(model);
            const placeholder = authoritative
                ? model.nativeModelId
                : 'MODEL_PLACEHOLDER_M' +
                    (400 + (hashCodeStr(String(model.displayName || model.name || 'custom-model').toLowerCase()) % 200));
            return { model, authoritative, slug, placeholder };
        });
        const customSlugs = new Set(customSpecs.map((spec) => spec.slug));
        for (const [id, entry] of Object.entries(modelsObj)) {
            if (!entry || typeof entry !== 'object')
                continue;
            const matchedSpec = customSpecs.find((spec) => spec.slug === id || (id.startsWith('custom-') && entry.model === spec.placeholder));
            if (matchedSpec) {
                if (typeof entry.displayName === 'string' && entry.displayName.trim()) {
                    customCatalogLabels.set(matchedSpec.model.name, entry.displayName.trim());
                }
            }
            else if (!customSlugs.has(id) && !id.startsWith('custom-') && typeof entry.displayName === 'string') {
                const nativeLabel = entry.displayName.trim();
                if (nativeLabel)
                    knownNativeLabels.add(nativeLabel);
            }
        }
        let changed = false;
        for (const { model, authoritative, slug, placeholder } of customSpecs) {
            if (model.nativePickerAvailable === false)
                continue;
            // Compatibility with older IPC: never guess a shared external alias for effort variants.
            if (!authoritative && customModels.filter((other) => legacyModelSlug(other) === slug).length !== 1)
                continue;
            const baseLabel = model.displayName || model.name;
            // The proxy is authoritative. Reinjection must not overwrite its capabilities or add a legacy duplicate.
            if (Object.prototype.hasOwnProperty.call(modelsObj, slug) || Object.entries(modelsObj).some(([id, entry]) => id.startsWith('custom-') && entry?.model === placeholder && entry.displayName === baseLabel))
                continue;
            let displayName = baseLabel;
            if (usedLabels.has(displayName) || customModels.filter((entry) => (entry.displayName || entry.name) === baseLabel).length > 1)
                displayName = `${baseLabel} (${String(model.name).replace(/^models\//, '')})`;
            let suffix = 2;
            while (usedLabels.has(displayName))
                displayName = `${baseLabel} (${String(model.name).replace(/^models\//, '')} #${suffix++})`;
            usedLabels.add(displayName);
            if (typeof model.name === 'string')
                customCatalogLabels.set(model.name, displayName);
            const cap = detectPreloadCapabilities(model);
            modelsObj[slug] = {
                displayName,
                recommended: true,
                supportsImages: cap.supportsImages,
                supportsThinking: cap.supportsThinking,
                supportsThoughtCirculation: Boolean(cap.supportsThinking),
                supportsPdf: cap.supportsPdf,
                supportsVideo: false,
                supportedMimeTypes: cap.supportedMimeTypes,
                supportsEstimateTokenCounter: true,
                ...(cap.format === 'openai' ? { requiresImageOutputOutsideFunctionResponses: true } : {}),
                maxTokens: cap.maxTokens,
                maxOutputTokens: cap.maxOutputTokens,
                tokenizerType: 'LLAMA_WITH_SPECIAL',
                model: placeholder,
                apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                modelProvider: 'MODEL_PROVIDER_GOOGLE',
                ...(authoritative && model.nativeModelExperiments ? { modelExperiments: model.nativeModelExperiments } : {}),
            };
            changed = true;
        }
        if (changed)
            parsed[key] = modelsObj;
        syncModelTriggerEffort(customModels);
        return changed;
    }
    async function getCustomModelsForInjection() {
        if (Date.now() - customModelsCache.ts < 30000)
            return customModelsCache.models;
        if (document.hidden && customModelsCache.models.length > 0)
            return customModelsCache.models;
        try {
            const models = await storageAPI.getCustomModels();
            syncPickerCache(models);
        }
        catch {
            /* ignore */
        }
        return customModelsCache.models;
    }
    // Intercept XHR to inject custom models into GetAvailableModels responses
    const origXHROpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, async, username, password) {
        this._agy_url = typeof url === 'string' ? url : url.toString();
        this._agy_method = method;
        this._agy_async = async !== false;
        return origXHROpen.call(this, method, url, async !== false, username, password);
    };
    const origXHRSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
        const url = this._agy_url || '';
        if ((url.includes('GetAvailableModels') || url.includes('fetchAvailableModels')) && isSafeToIntercept(url)) {
            // Warm the cache without delaying native XHR events. If it is not ready by
            // DONE, leave the response alone; load/readystatechange ordering must survive.
            if (this._agy_async)
                void getCustomModelsForInjection();
            const origOnReady = this.onreadystatechange;
            this.onreadystatechange = (ev) => {
                if (this.readyState === 4 &&
                    this.status === 200 &&
                    (this.responseType === '' || this.responseType === 'text') &&
                    isJsonResponse(this.getResponseHeader('content-type'))) {
                    const customModels = customModelsCache.models;
                    if (customModels && customModels.length > 0) {
                        try {
                            const responseText = this.responseText;
                            if (responseText && responseText.length > 10) {
                                const parsed = JSON.parse(responseText);
                                if (injectMissingCustomModels(parsed, customModels)) {
                                    // Override only a changed response; keep native event ordering intact.
                                    Object.defineProperty(this, 'responseText', { value: JSON.stringify(parsed), writable: true });
                                    Object.defineProperty(this, 'response', { value: JSON.stringify(parsed), writable: true });
                                }
                            }
                        }
                        catch {
                            /* ignore parse errors */
                        }
                    }
                }
                if (origOnReady)
                    origOnReady.call(this, ev);
            };
        }
        return origXHRSend.call(this, body);
    };
    // Intercept fetch responses for model endpoints
    const origFetch = window.fetch;
    window.fetch = async function (input, init) {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const response = await origFetch.call(window, input, init);
        if ((url.includes('GetAvailableModels') || url.includes('fetchAvailableModels')) &&
            isSafeToIntercept(url) &&
            response.ok) {
            if (!isJsonResponse(response.headers.get('content-type'))) {
                return response;
            }
            const customModels = await getCustomModelsForInjection();
            if (customModels && customModels.length > 0) {
                try {
                    const cloned = response.clone();
                    const text = await cloned.text();
                    if (text && text.length > 10) {
                        const parsed = JSON.parse(text);
                        if (!injectMissingCustomModels(parsed, customModels))
                            return response;
                        let headers;
                        if (typeof Headers === 'function') {
                            const nextHeaders = new Headers(response.headers);
                            nextHeaders.delete('content-length');
                            nextHeaders.delete('content-encoding');
                            headers = nextHeaders;
                        }
                        else {
                            const filtered = [];
                            response.headers.forEach((value, key) => {
                                const lower = key.toLowerCase();
                                if (lower !== 'content-length' && lower !== 'content-encoding')
                                    filtered.push([key, value]);
                            });
                            headers = filtered;
                        }
                        return new Response(JSON.stringify(parsed), {
                            status: response.status,
                            statusText: response.statusText,
                            headers,
                        });
                    }
                }
                catch {
                    /* ignore parse errors */
                }
            }
        }
        return response;
    };
    function hashCodeStr(s) {
        let h = 5381;
        for (let i = 0; i < s.length; i++) {
            h = (h << 5) + h + s.charCodeAt(i);
            h = h & h;
        }
        return Math.abs(h);
    }
    // Start the observer
    setupInjectionObserver();
});
//# sourceMappingURL=customPreload.js.map