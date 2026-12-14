import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { LocalStore, hashData } from '../LocalStore';
import { SHELL_ORIGIN, isShellOrigin, startShellBackup } from '../ShellBackup';

class MemStorage implements Storage {
    private m = new Map<string, string>();
    get length() { return this.m.size; }
    clear() { this.m.clear(); }
    getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
    key(i: number) { return [...this.m.keys()][i] ?? null; }
    removeItem(k: string) { this.m.delete(k); }
    setItem(k: string, v: string) { this.m.set(k, String(v)); }
    keys() { return [...this.m.keys()]; }
}

const quiet = () => {};
const project = (id: string, name: string, updatedAt = '2026-12-01T10:00:00.000Z') =>
    ({ id, name, desc: '', createdAt: '2026-11-01T10:00:00.000Z', updatedAt, subsystems: [] });

function seedLegacy(ls: MemStorage) {
    ls.setItem('rcm_projects_v44', JSON.stringify([project('p2', 'Second'), project('p1', 'First')]));
    ls.setItem('rcm_model_name_v1', 'gpt-4o');
    ls.setItem('rcm_ai_provider', 'openai');
    ls.setItem('rcm_enable_chatbot', 'false');
    ls.setItem('fmeca-ai-mode', 'expert');
    ls.setItem('fmeca_fav_openai', JSON.stringify(['gpt-4o']));
    ls.setItem('rcm_chatbot_msgs_p1', JSON.stringify([{ role: 'user', content: 'hi' }]));
    ls.setItem('rcm_global_file_text', 'SECTION 3/1 - SUBSYSTEM: Lube oil');
    ls.setItem('rcm_global_file_name', 'knowledge.txt');
    ls.setItem('rcm_checklist_text', '');
    ls.setItem('rcm_checklist_name', '');
    ls.setItem('rcm_system_modes', JSON.stringify([
        { component: 'Pump', mode: 'Seal leak', count: 3 },
        { component: 'Pump', mode: 'Seal leak', count: 1 },
        { component: 'Motor', mode: 'Bearing', count: 2 },
    ]));
    ls.setItem('rcm_api_key_v44', 'secret-key');
    ls.setItem('fmeca_ai_router_url', 'https://flow.example/x');
    ls.setItem('fmeca_models_cache', '{}');
    ls.setItem('fmeca_fs_linked_p1', '1');
    ls.setItem('rcm_detail_level', 'fast');
    ls.setItem('unrelated_key', 'stays');
}

