import { describe, expect, it } from 'vitest';
import { chatRoute } from '../AIMode';

describe('AI mode routing', () => {
    it('Standard asks for the strong agent', () => {
        expect(chatRoute('standard', { feature: 'chatbot' })).toEqual({ target: 'flow', extra: { tier: 'strong', useTools: false } });
    });

    it('Expert goes to the gateway agent', () => {
        expect(chatRoute('expert', { feature: 'chatbot' })).toEqual({ target: 'agent', extra: {} });
    });

    it('attachments and citation reads stay on the strong agent in Expert', () => {
        expect(chatRoute('expert', { feature: 'chatbot', hasAttachments: true }).target).toBe('flow');
        expect(chatRoute('expert', { feature: 'document-smart-search' }).target).toBe('flow');
    });
});
