/**
 * FMECA Studio's saved data, in IndexedDB, as journal records Reliability Shell
 * can back up (contract: Reliability Shell docs/backup-protocol.md, v1).
 *
 * Database `FmecaPro_Data`, two object stores:
 *
 *   records  one row per saved object, keyed [store, recordId], in the backup
 *            envelope plus local bookkeeping (`pending`, `hash`). Backed up.
 *              projects      one per project (recordId = project id)
 *              settings      one per setting the engineer chose
 *              knowledge     `reference` (knowledge file) and `checklist` (PM checklist), {name, text}
 *              system-modes  one per imported System Modes row
 *              chats         RCM Consultant history, one per project (`no-project` without one)
 *   local    key → string, never backed up: API key, flow URL, Azure endpoint,
 *            engineer email, model cache, Copilot session, chat button
 *            position, last SharePoint folder, local-folder link hints, the
 *            device id, the migration flag and list orders.
 *
 * Everything is loaded into memory once, before the first render (`init`), so
 * every read stays synchronous, as it was with localStorage. Writes update
 * memory at once and go to IndexedDB behind.
 *
 * A record is marked `pending` only when its content really changed (stable
 * JSON hash). A delete is a tombstone (`deleted`, `data: null`), kept.
 *
 * The first load moves the old localStorage keys in: written, read back and
 * compared, and only then removed. If IndexedDB cannot be used (blocked frame,
 * quota) the app keeps working on the localStorage keys, as before, and logs it.
 */

export const BACKUP_SCHEMAS = {
    projects: 1,
    settings: 1,
    knowledge: 1,
    'system-modes': 1,
    chats: 1,
} as const;
export type BackupStoreName = keyof typeof BACKUP_SCHEMAS;

export interface BackupRecord {
    store: string;
    recordId: string;
    updatedAt: number;
    deviceId: string;
    deleted: boolean;
    schema: number;
    data: unknown;
}

export interface JournalRecord extends BackupRecord {
    /** Changed here and not yet confirmed stored remotely. */
    pending: boolean;
    /** Hash of `data` as last written ('' for a tombstone). */
    hash: string;
    /** Shell rejected this exact content; not sent again until it changes. */
    rejected?: boolean;
}

export interface RestoreResult {
    applied: number;
    skippedNewer: number;
    rejected: Array<{ store: string; recordId: string; reason: string }>;
}

export type StoreMode = 'idb' | 'legacy' | 'memory';

const DB_NAME = 'FmecaPro_Data';
const DB_VERSION = 1;
const RECORDS = 'records';
const LOCAL = 'local';
const MIGRATED_FLAG = '__migrated_v1';
const DEVICE_KEY = '__device_id';
const ORDER_KEY = (store: string) => `order:${store}`;
/** Set in localStorage while the app runs on it (IndexedDB failed): those keys are then newer than IndexedDB. */
const LEGACY_DIRTY_KEY = 'fmeca_idb_fallback_dirty';

const RECORD_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;

// ── hashing ─────────────────────────────────────────────────────────────────

/** JSON with object keys sorted, so equal content always gives equal text. */
export function stableStringify(value: unknown): string {
    if (value === null || typeof value !== 'object') {
        const s = JSON.stringify(value);
        return s === undefined ? 'null' : s;
    }
    if (Array.isArray(value)) return '[' + value.map(v => (v === undefined || typeof v === 'function' ? 'null' : stableStringify(v))).join(',') + ']';
    const obj = value as Record<string, unknown>;
    if (typeof (obj as { toJSON?: unknown }).toJSON === 'function') return stableStringify((obj as { toJSON: () => unknown }).toJSON());
    const parts: string[] = [];
    for (const k of Object.keys(obj).sort()) {
        const v = obj[k];
        if (v === undefined || typeof v === 'function') continue;
        parts.push(JSON.stringify(k) + ':' + stableStringify(v));
    }
    return '{' + parts.join(',') + '}';
}