describe('LocalStore migration', () => {
    it('moves every old key into IndexedDB, then removes the keys', async () => {
        const idb = new IDBFactory();
        const ls = new MemStorage();
        seedLegacy(ls);
        const store = new LocalStore({ idb, ls, log: quiet });
        await store.init();

        expect(store.mode).toBe('idb');
        expect(store.list('projects').map(p => p.id)).toEqual(['p2', 'p1']);
        expect(store.get('settings', 'model-name')).toBe('gpt-4o');
        expect(store.get('settings', 'chatbot-enabled')).toBe(false);
        expect(store.get('settings', 'ai-mode')).toBe('expert');
        expect(store.get('settings', 'model-favorites.openai')).toEqual(['gpt-4o']);
        expect(store.get('chats', 'p1')).toEqual([{ role: 'user', content: 'hi' }]);
        expect(store.get('knowledge', 'reference')).toEqual({ name: 'knowledge.txt', text: 'SECTION 3/1 - SUBSYSTEM: Lube oil' });
        expect(store.get('knowledge', 'checklist')).toBeUndefined();
        expect(store.list('system-modes')).toHaveLength(3);
        expect(new Set(store.list('system-modes').map(r => r.id)).size).toBe(3);
        expect(store.getLocal('rcm_api_key_v44')).toBe('secret-key');
        expect(store.getLocal('fmeca_fs_linked_p1')).toBe('1');

        // Secrets and caches are not journal records.
        expect(store.pendingRecords().some(r => JSON.stringify(r).includes('secret-key'))).toBe(false);
        expect(store.pendingRecords().some(r => JSON.stringify(r).includes('flow.example'))).toBe(false);
        expect(store.counts()).toEqual({
            projects: { live: 2, deleted: 0, pending: 2 },
            settings: { live: 5, deleted: 0, pending: 5 },
            chats: { live: 1, deleted: 0, pending: 1 },
            knowledge: { live: 1, deleted: 0, pending: 1 },
            'system-modes': { live: 3, deleted: 0, pending: 3 },
        });
        // A project's record keeps the project's own last-modified time.
        expect(store.pendingRecords().find(r => r.recordId === 'p1')!.updatedAt).toBe(Date.parse('2026-12-01T10:00:00.000Z'));

        expect(ls.keys()).toEqual(['unrelated_key']);
        await store.flushed();
        store.close();

        // A reload reads it all back from IndexedDB.
        const again = new LocalStore({ idb, ls, log: quiet });
        await again.init();
        expect(again.list('projects').map(p => p.id)).toEqual(['p2', 'p1']);
        expect(again.summary().pending).toBe(12);
        expect(again.deviceId).toBe(store.deviceId);
    });

    it('keeps the old keys and runs on them when IndexedDB fails', async () => {
        const ls = new MemStorage();
        seedLegacy(ls);
        const broken = { open: () => { throw new DOMException('blocked', 'SecurityError'); } } as unknown as IDBFactory;
        const logs: string[] = [];
        const store = new LocalStore({ idb: broken, ls, log: m => logs.push(m) });
        await store.init();

        expect(store.mode).toBe('legacy');
        expect(logs.join(' ')).toMatch(/IndexedDB unavailable/);
        expect(store.list('projects')).toHaveLength(2);
        expect(ls.getItem('rcm_projects_v44')).not.toBeNull();

        // Edits keep landing in the old keys, as before.
        store.syncList('projects', [{ id: 'p1', data: project('p1', 'Renamed') }]);
        expect(JSON.parse(ls.getItem('rcm_projects_v44')!)).toEqual([project('p1', 'Renamed')]);
        store.put('settings', 'model-name', 'o3');
        expect(ls.getItem('rcm_model_name_v1')).toBe('o3');
        store.setLocal('rcm_api_key_v44', 'k2');
        expect(ls.getItem('rcm_api_key_v44')).toBe('k2');

        // Next load with IndexedDB working: those newer keys win over nothing and are moved in.
        const idb = new IDBFactory();
        const next = new LocalStore({ idb, ls, log: quiet });
        await next.init();
        expect(next.mode).toBe('idb');
        expect(next.list<any>('projects').map(p => p.data.name)).toEqual(['Renamed']);
        expect(ls.getItem('rcm_projects_v44')).toBeNull();
        expect(ls.getItem('fmeca_idb_fallback_dirty')).toBeNull();
    });

    it('re-imports keys written during a fallback session after an earlier move', async () => {
        const idb = new IDBFactory();
        const ls = new MemStorage();
        ls.setItem('rcm_projects_v44', JSON.stringify([project('p1', 'Old')]));
        const first = new LocalStore({ idb, ls, log: quiet });
        await first.init();
        await first.flushed();
        first.close();

        // A later session could not open IndexedDB and saved to localStorage.
        ls.setItem('rcm_projects_v44', JSON.stringify([project('p1', 'Edited offline')]));
        ls.setItem('fmeca_idb_fallback_dirty', '1');

        const store = new LocalStore({ idb, ls, log: quiet });
        await store.init();
        expect(store.get<any>('projects', 'p1').name).toBe('Edited offline');
        expect(ls.getItem('rcm_projects_v44')).toBeNull();
    });

    it('drops stale copies when the move already happened', async () => {
        const idb = new IDBFactory();
        const ls = new MemStorage();
        ls.setItem('rcm_projects_v44', JSON.stringify([project('p1', 'Moved')]));
        const first = new LocalStore({ idb, ls, log: quiet });
        await first.init();
        first.put('projects', 'p1', project('p1', 'Newer in IDB'));
        await first.flushed();
        first.close();

        ls.setItem('rcm_projects_v44', JSON.stringify([project('p1', 'Moved')]));
        const store = new LocalStore({ idb, ls, log: quiet });
        await store.init();
        expect(store.get<any>('projects', 'p1').name).toBe('Newer in IDB');
        expect(ls.getItem('rcm_projects_v44')).toBeNull();
    });
});

