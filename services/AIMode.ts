import { useEffect, useState } from 'react';
import { appStore } from './LocalStore';

/**
 * Settings → AI mode: which agent the OXY Connection Flow runs for Copilot chat.
 *
 *   standard (default) → target "flow", tier "strong": the strong agent, which
 *                        keeps memory per session and can see attachments.
 *   expert             → target "agent": the gateway agent on the latest frontier
 *                        models. Uses more quota; text only, no memory.
 *
 * Calls that need the strong agent stay on it in Expert mode too: any call that
 * carries or relies on attachments, and reference reads for citations
 * (document smart search). Saved as the `settings/ai-mode` record (backed up).
 */
export type AIMode = 'standard' | 'expert';

const KEY = 'ai-mode';
const EVENT = 'fmeca-ai-mode-change';

export function getAIMode(): AIMode {
    return appStore.get('settings', KEY) === 'expert' ? 'expert' : 'standard';
}

export function setAIMode(mode: AIMode): void {
    try { appStore.put('settings', KEY, mode); } catch { /* storage blocked */ }
    window.dispatchEvent(new Event(EVENT));
}

export function useAIMode(): [AIMode, (mode: AIMode) => void] {
    const [mode, setMode] = useState<AIMode>(getAIMode);
    useEffect(() => {
        const sync = () => setMode(getAIMode());
        window.addEventListener(EVENT, sync);
        return () => window.removeEventListener(EVENT, sync);
    }, []);
    return [mode, setAIMode];
}

/** Features that read reference documents for citations: always the strong agent. */
const STRONG_ONLY_FEATURES = new Set(['document-smart-search']);

/** The chat target and extra body fields for one Copilot call. Pure, for tests. */
export function chatRoute(
    mode: AIMode,
    opts: { feature?: string; hasAttachments?: boolean },
): { target: 'flow' | 'agent'; extra: Record<string, unknown> } {
    const strongOnly = !!opts.hasAttachments || (!!opts.feature && STRONG_ONLY_FEATURES.has(opts.feature));
    if (mode === 'expert' && !strongOnly) return { target: 'agent', extra: {} };
    return { target: 'flow', extra: { tier: 'strong', useTools: false } };
}
