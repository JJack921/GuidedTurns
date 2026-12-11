// SPDX-License-Identifier: MIT

import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GuidedActions } from '../src/actions.js';
import { EXTENSION_TEMPLATE_PATH, resolveExtensionLocation } from '../src/constants.js';
import { initializeExtension } from '../src/runtime.js';

describe('extension runtime', () => {
    let observer;

    afterEach(() => observer?.disconnect());

    async function flushMutations() {
        await new Promise(resolve => setTimeout(resolve, 0));
    }

    it.each(['guided-impersonation', 'guided-turns', 'custom-fork-name'])(
        'resolves templates from the installed %s directory',
        directory => {
            const location = resolveExtensionLocation(
                `https://example.test/scripts/extensions/third-party/${directory}/src/constants.js`,
            );
            expect(location).toEqual({
                directory,
                templatePath: `third-party/${directory}`,
                settingsTemplateUrl: `https://example.test/scripts/extensions/third-party/${directory}/settings.html`,
            });
        },
    );

    it('clears impersonation recovery state when SillyTavern reports a sent message', async () => {
        const settingsHtml = await readFile(`${process.cwd()}/settings.html`, 'utf8');
        document.body.innerHTML = `
            <div id="extensions_settings"></div>
            <form id="send_form">
                <div id="nonQRFormItems"></div>
                <textarea id="send_textarea"></textarea>
            </form>
        `;

        const handlers = new Map();
        const context = {
            ConnectionManagerRequestService: {
                getSupportedProfiles: vi.fn(() => []),
            },
            eventSource: {
                on: vi.fn((eventName, handler) => handlers.set(eventName, handler)),
            },
            eventTypes: {
                MESSAGE_SENT: 'message_sent',
            },
            extensionSettings: {
                connectionManager: { selectedProfile: null },
                disabledExtensions: [],
            },
            renderExtensionTemplateAsync: vi.fn(() => settingsHtml),
        };
        const handleMessageSent = vi.spyOn(GuidedActions.prototype, 'handleMessageSent');
        const guidedRevision = vi.spyOn(GuidedActions.prototype, 'guidedRevision').mockResolvedValue(undefined);
        vi.spyOn(console, 'info').mockImplementation(() => {});

        let actions;
        ({ actions, observer } = await initializeExtension({
            extensionSettings: {},
            saveSettings: vi.fn(),
            core: {},
            getContext: () => context,
            document,
        }));

        expect(context.renderExtensionTemplateAsync).toHaveBeenCalledWith(EXTENSION_TEMPLATE_PATH, 'settings');
        expect(handlers.get('message_sent')).toBeTypeOf('function');
        actions.restoreState = { chatId: null, source: 'outline' };
        actions.onStateChange(actions.getState());
        expect(document.getElementById('gt-restore-impersonation').hidden).toBe(false);

        handlers.get('message_sent')();
        expect(handleMessageSent).toHaveBeenCalledOnce();
        expect(actions.getState().canRestoreImpersonation).toBe(false);
        expect(document.getElementById('gt-restore-impersonation').hidden).toBe(true);

        document.getElementById('gt-revision').click();
        expect(guidedRevision).toHaveBeenCalledOnce();
    });

    it('releases native busy state when SillyBunny unlocks after companion generation', async () => {
        const settingsHtml = await readFile(`${process.cwd()}/settings.html`, 'utf8');
        document.body.innerHTML = `
            <div id="extensions_settings"></div>
            <form id="send_form">
                <div id="nonQRFormItems"></div>
                <textarea id="send_textarea"></textarea>
            </form>
        `;

        const handlers = new Map();
        const context = {
            ConnectionManagerRequestService: {
                getSupportedProfiles: vi.fn(() => []),
            },
            eventSource: {
                on: vi.fn((eventName, handler) => handlers.set(eventName, handler)),
            },
            eventTypes: {
                GENERATION_STARTED: 'generation_started',
                GENERATION_ENDED: 'generation_ended',
            },
            extensionSettings: {
                connectionManager: { selectedProfile: null },
                disabledExtensions: [],
            },
            renderExtensionTemplateAsync: vi.fn(() => settingsHtml),
        };
        vi.spyOn(console, 'info').mockImplementation(() => {});

        ({ observer } = await initializeExtension({
            extensionSettings: {},
            saveSettings: vi.fn(),
            core: {},
            getContext: () => context,
            document,
        }));

        handlers.get('generation_started')('quiet', {}, false);
        expect(document.getElementById('gt-impersonate').disabled).toBe(true);
        expect(document.getElementById('gt-swipe').disabled).toBe(true);
        expect(document.getElementById('gt-revision').disabled).toBe(true);

        document.body.dataset.generating = 'true';
        document.getElementById('send_form').classList.add('sb-generating-controls');
        await flushMutations();

        delete document.body.dataset.generating;
        await flushMutations();
        expect(document.getElementById('gt-impersonate').disabled).toBe(true);

        document.getElementById('send_form').classList.remove('sb-generating-controls');
        await flushMutations();
        expect(document.getElementById('gt-impersonate').disabled).toBe(false);
        expect(document.getElementById('gt-swipe').disabled).toBe(false);
        expect(document.getElementById('gt-revision').disabled).toBe(false);
    });

    it('keeps the active guided cancel button enabled when deactivateSendButtons sets SillyBunny generation locks', async () => {
        const settingsHtml = await readFile(`${process.cwd()}/settings.html`, 'utf8');
        document.body.innerHTML = `
            <div id="extensions_settings"></div>
            <form id="send_form">
                <div id="nonQRFormItems"></div>
                <textarea id="send_textarea">outline</textarea>
            </form>
        `;

        const sendForm = document.getElementById('send_form');
        const profile = { id: 'guided', name: 'Guided', api: 'openrouter', model: 'model-a', preset: 'Preset A' };
        let rejectRequest;
        const context = {
            mainApi: 'openai',
            groupId: null,
            chatId: 'chat-1',
            chat: [{ mes: 'reply', is_user: false, is_system: false, extra: {} }],
            getCurrentChatId: vi.fn(() => 'chat-1'),
            substituteParams: vi.fn(value => value),
            chatCompletionSettings: { preset_settings_openai: 'Preset A' },
            CONNECT_API_MAP: { openrouter: { selected: 'openai', source: 'openrouter' } },
            ConnectionManagerRequestService: {
                getSupportedProfiles: vi.fn(() => [profile]),
                getProfile: vi.fn(() => profile),
                isProfileSupported: vi.fn(() => true),
                sendRequest: vi.fn((_id, _prompt, _max, { signal }) => new Promise((_resolve, reject) => {
                    rejectRequest = reject;
                    signal?.addEventListener('abort', () => {
                        const error = new Error('Aborted');
                        error.name = 'AbortError';
                        reject(error);
                    }, { once: true });
                })),
            },
            ChatCompletionService: {
                presetToGeneratePayload: vi.fn(async () => ({ model: 'model-a', messages: [] })),
            },
            eventSource: {
                listeners: new Map(),
                on(name, handler) {
                    const list = this.listeners.get(name) || [];
                    list.push(handler);
                    this.listeners.set(name, list);
                },
                removeListener(name, handler) {
                    this.listeners.set(name, (this.listeners.get(name) || []).filter(item => item !== handler));
                },
                async emit(name, ...args) {
                    for (const handler of this.listeners.get(name) || []) await handler(...args);
                },
            },
            eventTypes: {
                GENERATE_AFTER_DATA: 'generate_after_data',
                GENERATION_STARTED: 'generation_started',
                GENERATION_ENDED: 'generation_ended',
            },
            generate: vi.fn(async (_type, _options, dryRun) => {
                await context.eventSource.emit('generate_after_data', { prompt: [{ role: 'user', content: 'hi' }] }, dryRun);
            }),
            deactivateSendButtons: vi.fn(() => {
                document.body.dataset.generating = 'true';
                sendForm.classList.add('sb-generating-controls');
            }),
            activateSendButtons: vi.fn(() => {
                delete document.body.dataset.generating;
                sendForm.classList.remove('sb-generating-controls');
            }),
            extensionSettings: {
                connectionManager: { selectedProfile: 'guided' },
                disabledExtensions: [],
            },
            renderExtensionTemplateAsync: vi.fn(() => settingsHtml),
        };
        vi.spyOn(console, 'info').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});

        let actions;
        ({ actions, observer } = await initializeExtension({
            extensionSettings: {},
            saveSettings: vi.fn(),
            core: { getLiveModel: () => 'model-a' },
            getContext: () => context,
            document,
        }));

        const impersonateButton = document.getElementById('gt-impersonate');
        const swipeButton = document.getElementById('gt-swipe');
        const revisionButton = document.getElementById('gt-revision');

        const running = actions.impersonate();
        await vi.waitFor(() => expect(context.ConnectionManagerRequestService.sendRequest).toHaveBeenCalledOnce());
        await flushMutations();

        expect(actions.getState()).toMatchObject({ activeKind: 'impersonate', nativeBusy: false });
        expect(impersonateButton.disabled).toBe(false);
        expect(impersonateButton.textContent).toContain('Cancel Impersonation');
        expect(swipeButton.disabled).toBe(true);
        expect(revisionButton.disabled).toBe(true);

        impersonateButton.click();
        await running;
        await flushMutations();

        expect(rejectRequest).toBeTypeOf('function');
        expect(actions.getState()).toMatchObject({ activeKind: null, nativeBusy: false });
        expect(impersonateButton.disabled).toBe(false);
        expect(swipeButton.disabled).toBe(false);
        expect(revisionButton.disabled).toBe(false);
    });
});