/** cyrb53: fast 53-bit string hash. Change detection only, not security. */
function cyrb53(str: string, seed = 0): string {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function hashData(value: unknown): string {
    const s = stableStringify(value);
    return cyrb53(s) + '.' + s.length.toString(36);
}

/** A record id for a value without one (System Modes rows). */
export function contentId(prefix: string, text: string): string {
    return `${prefix}-${cyrb53(text)}`;
}

// ── the old localStorage layout ─────────────────────────────────────────────

const SETTING_KEYS: Record<string, { key: string; kind: 'string' | 'bool' }> = {
    'model-name': { key: 'rcm_model_name_v1', kind: 'string' },
    'ai-source-mode': { key: 'rcm_ai_source_mode', kind: 'string' },
    'ai-provider': { key: 'rcm_ai_provider', kind: 'string' },
    'send-files-mode': { key: 'fmeca_send_files_v1', kind: 'string' },
    'chatbot-enabled': { key: 'rcm_enable_chatbot', kind: 'bool' },
    'chatbot-style': { key: 'rcm_chatbot_style', kind: 'string' },
    'hybrid-source-labels': { key: 'rcm_show_hybrid_source_labels', kind: 'bool' },
    'system-context-enabled': { key: 'rcm_system_context_enabled', kind: 'bool' },
    'attachment-storage': { key: 'fmeca_attachment_storage', kind: 'string' },
    'ai-mode': { key: 'fmeca-ai-mode', kind: 'string' },
    'system-type': { key: 'rcm_system_type', kind: 'string' },
};
const FAVORITES_PREFIX = 'fmeca_fav_';
const FAVORITES_ID = (provider: string) => `model-favorites.${provider}`;
const CHAT_PREFIX = 'rcm_chatbot_msgs_';
const CHAT_NO_PROJECT_KEY = 'rcm_chatbot_msgs';
export const CHAT_NO_PROJECT_ID = 'no-project';
const KNOWLEDGE_KEYS = {
    reference: { text: 'rcm_global_file_text', name: 'rcm_global_file_name' },
    checklist: { text: 'rcm_checklist_text', name: 'rcm_checklist_name' },
} as const;
const PROJECTS_KEY = 'rcm_projects_v44';
const SYSTEM_MODES_KEY = 'rcm_system_modes';

/** Kept on this device only: secrets, caches, layout. Same key names as before. */
export const LOCAL_KEYS = [
    'rcm_api_key_v44',
    'fmeca_ai_router_url',
    'rcm_azure_endpoint',
    'rcm_engineer_email',
    'fmeca_models_cache',
    'rcm_chatbot_y',
    'sp_picker_last_location',
    'fmeca_copilot_session_v1',
    'fmeca_copilot_ledger_v1',
];
export const LOCAL_PREFIXES = ['fmeca_fs_linked_'];
/** Old keys the app no longer reads: removed with the rest. */
const DEAD_KEYS = ['rcm_agent_workflow', 'rcm_detail_level'];

export function systemModeIds(rows: Array<{ component?: unknown; mode?: unknown }>): string[] {
    const seen = new Map<string, number>();
    return rows.map(r => {
        const base = contentId('m', `${String(r?.component ?? '').trim().toLowerCase()}\u0000${String(r?.mode ?? '').trim().toLowerCase()}`);
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        return n ? `${base}.${n}` : base;
    });
}

export interface LegacyContent {
    records: Array<{ store: BackupStoreName; recordId: string; data: unknown; updatedAt?: number }>;
    local: Array<[string, string]>;
    orders: Array<[string, string[]]>;
    /** Every old key this content came from (removed once it is safe in IndexedDB). */
    keys: string[];
}

function storageKeys(ls: Storage): string[] {
    const out: string[] = [];
    for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (k !== null) out.push(k);
    }
    return out;
}

function parseJson(raw: string | null): unknown {
    if (raw === null) return undefined;
    try { return JSON.parse(raw); } catch { return undefined; }
}

