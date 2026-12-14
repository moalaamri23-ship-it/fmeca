import { describe, expect, it } from 'vitest';
import { isShellOrigin, listenForShellSettings, type ShellSettings } from '../ShellSettings';

const SHELL = 'https://relshell.moalaamri23.workers.dev';

function fakeFrame() {
    const listeners = new Set<(e: any) => void>();
    const parent = { postMessage: () => {} };
    const win: any = {
        parent,
        addEventListener: (t: string, fn: any) => { if (t === 'message') listeners.add(fn); },
        removeEventListener: (t: string, fn: any) => { if (t === 'message') listeners.delete(fn); },
    };
    const send = (origin: string) => {
        for (const fn of [...listeners]) fn({ source: parent, origin, data: { cfg: 'settings', aiRouterUrl: 'https://flow.example/run', engineerEmail: 'a@b.co' } });
    };
    return { win, send };
}

describe('Shell settings origin', () => {
    it('trusts a local shell only in a dev build', () => {
        expect(isShellOrigin(SHELL, false)).toBe(true);
        expect(isShellOrigin('http://localhost:5173', false)).toBe(false);
        expect(isShellOrigin('http://127.0.0.1:8790', false)).toBe(false);
        expect(isShellOrigin('http://localhost:5173', true)).toBe(true);
        expect(isShellOrigin('http://127.0.0.1:8790', true)).toBe(true);
        expect(isShellOrigin('https://evil.example', true)).toBe(false);
    });

    it('in production, a local page cannot set the flow URL', () => {
        const got: ShellSettings[] = [];
        const f = fakeFrame();
        listenForShellSettings(s => got.push(s), { win: f.win, allowLocalhost: false });
        f.send('http://localhost:5173');
        f.send('http://127.0.0.1:8790');
        expect(got).toEqual([]);
        f.send(SHELL);
        expect(got).toEqual([{ aiRouterUrl: 'https://flow.example/run', engineerEmail: 'a@b.co' }]);
    });

    it('in a dev build, a local shell is used', () => {
        const got: ShellSettings[] = [];
        const f = fakeFrame();
        listenForShellSettings(s => got.push(s), { win: f.win, allowLocalhost: true });
        f.send('http://localhost:5173');
        expect(got).toHaveLength(1);
    });
});