describe('LocalStore journal', () => {
    const fresh = async (now = () => 1000) => {
        const s = new LocalStore({ idb: new IDBFactory(), ls: new MemStorage(), log: quiet, now });
        await s.init();
        return s;
    };

    it('marks a record only on a real content change', async () => {
        const s = await fresh();
        expect(s.put('projects', 'p1', project('p1', 'A'))).toBe(true);
        const before = s.pendingRecords()[0].updatedAt;
        s.markStored([{ store: 'projects', recordId: 'p1', updatedAt: before }]);
        expect(s.summary().pending).toBe(0);

        // Same content, new object (a re-render, an open): nothing happens.
        expect(s.put('projects', 'p1', JSON.parse(JSON.stringify(project('p1', 'A'))))).toBe(false);
        // Key order does not count as a change.
        const reordered = { subsystems: [], updatedAt: '2026-12-01T10:00:00.000Z', name: 'A', id: 'p1', desc: '', createdAt: '2026-11-01T10:00:00.000Z' };
        expect(s.put('projects', 'p1', reordered)).toBe(false);
        expect(s.summary().pending).toBe(0);

        expect(s.put('projects', 'p1', project('p1', 'B'))).toBe(true);
        expect(s.summary().pending).toBe(1);
        expect(s.pendingRecords()[0].updatedAt).toBeGreaterThan(before);
    });

    it('deletes as tombstones and keeps them', async () => {
        const s = await fresh();
        s.syncList('projects', [{ id: 'p1', data: project('p1', 'A') }, { id: 'p2', data: project('p2', 'B') }]);
        expect(s.syncList('projects', [{ id: 'p2', data: project('p2', 'B') }])).toBe(1);
        const tomb = s.pendingRecords().find(r => r.recordId === 'p1')!;
        expect(tomb).toMatchObject({ deleted: true, data: null, store: 'projects' });
        expect(s.get('projects', 'p1')).toBeUndefined();
        expect(s.list('projects').map(r => r.id)).toEqual(['p2']);
        expect(s.summary().count).toBe(2);
        // Deleting again is not a change.
        expect(s.remove('projects', 'p1')).toBe(false);
        // Removing the last one works too (the old save skipped an empty list).
        expect(s.syncList('projects', [])).toBe(1);
        expect(s.counts().projects).toEqual({ live: 0, deleted: 2, pending: 2 });
    });

    it('does not clear pending when the record changed after it was sent', async () => {
        let t = 1000;
        const s = await fresh(() => t);
        s.put('settings', 'model-name', 'a');
        const sent = s.pendingRecords().map(r => ({ store: r.store, recordId: r.recordId, updatedAt: r.updatedAt }));
        t = 2000;
        s.put('settings', 'model-name', 'b');
        expect(s.markStored(sent)).toBe(0);
        expect(s.summary().pending).toBe(1);
    });
});