/** Reads the old localStorage layout into records. Unparseable values are left in place, never dropped. */
export function readLegacy(ls: Storage): LegacyContent {
    const out: LegacyContent = { records: [], local: [], orders: [], keys: [] };
    const all = storageKeys(ls);
    const take = (key: string) => { out.keys.push(key); };

    const projectsRaw = ls.getItem(PROJECTS_KEY);
    if (projectsRaw !== null) {
        const list = parseJson(projectsRaw);
        if (Array.isArray(list)) {
            const ids: string[] = [];
            for (const p of list) {
                if (!p || typeof p !== 'object' || typeof (p as any).id !== 'string' || !RECORD_ID_RE.test((p as any).id)) continue;
                const id = (p as any).id as string;
                const t = Date.parse((p as any).updatedAt || (p as any).updated || '');
                out.records.push({ store: 'projects', recordId: id, data: p, updatedAt: Number.isFinite(t) ? t : undefined });
                ids.push(id);
            }
            // A project the app could not have saved (no usable id) keeps the key, so nothing is lost.
            if (ids.length === list.length) take(PROJECTS_KEY);
            out.orders.push(['projects', ids]);
        }
    }

    for (const [id, { key, kind }] of Object.entries(SETTING_KEYS)) {
        const raw = ls.getItem(key);
        if (raw === null) continue;
        out.records.push({ store: 'settings', recordId: id, data: kind === 'bool' ? raw !== 'false' : raw });
        take(key);
    }

    for (const key of all) {
        if (key.startsWith(FAVORITES_PREFIX)) {
            const provider = key.slice(FAVORITES_PREFIX.length);
            const list = parseJson(ls.getItem(key));
            if (Array.isArray(list) && RECORD_ID_RE.test(FAVORITES_ID(provider))) {
                out.records.push({ store: 'settings', recordId: FAVORITES_ID(provider), data: list });
                take(key);
            }
        } else if (key === CHAT_NO_PROJECT_KEY || key.startsWith(CHAT_PREFIX)) {
            const id = key === CHAT_NO_PROJECT_KEY ? CHAT_NO_PROJECT_ID : key.slice(CHAT_PREFIX.length);
            const msgs = parseJson(ls.getItem(key));
            if (Array.isArray(msgs) && RECORD_ID_RE.test(id)) {
                out.records.push({ store: 'chats', recordId: id, data: msgs });
                take(key);
            }
        } else if (LOCAL_KEYS.includes(key) || LOCAL_PREFIXES.some(p => key.startsWith(p))) {
            out.local.push([key, ls.getItem(key) ?? '']);
            take(key);
        } else if (DEAD_KEYS.includes(key)) {
            take(key);
        }
    }

    for (const [id, keys] of Object.entries(KNOWLEDGE_KEYS)) {
        const text = ls.getItem(keys.text);
        const name = ls.getItem(keys.name);
        if (text === null && name === null) continue;
        if (text || name) out.records.push({ store: 'knowledge', recordId: id, data: { name: name || '', text: text || '' } });
        if (text !== null) take(keys.text);
        if (name !== null) take(keys.name);
    }

    const modesRaw = ls.getItem(SYSTEM_MODES_KEY);
    if (modesRaw !== null) {
        const rows = parseJson(modesRaw);
        if (Array.isArray(rows)) {
            const ids = systemModeIds(rows);
            rows.forEach((row, i) => out.records.push({ store: 'system-modes', recordId: ids[i], data: row }));
            out.orders.push(['system-modes', ids]);
            take(SYSTEM_MODES_KEY);
        }
    }
    return out;
}

// ── IndexedDB helpers ───────────────────────────────────────────────────────

const reqP = <T>(req: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
});
const txDone = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
});

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const req = factory.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(RECORDS)) db.createObjectStore(RECORDS, { keyPath: ['store', 'recordId'] });
            if (!db.objectStoreNames.contains(LOCAL)) db.createObjectStore(LOCAL);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('IndexedDB open blocked'));
    });
}

const recKey = (store: string, recordId: string) => `${store}\u0000${recordId}`;

const newId = () =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
            const r = (Math.random() * 16) | 0;
            return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
        });

// ── validation of restored records ──────────────────────────────────────────

function validateData(store: BackupStoreName, recordId: string, data: unknown): string | null {
    switch (store) {
        case 'projects':
            if (!data || typeof data !== 'object' || Array.isArray(data)) return 'project is not an object';
            if ((data as any).id !== recordId) return 'project id does not match recordId';
            if (!Array.isArray((data as any).subsystems)) return 'project has no subsystems list';
            return null;
        case 'knowledge':
            if (!data || typeof data !== 'object' || typeof (data as any).text !== 'string' || typeof (data as any).name !== 'string') return 'knowledge needs {name, text}';
            return null;
        case 'system-modes':
            if (!data || typeof data !== 'object' || typeof (data as any).component !== 'string' || typeof (data as any).mode !== 'string') return 'system mode needs {component, mode, count}';
            return null;
        case 'chats':
            return Array.isArray(data) ? null : 'chat history is not a list';
        case 'settings':
            return data === undefined ? 'setting has no value' : null;
    }
}

