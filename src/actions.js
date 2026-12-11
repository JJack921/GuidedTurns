// SPDX-License-Identifier: MIT

import { EXTENSION_LOG_PREFIX, PERSPECTIVE_PROMPT_KEYS } from './constants.js';
import { GuidedError, isAbortError } from './errors.js';
import { captureDryRunPrompt, capturePromptWithPreset } from './prompt-capture.js';
import { expandPrompt, expandPromptTemplate } from './prompts.js';
import { validateGuidedProfile } from './profiles.js';
import { sendGuidedCompletion, streamGuidedCompletion } from './request.js';
import { createGuidedSwipeSession, isSwipeableAssistantMessage } from './swipes.js';
import {
    createGroupActionScope,
    groupIdentity,
    isGroupChat,
    resolveGroupPromptTarget,
    resolveGroupSpeaker,
    sameGroupIdentity,
} from './group-context.js';

const CHARACTER_NAMES_BEHAVIOR = Object.freeze({
    NONE: -1,
    DEFAULT: 0,
    COMPLETION: 1,
    CONTENT: 2,
});

function getTrailingAssistantMessage(context) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    if (chat.length < 2) return null;

    const latestMessage = chat[chat.length - 1];
    if (!latestMessage || latestMessage.is_user || latestMessage.is_system || latestMessage.extra?.isSmallSys) {
        return null;
    }
    if (!String(latestMessage.mes ?? '').trim()) return null;
    return latestMessage;
}

function formatAppendedAssistantMessage({ message, context, preset, groupTarget }) {
    const content = String(message?.mes ?? '');
    const speakerName = String(message?.name ?? groupTarget?.name ?? context?.name2 ?? '').trim();
    const namesBehavior = preset?.names_behavior ?? context?.chatCompletionSettings?.names_behavior ?? CHARACTER_NAMES_BEHAVIOR.DEFAULT;

    if (!speakerName || namesBehavior === CHARACTER_NAMES_BEHAVIOR.NONE) {
        return { role: 'assistant', content };
    }
    if (namesBehavior === CHARACTER_NAMES_BEHAVIOR.COMPLETION) {
        return { role: 'assistant', name: speakerName, content };
    }
    if (namesBehavior === CHARACTER_NAMES_BEHAVIOR.CONTENT || (namesBehavior === CHARACTER_NAMES_BEHAVIOR.DEFAULT && isGroupChat(context))) {
        const prefix = `${speakerName}: `;
        return { role: 'assistant', content: content.startsWith(prefix) ? content : `${prefix}${content}` };
    }
    return { role: 'assistant', content };
}

async function getChatIdentity(context) {
    if (typeof context?.getCurrentChatId === 'function') {
        return await context.getCurrentChatId();
    }
    return context?.chatId ?? null;
}

function setComposerValue(composer, value) {
    composer.value = value;
    composer.dispatchEvent(new Event('input', { bubbles: true }));
}

function snapshotForDebug(value) {
    try {
        return structuredClone(value);
    } catch {
        return value;
    }
}

function logDebugRequest(settings, kind, profile, presetName, prompt) {
    if (!settings.debugMode) return;

    console.log(`${EXTENSION_LOG_PREFIX} Debug profile for ${kind}:`, {
        id: profile?.id ?? '',
        name: profile?.name ?? '',
        api: profile?.api ?? '',
        model: profile?.model ?? '',
        preset: presetName ?? profile?.preset ?? '',
    });
    console.log(`${EXTENSION_LOG_PREFIX} Debug prompt for ${kind}:`, snapshotForDebug(prompt));
}

export class GuidedActions {
    constructor({
        getContext,
        getSettings,
        getComposer,
        core,
        notify,
        onStateChange = () => {},
        capturePrompt = captureDryRunPrompt,
        requestCompletion = sendGuidedCompletion,
        requestSwipeCompletion = streamGuidedCompletion,
        createSwipeSession = createGuidedSwipeSession,
        now = () => new Date(),
    }) {
        this.getContext = getContext;
        this.getSettings = getSettings;
        this.getComposer = getComposer;
        this.core = core;
        this.notify = notify;
        this.onStateChange = onStateChange;
        this.capturePrompt = capturePrompt;
        this.requestCompletion = requestCompletion;
        this.requestSwipeCompletion = requestSwipeCompletion;
        this.createSwipeSession = createSwipeSession;
        this.now = now;
        this.active = null;
        this.nativeBusy = false;
        this.restoreState = null;
    }

    getState() {
        return {
            activeKind: this.active?.kind || null,
            canRestoreImpersonation: Boolean(this.restoreState),
            nativeBusy: this.nativeBusy,
        };
    }

