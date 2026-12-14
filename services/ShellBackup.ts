/**
 * App side of the Reliability Shell backup (contract: Reliability Shell
 * docs/backup-protocol.md, v1, section 4).
 *
 *   app → Shell  backupHello       on every load in a frame
 *   Shell → app  backupState       reply to hello, and on every state change
 *   app → Shell  backupPut         pending records, when the state is ok or locked
 *   Shell → app  backupAck         queued / stored / rejected for one batch
 *   Shell → app  backupRestore     records from the backup, in batches
 *   app → Shell  backupRestoreAck  after each restore batch
 *
 * Only changes travel: a put goes out right after a real change (coalesced to one
 * message per task) and after hello when records are pending. No timers, no polling.
 * A record already sent in this page's life is not sent again unless it changes;
 * whatever Shell had not stored is sent again on the next load.
 *
 * Standalone, nothing is sent and records stay pending.
 */
import type { BackupRecord, LocalStore } from './LocalStore';

export const SHELL_ORIGIN = 'https://relshell.moalaamri23.workers.dev';
/** A local Shell (http://localhost:*) is trusted only in a dev build; production accepts the deployed Shell alone. */
const DEV_BUILD = !!(import.meta as any).env?.DEV;
export const isShellOrigin = (o: string, allowLocalhost: boolean = DEV_BUILD) =>
    o === SHELL_ORIGIN || (allowLocalhost && /^http:\/\/localhost(:\d+)?$/.test(o));

export const MAX_BATCH_RECORDS = 200;
export const MAX_BATCH_BYTES = 20 * 1024 * 1024;
export const MAX_RECORD_BYTES = 50 * 1024 * 1024;

export type ShellBackupState = 'unknown' | 'off-no-teams' | 'locked' | 'ok' | 'error' | 'paused';

type Sent = { store: string; recordId: string; updatedAt: number };

export interface ShellBackupDeps {
    win?: Window;
    log?: (msg: string, err?: unknown) => void;
    /** Accept a http://localhost Shell. Defaults to the build mode (dev only). */
    allowLocalhost?: boolean;
    /** Told once when a record is too big to back up. */
    onOversize?: (store: string, recordId: string, bytes: number) => void;
}

const newBatchId = () =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** Rough size of a record on the wire (JSON text; binary counted by its byte length). */
function approxBytes(r: BackupRecord): number {
    const d = r.data as any;
    if (d && typeof d === 'object') {
        if (typeof Blob !== 'undefined' && d instanceof Blob) return d.size + 200;
        if (d instanceof ArrayBuffer) return d.byteLength + 200;
    }
    try { return JSON.stringify(r).length; } catch { return 0; }
}

/** The Shell origin to post to: the embedding page when it is Shell, else the deployed Shell. */
function guessShellOrigin(win: Window, allowLocalhost: boolean): string {
    try {
        const ancestor = (win.location as any).ancestorOrigins?.[0];
        if (typeof ancestor === 'string' && isShellOrigin(ancestor, allowLocalhost)) return ancestor;
    } catch { /* not readable */ }
    try {
        const ref = win.document?.referrer ? new URL(win.document.referrer).origin : '';
        if (ref && isShellOrigin(ref, allowLocalhost)) return ref;
    } catch { /* no referrer */ }
    return SHELL_ORIGIN;
}

export interface ShellBackupHandle {
    stop(): void;
    state(): ShellBackupState;
}