// ── the store ───────────────────────────────────────────────────────────────

export interface LocalStoreDeps {
    idb?: IDBFactory | null;
    ls?: Storage | null;
    log?: (msg: string, err?: unknown) => void;
    now?: () => number;
}

export class LocalStore {
    mode: StoreMode = 'memory';
    deviceId = '';
    private db: IDBDatabase | null = null;
    private records = new Map<string, JournalRecord>();
    private local = new Map<string, string>();
    private changeListeners = new Set<() => void>();
    private restoreListeners = new Set<(keys: Array<{ store: string; recordId: string }>) => void>();
    private idb: IDBFactory | null;
    private ls: Storage | null;
    private log: (msg: string, err?: unknown) => void;
    private now: () => number;
    private ready: Promise<void> | null = null;

    constructor(deps: LocalStoreDeps = {}) {
        this.idb = deps.idb !== undefined ? deps.idb : (typeof indexedDB !== 'undefined' ? indexedDB : null);
        this.ls = deps.ls !== undefined ? deps.ls : (() => { try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; } })();
        this.log = deps.log || ((msg, err) => console.warn(`[LocalStore] ${msg}`, err ?? ''));
        this.now = deps.now || Date.now;
    }

    /** Load everything before the first render. Never rejects: a failure falls back to localStorage, then memory. */
    init(): Promise<void> {
        if (!this.ready) this.ready = this.boot();
        return this.ready;
    }

    private async boot(): Promise<void> {
        try {
            if (!this.idb) throw new Error('IndexedDB not available');
            this.db = await openDb(this.idb);
            await this.loadFromDb();
            this.mode = 'idb';
        } catch (e) {
            this.db = null;
            this.log('IndexedDB unavailable, keeping data in localStorage', e);
            this.bootLegacy();
            return;
        }

        if (!this.local.get(DEVICE_KEY)) this.setLocal(DEVICE_KEY, newId());
        this.deviceId = this.local.get(DEVICE_KEY)!;

        let legacy: LegacyContent | null = null;
        try { legacy = this.ls ? readLegacy(this.ls) : null; } catch (e) { this.log('localStorage unreadable, nothing to migrate', e); }
        if (!legacy || !legacy.keys.length) return;

        const migrated = this.local.get(MIGRATED_FLAG) === '1';
        let dirty = false;
        try { dirty = this.ls?.getItem(LEGACY_DIRTY_KEY) === '1'; } catch { /* unreadable: treat as clean */ }

        if (migrated && !dirty) {
            // Copies left behind by an earlier move whose removal failed: IndexedDB is newer.
            this.removeLegacyKeys(legacy.keys);
            return;
        }
        try {
            await this.migrate(legacy, migrated);
        } catch (e) {
            // IndexedDB took the write but not the check: keep the old keys and run on them,
            // so the next load can try again. Nothing is removed.
            this.log('migration failed, keeping localStorage', e);
            this.records.clear();
            this.local.clear();
            this.db = null;
            this.bootLegacy();
        }
    }

    private async loadFromDb(): Promise<void> {
        const tx = this.db!.transaction([RECORDS, LOCAL], 'readonly');
        const recs = await reqP(tx.objectStore(RECORDS).getAll()) as JournalRecord[];
        const lstore = tx.objectStore(LOCAL);
        const [keys, values] = await Promise.all([reqP(lstore.getAllKeys()), reqP(lstore.getAll())]);
        this.records.clear();
        for (const r of recs) this.records.set(recKey(r.store, r.recordId), r);
        this.local.clear();
        keys.forEach((k, i) => { if (typeof k === 'string' && typeof values[i] === 'string') this.local.set(k, values[i]); });
    }

    /**
     * Write the old keys' content to IndexedDB, read it back, compare, then remove the keys.
     * `overImport`: the app last ran on localStorage after an earlier move, so those keys
     * carry newer edits; they go in as ordinary changes.
     */
    private async migrate(legacy: LegacyContent, overImport: boolean): Promise<void> {
        const now = this.now();
        const written: JournalRecord[] = [];
        for (const r of legacy.records) {
            const key = recKey(r.store, r.recordId);
            const hash = hashData(r.data);
            const existing = this.records.get(key);
            if (existing && !existing.deleted && existing.hash === hash) continue;
            const rec: JournalRecord = {
                store: r.store, recordId: r.recordId,
                updatedAt: overImport ? Math.max(now, (existing?.updatedAt ?? 0) + 1) : (r.updatedAt ?? now),
                deviceId: this.deviceId, deleted: false, schema: BACKUP_SCHEMAS[r.store], data: r.data,
                pending: true, hash,
            };
            written.push(rec);
        }
        const localEntries: Array<[string, string]> = [...legacy.local];
        for (const [store, ids] of legacy.orders) localEntries.push([ORDER_KEY(store), JSON.stringify(ids)]);

        const tx = this.db!.transaction([RECORDS, LOCAL], 'readwrite');
        for (const rec of written) tx.objectStore(RECORDS).put(rec);
        for (const [k, v] of localEntries) tx.objectStore(LOCAL).put(v, k);
        await txDone(tx);

        // Read back and compare before anything is removed.
        const check = this.db!.transaction([RECORDS, LOCAL], 'readonly');
        const back = await Promise.all(written.map(r => reqP(check.objectStore(RECORDS).get([r.store, r.recordId])) as Promise<JournalRecord | undefined>));
        const backLocal = await Promise.all(localEntries.map(([k]) => reqP(check.objectStore(LOCAL).get(k))));
        written.forEach((r, i) => {
            const b = back[i];
            if (!b || hashData(b.data) !== r.hash) throw new Error(`read-back mismatch for ${r.store}/${r.recordId}`);
        });
        localEntries.forEach(([k, v], i) => { if (backLocal[i] !== v) throw new Error(`read-back mismatch for local ${k}`); });

        const flagTx = this.db!.transaction(LOCAL, 'readwrite');
        flagTx.objectStore(LOCAL).put('1', MIGRATED_FLAG);
        await txDone(flagTx);

        for (const r of written) this.records.set(recKey(r.store, r.recordId), r);
        for (const [k, v] of localEntries) this.local.set(k, v);
        this.local.set(MIGRATED_FLAG, '1');
        this.removeLegacyKeys([...legacy.keys, LEGACY_DIRTY_KEY]);
        this.log(`moved ${written.length} records and ${legacy.local.length} local values from localStorage to IndexedDB`);
    }

    private removeLegacyKeys(keys: string[]) {
        if (!this.ls) return;
        for (const k of keys) { try { this.ls.removeItem(k); } catch { /* left for the next load */ } }
    }

    /** Fallback: run on the old keys exactly as before. Journal fields live in memory for this session only. */
    private bootLegacy() {
        this.records.clear();
        this.local.clear();
        this.deviceId = newId();
        let legacy: LegacyContent | null = null;
        try { legacy = this.ls ? readLegacy(this.ls) : null; this.mode = this.ls ? 'legacy' : 'memory'; } catch (e) {
            this.log('localStorage unavailable too, running in memory', e);
            this.mode = 'memory';
        }
        if (!legacy) return;
        const now = this.now();
        for (const r of legacy.records) {
            this.records.set(recKey(r.store, r.recordId), {
                store: r.store, recordId: r.recordId, updatedAt: r.updatedAt ?? now, deviceId: this.deviceId,
                deleted: false, schema: BACKUP_SCHEMAS[r.store], data: r.data,
                // Not sent from a fallback load: it cannot remember what was sent, so it would resend everything each time.
                pending: false, hash: hashData(r.data),
            });
        }
        for (const [k, v] of legacy.local) this.local.set(k, v);
        for (const [store, ids] of legacy.orders) this.local.set(ORDER_KEY(store), JSON.stringify(ids));
    }

    // ── persistence behind memory ───────────────────────────────────────────

    private persistRecords(recs: JournalRecord[]) {
        if (this.mode === 'idb' && this.db) {
            try {
                const tx = this.db.transaction(RECORDS, 'readwrite');
                for (const r of recs) tx.objectStore(RECORDS).put(r);
                txDone(tx).catch(e => this.log('write failed', e));
            } catch (e) { this.log('write failed', e); }
        } else if (this.mode === 'legacy') {
            const stores = new Set(recs.map(r => r.store as BackupStoreName));
            for (const s of stores) this.writeLegacyStore(s, recs.filter(r => r.store === s));
        }
    }

    private persistLocal(key: string, value: string | null) {
        if (this.mode === 'idb' && this.db) {
            try {
                const tx = this.db.transaction(LOCAL, 'readwrite');
                if (value === null) tx.objectStore(LOCAL).delete(key); else tx.objectStore(LOCAL).put(value, key);
                txDone(tx).catch(e => this.log('local write failed', e));
            } catch (e) { this.log('local write failed', e); }
        } else if (this.mode === 'legacy' && this.ls && !key.startsWith('__') && !key.startsWith('order:')) {
            try { if (value === null) this.ls.removeItem(key); else this.ls.setItem(key, value); this.ls.setItem(LEGACY_DIRTY_KEY, '1'); } catch (e) { this.log('localStorage write failed', e); }
        }
    }

    /** Fallback mode: rewrite the old key(s) a store maps to. */
    private writeLegacyStore(store: BackupStoreName, changed: JournalRecord[]) {
        const ls = this.ls!;
        try {
            ls.setItem(LEGACY_DIRTY_KEY, '1');
            if (store === 'projects') ls.setItem(PROJECTS_KEY, JSON.stringify(this.list('projects').map(r => r.data)));
            else if (store === 'system-modes') ls.setItem(SYSTEM_MODES_KEY, JSON.stringify(this.list('system-modes').map(r => r.data)));
            else for (const r of changed) {
                if (store === 'settings') {
                    const map = SETTING_KEYS[r.recordId];
                    const key = map ? map.key : r.recordId.startsWith('model-favorites.') ? FAVORITES_PREFIX + r.recordId.slice('model-favorites.'.length) : null;
                    if (!key) continue;
                    if (r.deleted) ls.removeItem(key);
                    else ls.setItem(key, typeof r.data === 'string' ? r.data : map?.kind === 'bool' ? String(r.data) : JSON.stringify(r.data));
                } else if (store === 'chats') {
                    const key = r.recordId === CHAT_NO_PROJECT_ID ? CHAT_NO_PROJECT_KEY : CHAT_PREFIX + r.recordId;
                    if (r.deleted) ls.removeItem(key); else ls.setItem(key, JSON.stringify(r.data));
                } else if (store === 'knowledge') {
                    const keys = KNOWLEDGE_KEYS[r.recordId as keyof typeof KNOWLEDGE_KEYS];
                    if (!keys) continue;
                    const d = (r.deleted ? { name: '', text: '' } : r.data) as { name: string; text: string };
                    ls.setItem(keys.text, d.text);
                    ls.setItem(keys.name, d.name);
                }
            }
        } catch (e) { this.log('localStorage write failed', e); }
    }

    // ── journal API ─────────────────────────────────────────────────────────

    /** The live value of a record, or undefined (missing or deleted). */
    get<T = unknown>(store: BackupStoreName, recordId: string): T | undefined {
        const r = this.records.get(recKey(store, recordId));
        return r && !r.deleted ? (r.data as T) : undefined;
    }

    /** Live records of a store: in the saved order, then the rest newest first. */
    list<T = unknown>(store: BackupStoreName): Array<{ id: string; data: T }> {
        const live = [...this.records.values()].filter(r => r.store === store && !r.deleted);
        const order = (() => { try { return JSON.parse(this.local.get(ORDER_KEY(store)) || '[]') as string[]; } catch { return []; } })();
        const pos = new Map(order.map((id, i) => [id, i]));
        live.sort((a, b) => {
            const pa = pos.get(a.recordId), pb = pos.get(b.recordId);
            if (pa !== undefined && pb !== undefined) return pa - pb;
            if (pa !== undefined) return 1;
            if (pb !== undefined) return -1;
            return b.updatedAt - a.updatedAt;
        });
        return live.map(r => ({ id: r.recordId, data: r.data as T }));
    }

    /** Save one object. Returns true only when its content really changed. */
    put(store: BackupStoreName, recordId: string, data: unknown): boolean {
        const changed = this.putQuiet(store, recordId, data);
        if (changed) { this.persistRecords([changed]); this.emitChange(); }
        return !!changed;
    }

    private putQuiet(store: BackupStoreName, recordId: string, data: unknown): JournalRecord | null {
        if (!(store in BACKUP_SCHEMAS)) throw new Error(`unknown store ${store}`);
        if (!RECORD_ID_RE.test(recordId)) { this.log(`not saved: bad record id ${store}/${recordId}`); return null; }
        if (data === undefined) return null;
        const key = recKey(store, recordId);
        const existing = this.records.get(key);
        // Same object as last saved: nothing changed (the app never mutates saved state).
        if (existing && !existing.deleted && existing.data === data) return null;
        const hash = hashData(data);
        if (existing && !existing.deleted && existing.hash === hash) {
            existing.data = data;
            return null;
        }
        const rec: JournalRecord = {
            store, recordId,
            updatedAt: Math.max(this.now(), (existing?.updatedAt ?? 0) + 1),
            deviceId: this.deviceId, deleted: false, schema: BACKUP_SCHEMAS[store], data,
            pending: true, hash,
        };
        this.records.set(key, rec);
        return rec;
    }

    /** Delete as a tombstone. Returns true when there was something to delete. */
    remove(store: BackupStoreName, recordId: string): boolean {
        const t = this.removeQuiet(store, recordId);
        if (t) { this.persistRecords([t]); this.emitChange(); }
        return !!t;
    }

    private removeQuiet(store: BackupStoreName, recordId: string): JournalRecord | null {
        const key = recKey(store, recordId);
        const existing = this.records.get(key);
        if (!existing || existing.deleted) return null;
        const t: JournalRecord = {
            store, recordId,
            updatedAt: Math.max(this.now(), existing.updatedAt + 1),
            deviceId: this.deviceId, deleted: true, schema: BACKUP_SCHEMAS[store], data: null,
            pending: true, hash: '',
        };
        this.records.set(key, t);
        return t;
    }

    /** Save a whole list: each item its own record, missing ones tombstoned, the order kept locally. */
    syncList(store: BackupStoreName, items: Array<{ id: string; data: unknown }>): number {
        const changed: JournalRecord[] = [];
        const ids = new Set<string>();
        for (const it of items) {
            ids.add(it.id);
            const c = this.putQuiet(store, it.id, it.data);
            if (c) changed.push(c);
        }
        for (const r of [...this.records.values()]) {
            if (r.store === store && !r.deleted && !ids.has(r.recordId)) {
                const t = this.removeQuiet(store, r.recordId);
                if (t) changed.push(t);
            }
        }
        const order = JSON.stringify(items.map(i => i.id));
        if (this.local.get(ORDER_KEY(store)) !== order) this.setLocal(ORDER_KEY(store), order);
        if (changed.length) { this.persistRecords(changed); this.emitChange(); }
        else if (this.mode === 'legacy' && (store === 'projects' || store === 'system-modes')) this.writeLegacyStore(store, []);
        return changed.length;
    }

    // ── local (never backed up) ─────────────────────────────────────────────

    getLocal(key: string): string | null {
        return this.local.has(key) ? this.local.get(key)! : null;
    }

    setLocal(key: string, value: string): void {
        if (this.local.get(key) === value) return;
        this.local.set(key, value);
        this.persistLocal(key, value);
    }

    removeLocal(key: string): void {
        if (!this.local.has(key)) return;
        this.local.delete(key);
        this.persistLocal(key, null);
    }

    // ── backup side ─────────────────────────────────────────────────────────

    onChange(fn: () => void): () => void {
        this.changeListeners.add(fn);
        return () => this.changeListeners.delete(fn);
    }

    onRestore(fn: (keys: Array<{ store: string; recordId: string }>) => void): () => void {
        this.restoreListeners.add(fn);
        return () => this.restoreListeners.delete(fn);
    }

    private emitChange() {
        for (const fn of this.changeListeners) { try { fn(); } catch (e) { this.log('change listener failed', e); } }
    }

    summary(): { schema: Record<string, number>; count: number; newestUpdatedAt: number; pending: number } {
        let count = 0, newest = 0, pending = 0;
        for (const r of this.records.values()) {
            count++;
            if (r.updatedAt > newest) newest = r.updatedAt;
            if (r.pending) pending++;
        }
        return { schema: { ...BACKUP_SCHEMAS }, count, newestUpdatedAt: newest, pending };
    }

    /** Counts per store, tombstones included (for reports and tests). */
    counts(): Record<string, { live: number; deleted: number; pending: number }> {
        const out: Record<string, { live: number; deleted: number; pending: number }> = {};
        for (const r of this.records.values()) {
            const c = out[r.store] || (out[r.store] = { live: 0, deleted: 0, pending: 0 });
            if (r.deleted) c.deleted++; else c.live++;
            if (r.pending) c.pending++;
        }
        return out;
    }

    /** Pending records Shell has not refused, as sent (no local bookkeeping). */
    pendingRecords(): BackupRecord[] {
        const out: BackupRecord[] = [];
        for (const r of this.records.values()) {
            if (!r.pending || r.rejected) continue;
            out.push({ store: r.store, recordId: r.recordId, updatedAt: r.updatedAt, deviceId: r.deviceId, deleted: r.deleted, schema: r.schema, data: r.data });
        }
        return out;
    }

    /** Shell stored these versions: clear `pending` where the record has not changed since. */
    markStored(sent: Array<{ store: string; recordId: string; updatedAt: number }>): number {
        const changed: JournalRecord[] = [];
        for (const s of sent) {
            const r = this.records.get(recKey(s.store, s.recordId));
            if (r && r.pending && r.updatedAt === s.updatedAt) { r.pending = false; changed.push(r); }
        }
        if (changed.length) this.persistRecords(changed);
        return changed.length;
    }

    /** Shell refused these versions: keep them pending but do not send them again until they change. */
    markRejected(sent: Array<{ store: string; recordId: string; updatedAt: number }>): void {
        const changed: JournalRecord[] = [];
        for (const s of sent) {
            const r = this.records.get(recKey(s.store, s.recordId));
            if (r && r.updatedAt === s.updatedAt) { r.rejected = true; changed.push(r); }
        }
        if (changed.length) this.persistRecords(changed);
    }

    /** Merge records from a backup. Never overwrites a local record that is as new or newer. */
    applyRestore(records: unknown): RestoreResult {
        const result: RestoreResult = { applied: 0, skippedNewer: 0, rejected: [] };
        if (!Array.isArray(records)) return result;
        const written: JournalRecord[] = [];
        for (const raw of records) {
            const r = raw as Partial<BackupRecord> | null;
            const store = typeof r?.store === 'string' ? r.store : '';
            const recordId = typeof r?.recordId === 'string' ? r.recordId : '';
            const reject = (reason: string) => result.rejected.push({ store, recordId, reason });
            try {
                if (!r || typeof r !== 'object') { reject('not an object'); continue; }
                if (!(store in BACKUP_SCHEMAS)) { reject('unknown store'); continue; }
                const s = store as BackupStoreName;
                if (!RECORD_ID_RE.test(recordId)) { reject('bad recordId'); continue; }
                if (typeof r.updatedAt !== 'number' || !Number.isFinite(r.updatedAt)) { reject('bad updatedAt'); continue; }
                if (typeof r.deleted !== 'boolean') { reject('bad deleted'); continue; }
                if (!Number.isInteger(r.schema) || (r.schema as number) < 1) { reject('bad schema'); continue; }
                if ((r.schema as number) > BACKUP_SCHEMAS[s]) { reject('schema newer than this app'); continue; }
                if (!r.deleted) { const bad = validateData(s, recordId, r.data); if (bad) { reject(bad); continue; } }

                const key = recKey(s, recordId);
                const local = this.records.get(key);
                if (local && local.updatedAt >= r.updatedAt) { result.skippedNewer++; continue; }
                const rec: JournalRecord = {
                    store: s, recordId, updatedAt: r.updatedAt,
                    deviceId: typeof r.deviceId === 'string' ? r.deviceId : '',
                    deleted: r.deleted, schema: r.schema as number,
                    data: r.deleted ? null : r.data,
                    pending: false, hash: r.deleted ? '' : hashData(r.data),
                };
                this.records.set(key, rec);
                written.push(rec);
                result.applied++;
            } catch (e) {
                reject(`unreadable: ${(e as Error)?.message || e}`);
            }
        }
        if (written.length) {
            this.persistRecords(written);
            const keys = written.map(w => ({ store: w.store, recordId: w.recordId }));
            for (const fn of this.restoreListeners) { try { fn(keys); } catch (e) { this.log('restore listener failed', e); } }
        }
        return result;
    }

    /** Wait for queued IndexedDB writes (tests). */
    async flushed(): Promise<void> {
        if (this.mode !== 'idb' || !this.db) return;
        await txDone(this.db.transaction([RECORDS, LOCAL], 'readwrite'));
    }

    close(): void {
        try { this.db?.close(); } catch { /* closing */ }
    }
}

/** The app's one store. `init()` runs in index.tsx before the first render. */
export const appStore = new LocalStore();