    setNativeBusy(value) {
        const nativeBusy = Boolean(value);
        if (this.nativeBusy === nativeBusy) return;

        this.nativeBusy = nativeBusy;
        this.onStateChange(this.getState());
    }

    handleChatChanged() {
        this.#clearRestoreState();
        this.active?.controller.abort();
    }

    handleMessageSent() {
        this.#clearRestoreState();
    }

    cancelActive(kind = null) {
        if (this.active && (!kind || this.active.kind === kind)) {
            this.active.controller.abort();
            return true;
        }
        return false;
    }

    async restoreImpersonation() {
        const restoreState = this.restoreState;
        if (!restoreState) return;

        try {
            const composer = this.getComposer();
            if (!composer) throw new GuidedError('The SillyTavern composer could not be found.', { code: 'composer_missing' });

            const context = this.getContext();
            const chatId = await getChatIdentity(context);
            if (this.restoreState !== restoreState ||
                !sameGroupIdentity(groupIdentity(context), restoreState.groupId) ||
                !sameGroupIdentity(chatId, restoreState.chatId)) {
                this.#clearRestoreState();
                return;
            }

            setComposerValue(composer, restoreState.source);
            this.#clearRestoreState();
            this.notify.info('Original outline restored.');
        } catch (error) {
            this.#reportError(error);
        }
    }