describe('LocalStore restore', () => {
    const rec = (over: Record<string, unknown>) => ({ store: 'projects', recordId: 'p1', updatedAt: 5000, deviceId: 'other', deleted: false, schema: 1, data: project('p1', 'Remote'), ...over });

    it('merges: adds missing, replaces older, never overwrites newer', async () => {
        let t = 3000;
        const s = new LocalStore({ idb: new IDBFactory(), ls: new MemStorage(), log: quiet, now: () => t });
        await s.init();
        s.put('projects', 'older', project('older', 'Local old'));   // updatedAt 3000
        t = 9000;
        s.put('projects', 'newer', project('newer', 'Local new'));   // updatedAt 9000
        const restored: string[] = [];
        s.onRestore(keys => restored.push(...keys.map(k => k.recordId)));

        const r = s.applyRestore([
            rec({ recordId: 'missing', data: project('missing', 'Only remote') }),
            rec({ recordId: 'older', data: project('older', 'Remote newer') }),
            rec({ recordId: 'newer', data: project('newer', 'Remote older') }),
        ]);
        expect(r).toEqual({ applied: 2, skippedNewer: 1, rejected: [] });
        expect(s.get<any>('projects', 'missing').name).toBe('Only remote');
        expect(s.get<any>('projects', 'older').name).toBe('Remote newer');
        expect(s.get<any>('projects', 'newer').name).toBe('Local new');
        expect(restored.sort()).toEqual(['missing', 'older']);
        // Restored records are already stored remotely.
        expect(s.pendingRecords().map(p => p.recordId)).toEqual(['newer']);
    });

    it('applies tombstones and rejects bad records without stopping', async () => {
        const s = new LocalStore({ idb: new IDBFactory(), ls: new MemStorage(), log: quiet, now: () => 1000 });
        await s.init();
        s.put('projects', 'p1', project('p1', 'Local'));
        const r = s.applyRestore([
            rec({ deleted: true, data: null }),
            rec({ store: 'nope', recordId: 'x' }),
            rec({ recordId: 'p9', schema: 2 }),
            rec({ recordId: 'p8', data: { id: 'other', subsystems: [] } }),
            rec({ recordId: 'bad id!' }),
            null,
            rec({ store: 'settings', recordId: 'model-name', data: 'o3' }),
        ]);
        expect(r.applied).toBe(2);
        expect(r.rejected.map(x => x.reason)).toEqual([
            'unknown store', 'schema newer than this app', 'project id does not match recordId', 'bad recordId', 'not an object',
        ]);
        expect(s.get('projects', 'p1')).toBeUndefined();
        expect(s.counts().projects).toEqual({ live: 0, deleted: 1, pending: 0 });
        expect(s.get('settings', 'model-name')).toBe('o3');

        // A restored tombstone does not come back when the same records arrive again.
        expect(s.applyRestore([rec({ deleted: true, data: null })]).skippedNewer).toBe(1);
    });

    it('persists what it restored', async () => {
        const idb = new IDBFactory();
        const s = new LocalStore({ idb, ls: new MemStorage(), log: quiet });
        await s.init();
        s.applyRestore([rec({})]);
        await s.flushed();
        s.close();
        const again = new LocalStore({ idb, ls: new MemStorage(), log: quiet });
        await again.init();
        expect(again.get<any>('projects', 'p1').name).toBe('Remote');
        expect(again.summary().pending).toBe(0);
    });
});

