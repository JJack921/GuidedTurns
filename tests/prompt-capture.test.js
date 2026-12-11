// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from 'vitest';
import { captureDryRunPrompt, capturePromptWithPreset } from '../src/prompt-capture.js';

class EventSource {
    listeners = new Map();

    on(name, handler) {
        const handlers = this.listeners.get(name) || [];
        handlers.push(handler);
        this.listeners.set(name, handlers);
    }

    removeListener(name, handler) {
        this.listeners.set(name, (this.listeners.get(name) || []).filter(item => item !== handler));
    }

    async emit(name, ...args) {
        for (const handler of this.listeners.get(name) || []) await handler(...args);
    }
}

describe('dry-run prompt capture', () => {
    it('captures only dry-run generation data and removes its listener', async () => {
        const eventSource = new EventSource();
        const context = {
            eventSource,
            eventTypes: { GENERATE_AFTER_DATA: 'after-data' },
            generate: vi.fn(async (_type, _options, dryRun) => {
                await eventSource.emit('after-data', { prompt: ['wrong'] }, false);
                await eventSource.emit('after-data', { prompt: ['right'] }, dryRun);
            }),
        };
        const prompt = await captureDryRunPrompt({ context, type: 'swipe', quietPrompt: 'guide' });
        expect(prompt).toEqual(['right']);
        expect(context.generate).toHaveBeenCalledWith('swipe', expect.objectContaining({ quiet_prompt: 'guide', quietToLoud: true }), true);
        expect(eventSource.listeners.get('after-data')).toEqual([]);
    });

    it('times out and cleans up if generation never completes', async () => {
        const eventSource = new EventSource();
        const context = {
            eventSource,
            eventTypes: { GENERATE_AFTER_DATA: 'after-data' },
            generate: () => new Promise(() => {}),
        };
        await expect(captureDryRunPrompt({ context, type: 'swipe', timeoutMs: 5 })).rejects.toMatchObject({ code: 'prompt_capture_timeout' });
        expect(eventSource.listeners.get('after-data')).toEqual([]);
    });

    it('honors cancellation', async () => {
        const eventSource = new EventSource();
        const controller = new AbortController();
        const context = {
            eventSource,
            eventTypes: { GENERATE_AFTER_DATA: 'after-data' },
            generate: () => new Promise(() => {}),
        };
        const capture = captureDryRunPrompt({ context, type: 'impersonate', signal: controller.signal });
        controller.abort();
        await expect(capture).rejects.toMatchObject({ name: 'AbortError' });
        expect(eventSource.listeners.get('after-data')).toEqual([]);
    });

    it('cleans up when the dry-run function throws synchronously', async () => {
        const eventSource = new EventSource();
        const context = {
            eventSource,
            eventTypes: { GENERATE_AFTER_DATA: 'after-data' },
            generate: () => {
                throw new Error('dry run failed');
            },
        };
        await expect(captureDryRunPrompt({ context, type: 'swipe' })).rejects.toThrow('dry run failed');
        expect(eventSource.listeners.get('after-data')).toEqual([]);
    });

    it('temporarily omits chat history and restores the original array after capture', async () => {
        const eventSource = new EventSource();
        const originalMessages = [{ mes: 'earlier' }, { mes: 'response to revise' }];
        const chat = [...originalMessages];
        const context = {
            chat,
            eventSource,
            eventTypes: { GENERATE_AFTER_DATA: 'after-data' },
            generate: vi.fn(async (_type, _options, dryRun) => {
                expect(chat).toEqual([]);
                await eventSource.emit('after-data', { prompt: ['preset context', 'response to revise'] }, dryRun);
            }),
        };

        await expect(captureDryRunPrompt({
            context,
            type: 'swipe',
            includeChatHistory: false,
        })).resolves.toEqual(['preset context', 'response to revise']);

        expect(context.chat).toBe(chat);
        expect(chat).toEqual(originalMessages);
    });

    it('restores omitted chat history when capture is cancelled', async () => {
        const eventSource = new EventSource();
        const controller = new AbortController();
        const chat = [{ mes: 'earlier' }, { mes: 'response to revise' }];
        const context = {
            chat,
            eventSource,
            eventTypes: { GENERATE_AFTER_DATA: 'after-data' },
            generate: vi.fn(() => {
                expect(chat).toEqual([]);
                controller.abort();
                return new Promise(() => {});
            }),
        };

        await expect(captureDryRunPrompt({
            context,
            type: 'swipe',
            signal: controller.signal,
            includeChatHistory: false,
        })).rejects.toMatchObject({ name: 'AbortError' });

        expect(chat.map(message => message.mes)).toEqual(['earlier', 'response to revise']);
    });

    it('temporarily excludes only the last chat message and restores the original array after capture', async () => {
        const eventSource = new EventSource();
        const originalMessages = [{ mes: 'greeting' }, { mes: 'user turn' }, { mes: 'latest reply' }];
        const chat = [...originalMessages];
        const context = {
            chat,
            eventSource,
            eventTypes: { GENERATE_AFTER_DATA: 'after-data' },
            generate: vi.fn(async (_type, _options, dryRun) => {
                expect(chat.map(message => message.mes)).toEqual(['greeting', 'user turn']);
                await eventSource.emit('after-data', { prompt: [{ role: 'user', content: 'user turn' }] }, dryRun);
            }),
        };

        await expect(captureDryRunPrompt({
            context,
            type: 'normal',
            excludeLastChatMessage: true,
        })).resolves.toEqual([{ role: 'user', content: 'user turn' }]);

        expect(context.chat).toBe(chat);
        expect(chat).toEqual(originalMessages);
    });

    it('restores an excluded last chat message when capture is cancelled', async () => {
        const eventSource = new EventSource();
        const controller = new AbortController();
        const chat = [{ mes: 'greeting' }, { mes: 'latest reply' }];
        const context = {
            chat,
            eventSource,
            eventTypes: { GENERATE_AFTER_DATA: 'after-data' },
            generate: vi.fn(() => {
                expect(chat.map(message => message.mes)).toEqual(['greeting']);
                controller.abort();
                return new Promise(() => {});
            }),
        };

        await expect(captureDryRunPrompt({
            context,
            type: 'normal',
            signal: controller.signal,
            excludeLastChatMessage: true,
        })).rejects.toMatchObject({ name: 'AbortError' });

        expect(chat.map(message => message.mes)).toEqual(['greeting', 'latest reply']);
    });
});

describe('preset-aware prompt capture', () => {
    it('temporarily overlays text-completion settings without changing the selected preset', async () => {
        const liveSettings = { preset: 'Current', temp: 0.7, sampler_priority: ['temperature', 'top_p'] };
        const context = { textCompletionSettings: liveSettings };
        const originalPriority = liveSettings.sampler_priority;
        const capturePrompt = vi.fn(async ({ type }) => {
            expect(type).toBe('swipe');
            expect(liveSettings).toEqual({
                preset: 'Current',
                temp: 0.2,
                sampler_priority: ['top_p', 'temperature'],
            });
            return 'assembled prompt';
        });

        const prompt = await capturePromptWithPreset({
            context,
            mode: 'text',
            preset: { preset: 'Dedicated', temp: 0.2, sampler_priority: ['top_p', 'temperature'] },
            capturePrompt,
            type: 'swipe',
        });

        expect(prompt).toBe('assembled prompt');
        expect(liveSettings).toEqual({ preset: 'Current', temp: 0.7, sampler_priority: originalPriority });
        expect(liveSettings.sampler_priority).toBe(originalPriority);
    });
});