    async impersonate() {
        if (this.cancelActive('impersonate')) return;
        if (this.active) {
            this.notify.warning('Another guided request is already running.');
            return;
        }

        try {
            const context = this.#validateCommonState();
            const composer = this.getComposer();
            if (!composer) throw new GuidedError('The SillyTavern composer could not be found.', { code: 'composer_missing' });

            const chatId = await getChatIdentity(context);
            const groupTarget = resolveGroupPromptTarget(context, { kind: 'impersonate' });
            const groupId = groupIdentity(context);
            const source = composer.value;
            const settings = this.getSettings();
            const { profile, mode, preset, presetName, useLiveSettings } = validateGuidedProfile(context, settings.profileIds.impersonate);
            const promptKey = PERSPECTIVE_PROMPT_KEYS[settings.perspective];
            const substituteParams = context.substituteParams || (value => value);
            const effectiveInput = source.trim()
                ? source
                : String(substituteParams(settings.prompts.impersonateEmpty) ?? settings.prompts.impersonateEmpty);
            const quietPrompt = expandPrompt(settings.prompts[promptKey], effectiveInput, substituteParams);
            const trailingAssistantMessage = settings.preserveImpersonationPromptCache && mode === 'chat'
                ? getTrailingAssistantMessage(context)
                : null;
            const trailingAssistantIndex = trailingAssistantMessage ? context.chat.length - 1 : -1;
            const trailingAssistantText = trailingAssistantMessage ? String(trailingAssistantMessage.mes ?? '') : '';
            const trailingAssistantSwipeId = trailingAssistantMessage ? (trailingAssistantMessage.swipe_id ?? null) : null;

            const isTargetCurrent = async () => {
                const currentContext = this.getContext();
                const currentChatId = await getChatIdentity(currentContext);
                if (!sameGroupIdentity(groupIdentity(currentContext), groupId) || !sameGroupIdentity(currentChatId, chatId)) return false;
                if (trailingAssistantMessage) {
                    const currentChat = Array.isArray(currentContext.chat) ? currentContext.chat : [];
                    if (currentChat.length - 1 !== trailingAssistantIndex ||
                        currentChat[trailingAssistantIndex] !== trailingAssistantMessage ||
                        String(trailingAssistantMessage.mes ?? '') !== trailingAssistantText ||
                        (trailingAssistantMessage.swipe_id ?? null) !== trailingAssistantSwipeId) {
                        return false;
                    }
                }
                if (!groupTarget?.sourceMessage) return true;

                const currentSourceMessage = currentContext.chat?.[groupTarget.sourceMessageIndex];
                if (currentSourceMessage !== groupTarget.sourceMessage) return false;
                try {
                    return resolveGroupSpeaker(currentContext, currentSourceMessage).avatar === groupTarget.avatar;
                } catch {
                    return false;
                }
            };

            await this.#run('impersonate', context, async (signal, groupScope) => {
                let prompt;
                if (trailingAssistantMessage) {
                    const basePrompt = await capturePromptWithPreset({
                        context,
                        mode,
                        preset,
                        capturePrompt: this.capturePrompt,
                        type: 'normal',
                        quietPrompt: '',
                        signal,
                        excludeLastChatMessage: true,
                        groupTarget,
                        ensureGroupTarget: () => groupScope?.ensureTarget(),
                    });
                    if (Array.isArray(basePrompt)) {
                        prompt = [
                            ...basePrompt,
                            formatAppendedAssistantMessage({
                                message: trailingAssistantMessage,
                                context,
                                preset,
                                groupTarget,
                            }),
                            { role: 'user', content: quietPrompt },
                        ];
                    }
                }
                if (prompt === undefined) {
                    prompt = await capturePromptWithPreset({
                        context,
                        mode,
                        preset,
                        capturePrompt: this.capturePrompt,
                        type: 'impersonate',
                        quietPrompt,
                        signal,
                        groupTarget,
                        ensureGroupTarget: () => groupScope?.ensureTarget(),
                    });
                }
                groupScope?.ensureTarget();
                logDebugRequest(settings, 'impersonate', useLiveSettings
                    ? { ...profile, model: this.core?.getLiveModel?.(mode) } : profile, presetName, prompt);
                const result = await this.requestCompletion({
                    context, profile, prompt, signal, mode, useLiveSettings,
                    getResponseLength: this.core?.getResponseLength,
                    getLiveModel: this.core?.getLiveModel,
                });
                const currentComposer = this.getComposer();

                if (!await isTargetCurrent() || currentComposer !== composer || composer.value !== source) {
                    throw new GuidedError('The chat or composer changed while the impersonation was running, so the result was not applied.', {
                        code: 'impersonation_target_changed',
                    });
                }

                setComposerValue(composer, result);
                this.restoreState = { groupId, chatId, source };
                this.notify.success('Impersonation is ready for review.');
            }, undefined, groupTarget);
        } catch (error) {
            this.#reportError(error);
        }
    }

    async guidedSwipe() {
        await this.#guidedAssistantResponse({
            kind: 'swipe',
            actionLabel: 'Guided Swipe',
            profileKey: 'swipe',
            createQuietPrompt: ({ settings, guidance, context }) => guidance.trim()
                ? expandPrompt(settings.prompts.guidedSwipe, guidance, context.substituteParams)
                : '',
        });
    }

    async guidedRevision() {
        const settings = this.getSettings();
        await this.#guidedAssistantResponse({
            kind: 'revision',
            actionLabel: 'Guided Revision',
            profileKey: 'revision',
            requireGuidance: true,
            includeChatHistory: settings.includeRevisionChatHistory,
            createQuietPrompt: ({ settings, guidance, sourceMessage, context }) => expandPromptTemplate(
                settings.prompts.guidedRevision,
                { input: guidance, message: sourceMessage },
                context.substituteParams,
            ),
        });
    }

    async #guidedAssistantResponse({
        kind,
        actionLabel,
        profileKey,
        requireGuidance = false,
        includeChatHistory = true,
        createQuietPrompt,
    }) {
        if (this.cancelActive(kind)) return;
        if (this.active) {
            this.notify.warning('Another guided request is already running.');
            return;
        }

        try {
            const context = this.#validateCommonState();
            const composer = this.getComposer();
            if (!composer) throw new GuidedError('The SillyTavern composer could not be found.', { code: 'composer_missing' });

            const settings = this.getSettings();
            const guidance = composer.value;
            if (requireGuidance && !guidance.trim()) {
                throw new GuidedError(`${actionLabel} requires a correction or improvement instruction in the composer.`, {
                    code: 'revision_guidance_required',
                });
            }
            const { profile, mode, preset, presetName, useLiveSettings } = validateGuidedProfile(context, settings.profileIds[profileKey]);
            const messageIndex = context.chat.length - 1;
            const targetMessage = context.chat[messageIndex];
            if (!isSwipeableAssistantMessage(targetMessage)) {
                throw new GuidedError(`${actionLabel} requires the last chat message to be a swipeable assistant response.`, {
                    code: 'swipe_target_invalid',
                });
            }
            const groupTarget = resolveGroupPromptTarget(context, { kind: 'assistant', message: targetMessage });
            if (typeof context.swipe?.isAllowed === 'function' && !context.swipe.isAllowed()) {
                throw new GuidedError('Swiping is currently disabled or unavailable.', { code: 'swipe_unavailable' });
            }

            const chatId = await getChatIdentity(context);
            const groupId = groupIdentity(context);
            const sourceSpeakerAvatar = groupTarget?.avatar ?? null;
            const sourceMessage = String(targetMessage.mes ?? '');
            const sourceSwipeId = targetMessage.swipe_id ?? null;
            const quietPrompt = createQuietPrompt({ settings, guidance, sourceMessage, context });
            const startedAt = this.now();
            const isTargetCurrent = async () => {
                const currentContext = this.getContext();
                const currentChatId = await getChatIdentity(currentContext);
                if (!sameGroupIdentity(groupIdentity(currentContext), groupId) || !sameGroupIdentity(currentChatId, chatId)) return false;
                if (currentContext.chat.length - 1 !== messageIndex || currentContext.chat[messageIndex] !== targetMessage) return false;
                if (!isGroupChat(context)) return true;
                try {
                    return resolveGroupSpeaker(currentContext, currentContext.chat[messageIndex]).avatar === sourceSpeakerAvatar;
                } catch {
                    return false;
                }
            };
            const isSourceCurrent = async () => await isTargetCurrent() &&
                String(targetMessage.mes ?? '') === sourceMessage &&
                (targetMessage.swipe_id ?? null) === sourceSwipeId;

            await this.#run(kind, context, async (signal, groupScope) => {
                const prompt = await capturePromptWithPreset({
                    context,
                    mode,
                    preset,
                    capturePrompt: this.capturePrompt,
                    type: 'swipe',
                    quietPrompt,
                    signal,
                    includeChatHistory,
                    groupTarget,
                    ensureGroupTarget: () => groupScope?.ensureTarget(),
                });
                groupScope?.ensureTarget();
                if (!await isSourceCurrent()) {
                    throw new GuidedError(`The source response changed while ${actionLabel} was running, so the result was not added.`, {
                        code: 'swipe_target_changed',
                    });
                }

                const session = await this.createSwipeSession({
                    context: this.getContext(),
                    core: this.core,
                    messageIndex,
                    profile,
                    startedAt,
                    now: this.now,
                    isTargetCurrent,
                    actionLabel,
                });
                groupScope?.ensureTarget();

                try {
                    logDebugRequest(settings, kind, useLiveSettings
                        ? { ...profile, model: this.core?.getLiveModel?.(mode) } : profile, presetName, prompt);
                    await this.requestSwipeCompletion({
                        context,
                        profile,
                        prompt,
                        signal,
                        mode,
                        useLiveSettings,
                        getResponseLength: this.core?.getResponseLength,
                        getLiveModel: this.core?.getLiveModel,
                        onProgress: chunk => session.update(chunk),
                    });
                } catch (error) {
                    if (!await isTargetCurrent()) {
                        await session.rollback({ render: false });
                        throw new GuidedError(`The chat changed while ${actionLabel} was running, so the generated Swipe was discarded.`, {
                            cause: error,
                            code: 'swipe_target_changed',
                        });
                    }

                    if (session.hasOutput()) {
                        await session.commit({ interrupted: true });
                        if (signal.aborted || isAbortError(error)) {
                            this.notify.info(`${actionLabel} cancelled; the partial Swipe was kept.`);
                        } else {
                            console.error(`${EXTENSION_LOG_PREFIX} ${actionLabel} ended early; partial output was kept.`, error);
                            this.notify.warning(`${actionLabel} ended early; the partial Swipe was kept.`);
                        }
                        return;
                    }

                    await session.rollback();
                    throw error;
                }

                await session.commit();
                this.notify.success(`${actionLabel} added.`);
            }, kind === 'revision' ? 'Guided Revision cancelled.' : undefined, groupTarget);
        } catch (error) {
            this.#reportError(error);
        }
    }

    #validateCommonState() {
        const documentGenerating = globalThis.document?.body?.dataset?.generating === 'true';
        if (this.nativeBusy || documentGenerating) {
            throw new GuidedError('Wait for the current SillyTavern generation to finish.', { code: 'native_generation_busy' });
        }
        return this.getContext();
    }

    async #run(kind, context, task, abortMessage = 'Guided request cancelled.', groupTarget = null) {
        const controller = new AbortController();
        this.active = { kind, controller };
        let groupScope = null;

        try {
            groupScope = createGroupActionScope({
                context,
                target: groupTarget,
                core: this.core,
                getContext: this.getContext,
            });
            this.onStateChange(this.getState());
            context.deactivateSendButtons?.();
            await task(controller.signal, groupScope);
        } catch (error) {
            if (error instanceof GuidedError && ['swipe_target_changed', 'impersonation_target_changed'].includes(error.code)) {
                this.#reportError(error);
            } else if (controller.signal.aborted || isAbortError(error)) {
                this.notify.info(abortMessage);
            } else {
                this.#reportError(error);
            }
        } finally {
            try {
                context.activateSendButtons?.();
            } finally {
                try {
                    groupScope?.restore();
                } finally {
                    this.active = null;
                    this.onStateChange(this.getState());
                }
            }
        }
    }

    #clearRestoreState() {
        if (!this.restoreState) return;
        this.restoreState = null;
        this.onStateChange(this.getState());
    }

    #reportError(error) {
        if (isAbortError(error)) {
            this.notify.info('Guided request cancelled.');
            return;
        }
        const message = error instanceof GuidedError ? error.message : 'Guided generation failed unexpectedly.';
        this.notify.error(message);
        console.error(EXTENSION_LOG_PREFIX, error);
    }
}