describe('Shell backup messages', () => {
    function fakeFrame(opts: { framed?: boolean } = {}) {
        const listeners = new Set<(e: any) => void>();
        const posted: Array<{ msg: any; origin: string }> = [];
        const parent = { postMessage: (msg: any, origin: string) => posted.push({ msg: structuredClone(msg), origin }) };
        const win: any = {
            addEventListener: (t: string, fn: any) => { if (t === 'message') listeners.add(fn); },
            removeEventListener: (t: string, fn: any) => { if (t === 'message') listeners.delete(fn); },
            location: { ancestorOrigins: [SHELL_ORIGIN] },
            document: { referrer: '' },
        };
        win.parent = opts.framed === false ? win : parent;
        const send = (data: any, origin = SHELL_ORIGIN, source: any = parent) => { for (const fn of [...listeners]) fn({ data, origin, source }); };
        return { win, posted, send, parent };
    }
    const tick = () => new Promise(r => setTimeout(r, 0));
    const newStore = async () => {
        let t = 1000;
        const s = new LocalStore({ idb: new IDBFactory(), ls: new MemStorage(), log: quiet, now: () => (t += 10) });
        await s.init();
        return s;
    };

    it('sends nothing when not framed', async () => {
        const s = await newStore();
        const f = fakeFrame({ framed: false });
        startShellBackup(s, { win: f.win, log: quiet });
        s.put('settings', 'model-name', 'a');
        await tick();
        expect(f.posted).toEqual([]);
    });

    it('says hello, waits for Shell, then sends only real changes', async () => {
        const s = await newStore();
        s.put('projects', 'p1', project('p1', 'A'));
        const f = fakeFrame();
        startShellBackup(s, { win: f.win, log: quiet });

        expect(f.posted).toHaveLength(1);
        expect(f.posted[0].origin).toBe(SHELL_ORIGIN);
        expect(f.posted[0].msg).toMatchObject({ cfg: 'backupHello', v: 1, count: 1, pending: 1, schema: { projects: 1, settings: 1 } });

        // No reply from Shell yet (it does not answer today): records stay pending, nothing sent.
        s.put('settings', 'model-name', 'a');
        await tick();
        expect(f.posted).toHaveLength(1);
        expect(s.summary().pending).toBe(2);

        // Off in Teams: still nothing.
        f.send({ cfg: 'backupState', v: 1, state: 'off-no-teams' });
        await tick();
        expect(f.posted).toHaveLength(1);

        // Locked (waiting for PIN) counts: queued on the device.
        f.send({ cfg: 'backupState', v: 1, state: 'locked' });
        expect(f.posted).toHaveLength(2);
        const put = f.posted[1].msg;
        expect(put.cfg).toBe('backupPut');
        expect(put.records.map((r: any) => r.recordId).sort()).toEqual(['model-name', 'p1']);
        expect(Object.keys(put.records[0]).sort()).toEqual(['data', 'deleted', 'deviceId', 'recordId', 'schema', 'store', 'updatedAt']);

        // Opening the same content again is not sent; a second state message does not resend.
        s.put('projects', 'p1', project('p1', 'A'));
        f.send({ cfg: 'backupState', v: 1, state: 'ok' });
        await tick();
        expect(f.posted).toHaveLength(2);

        // A real change goes right away, one message for the whole save pass.
        s.put('projects', 'p1', project('p1', 'B'));
        s.put('settings', 'chatbot-style', 'tldr');
        await tick();
        expect(f.posted).toHaveLength(3);
        expect(f.posted[2].msg.records).toHaveLength(2);

        // queued keeps pending; stored clears it.
        f.send({ cfg: 'backupAck', v: 1, batchId: put.batchId, state: 'queued', recordIds: ['p1', 'model-name'] });
        expect(s.summary().pending).toBe(3);
        f.send({ cfg: 'backupAck', v: 1, batchId: put.batchId, state: 'stored', recordIds: ['p1', 'model-name'] });
        // p1 changed after that batch was sent, so only model-name is cleared.
        expect(s.pendingRecords().map(r => r.recordId).sort()).toEqual(['chatbot-style', 'p1']);
        f.send({ cfg: 'backupAck', v: 1, batchId: f.posted[2].msg.batchId, state: 'stored', recordIds: ['p1', 'chatbot-style'] });
        expect(s.summary().pending).toBe(0);
    });

    it('trusts a localhost Shell only in a dev build', async () => {
        expect(isShellOrigin(SHELL_ORIGIN, false)).toBe(true);
        expect(isShellOrigin('http://localhost:5173', false)).toBe(false);
        expect(isShellOrigin('http://localhost:5173', true)).toBe(true);
        expect(isShellOrigin('https://localhost:5173', true)).toBe(false);

        // Production: a local dev Shell framing the deployed app gets nothing.
        const s = await newStore();
        s.put('settings', 'model-name', 'a');
        const f = fakeFrame();
        f.win.location.ancestorOrigins = ['http://localhost:5173'];
        startShellBackup(s, { win: f.win, log: quiet, allowLocalhost: false });
        expect(f.posted[0].origin).toBe(SHELL_ORIGIN);
        f.send({ cfg: 'backupState', v: 1, state: 'ok' }, 'http://localhost:5173');
        f.send({ cfg: 'backupRestore', v: 1, restoreId: 'r', records: [], final: true }, 'http://localhost:5173');
        await tick();
        expect(f.posted.map(p => p.msg.cfg)).toEqual(['backupHello']);

        // Dev build: the local Shell is used.
        const d = fakeFrame();
        d.win.location.ancestorOrigins = ['http://localhost:5173'];
        startShellBackup(s, { win: d.win, log: quiet, allowLocalhost: true });
        expect(d.posted[0].origin).toBe('http://localhost:5173');
        d.send({ cfg: 'backupState', v: 1, state: 'ok' }, 'http://localhost:5173');
        expect(d.posted.map(p => p.msg.cfg)).toEqual(['backupHello', 'backupPut']);
    });

    it('ignores other origins and other sources', async () => {
        const s = await newStore();
        s.put('settings', 'model-name', 'a');
        const f = fakeFrame();
        startShellBackup(s, { win: f.win, log: quiet });
        f.send({ cfg: 'backupState', v: 1, state: 'ok' }, 'https://evil.example');
        f.send({ cfg: 'backupState', v: 1, state: 'ok' }, SHELL_ORIGIN, { postMessage() {} });
        f.send({ cfg: 'backupRestore', v: 1, restoreId: 'r', records: [], final: true }, 'https://evil.example');
        await tick();
        expect(f.posted.map(p => p.msg.cfg)).toEqual(['backupHello']);
    });

    it('splits batches at 200 records', async () => {
        const s = await newStore();
        for (let i = 0; i < 450; i++) s.put('system-modes', `m-${i}`, { component: 'C', mode: `M${i}`, count: 1 });
        const f = fakeFrame();
        startShellBackup(s, { win: f.win, log: quiet });
        f.send({ cfg: 'backupState', v: 1, state: 'ok' });
        const puts = f.posted.filter(p => p.msg.cfg === 'backupPut');
        expect(puts.map(p => p.msg.records.length)).toEqual([200, 200, 50]);
        expect(new Set(puts.map(p => p.msg.batchId)).size).toBe(3);
    });

    it('does not resend a rejected record until it changes', async () => {
        const s = await newStore();
        s.put('settings', 'model-name', 'a');
        const f = fakeFrame();
        startShellBackup(s, { win: f.win, log: quiet });
        f.send({ cfg: 'backupState', v: 1, state: 'ok' });
        const batchId = f.posted[1].msg.batchId;
        f.send({ cfg: 'backupAck', v: 1, batchId, state: 'rejected', recordIds: ['model-name'], reason: 'too big' });
        expect(s.pendingRecords()).toHaveLength(0);
        expect(s.summary().pending).toBe(1);
        s.put('settings', 'model-name', 'b');
        await tick();
        expect(f.posted.at(-1)!.msg.records[0].data).toBe('b');
    });

    it('applies a restore and answers with backupRestoreAck', async () => {
        const s = await newStore();
        const f = fakeFrame();
        startShellBackup(s, { win: f.win, log: quiet });
        f.send({
            cfg: 'backupRestore', v: 1, restoreId: 'r1', final: true,
            records: [
                { store: 'projects', recordId: 'p1', updatedAt: 99, deviceId: 'd', deleted: false, schema: 1, data: project('p1', 'Back') },
                { store: 'unknown', recordId: 'x', updatedAt: 99, deviceId: 'd', deleted: false, schema: 1, data: {} },
            ],
        });
        const ack = f.posted.at(-1)!.msg;
        expect(ack).toEqual({ cfg: 'backupRestoreAck', v: 1, restoreId: 'r1', applied: 1, skippedNewer: 0, rejected: [{ store: 'unknown', recordId: 'x', reason: 'unknown store' }] });
        expect(s.get<any>('projects', 'p1').name).toBe('Back');
        expect(hashData(s.get('projects', 'p1'))).toBe(hashData(project('p1', 'Back')));
    });
});