/** Start the backup conversation with Shell. Returns a no-op handle when not framed. */
export function startShellBackup(store: LocalStore, deps: ShellBackupDeps = {}): ShellBackupHandle {
    const win = deps.win || window;
    const log = deps.log || ((m, e) => console.warn(`[ShellBackup] ${m}`, e ?? ''));
    let framed = false;
    try { framed = win.parent !== win; } catch { framed = true; }
    if (!framed) return { stop() {}, state: () => 'unknown' };

    const allowLocalhost = deps.allowLocalhost ?? DEV_BUILD;
    let shellOrigin = guessShellOrigin(win, allowLocalhost);
    let shellState: ShellBackupState = 'unknown';
    /** store\0recordId → the updatedAt last sent in this page's life. */
    const sentVersion = new Map<string, number>();
    const batches = new Map<string, Sent[]>();
    const oversizeTold = new Set<string>();
    let flushQueued = false;

    const post = (m: object) => {
        try { win.parent.postMessage(m, shellOrigin); } catch (e) { log('post failed', e); }
    };

    const canSend = () => shellState === 'ok' || shellState === 'locked';

    const flush = () => {
        if (!canSend()) return;
        const todo = store.pendingRecords().filter(r => sentVersion.get(`${r.store}\u0000${r.recordId}`) !== r.updatedAt);
        if (!todo.length) return;
        let batch: BackupRecord[] = [];
        let bytes = 0;
        const send = () => {
            if (!batch.length) return;
            const batchId = newBatchId();
            batches.set(batchId, batch.map(r => ({ store: r.store, recordId: r.recordId, updatedAt: r.updatedAt })));
            for (const r of batch) sentVersion.set(`${r.store}\u0000${r.recordId}`, r.updatedAt);
            post({ cfg: 'backupPut', v: 1, batchId, records: batch });
            batch = [];
            bytes = 0;
        };
        for (const r of todo) {
            const size = approxBytes(r);
            if (size > MAX_RECORD_BYTES) {
                const k = `${r.store}\u0000${r.recordId}`;
                if (!oversizeTold.has(k)) {
                    oversizeTold.add(k);
                    log(`${r.store}/${r.recordId} is ${Math.round(size / 1048576)} MB, over the 50 MB backup cap: not backed up`);
                    deps.onOversize?.(r.store, r.recordId, size);
                }
                continue;
            }
            if (batch.length >= MAX_BATCH_RECORDS || (batch.length && bytes + size > MAX_BATCH_BYTES)) send();
            batch.push(r);
            bytes += size;
        }
        send();
    };

    /** Coalesce the puts of one save pass into one message, without a timer. */
    const scheduleFlush = () => {
        if (flushQueued) return;
        flushQueued = true;
        Promise.resolve().then(() => { flushQueued = false; flush(); });
    };

    const matchSent = (batchId: unknown, recordIds: unknown): Sent[] => {
        const sent = typeof batchId === 'string' ? batches.get(batchId) : undefined;
        if (!sent || !Array.isArray(recordIds)) return [];
        const ids = new Set(recordIds.filter((x): x is string => typeof x === 'string'));
        return sent.filter(s => ids.has(s.recordId));
    };

    const onMessage = (e: MessageEvent) => {
        if (e.source !== win.parent || !isShellOrigin(e.origin, allowLocalhost)) return;
        const m = e.data as any;
        if (!m || typeof m !== 'object' || m.v !== 1 || typeof m.cfg !== 'string') return;
        shellOrigin = e.origin;
        try {
            if (m.cfg === 'backupState') {
                const s = m.state;
                if (['off-no-teams', 'locked', 'ok', 'error', 'paused'].includes(s)) shellState = s;
                if (canSend()) flush();
            } else if (m.cfg === 'backupAck') {
                const sent = matchSent(m.batchId, m.recordIds);
                if (m.state === 'stored') store.markStored(sent);
                else if (m.state === 'rejected') {
                    store.markRejected(sent);
                    log(`Shell rejected ${sent.length} record(s): ${m.reason || 'no reason given'}`);
                }
                // 'queued': safe in Shell's queue on this device; stays pending.
                if (m.state === 'stored' || m.state === 'rejected') {
                    const rest = batches.get(m.batchId)?.filter(s => !sent.includes(s));
                    if (rest && rest.length) batches.set(m.batchId, rest); else batches.delete(m.batchId);
                }
            } else if (m.cfg === 'backupRestore') {
                const r = store.applyRestore(m.records);
                post({ cfg: 'backupRestoreAck', v: 1, restoreId: m.restoreId, applied: r.applied, skippedNewer: r.skippedNewer, rejected: r.rejected });
            }
        } catch (err) {
            log(`could not handle ${m.cfg}`, err);
        }
    };

    win.addEventListener('message', onMessage);
    const offChange = store.onChange(() => { if (canSend()) scheduleFlush(); });

    const s = store.summary();
    post({ cfg: 'backupHello', v: 1, schema: s.schema, count: s.count, newestUpdatedAt: s.newestUpdatedAt, pending: s.pending });

    return {
        stop() { win.removeEventListener('message', onMessage); offChange(); },
        state: () => shellState,
    };
}
