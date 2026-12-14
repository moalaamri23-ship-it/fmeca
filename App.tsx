import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { toPng, toJpeg } from 'html-to-image';
import XLSX from 'xlsx-js-style';
import { Icon } from './components/Icon';
import { SmartInput } from './components/SmartInput';
import { MitigationBuilder } from './components/MitigationBuilder';
import { SystemModesModal } from './components/SystemModesModal';
import { OperatingContextModal, hasOperatingContext } from './components/OperatingContextModal';
import { applyRcmFeedback, countMatchingSubsystems, isRcmFeedback, type RcmFeedback } from './services/RcmFeedbackService';
import { TreeNode } from './components/TreeNode';
import { HybridMapView } from './components/HybridMapView';
import { computeMapFocusView } from './services/MapLayout';
import { buildMapSvg } from './services/MapSvg';
import { REVIEW_NOTES_CSS, REVIEW_NOTES_JS } from './services/InteractiveMapReview';
import { AttachmentModal } from './components/AttachmentModal';
import { CitationModal, type CitationGroup } from './components/CitationModal';
import { BulkCiteButton, type CiteState } from './components/CiteButton';
import { Chatbot } from './components/Chatbot';
import { ModelSelector } from './components/ModelSelector';
import { AIService, TieredModels } from './services/AIService';
import { subsystemsFromKnowledge, findCardSubsystem } from './services/KnowledgeCards';
import { reviewKnowledge, dutyCandidates, applyReview, isDecided, type ReviewFlag, type ReviewDecision } from './services/CardReview';
import { CardReviewModal } from './components/CardReviewModal';
import { LocalFileSystemProvider, AttachmentProvider, sanitizeName, isCancellation, isInTeams } from './services/FileSystem';
import { SharePointStorageProvider } from './services/SharePointStorage';
import { SharePointFiles, SpLocation } from './services/SharePointFiles';
import { SharePointPicker } from './components/SharePointPicker';
import { requestFullscreenViaHost, notifyHostFullscreenReleased } from './services/ShellFullscreen';
import { RICH_LIBRARY } from './constants';
import { Project, Subsystem, Failure, Mode, RichLibrary, LibraryItem, BreakdownRow, BreakdownMatch, SendFilesMode, FieldCitations } from './types';
import { collectCiteSources, rehydrateSources, sourcesForField, type CiteSource, type CorpusRequest } from './services/CitationCorpus';
import { citationsAreStale, citeField, isCitable } from './services/CitationService';
import { newConversationId } from './services/CopilotQueue';
import type { CitableField } from './services/FieldClaims';
import { FunctionBreakdownModal } from './components/FunctionBreakdownModal';
import { RcmRegisterModal, type RcmRegisterSubmit } from './components/RcmRegisterModal';
import { ImportProjectModal } from './components/ImportProjectModal';
import { RpnScoreInput, RpnTotalBadge } from './components/RpnHoverCard';
import { hasCompleteRpn, normalizeProjectDates, nowIso, rpnTotal } from './services/ProjectUtils';
import { buildDescriptionPrompt, buildEvidenceAttachments, buildProjectJsonBase64, buildRegisterPayload, fetchRegisterProjectJson, publishToRcmRegister, type RcmRegisterRow, type RegistryAttachment } from './services/RcmRegisterService';
import {
    buildComponentCatalogContext,
    buildFullSystemModesContext,
    buildScopedSystemModesContext,
    getScopedSystemModes,
    sanitizeStoredSystemModes,
    type SystemMode,
} from './services/SystemModesService';
import { AI_ROUTER_URL_KEY } from './services/AIRouter';
import { listenForShellSettings } from './services/ShellSettings';
import { useAIMode } from './services/AIMode';
import { appStore, systemModeIds } from './services/LocalStore';

// Utility functions
const generateId = () => Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
const blankRpn = () => ({ s: "", o: "", d: "" });

const fmtDate = (iso?: string) => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(); // you can switch to toLocaleString() if you want time
};

const touchProject = (p: any) => ({
  ...p,
  updatedAt: nowIso(),
});



const sanitizeProject = (p: any): Project => {
    if (!p) return p; 
    const newP = { ...p }; 
    const seenIds = new Set();
    const ensureUnique = (id: string) => { if (!id || seenIds.has(id)) { const newId = generateId(); seenIds.add(newId); return newId; } seenIds.add(id); return id; };
    if(newP.subsystems) {
        newP.subsystems = newP.subsystems.map((s: any) => {
            const sId = ensureUnique(s.id);
            const failures = s.failures ? s.failures.map((f: any) => {
                const fId = ensureUnique(f.id);
                const modes = f.modes ? f.modes.map((m: any) => {
                    const mId = ensureUnique(m.id);
                    const rpn = m.rpn || blankRpn();
                    return {
                        ...m,
                        id: mId,
                        effect: m.effect !== undefined ? m.effect : "",
                        rpn,
                        rpnStatus: m.rpnStatus || (hasCompleteRpn(rpn) ? "manual" : "unscored")
                    };
                }) : [];
                return { ...f, id: fId, modes };
            }) : [];
            return { ...s, id: sId, specs: s.specs || "", imageData: s.imageData || "", imageName: s.imageName || "", imageJson: s.imageJson || "", showImageJson: !!s.showImageJson, failures };
        });
    }
    return newP;
};

type ChatbotResponseStyle = "normal" | "concise" | "tldr";
type AIProvider = 'gemini' | 'openai' | 'anthropic' | 'azure' | 'openrouter' | 'copilot';

const PROVIDER_LABELS: Record<AIProvider, string> = { gemini: 'Gemini', openai: 'OpenAI', anthropic: 'Anthropic', azure: 'Azure', openrouter: 'OpenRouter', copilot: 'Copilot' };
// Deployed (production) build exposes only Copilot, reached through the OXY Connection Flow URL;
// local dev exposes all providers.
const VISIBLE_PROVIDERS: AIProvider[] = import.meta.env.PROD
    ? ['copilot']
    : (Object.keys(PROVIDER_LABELS) as AIProvider[]);
const PROVIDER_MODELS: Record<string, string[]> = {
    gemini: ['gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash'],
    openai: ['gpt-4o-mini', 'gpt-4o', 'o3-mini'],
    anthropic: ['claude-sonnet-4-20250514', 'claude-haiku-4-5-20251001', 'claude-opus-4-6'],
};
const DEFAULT_MODELS: Record<AIProvider, string> = { gemini: 'gemini-2.0-flash', openai: 'gpt-4o-mini', anthropic: 'claude-sonnet-4-20250514', azure: '', openrouter: '', copilot: '' };
const API_KEY_PLACEHOLDERS: Record<AIProvider, string> = { gemini: 'AIzaSy...', openai: 'sk-...', anthropic: 'sk-ant-...', azure: 'Azure API key', openrouter: 'sk-or-...', copilot: 'Not required' };

/**
 * How many subsystems MasterGen builds at once.
 *
 * Every subsystem runs on a conversation of its own, so the per-conversation
 * queue no longer puts them behind each other and this number is the only thing
 * left holding concurrency down.
 *
 * An earlier version of this comment justified six by the six-connections-per-
 * origin rule. That rule is HTTP/1.1 only, and the Power Platform host
 * negotiates HTTP/2 — the browser multiplexes those requests over one
 * connection, so the transport was never the constraint. Copilot gets a limit
 * set by what the agent is willing to answer at once instead, measured against
 * a real flow rather than assumed.
 *
 * The hosted APIs keep a lower number: their limits are requests-per-minute per
 * key, so more workers only buys 429s that `_withRetry` then has to spend real
 * time backing off. OpenRouter's free tier is the strictest of them.
 */
const MASTERGEN_CONCURRENCY: Partial<Record<AIProvider, number>> = { openrouter: 2, copilot: 12 };
const DEFAULT_MASTERGEN_CONCURRENCY = 6;

const App = () => {
    const [view, setView] = useState<'dashboard' | 'editor'>('dashboard');
    const [dashboardTab, setDashboardTab] = useState<'projects' | 'settings'>('projects');
    const [projects, setProjects] = useState<Project[]>([]);
    const [activeProject, setActiveProject] = useState<Project | null>(null);
    const [apiKey, setApiKey] = useState('');
    const [modelName, setModelName] = useState('gpt-4o-mini');
    const [aiSourceMode, setAiSourceMode] = useState('ai');
    const [aiProvider, setAiProvider] = useState<AIProvider>('gemini');
    const [azureEndpoint, setAzureEndpoint] = useState('');
    /** OXY Connection Flow URL: the one URL every Power Automate call goes through, tagged with its task. */
    const [aiRouterUrl, setAiRouterUrl] = useState('');
    const [aiMode, setAiMode] = useAIMode();
    /** The AI layer takes the flow URL under this name. */
    const powerAutomateUrl = aiRouterUrl;
    const [engineerEmail, setEngineerEmail] = useState('');
    const [liveModels, setLiveModels] = useState<Record<string, TieredModels>>(() => {
        try { return JSON.parse(appStore.getLocal('fmeca_models_cache') || '{}'); } catch { return {}; }
    });
    const [modelsFetching, setModelsFetching] = useState(false);
    const [enableChatbot, setEnableChatbot] = useState(true);
    // How much of a reference file may leave the browser when the AI is asked
    // about it. Text Only by default: All Files ships whole documents.
    const [sendFilesMode, setSendFilesMode] = useState<SendFilesMode>('text');
    const [chatbotStyle, setChatbotStyle] = useState<ChatbotResponseStyle>("normal");
    const [showHybridSourceLabels, setShowHybridSourceLabels] = useState(true);
    const [globalFileText, setGlobalFileText] = useState('');
    const [globalFileName, setGlobalFileName] = useState('');
    // The knowledge text every AI step reads: the uploaded file with the
    // engineer's card review applied, so a wand or Auto-Fill sees the same
    // subsystem boundaries MasterGen used.
    const knowledgeForAI = useMemo(() => {
        if (aiSourceMode === 'ai' || !globalFileText) return globalFileText;
        const decisions = activeProject?.cardReview;
        if (!decisions || !Object.keys(decisions).length) return globalFileText;
        return applyReview(globalFileText, reviewKnowledge(globalFileText), decisions);
    }, [globalFileText, aiSourceMode, activeProject?.cardReview]);
    const [checklistText, setChecklistText] = useState('');
    const [checklistFileName, setChecklistFileName] = useState('');
    const [tab, setTab] = useState<'build' | 'viewTable' | 'map'>('build');
    const [showRPN, setShowRPN] = useState(true);
    const [showLib, setShowLib] = useState(false);
    const [showToolbar, setShowToolbar] = useState(false);
    // eslint-disable-next-line
    const [loadingExport, setLoadingExport] = useState(false);
    const [loadingMaster, setLoadingMaster] = useState(false);
    // Subsystems are built several at a time, so a single subsystem name here
    // would be whichever worker happened to report last. A count is the honest
    // reading of a parallel run; the step is the busiest thing in flight.
    const [masterProgress, setMasterProgress] = useState<{ percent: number; done: number; total: number; step: string }>({ percent: 0, done: 0, total: 0, step: '' });
    const masterCancelRef = useRef(false);
    // Every AI action tracks the ids it is running on, not one id. A single
    // slot let a second press steal the first's spinner, and whichever call
    // finished first cleared it for both — so concurrent runs looked serial.
    const [genBusy, setGenBusy] = useState<Set<string>>(new Set());
    const [modeGenBusy, setModeGenBusy] = useState<Set<string>>(new Set());
    const [activeSubId, setActiveSubId] = useState<string | null>(null);
    const [library, setLibrary] = useState<RichLibrary>(RICH_LIBRARY);
    const [showDownloadOptions, setShowDownloadOptions] = useState(false);
    // Interactive map download asks first, so the reviewer-notes option has
    // somewhere to live.
    const [mapExportAsk, setMapExportAsk] = useState<{ open: boolean; reviewNotes: boolean }>({ open: false, reviewNotes: false });
    const mapExportGoRef = useRef<HTMLButtonElement>(null);
    const [dragId, setDragId] = useState<number | null>(null);
    const [dragAllowed, setDragAllowed] = useState<number | null>(null);
    // Delete Helper
    const [confirmBox, setConfirmBox] = useState<{ msg: string; run: null | (() => void); okLabel?: string }>({ msg: "", run: null });
    const ask = (msg: string, run: () => void, okLabel?: string) => setConfirmBox({ msg, run, okLabel });
    const closeAsk = () => setConfirmBox({ msg: "", run: null });
    const confirmBtnRef = useRef<HTMLButtonElement>(null);
    // Space/Enter confirms without reaching for the mouse; Esc cancels. The button is focused too,
    // but the key handler is what actually fires so it works wherever focus happens to sit.
    useEffect(() => {
        const run = confirmBox.run;
        if (!run) return;
        confirmBtnRef.current?.focus();
        let fired = false;
        const onKey = (e: KeyboardEvent) => {
            if (fired) return;
            if (e.key === 'Escape') { e.preventDefault(); fired = true; closeAsk(); return; }
            if (e.key !== ' ' && e.key !== 'Spacebar' && e.key !== 'Enter') return;
            const t = e.target as HTMLElement | null;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
            // Cancel keeps its own keyboard activation when it is the focused button.
            if (t && t.tagName === 'BUTTON' && t !== confirmBtnRef.current) return;
            e.preventDefault();
            fired = true;
            closeAsk();
            run();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [confirmBox.run]);
    useEffect(() => {
        if (!mapExportAsk.open) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') { e.preventDefault(); setMapExportAsk(a => ({ ...a, open: false })); }
            if (e.key !== 'Enter') return;
            const t = e.target as HTMLElement | null;
            // Cancel keeps its own Enter. The checkbox does not need to: Space
            // toggles it, and Enter there means "go", as it does anywhere else.
            if (t && t.tagName === 'BUTTON' && !t.dataset.mapExportGo) return;
            e.preventDefault();
            mapExportGoRef.current?.click();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [mapExportAsk.open]);
    // Map-tree state + handlers
    const [treeExpanded, setTreeExpanded] = useState<Set<string>>(new Set());
    const [treeSelected, setTreeSelected] = useState<string | null>(null);
    const [mapZoom, setMapZoom] = useState(1.0);
    // Auto fit is on until the user zooms by hand; Fit view is how they ask for
    // it back. Without that handshake every expand would yank the zoom out from
    // under someone who had deliberately zoomed in on one branch.
    const [mapAutoFit, setMapAutoFit] = useState(true);
    const [mapCanvas, setMapCanvas] = useState({ w: 0, h: 0 });
    const [mapFullscreen, setMapFullscreen] = useState(false);
    // Fit and the +/- buttons glide; the wheel and the grab hand must not. A
    // 220ms tween on a wheel notch reads as lag, and it leaves the scroll
    // extent mid-animation when we go to re-anchor the point under the cursor.
    const [mapEased, setMapEased] = useState(true);
    const mapViewportRef = useRef<HTMLDivElement | null>(null);
    const mapWindowRef = useRef<HTMLDivElement | null>(null);
    // Wheel events outrun React's commits, so the zoom the next notch reads has
    // to come from a ref rather than from state.
    const mapZoomRef = useRef(1.0);
    // Where the canvas sits inside its window, in window pixels. A drag writes
    // the transform straight to the node and only tells React once the hand
    // lets go: re-rendering this component on every pointermove is what made
    // panning stutter, and none of the rest of the app cares where the map sits
    // mid-gesture.
    const [mapOffset, setMapOffset] = useState({ x: 0, y: 0 });
    const mapOffsetRef = useRef({ x: 0, y: 0 });
    const mapContentRef = useRef<HTMLDivElement | null>(null);
    const mapPaintFrame = useRef(0);
    const mapDrag = useRef<{ x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null);

    // The refs are what the map is actually drawn from; state follows so that
    // React re-renders land on the same place the hand left it.
    const paintMap = useCallback(() => {
        mapPaintFrame.current = 0;
        const el = mapContentRef.current;
        if (!el) return;
        const { x, y } = mapOffsetRef.current;
        el.style.transform = `translate(${x}px, ${y}px) scale(${mapZoomRef.current})`;
    }, []);
    const schedulePaintMap = useCallback(() => {
        if (mapPaintFrame.current) return;
        mapPaintFrame.current = requestAnimationFrame(paintMap);
    }, [paintMap]);

    // `will-change: transform` while the hand or the wheel is moving, and never
    // once it stops. Left on permanently it pins the map to a composited layer
    // that was rasterised at one scale and is then stretched by the GPU, so
    // every card goes soft — worst on a Windows laptop at 125% display scaling,
    // invisible on a 2x Mac screen. Dropping it lets the browser re-rasterise
    // the text at the scale it ended on.
    const mapSettleTimer = useRef(0);
    const settleMap = useCallback(() => {
        mapSettleTimer.current = 0;
        const el = mapContentRef.current;
        if (!el) return;
        // Land the canvas on whole device pixels too: a half-pixel origin
        // blurs text just as reliably as a stale raster does.
        const dpr = window.devicePixelRatio || 1;
        const { x, y } = mapOffsetRef.current;
        mapOffsetRef.current = { x: Math.round(x * dpr) / dpr, y: Math.round(y * dpr) / dpr };
        el.style.willChange = '';
        paintMap();
        setMapOffset(mapOffsetRef.current);
    }, [paintMap]);
    const markMapMoving = useCallback((settleAfter: number) => {
        const el = mapContentRef.current;
        if (el) el.style.willChange = 'transform';
        if (mapSettleTimer.current) clearTimeout(mapSettleTimer.current);
        if (settleAfter) mapSettleTimer.current = window.setTimeout(settleMap, settleAfter);
    }, [settleMap]);
    useEffect(() => () => { if (mapSettleTimer.current) clearTimeout(mapSettleTimer.current); }, []);
    // Runs after every render, so a re-render for any other reason cannot snap
    // the map back to a stale offset mid-drag.
    useLayoutEffect(paintMap);
    const editorPaneRef = useRef<HTMLDivElement | null>(null);
    const [mapHiddenSubs, setMapHiddenSubs] = useState<Set<string>>(new Set());
    const [showSubFilter, setShowSubFilter] = useState(false);

    const [rpnBusy, setRpnBusy] = useState<Set<string>>(new Set());

    // System Modes / System Context
    const [systemType, setSystemType] = useState('');
    const [systemModes, setSystemModes] = useState<SystemMode[]>([]);
    const [systemContextEnabled, setSystemContextEnabled] = useState(true);
    const [showSystemModes, setShowSystemModes] = useState(false);
    const [showOperatingContext, setShowOperatingContext] = useState(false);

    // Function Breakdown modal state
    const [breakdownSubId, setBreakdownSubId] = useState<string | null>(null);
    const [redecomposeBusy, setRedecomposeBusy] = useState<Set<string>>(new Set());
    const [matchBusy, setMatchBusy] = useState<Set<string>>(new Set());
    const [rowGenBusy, setRowGenBusy] = useState<Set<string>>(new Set());

    /** Add or remove one id from a busy set. */
    const toggleBusy = (set: React.Dispatch<React.SetStateAction<Set<string>>>) =>
        (id: string, on: boolean) => set(prev => {
            const next = new Set(prev);
            if (on) next.add(id); else next.delete(id);
            return next;
        });
    const setGenBusyFor = toggleBusy(setGenBusy);
    const setModeGenBusyFor = toggleBusy(setModeGenBusy);
    const setRedecomposeBusyFor = toggleBusy(setRedecomposeBusy);
    const setMatchBusyFor = toggleBusy(setMatchBusy);
    const setRowGenBusyFor = toggleBusy(setRowGenBusy);

    /**
     * Auto-Fill owns the whole subsystem while it runs: it reads that
     * subsystem's failures and modes once, at press time, then writes for
     * several calls. Anything below it that adds a failure or a mode in the
     * meantime would be invisible to that snapshot and could be duplicated, so
     * the subsystem's lower-level AI actions are held until it finishes.
     */
    const subsystemLocked = (subId: string) => genBusy.has(subId);

    const hybridSourceTags = (includeSystemModes: boolean = false) => {
        if (aiSourceMode !== 'hybrid') return undefined;
        return [
            'Hybrid',
            globalFileText.trim() ? 'Reference' : '',
            checklistText.trim() ? 'Checklist' : '',
            includeSystemModes && systemContext ? 'System Modes' : '',
        ].filter(Boolean);
    };

    const shouldShowSourceLabels = aiSourceMode === 'hybrid' && showHybridSourceLabels;

    const SourceBadges = ({ tags }: { tags?: string[] }) => {
        if (!shouldShowSourceLabels || !tags?.length) return null;
        return (
            <div className="mt-1 flex flex-wrap gap-1">
                {tags.map(tag => (
                    <span key={tag} className="inline-flex items-center rounded border border-indigo-100 bg-indigo-50 px-1.5 py-0.5 text-[9px] font-bold uppercase text-indigo-600">
                        {tag}
                    </span>
                ))}
            </div>
        );
    };


    const toggleTree = (id: string) => setTreeExpanded(prev => {
        const next = new Set(prev);
        next.has(id) ? next.delete(id) : next.add(id);
        return next;
    });

    const selectTree = (id: string) => setTreeSelected(id);

const expandAllTree = () => {
  if (!activeProject) return;

  const ids: string[] = [];
  ids.push(activeProject.id);

  activeProject.subsystems.forEach(sub => {
    ids.push(sub.id);
    sub.failures.forEach(fail => {
      ids.push(fail.id);
      fail.modes.forEach(mode => {
        ids.push(mode.id);
      });
    });
  });

  setTreeExpanded(new Set(ids));
};

const collapseAllTree = () => {
  if (!activeProject) return;

  // Collapse everything except root
  setTreeExpanded(new Set([activeProject.id]));

  // Reset selection to root (UX safety)
  setTreeSelected(activeProject.id);
};


    const systemModesActive = systemContextEnabled && systemModes.length > 0;
    // Full grouped history is reserved for chatbot questions. Generation uses
    // either component catalog only or a subsystem-scoped failure-mode block.
    const systemContext = systemModesActive ? buildFullSystemModesContext(systemType, systemModes) : '';
    const masterSystemContext = systemModesActive ? buildComponentCatalogContext(systemType, systemModes) : '';
    const scopedSystemContext = (name: string, specs: string = '', func: string = '') => systemModesActive
        ? buildScopedSystemModesContext(systemType, systemModes, { name, specs, func })
        : '';
    const scopedSystemModes = (name: string, specs: string = '', func: string = '') => systemModesActive
        ? getScopedSystemModes(systemModes, { name, specs, func })
        : [];

    // The Specs wand reads whole-package datasheets. Naming the other subsystems
    // lets the model exclude their values instead of dumping the entire file.
    const siblingSubsystemNames = (subId: string) => (activeProject?.subsystems || [])
        .filter(s => s.id !== subId)
        .map(s => (s.name || '').trim())
        .filter(Boolean);

    const filteredProject = activeProject && mapHiddenSubs.size > 0
        ? { ...activeProject, subsystems: activeProject.subsystems.filter(s => !mapHiddenSubs.has(s.id)) }
        : activeProject;

    const toggleSubVisibility = (id: string) =>
        setMapHiddenSubs(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });

    const focusMapCard = (id: string) => {
        const box = mapWindowRef.current;
        if (!box || !filteredProject) return;
        const focus = computeMapFocusView(filteredProject, treeExpanded, id, box.clientWidth, box.clientHeight);
        if (!focus) return;
        setMapEased(true);
        setMapAutoFit(false);
        setTreeSelected(id);
        setTreeExpanded(focus.expanded);
        mapZoomRef.current = focus.zoom;
        mapOffsetRef.current = focus.offset;
        setMapZoom(focus.zoom);
        setMapOffset(focus.offset);
    };

    // ── Map auto fit / full screen ────────────────────────────────────────────
    // Never magnifies: a small map stays at 100% rather than being blown up to
    // fill the window, which is what "fit" means for a diagram made of cards.
    // Fit also recentres, since the canvas is free-floating rather than pinned
    // to a scroll origin.
    const applyMapFit = useCallback(() => {
        const box = mapWindowRef.current;
        if (!box || !mapCanvas.w || !mapCanvas.h) return;
        const w = box.clientWidth, h = box.clientHeight;
        if (!w || !h) return;
        const z = +Math.min(1, Math.max(0.25, Math.min(w / mapCanvas.w, h / mapCanvas.h))).toFixed(3);
        const offset = { x: Math.max(0, (w - mapCanvas.w * z) / 2), y: Math.max(0, (h - mapCanvas.h * z) / 2) };
        mapZoomRef.current = z;
        mapOffsetRef.current = offset;
        setMapZoom(z);
        setMapOffset(offset);
    }, [mapCanvas.w, mapCanvas.h]);

    const fitMapToView = () => { setMapEased(true); setMapAutoFit(true); applyMapFit(); };

    // Zoom about a screen point rather than about the top-left corner: whatever
    // sits under that point stays under it, which is what makes the wheel read
    // as a magnifier instead of a slider. Wheel events outrun React's commits,
    // so the zoom each notch works from comes off a ref, not off state.
    const zoomMapAbout = useCallback((next: number, clientX: number, clientY: number) => {
        const box = mapWindowRef.current;
        const z = mapZoomRef.current;
        if (!box || next === z) return;
        const r = box.getBoundingClientRect();
        const px = clientX - r.left, py = clientY - r.top;
        const o = mapOffsetRef.current;
        mapZoomRef.current = next;
        mapOffsetRef.current = { x: px - (px - o.x) * next / z, y: py - (py - o.y) * next / z };
        paintMap();
        // A deliberate zoom means the user is driving: stop refitting until they
        // press Fit view again.
        setMapAutoFit(false);
        setMapZoom(next);
        setMapOffset(mapOffsetRef.current);
    }, [paintMap]);

    // Full precision on purpose. Rounding the zoom here used to swallow small
    // wheel steps whole: a notch that moved the zoom by less than a thousandth
    // rounded back onto the value it started from, `next === z` bailed out, and
    // the wheel looked broken rather than slow. Only the % label rounds.
    const clampMapZoom = (z: number) => Math.min(2, Math.max(0.25, z));

    const zoomMapAt = useCallback((factor: number, clientX: number, clientY: number) => {
        setMapEased(false);
        markMapMoving(200);
        zoomMapAbout(clampMapZoom(mapZoomRef.current * factor), clientX, clientY);
    }, [zoomMapAbout, markMapMoving]);

    // The buttons zoom about the middle of the window — the closest thing to a
    // cursor when there isn't one.
    const zoomMap = (delta: number) => {
        const box = mapWindowRef.current;
        if (!box) return;
        const r = box.getBoundingClientRect();
        setMapEased(true);
        zoomMapAbout(clampMapZoom(mapZoomRef.current + delta), r.left + r.width / 2, r.top + r.height / 2);
    };

    // Non-passive so the wheel zooms the map instead of scrolling the page.
    useEffect(() => {
        if (tab !== 'map') return;
        const el = mapViewportRef.current;
        if (!el) return;
        const onWheel = (e: WheelEvent) => {
            // Hover cards scroll their own overflow; leave those alone. The
            // editor pane outside the map is scroll-thin too, so only a
            // scroller *inside* the map counts.
            const inner = (e.target as HTMLElement).closest?.('.scroll-thin');
            if (inner && inner !== el && el.contains(inner)) return;
            e.preventDefault();
            // deltaY is only in pixels when deltaMode says so. Firefox, and
            // plenty of Windows mice, report lines (3 per notch) or pages, and
            // reading those as pixels makes a notch worth half a percent of
            // zoom — which is why the wheel did nothing on a Windows laptop and
            // everything on this Mac. Normalise first, then cap, so one violent
            // notch cannot swallow the whole range.
            const perLine = 16, perPage = el.clientHeight || 400;
            const raw = e.deltaY * (e.deltaMode === 1 ? perLine : e.deltaMode === 2 ? perPage : 1);
            const dy = Math.max(-240, Math.min(240, raw));
            zoomMapAt(Math.exp(-dy * 0.002), e.clientX, e.clientY);
        };
        el.addEventListener('wheel', onWheel, { passive: false });
        return () => el.removeEventListener('wheel', onWheel);
    }, [tab, zoomMapAt]);

    // Drag anywhere to pan. Cards carry their own cursor, so the grab hand only
    // shows over the background, and a drag that actually moved swallows the
    // click it would otherwise end in — otherwise every pan that started on a
    // card would also select it.
    //
    // The pointer is captured only once the drag passes the threshold, never on
    // press. Capturing on press retargets the whole gesture to the viewport, so
    // mouseup lands there instead of on the card and the browser fires the
    // click at their common ancestor — the card's own onClick never runs, which
    // is exactly how expand/collapse went dead.
    const onMapPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        mapDrag.current = null;
        if (e.button !== 0 || (e.target as HTMLElement).closest('button, input, select, textarea, a')) return;
        mapDrag.current = { x: e.clientX, y: e.clientY, ox: mapOffsetRef.current.x, oy: mapOffsetRef.current.y, moved: false };
    };
    const onMapPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        const drag = mapDrag.current, vp = mapViewportRef.current;
        if (!drag || !vp) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (!drag.moved) {
            if (Math.abs(dx) + Math.abs(dy) < 4) return;
            drag.moved = true;
            vp.style.cursor = 'grabbing';
            // Now that this is a pan and not a click, keep the pointer even if
            // it runs off the window or over a card.
            try { vp.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
            markMapMoving(0);
            if (mapAutoFit) setMapAutoFit(false);
            if (mapEased) setMapEased(false);
        }
        mapOffsetRef.current = { x: drag.ox + dx, y: drag.oy + dy };
        schedulePaintMap();
    };
    const endMapPan = (e: React.PointerEvent<HTMLDivElement>) => {
        const vp = mapViewportRef.current, drag = mapDrag.current;
        mapDrag.current = null;
        if (vp) { vp.style.cursor = ''; if (vp.hasPointerCapture(e.pointerId)) vp.releasePointerCapture(e.pointerId); }
        if (!drag?.moved) return;
        // Swallow only the click this drag is about to turn into, and only that
        // one. A flag that says "we dragged" outlives the gesture whenever the
        // click never arrives, and then eats the user's next real click —
        // panning the map and then pressing Fit view did nothing at all.
        const swallow = (ev: MouseEvent) => { ev.stopPropagation(); ev.preventDefault(); };
        window.addEventListener('click', swallow, true);
        setTimeout(() => window.removeEventListener('click', swallow, true), 0);
        // One render at the end of the gesture, to put React back in step —
        // and drop the compositing hint so the cards sharpen up again.
        settleMap();
    };

    // Refit on anything that changes either side of the ratio: the layout
    // (expand/collapse, subsystem filter), the pane, or full screen.
    useLayoutEffect(() => {
        if (tab !== 'map' || !mapAutoFit) return;
        applyMapFit();
    }, [tab, mapAutoFit, mapFullscreen, applyMapFit]);

    useEffect(() => {
        if (tab !== 'map' || !mapAutoFit) return;
        const el = editorPaneRef.current;
        if (!el || typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver(() => applyMapFit());
        ro.observe(el);
        return () => ro.disconnect();
    }, [tab, mapAutoFit, applyMapFit]);

    useEffect(() => {
        const sync = () => {
            setMapFullscreen(document.fullscreenElement === mapViewportRef.current);
            // Leaving fullscreen lets an embedding shell restore its own.
            if (!document.fullscreenElement) notifyHostFullscreenReleased();
        };
        document.addEventListener('fullscreenchange', sync);
        return () => document.removeEventListener('fullscreenchange', sync);
    }, []);

    const toggleMapFullscreen = async () => {
        const el = mapViewportRef.current;
        if (!el) return;
        try {
            if (document.fullscreenElement === el) await document.exitFullscreen();
            else await requestFullscreenViaHost(el);
        } catch {
            alert('Full screen is unavailable in this browser.');
        }
    };

    const reportMapCanvas = useCallback((w: number, h: number) => {
        setMapCanvas(prev => (prev.w === w && prev.h === h ? prev : { w, h }));
    }, []);

// Validates that parsed JSON is actually an FMECA project (guards against white-screen on wrong file)
const isFmecaProject = (p: any): boolean =>
    !!p && typeof p === 'object' && !Array.isArray(p) &&
    typeof p.name === 'string' && Array.isArray(p.subsystems);

// Merges multiple sanitized projects into one. Shared system name/context are kept;
// if they differ across projects the dissimilar field is left empty. All subsystems combined.
const mergeProjects = (projects: any[]): any => {
    const names = projects.map(p => (p.name || '').trim());
    const descs = projects.map(p => (p.desc || '').trim());
    const allSameName = names.every(n => n === names[0]);
    const allSameDesc = descs.every(d => d === descs[0]);
    const subsystems: any[] = [];
    projects.forEach(p => { if (Array.isArray(p.subsystems)) subsystems.push(...p.subsystems); });
    return sanitizeProject({
        name: allSameName ? names[0] : '',
        desc: allSameDesc ? descs[0] : '',
        subsystems,
    });
};

    /* ATTACHMENT STATE */
    // Attachments live in SharePoint inside Teams (no popups, no local folders there).
    // Elsewhere, Reliability Shell in a browser included, the user chooses; SharePoint
    // by default. A local folder inside the shell goes through the popup helper.
    const [attachmentStorage, setAttachmentStorage] = useState<'sharepoint' | 'local'>('sharepoint');
    const inTeams = isInTeams();
    const effectiveStorage: 'sharepoint' | 'local' = inTeams ? 'sharepoint' : attachmentStorage;
    const localProvider = useMemo(() => new LocalFileSystemProvider(), []);
    const spClient = useMemo(() => SharePointFiles.forFlow(aiRouterUrl), [aiRouterUrl]);
    // The SharePoint folder lives on the project; the provider reads the latest one
    // through activeProjectRef (declared below, read only when the provider is called).
    const [spPick, setSpPick] = useState<{ initial: SpLocation | null; resolve: (loc: SpLocation | null) => void } | null>(null);
    const spProvider = useMemo(() => new SharePointStorageProvider({
        client: spClient,
        getRoot: id => (activeProjectRef.current?.id === id ? activeProjectRef.current.spAttachmentRoot : null) || null,
        setRoot: (id, root) => setActiveProject(p => p && p.id === id ? touchProject({ ...p, spAttachmentRoot: root }) : p),
        pickFolder: (_id, current) => new Promise(resolve => setSpPick({ initial: current, resolve })),
    }), [spClient]);
    const storageProvider: AttachmentProvider | null = effectiveStorage === 'sharepoint' ? spProvider : localProvider;
    const [attachModal, setAttachModal] = useState<{ open: boolean, type: 'sub' | 'fail' | null, entity: any, sub: Subsystem | null }>({ open: false, type: null, entity: null, sub: null });
    
    // 1) Initial load (projects, settings, storage). appStore (IndexedDB) was
    // loaded before the first render, so these reads are synchronous. The same
    // load runs again after Reliability Shell restores records from a backup.
    // Saving waits for `booted`, so the defaults above are never written over
    // the stored values.
    const [booted, setBooted] = useState(false);
    const loadFromStore = useCallback(() => {
    const str = (id: string, fallback: string) => { const v = appStore.get('settings', id); return typeof v === 'string' ? v : fallback; };
    const bool = (id: string) => appStore.get('settings', id) !== false;
    const loadedProjects = appStore.list<any>('projects').map(({ data: p }) => {
    const sp: any = sanitizeProject(p);

    // Migration:
    // - Old "updated" was effectively creation date.
    // - New behavior: created = creation date, updated = last modified
    const created = sp.createdAt || sp.created || sp.updated || nowIso();
    const updated = sp.updatedAt || sp.updated || created;

    return {
      ...sp,
      createdAt: created,
      updatedAt: updated
    };
  });
    setProjects(loadedProjects);
    setApiKey(appStore.getLocal('rcm_api_key_v44') || '');
    setModelName(str('model-name', '') || 'gemini-2.0-flash');
    setAiSourceMode(str('ai-source-mode', '') || 'ai');
    const storedProvider = (str('ai-provider', '') as AIProvider) || 'gemini';
    const initialProvider = VISIBLE_PROVIDERS.includes(storedProvider) ? storedProvider : VISIBLE_PROVIDERS[0];
    setAiProvider(initialProvider);
    if (initialProvider !== storedProvider) setModelName(DEFAULT_MODELS[initialProvider]);
    setAzureEndpoint(appStore.getLocal('rcm_azure_endpoint') || '');
    setAiRouterUrl(appStore.getLocal(AI_ROUTER_URL_KEY) || '');
    setEngineerEmail(appStore.getLocal('rcm_engineer_email') || '');
    setEnableChatbot(bool('chatbot-enabled'));
    setSendFilesMode(str('send-files-mode', '') === 'all' ? 'all' : 'text');
    const storedStyle = str('chatbot-style', '');
    setChatbotStyle((storedStyle === 'one_sentence' ? 'tldr' : storedStyle as ChatbotResponseStyle) || 'normal');
    // `rcm_agent_workflow` and `rcm_detail_level` are deliberately not read.
    // Generation is always structured now, and a stored "fast" would otherwise
    // bring back a mode that no longer exists.
    setShowHybridSourceLabels(bool('hybrid-source-labels'));
    const reference = appStore.get<{ name: string; text: string }>('knowledge', 'reference');
    setGlobalFileText(reference?.text || '');
    setGlobalFileName(reference?.name || '');
    const checklist = appStore.get<{ name: string; text: string }>('knowledge', 'checklist');
    setChecklistText(checklist?.text || '');
    setChecklistFileName(checklist?.name || '');
    setSystemType(str('system-type', ''));
    setSystemModes(sanitizeStoredSystemModes(appStore.list('system-modes').map(r => r.data)));
    setSystemContextEnabled(bool('system-context-enabled'));
    setAttachmentStorage(str('attachment-storage', '') === 'local' ? 'local' : 'sharepoint');
    return loadedProjects;
    }, []);

    useEffect(() => {
        loadFromStore();
        setBooted(true);
    }, [loadFromStore]);

    // A restore from Reliability Shell: reload as if the app had just opened. An
    // open project is replaced only when the restore brought a newer copy of it;
    // otherwise its unsaved edits stay.
    useEffect(() => appStore.onRestore(keys => {
        const fresh = loadFromStore();
        const restoredProjects = new Set(keys.filter(k => k.store === 'projects').map(k => k.recordId));
        const ap = activeProjectRef.current;
        if (!ap || !restoredProjects.has(ap.id)) {
            if (ap) setProjects(prev => prev.map(p => p.id === ap.id ? ap : p));
            return;
        }
        const replacement = fresh.find((p: any) => p.id === ap.id) || null;
        setActiveProject(replacement);
        if (!replacement) setView('dashboard');
    }), [loadFromStore]);

    // Inside Reliability Shell, the flow URL and engineer email entered there replace
    // these. Registered after the load above, so the shell's reply lands last.
    useEffect(() => listenForShellSettings(({ aiRouterUrl, engineerEmail }) => {
        if (aiRouterUrl) setAiRouterUrl(aiRouterUrl);
        if (engineerEmail) setEngineerEmail(engineerEmail);
    }), []);


// 2) Select root node when project opens (do not override existing selection)
    useEffect(() => { 
    if(!activeProject) { 
        setTreeSelected(null); 
        return; 
    }
    setTreeSelected(s => s ? s : activeProject.id);
   }, [activeProject]);


// 3) Auto-expand root when entering Map view
    useEffect(() => {
    if(view === 'editor' && tab === 'map' && activeProject) {
        setTreeExpanded(prev => {
            const next = new Set(prev);
            next.add(activeProject.id);
            return next;
        });
    }
    }, [view, tab, activeProject]);

    // Live refs for the unload flush (always hold the latest value).
    const activeProjectRef = useRef(activeProject);
    activeProjectRef.current = activeProject;
    const projectsRef = useRef(projects);
    projectsRef.current = projects;

    // A SharePoint listing takes seconds. Opening a project lists all of its
    // References folders in one call, so every panel opens on a cached listing. A
    // flow without that op (router before v1.4) answers false; selecting a subsystem
    // then lists that subsystem's folder behind, debounced so clicking through
    // cards does not queue a flow run per card.
    const activeSubName = activeProject?.subsystems.find(s => s.id === activeSubId)?.name;
    const activeProjectId = activeProject?.id;
    const spRootPath = activeProject?.spAttachmentRoot?.path;
    const projectWarmed = useRef<{ id: string; ok: Promise<boolean> } | null>(null);
    useEffect(() => {
        if (!activeProjectId || !storageProvider?.warm || !storageProvider.isLinkedSync(activeProjectId)) return;
        projectWarmed.current = { id: activeProjectId, ok: storageProvider.warm(activeProjectId) };
    }, [activeProjectId, spRootPath, storageProvider]);
    useEffect(() => {
        const projectId = activeProjectRef.current?.id;
        if (!activeSubName || !projectId || !storageProvider?.prefetch || !storageProvider.isLinkedSync(projectId)) return;
        let cancelled = false;
        const t = window.setTimeout(async () => {
            const warmed = projectWarmed.current?.id === projectId ? await projectWarmed.current.ok : false;
            if (!warmed && !cancelled) storageProvider.prefetch?.(projectId, ['Subsystems', sanitizeName(activeSubName)]);
        }, 600);
        return () => { cancelled = true; window.clearTimeout(t); };
    }, [activeSubName, storageProvider]);

    // Debounced sync of live editor edits into the projects array (persisted by the
    // effect below). Without this, activeProject edits only reach localStorage on
    // closeEditor — a reload mid-edit loses everything. Debounced so we don't
    // serialize the whole project to localStorage on every keystroke (avoids lag).
    useEffect(() => {
        if (!activeProject) return;
        const t = setTimeout(() => {
            setProjects(prev => prev.map(p => p.id === activeProject.id ? activeProject : p));
        }, 500);
        return () => clearTimeout(t);
    }, [activeProject]);

    // Safety flush: hand pending edits to the store before the tab goes away,
    // covering the debounce window when closing/reloading. IndexedDB writes are
    // asynchronous, so this also runs when the page is hidden, which is the last
    // moment a write is reliably allowed to finish.
    useEffect(() => {
        const flush = () => {
            const ap = activeProjectRef.current;
            if (!ap) return;
            try { appStore.put('projects', ap.id, ap); } catch { /* nothing more we can do at unload */ }
        };
        const onHidden = () => { if (document.visibilityState === 'hidden') flush(); };
        window.addEventListener('beforeunload', flush);
        window.addEventListener('pagehide', flush);
        document.addEventListener('visibilitychange', onHidden);
        return () => {
            window.removeEventListener('beforeunload', flush);
            window.removeEventListener('pagehide', flush);
            document.removeEventListener('visibilitychange', onHidden);
        };
    }, []);

    // Persist. Each project, setting and file is its own record; appStore marks a
    // record for backup only when its content really changed, so re-running this
    // on every state change costs a hash, not a write.
    useEffect(() => {
        if (!booted) return;
        appStore.syncList('projects', projects.map(p => ({ id: p.id, data: p })));
        appStore.syncList('system-modes', (() => { const ids = systemModeIds(systemModes); return systemModes.map((m, i) => ({ id: ids[i], data: m })); })());
        const settings: Record<string, unknown> = {
            'model-name': modelName,
            'ai-source-mode': aiSourceMode,
            'ai-provider': aiProvider,
            'send-files-mode': sendFilesMode,
            'chatbot-enabled': enableChatbot,
            'chatbot-style': chatbotStyle,
            'hybrid-source-labels': showHybridSourceLabels,
            'system-type': systemType,
            'system-context-enabled': systemContextEnabled,
            'attachment-storage': attachmentStorage,
        };
        for (const [id, value] of Object.entries(settings)) appStore.put('settings', id, value);
        if (globalFileText || globalFileName) appStore.put('knowledge', 'reference', { name: globalFileName, text: globalFileText });
        else appStore.remove('knowledge', 'reference');
        if (checklistText || checklistFileName) appStore.put('knowledge', 'checklist', { name: checklistFileName, text: checklistText });
        else appStore.remove('knowledge', 'checklist');
        // Kept on this device only, never backed up.
        appStore.setLocal('rcm_api_key_v44', apiKey);
        appStore.setLocal('rcm_azure_endpoint', azureEndpoint);
        appStore.setLocal(AI_ROUTER_URL_KEY, aiRouterUrl);
        appStore.setLocal('rcm_engineer_email', engineerEmail);
    }, [booted, attachmentStorage, projects, apiKey, modelName, aiSourceMode, aiProvider, sendFilesMode, azureEndpoint, aiRouterUrl, engineerEmail, enableChatbot, chatbotStyle, showHybridSourceLabels, globalFileText, globalFileName, checklistText, checklistFileName, systemType, systemModes, systemContextEnabled]);

    const FETCHABLE_PROVIDERS = ['gemini', 'openai', 'anthropic', 'openrouter'] as const;
    type FetchableProvider = typeof FETCHABLE_PROVIDERS[number];

    const doFetchModels = async (provider: FetchableProvider, key: string) => {
        if (!key || key.length < 10) return;
        setModelsFetching(true);
        try {
            const tiered = await AIService.fetchModels(provider, key);
            setLiveModels(prev => {
                const next = { ...prev, [provider]: tiered };
                appStore.setLocal('fmeca_models_cache', JSON.stringify(next));
                return next;
            });
        } catch (e) {
            console.warn('[ModelFetch] Failed:', e);
        } finally {
            setModelsFetching(false);
        }
    };

    // Auto-fetch when provider or apiKey changes (skip Azure/OpenRouter, respect 24h cache TTL)
    useEffect(() => {
        if (!(FETCHABLE_PROVIDERS as readonly string[]).includes(aiProvider)) return;
        const cached = liveModels[aiProvider];
        const TTL = 24 * 60 * 60 * 1000;
        if (cached && Date.now() - cached.fetchedAt < TTL) return;
        doFetchModels(aiProvider as FetchableProvider, apiKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [aiProvider, apiKey]);

    const createProject=()=>{ const now=nowIso(); const p:any={id:generateId(),name:"New Analysis",desc:"",createdAt:now,updatedAt:now,subsystems:[]}; setProjects([p,...projects]); setActiveProject(p); setView('editor'); };

    /* IMPORT SOURCE PICKER — local JSON file(s) vs a row in the SharePoint RCM register.
       "New" stays a one-click blank analysis; only importing asks where the data comes from. */
    const [showImportPicker, setShowImportPicker] = useState(false);
    const importInputRef = useRef<HTMLInputElement>(null);

    /**
     * Opens a registered study: pulls the FMECA JSON attached to the row through the flow.
     * A row already open locally is reused instead of duplicated, so re-opening the same
     * study does not fill the dashboard with copies.
     */
    const openRegisterRow = async (row: RcmRegisterRow) => {
        const parsed = await fetchRegisterProjectJson(aiRouterUrl, row.itemId);
        if (!isFmecaProject(parsed)) {
            throw new Error(`The attachment on ${row.rcmInternalNumber || `row #${row.itemId}`} is not an FMECA project file.`);
        }
        const existing = projects.find(p => (p as any).rcmRegister?.itemId === row.itemId);
        const loaded: any = normalizeProjectDates(sanitizeProject(parsed));
        loaded.id = existing?.id || generateId();
        // Keep the register link on the project so the Register button shows the number and
        // re-publishing from this copy is traceable back to the row it came from.
        loaded.rcmRegister = {
            ...(existing as any)?.rcmRegister,
            rcmInternalNumber: row.rcmInternalNumber,
            itemId: row.itemId,
            itemLink: (existing as any)?.rcmRegister?.itemLink || '',
            publishedAt: (existing as any)?.rcmRegister?.publishedAt || nowIso(),
            status: row.status || (existing as any)?.rcmRegister?.status || '',
        };
        setProjects(prev => existing ? prev.map(p => p.id === loaded.id ? loaded : p) : [loaded, ...prev]);
        setActiveProject(loaded);
        setShowImportPicker(false);
        setView('editor');
    };
    const closeEditor = () => { if(activeProject) setProjects(projects.map(p => p.id === activeProject.id ? activeProject : p)); setView('dashboard'); setActiveProject(null); };
    const deleteProject = (id: string, e: React.MouseEvent) => { e.stopPropagation(); ask("Delete this project?",() => { setProjects(prev => prev.filter(p => p.id !== id)); appStore.remove('chats', id); }); };

    const exportJSON = () => { if(!activeProject) return; const p:any = normalizeProjectDates(activeProject); const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(p)); const a = document.createElement('a'); a.href = dataStr; a.download = `FMECA_${p.name}.json`; a.click(); };
    const importJSON = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(event.target.files || []);
        if (!files.length) return;
        const input = event.target; // reset later so re-importing the same file(s) fires change
        const readText = (file: File) => new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = e => resolve(e.target?.result as string);
            reader.onerror = () => reject(new Error('read failed'));
            reader.readAsText(file);
        });
        const valid: any[] = [];
        const invalid: string[] = [];
        for (const file of files) {
            try {
                const parsed = JSON.parse(await readText(file));
                // RCM Studio feedback files update the OPEN project in place instead of
                // creating a new one — checked before the FMECA-shape guard, which would
                // otherwise reject them.
                if (isRcmFeedback(parsed)) {
                    input.value = '';
                    importRcmFeedback(parsed);
                    return;
                }
                if (isFmecaProject(parsed)) valid.push(sanitizeProject(parsed));
                else invalid.push(file.name);
            } catch { invalid.push(file.name); }
        }
        input.value = '';
        if (!valid.length) {
            alert(`No valid FMECA project found.\n${invalid.join(', ')} ${invalid.length > 1 ? 'are' : 'is'} not an FMECA project file.`);
            return;
        }
        // Merge when the user selected more than one project (Ctrl/Cmd + click)
        const result: any = valid.length > 1 ? mergeProjects(valid) : valid[0];
        const finalProject: any = normalizeProjectDates(result);
        finalProject.id = generateId();
        if (valid.length > 1) finalProject.name = finalProject.name || 'Merged Analysis';
        setProjects([finalProject, ...projects]);
        if (invalid.length) {
            alert(`Imported ${valid.length} project${valid.length > 1 ? 's' : ''}.\nSkipped (not FMECA): ${invalid.join(', ')}`);
        } else if (valid.length > 1) {
            alert(`Merged ${valid.length} projects into "${finalProject.name}".`);
        }
    };
    /**
     * Applies an RCM Studio feedback file to the open project (or, from the dashboard, to
     * the stored project whose subsystem ids match). The user chooses whether the approved
     * RCM controls/mitigations replace the FMECA text or are appended to it.
     */
    const importRcmFeedback = (feedback: RcmFeedback) => {
        const candidates = activeProject ? [activeProject] : projects;
        const target = candidates
            .map(p => ({ p, score: countMatchingSubsystems(p, feedback) }))
            .filter(item => item.score > 0)
            .sort((a, b) => b.score - a.score)[0]?.p;
        if (!target) {
            alert(`This RCM feedback (${feedback.rcmProjectName}) does not match ${activeProject ? 'the open project' : 'any stored project'}: none of its subsystem ids exist here. Open the FMECA it was produced from and import again.`);
            return;
        }
        const replace = window.confirm(`Apply RCM feedback from "${feedback.rcmProjectName}" (${feedback.modes.length} approved modes, ${feedback.gaps?.length || 0} gaps) to "${target.name}"?\n\nOK = REPLACE the FMECA current controls and mitigations with the approved RCM versions.\nCancel = APPEND the RCM lines after the existing FMECA lines.`);
        const result = applyRcmFeedback(target, feedback, replace ? 'replace' : 'append');
        const updated = touchProject(result.project);
        if (activeProject && activeProject.id === target.id) setActiveProject(updated);
        setProjects(prev => prev.map(p => p.id === target.id ? updated : p));
        alert(`RCM feedback applied to "${target.name}": ${result.updatedModes} failure mode(s) updated across ${result.matchedSubsystems} subsystem(s).${result.unmatchedModes.length ? `\nNot found here (${result.unmatchedModes.length}): ${result.unmatchedModes.slice(0, 5).join(', ')}${result.unmatchedModes.length > 5 ? '…' : ''}` : ''}${feedback.gaps?.length ? `\n${feedback.gaps.length} FMECA gap(s) listed in the banner above the project.` : ''}`);
    };
    const downloadTemplate = () => { const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify({ "System": [{ "fail": "Desc", "mode": "Mode", "effect": "Effect", "cause": "Root", "task": "Task" }] }, null, 2)); const a = document.createElement('a'); a.href = dataStr; a.download = 'Library_Template.json'; a.click(); };
    const importLibrary = (event: React.ChangeEvent<HTMLInputElement>) => { const file = event.target.files?.[0]; if (!file) return; const reader = new FileReader(); reader.onload = (e) => { try { setLibrary(prev => ({...prev, ...JSON.parse(e.target?.result as string)})); alert("Updated!"); } catch (err) { alert("Invalid File"); } }; reader.readAsText(file); };

    // eslint-disable-next-line
    const pickRootFolder = async () => {
        if(!storageProvider) return;
        if(!activeProject) return alert("Please open a project first.");
        try {
            await storageProvider.chooseRoot(activeProject.id);
            alert("Base folder set successfully.");
        } catch(e: any) {
            if(isCancellation(e)) return;
            console.error(e);
            alert(e?.message || "Could not set the base folder.");
        }
    };

    const openAttachments = async (type: 'sub' | 'fail', sub: Subsystem, fail: Failure | null = null) => {
        if(!storageProvider) return;
        setAttachModal({ open: true, type, entity: fail || sub, sub });
    };

    /* ── CITATIONS ───────────────────────────────────────────────────────────
     *
     * A field's citations are searched for on demand, never as a side effect of
     * generation: the button asks "what in the references supports what this
     * field says", and the answer is stored on the entity that owns the field.
     * One state machine drives the button, the run and the modal.
     */

    /** Which field a citation run or modal belongs to. */
    interface CiteTarget {
        subId: string;
        failId?: string;
        modeId?: string;
        /** The property on the entity — one of the four citable fields. */
        field: CitableField;
        /** What the reader sees, e.g. "Mitigation". */
        label: string;
    }

    /**
     * The open citations modal: which fields it is showing, and every document
     * they were searched against. One target when a field's own button opened
     * it, all of a subsystem's when the card's bulk button did.
     */
    const [citeModal, setCiteModal] = useState<{ targets: CiteTarget[]; sources: CiteSource[] } | null>(null);
    /**
     * Every field being searched right now.
     *
     * Several can run at once: the reader cites a row's controls, then its
     * mitigation, without waiting for the first to come back. Where the provider
     * cannot take concurrent turns — Copilot shares one agent conversation — the
     * transport queues them itself, so this stays a plain set of what is in
     * flight and the buttons all spin.
     */
    const [citeRunning, setCiteRunning] = useState<Set<string>>(new Set());
    const [citeError, setCiteError] = useState<string | null>(null);

    const citeKey = (t: CiteTarget) => [t.subId, t.failId ?? '', t.modeId ?? '', t.field].join('|');

    /** The entity that owns a field, and the field's current text. */
    const citeEntity = (target: CiteTarget): { citations?: Record<string, FieldCitations>; text: string } | null => {
        const sub = activeProject?.subsystems.find(s => s.id === target.subId);
        if (!sub) return null;
        if (!target.failId) return { citations: sub.citations, text: String((sub as any)[target.field] ?? '') };
        const fail = sub.failures.find(f => f.id === target.failId);
        if (!fail) return null;
        if (!target.modeId) return { citations: fail.citations, text: String((fail as any)[target.field] ?? '') };
        const mode = fail.modes.find(m => m.id === target.modeId);
        if (!mode) return null;
        return { citations: mode.citations, text: String((mode as any)[target.field] ?? '') };
    };

    /**
     * A field's stored citations, always claim-shaped.
     *
     * Sets written before the panel became claim-shaped have no `claims` at all;
     * they are still valid pointers into documents, so they are read as a set
     * with no sections rather than thrown away or allowed to crash the row.
     */
    const storedCitations = (target: CiteTarget): FieldCitations | undefined => {
        const stored = citeEntity(target)?.citations?.[target.field];
        if (!stored) return undefined;
        return stored.claims ? stored : { ...stored, claims: [] };
    };

    /** Write a field's citations back onto its entity, immutably. */
    const setStoredCitations = (target: CiteTarget, found: FieldCitations) => {
        setActiveProject(p => {
            if (!p) return p;
            const merge = (existing: Record<string, FieldCitations> | undefined) => ({
                ...(existing || {}),
                [target.field]: found,
            });
            return touchProject({
                ...p,
                subsystems: p.subsystems.map(s => {
                    if (s.id !== target.subId) return s;
                    if (!target.failId) return { ...s, citations: merge(s.citations) };
                    return {
                        ...s,
                        failures: s.failures.map(f => {
                            if (f.id !== target.failId) return f;
                            if (!target.modeId) return { ...f, citations: merge(f.citations) };
                            return {
                                ...f,
                                modes: f.modes.map(m =>
                                    m.id === target.modeId ? { ...m, citations: merge(m.citations) } : m
                                ),
                            };
                        }),
                    };
                }),
            });
        });
    };

    /**
     * What the field's button shows right now. The owner is handed in rather
     * than looked up: this runs for every field on screen, and the row being
     * rendered already has its subsystem, failure or mode in hand.
     */
    const citeStateFor = (
        target: CiteTarget,
        owner: { citations?: Record<string, FieldCitations> }
    ): { state: CiteState; count: number } => {
        if (citeRunning.has(citeKey(target))) return { state: 'running', count: 0 };
        const stored = owner.citations?.[target.field];
        const claims = stored?.claims ?? [];
        if (!stored || (claims.length === 0 && stored.items.length === 0)) return { state: 'none', count: 0 };
        const text = String((owner as any)[target.field] ?? '');
        if (citationsAreStale(stored, text)) return { state: 'stale', count: stored.items.length };
        // A control nothing supports, or a recommendation the PM program already
        // covers, is the reason to open this field — so the button says so.
        const flagged = claims.some(claim => claim.unsupported || claim.duplicateOfControl);
        return { state: flagged ? 'flagged' : 'cited', count: stored.items.length };
    };

    /** The knowledge, checklist and attachment scope a field is cited against. */
    const citeCorpusRequest = (target: CiteTarget): CorpusRequest | null => {
        const sub = activeProject?.subsystems.find(s => s.id === target.subId);
        if (!sub) return null;
        const fail = target.failId ? sub.failures.find(f => f.id === target.failId) : undefined;
        return {
            provider: storageProvider,
            projectId: activeProject?.id ?? null,
            subName: sub.name,
            failDesc: fail?.desc,
            knowledgeName: globalFileName,
            knowledgeText: globalFileText,
            checklistName: checklistFileName,
            checklistText: checklistText,
        };
    };

    /**
     * Search every source in scope, store what is found, and show it.
     *
     * `silent` is for the runs the reader did not aim at one field: the bulk
     * button's, and a re-search fired from inside the modal. Those must not
     * decide what the modal shows — the caller does that once, when every run
     * it started has finished.
     */
    const runCitation = async (target: CiteTarget, opts: { silent?: boolean } = {}) => {
        const key = citeKey(target);
        // The same field twice over would race its own result; a different field
        // is welcome to run beside this one.
        if (citeRunning.has(key)) return;
        const entity = citeEntity(target);
        const corpus = citeCorpusRequest(target);
        if (!entity || !corpus) return;
        if (!isCitable(entity.text)) {
            setCiteError('There is not enough text in this field to cite.');
            return;
        }
        setCiteError(null);
        setCiteRunning(prev => new Set(prev).add(key));
        try {
            // Only the sources this field is cited against, so the modal lists
            // exactly the documents that were searched.
            const sources = sourcesForField(target.field as CitableField, await collectCiteSources(corpus));
            const found = await citeField({
                field: target.field as CitableField,
                fieldLabel: target.label,
                fieldText: entity.text,
                sources,
                provider: storageProvider,
                ai: { apiKey, model: modelName, provider: aiProvider as any, azureEndpoint, powerAutomateUrl },
                sendFiles: sendFilesMode,
            });
            setStoredCitations(target, {
                textHash: found.textHash,
                generatedAt: found.generatedAt,
                claims: found.claims,
                items: found.items,
                sources: found.sources,
                emptySources: found.emptySources,
            });
            // Opening is what the click asked for — but only when the reader is
            // not already inside another field's citations. A second run
            // finishing must never pull the panel out from under them; its
            // button turns cited instead, and waits to be clicked.
            if (!opts.silent) setCiteModal(open => (open ? open : { targets: [target], sources }));
            if (found.failures.length > 0) {
                setCiteError(
                    `${target.label}: could not read ${found.failures.map(f => f.fileName).join(', ')}. The rest were searched.`
                );
            }
        } catch (e: any) {
            // Several fields can be searching, so an error has to say which.
            setCiteError(`${target.label}: ${e?.message || 'the citation search failed.'}`);
        } finally {
            setCiteRunning(prev => {
                const next = new Set(prev);
                next.delete(key);
                return next;
            });
        }
    };

    /**
     * The button's one action. Nothing found yet means search first; evidence
     * already found opens straight onto it, and re-searching lives in the modal.
     */
    const openCitations = async (target: CiteTarget) => {
        const stored = storedCitations(target);
        // A run where nothing was supported still has claims, and those empty
        // sections are the finding — reopen them rather than searching again.
        if (!stored || (stored.claims.length === 0 && stored.items.length === 0)) {
            await runCitation(target);
            return;
        }
        const corpus = citeCorpusRequest(target);
        if (!corpus) return;
        setCiteModal({
            targets: [target],
            sources: sourcesForField(target.field as CitableField, await rehydrateSources(stored.sources, corpus)),
        });
    };

    /** Props for one field's cite button — spread straight onto SmartInput. */
    const citeProps = (target: CiteTarget, owner: { citations?: Record<string, FieldCitations> }) => {
        const { state, count } = citeStateFor(target, owner);
        return { citeState: state, citeCount: count, onCite: () => { void openCitations(target); } };
    };

    /**
     * Every field on a subsystem card worth citing, in reading order.
     *
     * The card's own two fields first, then each mode's controls and
     * mitigation, because that is the order they appear on screen and the order
     * the panel will show them in. A field with almost nothing in it is left
     * out rather than sent to a model to be told there is nothing to cite.
     */
    const bulkCiteTargets = (sub: Subsystem): CiteTarget[] => {
        const targets: CiteTarget[] = [];
        const add = (target: CiteTarget, text: string) => {
            if (isCitable(text)) targets.push(target);
        };
        add({ subId: sub.id, field: 'specs', label: 'Specs' }, sub.specs || '');
        add({ subId: sub.id, field: 'func', label: 'Function' }, sub.func || '');
        sub.failures.forEach(fail => {
            fail.modes.forEach(mode => {
                add(
                    { subId: sub.id, failId: fail.id, modeId: mode.id, field: 'currentControls', label: 'Current Controls' },
                    mode.currentControls || ''
                );
                add(
                    { subId: sub.id, failId: fail.id, modeId: mode.id, field: 'mitigation', label: 'Mitigation' },
                    mode.mitigation || ''
                );
            });
        });
        return targets;
    };

    /** The entity a target's field lives on — for reading its stored citations. */
    const citeOwner = (target: CiteTarget): { citations?: Record<string, FieldCitations> } | null => {
        const sub = activeProject?.subsystems.find(s => s.id === target.subId);
        if (!sub) return null;
        if (!target.failId) return sub;
        const fail = sub.failures.find(f => f.id === target.failId);
        if (!fail) return null;
        if (!target.modeId) return fail;
        return fail.modes.find(m => m.id === target.modeId) ?? null;
    };

    /**
     * What the card's bulk button shows: the whole subsystem's evidence, summed.
     *
     * The worst state wins, because the button exists to say "there is something
     * here to look at" — one unsupported control on one mode out of forty is
     * exactly the thing that must not be averaged away.
     */
    const bulkCiteState = (sub: Subsystem): { state: CiteState; count: number; fields: number } => {
        const targets = bulkCiteTargets(sub);
        let running = false, flagged = false, stale = false, cited = false, count = 0;
        for (const target of targets) {
            const owner = citeOwner(target);
            if (!owner) continue;
            const { state, count: n } = citeStateFor(target, owner);
            count += n;
            if (state === 'running') running = true;
            else if (state === 'flagged') flagged = true;
            else if (state === 'stale') stale = true;
            else if (state === 'cited') cited = true;
        }
        const state: CiteState = running ? 'running'
            : flagged ? 'flagged'
            : stale ? 'stale'
            : cited ? 'cited'
            : 'none';
        return { state, count, fields: targets.length };
    };

    /** A group's heading in the modal — the field, and which mode it belongs to. */
    const citeGroupLabel = (target: CiteTarget): string => {
        const sub = activeProject?.subsystems.find(s => s.id === target.subId);
        const fail = target.failId ? sub?.failures.find(f => f.id === target.failId) : undefined;
        const mode = target.modeId ? fail?.modes.find(m => m.id === target.modeId) : undefined;
        const where = (mode?.mode || fail?.desc || '').trim();
        return where ? `${target.label} · ${where}` : target.label;
    };

    /**
     * Every document a set of targets can be cited against, once each.
     *
     * The scope is not the same for all of them — a mode's fields also see its
     * functional failure's attachments — so the corpora are collected per
     * failure and merged. Read live rather than from what was stored: a run
     * that has just written its citations has not reached this closure yet.
     */
    const gatherCiteSources = async (targets: CiteTarget[]): Promise<CiteSource[]> => {
        const seenCorpus = new Set<string>();
        const merged = new Map<string, CiteSource>();
        for (const target of targets) {
            const scope = target.failId ?? '';
            if (seenCorpus.has(scope)) continue;
            seenCorpus.add(scope);
            const corpus = citeCorpusRequest(target);
            if (!corpus) continue;
            try {
                for (const source of await collectCiteSources(corpus)) {
                    if (!merged.has(source.id)) merged.set(source.id, source);
                }
            } catch {
                // One unreadable folder does not cost the rest their sources.
            }
        }
        return [...merged.values()];
    };

    /**
     * The card's bulk button: cite every field on the subsystem at once, then
     * show them together.
     *
     * A field that already has evidence is not searched again — this is the
     * reader clicking every button on the card, and a field's own button opens
     * what it has rather than paying for it twice. Re-searching is what the
     * modal's buttons are for.
     */
    const openBulkCitations = async (sub: Subsystem) => {
        const targets = bulkCiteTargets(sub);
        if (targets.length === 0) {
            setCiteError('There is not enough text on this subsystem to cite yet.');
            return;
        }
        const pending = targets.filter(target => {
            const stored = storedCitations(target);
            return !stored || (stored.claims.length === 0 && stored.items.length === 0);
        });
        // Simultaneous by design: each field is an independent question, and the
        // transport queues them where the provider cannot take them at once.
        await Promise.all(pending.map(target => runCitation(target, { silent: true })));
        setCiteModal({ targets, sources: await gatherCiteSources(targets) });
    };

    /** Props for the subsystem card's bulk cite button. */
    const bulkCiteProps = (sub: Subsystem) => {
        const { state, count, fields } = bulkCiteState(sub);
        return { state, count, fields, onClick: () => { void openBulkCitations(sub); } };
    };

    const getAttachmentPath = () => {
        if(!attachModal.open || !attachModal.sub) return [];
        const subName = sanitizeName(attachModal.sub.name);
        if(attachModal.type === 'sub') return ['Subsystems', subName];
        if(attachModal.type === 'fail' && attachModal.entity) {
            const failName = sanitizeName(attachModal.entity.desc);
            return ['Subsystems', subName, 'Failures', failName];
        }
        return [];
    };

    const buildProjectWorkbook = (): XLSX.WorkBook | null => {
        if(!activeProject) return null;
        const wb = XLSX.utils.book_new();
        const wsData: any[][] = [["Subsystem", "Specs", "Function", "Functional Failure", "Failure Mode", "Failure Effect", "Failure Cause", "Current Controls", "Mitigation", "S", "O", "D", "RPN"]];
        const merges: any[] = []; let r = 1;
        activeProject.subsystems.forEach(sub => {
            const startRowSub = r;
            if(sub.failures.length === 0) { wsData.push([sub.name, sub.specs, sub.func, "", "", "", "", "", "", "", "", "", ""]); r++; }
            else { sub.failures.forEach(fail => { const startRowFail = r; if(fail.modes.length === 0) { wsData.push([sub.name, sub.specs, sub.func, fail.desc, "", "", "", "", "", "", "", "", ""]); r++; } else { fail.modes.forEach(m => { const rpn = rpnTotal(m.rpn); wsData.push([sub.name, sub.specs, sub.func, fail.desc, m.mode, m.effect, m.cause, m.currentControls || "", m.mitigation, m.rpn.s, m.rpn.o, m.rpn.d, rpn]); r++; }); } if(r-1 > startRowFail) merges.push({s:{r:startRowFail, c:3}, e:{r:r-1, c:3}}); }); }
            if(r-1 > startRowSub) { merges.push({s:{r:startRowSub, c:0}, e:{r:r-1, c:0}}); merges.push({s:{r:startRowSub, c:1}, e:{r:r-1, c:1}}); merges.push({s:{r:startRowSub, c:2}, e:{r:r-1, c:2}}); }
        });
        const ws = XLSX.utils.aoa_to_sheet(wsData); if(merges.length > 0) ws['!merges'] = merges;
        ws['!cols'] = [{ wch: 20 }, { wch: 20 }, { wch: 25 }, { wch: 25 }, { wch: 20 }, { wch: 25 }, { wch: 25 }, { wch: 28 }, { wch: 30 }, { wch: 5 }, { wch: 5 }, { wch: 5 }, { wch: 8 }];
        const border = { top: { style: "thin" }, bottom: { style: "thin" }, left: { style: "thin" }, right: { style: "thin" } };
        const headStyle = { font: { bold: true, color: { rgb: "334155" } }, fill: { fgColor: { rgb: "F1F5F9" } }, border: border, alignment: { vertical: "center", horizontal: "center", wrapText: true } };
        const cellStyle = { border: border, alignment: { vertical: "top", wrapText: true } };
        const rpnStyle = { border: border, font: { bold: true }, alignment: { vertical: "top", horizontal: "center" } };
        // @ts-ignore
        const range = XLSX.utils.decode_range(ws['!ref']);
        for (let R = range.s.r; R <= range.e.r; ++R) { for (let C = range.s.c; C <= range.e.c; ++C) { const ref = XLSX.utils.encode_cell({ r: R, c: C }); if (!ws[ref]) ws[ref] = { t: 's', v: '' }; if (R === 0) ws[ref].s = headStyle; else ws[ref].s = (C === 12) ? rpnStyle : cellStyle; } }
        XLSX.utils.book_append_sheet(wb, ws, "FMEA");
        return wb;
    };

    const excelFileName = (p: Project) => `FMECA_${p.name.replace(/ /g, "_")}.xlsx`;

    const downloadExcel = () => {
        const wb = buildProjectWorkbook();
        if(!wb || !activeProject) return;
        XLSX.writeFile(wb, excelFileName(activeProject));
    };

    /* RCM REGISTER */
    const [showRegisterModal, setShowRegisterModal] = useState(false);
    const [registerAttachment, setRegisterAttachment] = useState<{ fileName: string; base64: string; jsonFileName: string; jsonBase64: string; extra: RegistryAttachment[] } | null>(null);

    const openRegisterModal = () => {
        if(!activeProject) return;
        if(!aiRouterUrl.trim()) { alert('Set the OXY Connection Flow URL in Settings before publishing.'); return; }
        const start = () => {
            const wb = buildProjectWorkbook();
            if(!wb || !activeProject) return;
            const base64 = XLSX.write(wb, { bookType: 'xlsx', type: 'base64' });
            setRegisterAttachment({
                fileName: excelFileName(activeProject),
                base64,
                jsonFileName: `FMECA_${activeProject.name.replace(/ /g, "_")}.json`,
                jsonBase64: buildProjectJsonBase64(activeProject),
                extra: buildEvidenceAttachments({ knowledgeFileName: globalFileName, knowledgeText: globalFileText, checklistFileName, checklistText }),
            });
            setShowRegisterModal(true);
        };
        const existing = (activeProject as any).rcmRegister;
        if(existing) {
            ask(`This project is already registered as ${existing.rcmInternalNumber}. Publishing again creates a NEW row in the list. Continue?`, start, 'Continue');
            return;
        }
        start();
    };

    /** The description line of the register Summary. The figures under it are counted in code. */
    const generateRegisterDescription = async (): Promise<string> => {
        if(!activeProject) throw new Error('No active project.');
        const text = await AIService.chat({
            feature: 'rcm-register-summary',
            provider: aiProvider,
            azureEndpoint: azureEndpoint || undefined,
            powerAutomateUrl: powerAutomateUrl || undefined,
            model: modelName,
            messages: [{ role: 'user', content: buildDescriptionPrompt(activeProject) }],
            mode: 'ai',
            apiKey
        });
        const clean = (text || '').trim();
        if(!clean) throw new Error('The AI returned an empty description.');
        return clean;
    };

    const publishRegister = async (values: RcmRegisterSubmit) => {
        if(!activeProject || !registerAttachment) throw new Error('No project workbook to publish.');
        const payload = buildRegisterPayload(activeProject, {
            engineerEmail: values.engineerEmail,
            status: values.status,
            startDate: values.startDate,
            summary: values.summary,
            fileName: registerAttachment.fileName,
            fileContentBase64: registerAttachment.base64,
            jsonFileName: registerAttachment.jsonFileName,
            jsonContentBase64: registerAttachment.jsonBase64,
            extraAttachments: registerAttachment.extra,
        });
        const result = await publishToRcmRegister(aiRouterUrl, payload);
        setActiveProject(prev => prev ? { ...prev, rcmRegister: { ...result, publishedAt: nowIso(), status: values.status } } : prev);
        return result;
    };

    const captureMapImage = async (scale: number, format: 'png' | 'jpeg'): Promise<string | null> => {
        const element = document.querySelector('.hybrid-map-canvas') as HTMLElement;
        if (!element) return null;
        
        try {
            const filter = (node: HTMLElement) => {
                const exclusionClasses = ['sub-func-desc', 'map-export-hide'];
                if (node.classList && exclusionClasses.some(className => node.classList.contains(className))) {
                    return false;
                }
                return true;
            };

            const options = {
                backgroundColor: '#f8fafc',
                pixelRatio: scale,
                width: element.offsetWidth,
                height: element.offsetHeight,
                filter,
            };

            if (format === 'jpeg') {
                return await toJpeg(element, { ...options, quality: 0.88 });
            } else {
                return await toPng(element, options);
            }
        } catch (e) {
            console.error('Image capture failed:', e);
            return null;
        }
    };

    const downloadMap = async (scale: number) => {
        if (!activeProject) return;
        setShowDownloadOptions(false);
        setLoadingExport(true);
        try {
            const dataUrl = await captureMapImage(scale, 'png');
            if (!dataUrl) return;
            const link = document.createElement('a');
            link.download = `FMECA_Map_${activeProject.name}.png`;
            link.href = dataUrl;
            link.click();
        } catch { alert('Image export failed.'); } finally { setLoadingExport(false); }
    };

    const downloadPDF = async () => {
        if (!activeProject) return;
        setShowDownloadOptions(false);
        setLoadingExport(true);
        try {
            const imgData = await captureMapImage(2, 'jpeg');
            if (!imgData) return;
            const win = window.open('', '_blank');
            if (!win) { alert('Allow pop-ups to download PDF.'); return; }
            win.document.write(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>FMECA Map – ${activeProject.name}</title><style>*{margin:0;padding:0;box-sizing:border-box}body{background:#fff}img{width:100%;height:auto;display:block}@page{size:landscape;margin:8mm}@media print{html,body{margin:0}}</style></head><body><img src="${imgData}"><script>window.onload=function(){setTimeout(function(){window.print()},400)}<\/script></body></html>`);
            win.document.close();
        } catch { alert('PDF export failed.'); } finally { setLoadingExport(false); }
    };

    const downloadMapSvg = () => {
        if (!activeProject) return;
        setShowDownloadOptions(false);
        try {
            // Vector, so it stays sharp at any print size and the card text stays
            // selectable — which the PNG exports cannot offer.
            const { svg } = buildMapSvg(filteredProject!, treeExpanded);
            const link = document.createElement('a');
            link.download = `FMECA_Map_${activeProject.name.replace(/ /g, '_')}.svg`;
            link.href = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
            link.click();
            URL.revokeObjectURL(link.href);
        } catch { alert('SVG export failed.'); }
    };

    const downloadInteractiveMap = (reviewNotes: boolean) => {
        if (!activeProject) return;
        setShowDownloadOptions(false);
        const fileBase = `FMECA_Map_${activeProject.name.replace(/ /g, '_')}`;
        // A fresh id per download, so two exports of the same project never
        // share stored notes in a reviewer's browser.
        const exportId = `${activeProject.id}~${Date.now().toString(36)}`.replace(/[^A-Za-z0-9_~-]/g, '');
        const expandedIds = JSON.stringify([...treeExpanded]);
        const projectForExport = mapHiddenSubs.size > 0
            ? { ...activeProject, subsystems: activeProject.subsystems.filter(s => !mapHiddenSubs.has(s.id)) }
            : activeProject;
        const projectJson = JSON.stringify(projectForExport);
        const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>FMECA Map – ${activeProject.name}</title>
<script src="https://cdn.tailwindcss.com"><\/script>
<script>
tailwind.config={theme:{extend:{colors:{'brand':{500:'#6366f1',600:'#4f46e5',700:'#4338ca'},'slate':{850:'#1a2234',900:'#0f172a'}}}}}
<\/script>
<style data-own>
*{box-sizing:border-box}
body{margin:0;padding:0;overflow:hidden;background:#f8fafc;font-family:Inter,system-ui,sans-serif}
/* The map is panned by transform inside a fixed window, not scrolled. A scroll
   box cannot hold the point under the cursor once an axis runs out of scroll
   range, and it cannot be dragged past its own content — same reasoning as the
   Map view in the app, and the same behaviour. */
#wrap{height:100vh;overflow:hidden;padding:24px;padding-top:72px;cursor:grab;user-select:none;touch-action:none}
#win{position:relative;width:100%;height:100%}
/* Scaled rather than zoomed: CSS zoom snaps. The glide is switched off from JS
   while the wheel or the hand is driving. */
#map{position:absolute;left:0;top:0;transform-origin:top left}
.c{position:absolute;overflow:hidden;cursor:pointer;user-select:none;transition:transform .12s,box-shadow .12s;box-sizing:border-box}
.c:hover{transform:scale(1.04);z-index:200!important}
.c.focused{outline:3px solid #3b82f6;outline-offset:2px}
.clamp1{display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden}
.clamp2{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ln{position:absolute;background:#cbd5e1;pointer-events:none}
${reviewNotes ? REVIEW_NOTES_CSS : ''}
#tip{display:none;position:fixed;z-index:9999;max-width:300px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;box-shadow:0 8px 32px rgba(0,0,0,.2);padding:16px;pointer-events:none;font-family:Inter,system-ui,sans-serif}
</style>
</head>
<body>
<div id="topbar" class="fixed top-0 left-0 right-0 z-50 flex items-center gap-3 px-5 py-3 bg-white border-b border-slate-200 shadow-sm">
  <span class="text-sm font-bold text-slate-700 mr-2">${activeProject.name}</span>
  <button onclick="expandAll()" class="bg-white border border-slate-200 px-3 py-1.5 rounded text-xs font-bold text-slate-600 hover:bg-slate-50 shadow-sm">Expand All</button>
  <button onclick="collapseAll()" class="bg-white border border-slate-200 px-3 py-1.5 rounded text-xs font-bold text-slate-600 hover:bg-slate-50 shadow-sm">Collapse All</button>
  <div class="flex items-center gap-1 bg-white border border-slate-200 rounded shadow-sm px-1 py-1 ml-2">
    <button onclick="zoomOut()" class="w-6 h-6 flex items-center justify-center text-slate-600 hover:bg-slate-100 rounded font-bold text-base leading-none" title="Zoom out">−</button>
    <span id="zoom-label" class="text-xs font-bold text-slate-600 w-10 text-center select-none">100%</span>
    <button onclick="zoomIn()" class="w-6 h-6 flex items-center justify-center text-slate-600 hover:bg-slate-100 rounded font-bold text-base leading-none" title="Zoom in">+</button>
  </div>
  <button id="fit-btn" onclick="fitView()" class="border px-3 py-1.5 rounded text-xs font-bold shadow-sm" title="Fit the whole map in view and turn auto fit back on">Fit View</button>
  <button id="fs-btn" onclick="toggleFullScreen()" class="bg-white border border-slate-200 px-3 py-1.5 rounded text-xs font-bold text-slate-600 hover:bg-slate-50 shadow-sm">Full Screen</button>
  <button onclick="downloadSvg()" class="bg-white border border-slate-200 px-3 py-1.5 rounded text-xs font-bold text-slate-600 hover:bg-slate-50 shadow-sm" title="Download this map as a vector SVG">SVG</button>
  ${reviewNotes ? '<button onclick="saveWithNotes()" class="bg-amber-50 border border-amber-300 px-3 py-1.5 rounded text-xs font-bold text-amber-800 hover:bg-amber-100 shadow-sm" title="Download a copy of this map with your review notes inside it">Save with notes <span id="notes-count"></span></button>' : ''}
  <span class="hidden md:inline text-[10px] text-slate-400">Ctrl/⌘ + click a card to focus${reviewNotes ? ' · note icon on a card to review it' : ''}</span>
</div>
<div id="wrap"><div id="win"><div id="map"></div></div></div>
<div id="tip"></div>
${reviewNotes ? `<script id="review-notes" type="application/json" data-export-id="${exportId}">%7B%7D<\/script>` : ''}
<script>
const DATA=${projectJson};
const INIT_EXP=new Set(${expandedIds});
const SYS_W=320,SYS_H=72,SUB_W=200,SUB_H=90,FF_W=190,FF_H=62,FM_W=215,FM_H=136;
const H_GAP=32,V_GAP=24,FM_V_GAP=16,COL_GAP=40;
const SYS_BOTTOM_TO_BUS=28,BUS_TO_SUB=28,PADDING=56,CONN_W=2;
let expanded=new Set(INIT_EXP);
const REVIEW=${reviewNotes ? 'true' : 'false'};
${reviewNotes ? `const FILE_BASE=${JSON.stringify(fileBase).replace(/</g, '\\u003c')};
${REVIEW_NOTES_JS}` : ''}
let mapZoom=1.0;
// Auto fit is on until the user zooms by hand; Fit View is how they ask for it
// back. Without that handshake every expand would yank the zoom out from under
// someone who had deliberately zoomed in on one branch.
let autoFit=true;
const FIT_ON='border px-3 py-1.5 rounded text-xs font-bold shadow-sm bg-blue-600 text-white border-blue-600';
const FIT_OFF='border px-3 py-1.5 rounded text-xs font-bold shadow-sm bg-white text-slate-600 border-slate-200 hover:bg-slate-50';
function syncFitBtn(){const b=document.getElementById('fit-btn');if(b)b.className=autoFit?FIT_ON:FIT_OFF;}
// Where the canvas sits inside its window, in window pixels.
let panX=0,panY=0,eased=true,settleTimer=0;
// The frame is the window the map is panned inside: the page minus the fixed
// toolbar and the wrapper's padding, which is exactly #win's own box.
function fitFrame(){const w=document.getElementById('win');return{w:w.clientWidth,h:w.clientHeight};}
function mapSize(){const m=document.getElementById('map');return{w:parseFloat(m.style.width)||0,h:parseFloat(m.style.height)||0};}
function paint(){
  const m=document.getElementById('map');
  m.style.transition=eased?'transform .22s ease':'none';
  m.style.transform='translate('+panX+'px,'+panY+'px) scale('+mapZoom+')';
  document.getElementById('zoom-label').textContent=Math.round(mapZoom*100)+'%';
  if(REVIEW)placeNote(false);
}
// Kept under the old name because render() calls it after every expand.
function applyZoom(){paint();}
// Never magnifies: a small map stays at 100% rather than being blown up. Fit
// recentres as well, since the canvas has no scroll origin to sit against.
function applyFit(){
  const c=mapSize(),f=fitFrame();
  if(!c.w||!c.h||!f.w||!f.h)return;
  mapZoom=Math.min(1,Math.max(0.25,Math.min(f.w/c.w,f.h/c.h)));
  panX=Math.max(0,(f.w-c.w*mapZoom)/2);
  panY=Math.max(0,(f.h-c.h*mapZoom)/2);
  eased=true;paint();
}
function fitView(){autoFit=true;syncFitBtn();applyFit();}
// Zoom about a screen point rather than the top-left corner: whatever sits
// under that point stays under it, which is what makes the wheel read as a
// magnifier instead of a slider. Full precision on purpose — rounding the zoom
// swallows small wheel steps whole.
function zoomAbout(next,clientX,clientY){
  next=Math.min(2,Math.max(0.25,next));
  if(next===mapZoom)return;
  const r=document.getElementById('win').getBoundingClientRect();
  const px=clientX-r.left,py=clientY-r.top;
  panX=px-(px-panX)*next/mapZoom;
  panY=py-(py-panY)*next/mapZoom;
  mapZoom=next;
  // A deliberate zoom means the user is driving: stop refitting until Fit View.
  autoFit=false;syncFitBtn();
  paint();
}
// The buttons zoom about the middle of the window, the nearest thing to a
// cursor when there isn't one.
function zoomBy(d){const r=document.getElementById('win').getBoundingClientRect();eased=true;zoomAbout(mapZoom+d,r.left+r.width/2,r.top+r.height/2);}
function zoomIn(){zoomBy(0.1);}
function zoomOut(){zoomBy(-0.1);}
// will-change only while something is moving. Left on permanently it pins the
// map to a composited layer rasterised at one scale and then stretched by the
// GPU, so every card goes soft — worst on a Windows laptop at 125% display
// scaling, invisible on a 2x screen.
function markMoving(settleAfter){
  document.getElementById('map').style.willChange='transform';
  clearTimeout(settleTimer);
  if(settleAfter)settleTimer=setTimeout(settle,settleAfter);
}
function settle(){
  settleTimer=0;
  // Land on whole device pixels: a half-pixel origin blurs text just as
  // reliably as a stale raster does.
  const dpr=window.devicePixelRatio||1;
  panX=Math.round(panX*dpr)/dpr;panY=Math.round(panY*dpr)/dpr;
  document.getElementById('map').style.willChange='';
  paint();
}
// Wheel zooms to the cursor, the empty canvas drags to pan.
function bindMapNavigation(){
  const wrap=document.getElementById('wrap');
  wrap.addEventListener('wheel',function(e){
    const tip=document.getElementById('tip');
    if(tip&&tip.contains(e.target))return;
    if(e.target.closest&&e.target.closest('.note'))return;
    e.preventDefault();
    // deltaY is only in pixels when deltaMode says so. Firefox and plenty of
    // Windows mice report lines (3 per notch), and reading those as pixels
    // makes a notch worth half a percent of zoom.
    const perLine=16,perPage=wrap.clientHeight||400;
    const raw=e.deltaY*(e.deltaMode===1?perLine:e.deltaMode===2?perPage:1);
    const dy=Math.max(-240,Math.min(240,raw));
    eased=false;markMoving(200);
    zoomAbout(mapZoom*Math.exp(-dy*0.002),e.clientX,e.clientY);
  },{passive:false});
  let drag=null;
  wrap.addEventListener('pointerdown',function(e){
    drag=null;
    if(e.button!==0||(e.target.closest&&e.target.closest('button,input,select,textarea,a,.note')))return;
    drag={x:e.clientX,y:e.clientY,ox:panX,oy:panY,moved:false};
  });
  wrap.addEventListener('pointermove',function(e){
    if(!drag)return;
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
    if(!drag.moved){
      if(Math.abs(dx)+Math.abs(dy)<4)return;
      drag.moved=true;wrap.style.cursor='grabbing';eased=false;
      // Capture only once this is a pan. Capturing on press retargets the
      // whole gesture to the wrapper, so mouseup lands there instead of on the
      // card and the card's own click — expand, collapse, focus — never fires.
      try{wrap.setPointerCapture(e.pointerId);}catch(err){}
      markMoving(0);
    }
    panX=drag.ox+dx;panY=drag.oy+dy;
    paint();
  });
  function endPan(e){
    const d=drag;drag=null;
    wrap.style.cursor='';
    try{if(wrap.hasPointerCapture(e.pointerId))wrap.releasePointerCapture(e.pointerId);}catch(err){}
    if(!d||!d.moved)return;
    // Swallow only the click this drag is about to turn into. A flag that says
    // "we dragged" outlives the gesture whenever the click never arrives, and
    // then eats the user's next real click.
    const swallow=function(ev){ev.stopPropagation();ev.preventDefault();};
    window.addEventListener('click',swallow,true);
    setTimeout(function(){window.removeEventListener('click',swallow,true);},0);
    settle();
  }
  wrap.addEventListener('pointerup',endPan);
  wrap.addEventListener('pointercancel',endPan);
}
// Focus only what is visible now. A collapsed card therefore behaves like a
// leaf even when the underlying data contains children. Readability wins over
// fitting every visible child: focus never shrinks below 70%.
function focusCard(e,id,childIds){
  if(!e.ctrlKey&&!e.metaKey)return false;
  e.preventDefault();
  clearTimeout(hoverTimer);clearTimeout(hideTimer);
  document.getElementById('tip').style.display='none';
  const L=layout(),family=[id].concat(childIds).map(function(n){return L.map[n];}).filter(Boolean);
  if(!family.length)return true;
  const left=Math.min.apply(null,family.map(function(n){return n.x;}));
  const top=Math.min.apply(null,family.map(function(n){return n.y;}));
  const right=Math.max.apply(null,family.map(function(n){return n.x+n.w;}));
  const bottom=Math.max.apply(null,family.map(function(n){return n.y+n.h;}));
  const f=fitFrame(),margin=24,w=right-left,h=bottom-top;
  mapZoom=Math.min(2,Math.max(.7,Math.min(Math.max(1,f.w-margin*2)/w,Math.max(1,f.h-margin*2)/h)));
  autoFit=false;syncFitBtn();
  document.querySelectorAll('.c.focused').forEach(function(card){card.classList.remove('focused');});
  const focused=document.querySelector('.c[data-node-id="'+CSS.escape(id)+'"]');
  if(focused)focused.classList.add('focused');
  // Centre the family in the window. The canvas is positioned, not scrolled,
  // so the glide is the transform's own transition rather than a smooth scroll.
  panX=f.w/2-(left+w/2)*mapZoom;
  panY=f.h/2-(top+h/2)*mapZoom;
  eased=true;paint();
  return true;
}
function toggleFullScreen(){
  const done=()=>{};
  try{
    if(document.fullscreenElement)document.exitFullscreen().then(done,done);
    else document.documentElement.requestFullscreen().then(done,done);
  }catch(e){alert('Full screen is unavailable in this browser.');}
}
document.addEventListener('fullscreenchange',()=>{
  const b=document.getElementById('fs-btn');
  if(b)b.textContent=document.fullscreenElement?'Exit Full Screen':'Full Screen';
  if(autoFit)applyFit();
});
window.addEventListener('resize',()=>{if(autoFit)applyFit();});
bindMapNavigation();
function colW(sub){return expanded.has(sub.id)?SUB_W+H_GAP+FF_W+H_GAP+FM_W:SUB_W;}
function ffRowH(fail){if(!expanded.has(fail.id)||!fail.modes.length)return FF_H;return Math.max(FF_H,fail.modes.length*FM_H+(fail.modes.length-1)*FM_V_GAP);}
function groupH(sub){if(!expanded.has(sub.id)||!sub.failures.length)return SUB_H;let t=0;sub.failures.forEach((f,i)=>{t+=ffRowH(f);if(i<sub.failures.length-1)t+=V_GAP;});return Math.max(SUB_H,t);}
function layout(){
  const subs=DATA.subsystems,n=subs.length;
  const colXs=[];let curX=PADDING;
  subs.forEach(s=>{colXs.push(curX);curX+=colW(s)+COL_GAP;});
  const contentRight=n>0?curX-COL_GAP:PADDING;
  const cW=Math.max(SYS_W+PADDING*2,contentRight+PADDING);
  const sysX=(cW-SYS_W)/2,sysY=PADDING;
  const busY=sysY+SYS_H+SYS_BOTTOM_TO_BUS,subRowY=busY+BUS_TO_SUB;
  let maxGH=SUB_H;subs.forEach(s=>{maxGH=Math.max(maxGH,groupH(s));});
  const cH=subRowY+maxGH+PADDING;
  const map={};
  map[DATA.id]={x:sysX,y:sysY,w:SYS_W,h:SYS_H};
  subs.forEach((sub,i)=>{
    const gh=groupH(sub),colX=colXs[i];
    const subY=subRowY+Math.max(0,(gh-SUB_H)/2);
    map[sub.id]={x:colX,y:subY,w:SUB_W,h:SUB_H};
    if(!expanded.has(sub.id))return;
    let cur=subRowY;const ffX=colX+SUB_W+H_GAP,fmX=ffX+FF_W+H_GAP;
    sub.failures.forEach((fail,fi)=>{
      const rh=ffRowH(fail),ffY=cur+Math.max(0,(rh-FF_H)/2);
      map[fail.id]={x:ffX,y:ffY,w:FF_W,h:FF_H};
      if(expanded.has(fail.id))fail.modes.forEach((m,mi)=>{map[m.id]={x:fmX,y:cur+mi*(FM_H+FM_V_GAP),w:FM_W,h:FM_H};});
      cur+=rh;if(fi<sub.failures.length-1)cur+=V_GAP;
    });
  });
  return{map,cW,cH,busY,colXs};
}
function conn(x,y,w,h){const d=document.createElement('div');d.className='ln';Object.assign(d.style,{left:x+'px',top:y+'px',width:w+'px',height:h+'px'});return d;}
function hln(x1,y,x2){const x=Math.min(x1,x2),w=Math.abs(x2-x1);if(w<1)return null;return conn(x,Math.round(y)-1,w,CONN_W);}
function vln(x,y1,y2){const y=Math.min(y1,y2),h=Math.abs(y2-y1);if(h<1)return null;return conn(Math.round(x)-1,y,CONN_W,h);}
function rpnVal(m){
  const vals=[m?.rpn?.s,m?.rpn?.o,m?.rpn?.d];
  if(vals.some(v=>String(v??'').trim()===''||Number.isNaN(Number(v))))return '';
  return String(Number(vals[0])*Number(vals[1])*Number(vals[2]));
}
function esc(s){const d=document.createElement('div');d.textContent=String(s||'');return d.innerHTML;}
function combineMit(m){const t=[m.currentControls,m.mitigation].filter(Boolean).join('\\n');if(!t)return '';return t.split('\\n').map(function(l){return l.trim()}).filter(Boolean).map(function(l){return l.replace(/^\\d+\\s*[-–.)]\\s*/,'')}).map(function(l,i){return (i+1)+'- '+l}).join('\\n');}
let hoverTimer=null;
let hideTimer=null;
let lastTipRect=null;
const HOVER_DELAY=500,TIP_M=10,TIP_GAP=10;
function startHover(e,type,data){
  clearTimeout(hoverTimer);
  clearTimeout(hideTimer);
  const r=e.currentTarget.getBoundingClientRect();
  hoverTimer=setTimeout(()=>showTip(r,type,data),HOVER_DELAY);
}
function endHover(typeOverride){
  clearTimeout(hoverTimer);
  const tip=document.getElementById('tip');
  // A tooltip the user may need to scroll must survive the trip from the card
  // to the tooltip itself, so it gets the same grace period as the system one.
  if(typeOverride==='sys' || tip.getAttribute('data-type')==='sys' || tip.dataset.scroll==='1'){
    hideTimer=setTimeout(()=>tip.style.display='none',500);
  }else{
    tip.style.display='none';
  }
}
function cancelHide(){clearTimeout(hideTimer);}
// The frame is the map's own scroll area, not the window: a tooltip that fills
// the window rides over the toolbar at the top of the page.
function frameBounds(){
  // Every clipping ancestor intersected with the window, then pushed below the
  // fixed toolbar. The map holder does not scroll — the window does — so its
  // own box slides out of view and only the intersection stays honest.
  let top=0,left=0,bottom=window.innerHeight,right=window.innerWidth;
  let e=document.getElementById('map').parentElement;
  while(e&&e!==document.documentElement){
    const cs=getComputedStyle(e);
    if(cs.overflowY!=='visible'||cs.overflowX!=='visible'){
      const r=e.getBoundingClientRect();
      top=Math.max(top,r.top);bottom=Math.min(bottom,r.bottom);
      left=Math.max(left,r.left);right=Math.min(right,r.right);
    }
    e=e.parentElement;
  }
  const bar=document.getElementById('topbar');
  if(bar&&getComputedStyle(bar).position==='fixed')top=Math.max(top,bar.getBoundingClientRect().bottom);
  return{top:top+TIP_M,bottom:bottom-TIP_M,left:left+TIP_M,right:right-TIP_M};
}
// Place the tooltip anywhere between the frame's two ends — aligned with the
// hovered card when that fits, slid up by exactly as much as it takes when it
// does not. Taller than the frame means clamp it and let it scroll.
function placeTip(r){
  const tip=document.getElementById('tip');
  const b=frameBounds();
  const avail=Math.max(0,b.bottom-b.top);
  const natH=Math.max(tip.scrollHeight,tip.offsetHeight);
  const h=Math.min(natH,avail),w=tip.offsetWidth;
  const scroll=natH>avail;
  let top=r.top;
  if(top+h>b.bottom)top=b.bottom-h;
  if(top<b.top)top=b.top;
  let left=r.right+TIP_GAP;
  if(left+w>b.right)left=Math.max(b.left,r.left-TIP_GAP-w);
  // Interactive only when the user has something to do inside it: the system
  // tooltip is deliberately hoverable, and a clamped one needs the scroll.
  const inter=tip.getAttribute('data-type')==='sys'||scroll;
  const next={maxHeight:avail+'px',overflowY:scroll?'auto':'visible',pointerEvents:inter?'auto':'none',bottom:'auto',top:top+'px',left:left+'px'};
  // Written only on change: the observer below re-places the tooltip whenever
  // its box moves, and writing identical styles every pass would never settle.
  Object.keys(next).forEach(k=>{if(tip.style[k]!==next[k])tip.style[k]=next[k];});
  tip.dataset.scroll=scroll?'1':'';
  tip.onmouseenter=inter?cancelHide:null;
  tip.onmouseleave=inter?()=>endHover(tip.getAttribute('data-type')):null;
}
// A tooltip can grow after its first layout — a web font swaps in, text
// rewraps — and a stale measurement is what pushes it past the frame edge.
window.addEventListener('load',()=>{
  const tip=document.getElementById('tip');
  if(typeof ResizeObserver==='undefined')return;
  new ResizeObserver(()=>{if(tip.style.display==='block'&&lastTipRect)placeTip(lastTipRect);}).observe(tip);
});
window.addEventListener('resize',()=>{
  const tip=document.getElementById('tip');
  if(tip.style.display==='block'&&lastTipRect)placeTip(lastTipRect);
});
function showTip(r,type,data){
  const tip=document.getElementById('tip');
  tip.setAttribute('data-type',type);
  lastTipRect=r;
  let h='';
  if(type==='sys'){
    h='<div style="font-weight:700;color:#1e293b;font-size:13px;margin-bottom:8px">'+esc(data.name)+'</div>';
    if(data.desc)h+='<div style="margin-bottom:6px"><div style="font-size:10px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em;margin-bottom:2px">Description</div><div style="font-size:12px;color:#334155;line-height:1.5">'+esc(data.desc)+'</div></div>';
  }else if(type==='sub'){
    h='<div style="font-weight:700;color:#1e293b;font-size:13px;margin-bottom:8px">'+esc(data.name)+'</div>';
    if(data.func)h+='<div style="margin-bottom:6px"><div style="font-size:10px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em;margin-bottom:2px">Function</div><div style="font-size:12px;color:#334155;line-height:1.5">'+esc(data.func)+'</div></div>';
    if(data.specs)h+='<div><div style="font-size:10px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em;margin-bottom:2px">Specs</div><div style="font-size:12px;color:#64748b;line-height:1.5">'+esc(data.specs)+'</div></div>';
  }else if(type==='ff'){
    h='<div style="font-weight:700;color:#1e293b;font-size:13px;margin-bottom:8px">'+esc(data.desc)+'</div>';
  }else{
    h='<div style="font-weight:700;color:#1e293b;font-size:13px;margin-bottom:8px">'+esc(data.mode)+'</div>';
    if(data.effect)h+='<div style="font-size:11px;color:#ef4444;font-weight:700;margin-bottom:4px">'+esc(data.effect)+'</div>';
    if(data.cause)h+='<div style="font-size:11px;color:#64748b;font-style:italic;margin-bottom:4px">'+esc(data.cause)+'</div>';
    const cm=combineMit(data);
    if(cm)h+='<div style="font-size:11px;background:#f0fdf4;color:#15803d;border:1px solid #bbf7d0;padding:4px 8px;border-radius:4px;font-weight:600;margin-bottom:6px;white-space:pre-line">'+esc(cm)+'</div>';
    const rv=rpnVal(data);if(rv)h+='<div style="font-size:11px;color:#94a3b8">RPN: <b style="color:#475569;font-size:13px">'+rv+'</b></div>';
  }
  tip.innerHTML=h;
  // Off-frame and unclamped for the first paint so the natural height can be
  // measured before a position is committed.
  tip.style.maxHeight='none';
  tip.style.overflowY='visible';
  tip.style.left='-9999px';
  tip.style.top='0px';
  tip.style.bottom='auto';
  tip.style.display='block';
  placeTip(r);
}
function mk(cls,style,html){const d=document.createElement('div');d.className=cls;if(style)Object.assign(d.style,style);if(html!==undefined)d.innerHTML=html;return d;}
function render(){
  const mel=document.getElementById('map');mel.innerHTML='';
  const{map,cW,cH,busY,colXs}=layout();
  mel.style.width=cW+'px';mel.style.height=cH+'px';
  const sl=map[DATA.id];
  // System card
  const sc=mk('c bg-slate-900 text-white border border-slate-800 rounded-xl px-6 py-4 shadow-lg text-center',
    {left:sl.x+'px',top:sl.y+'px',width:SYS_W+'px',height:SYS_H+'px',zIndex:20},
    '<div class="font-bold text-base leading-tight clamp1">'+esc(DATA.name)+'</div>'+(DATA.desc?'<div class="text-xs text-slate-400 mt-1 clamp2">'+esc(DATA.desc)+'</div>':''));
  sc.addEventListener('mouseenter',e=>startHover(e,'sys',DATA));
  sc.addEventListener('mouseleave',()=>endHover('sys'));
  sc.dataset.nodeId=DATA.id;
  sc.addEventListener('click',e=>focusCard(e,DATA.id,DATA.subsystems.map(function(sub){return sub.id;})));
  mel.appendChild(sc);
  // Sys→bus connector
  const sysCx=sl.x+SYS_W/2,sysBot=sl.y+SYS_H;
  const sv=vln(sysCx,sysBot,busY);if(sv)mel.appendChild(sv);
  const subCxs=DATA.subsystems.map((_,i)=>colXs[i]+SUB_W/2);
  if(subCxs.length){const bh=hln(Math.min(...subCxs,sysCx),busY,Math.max(...subCxs,sysCx));if(bh)mel.appendChild(bh);}
  DATA.subsystems.forEach((sub,i)=>{
    const s=map[sub.id];if(!s)return;
    const isExp=expanded.has(sub.id),subCx=s.x+SUB_W/2;
    const dv=vln(subCx,busY,s.y);if(dv)mel.appendChild(dv);
    // Sub card — exact same classes as React app
    const card=mk('c bg-white border border-slate-200 border-l-[5px] border-l-brand-500 rounded-lg p-3 shadow-sm',
      {left:s.x+'px',top:s.y+'px',width:SUB_W+'px',height:SUB_H+'px',zIndex:20},
      '<div class="font-bold text-sm text-slate-700 leading-tight clamp1">'+esc(sub.name)+'</div>'+
      (sub.func?'<div class="text-xs text-slate-500 mt-1 leading-tight clamp2">'+esc(sub.func)+'</div>':'')+
      '<div class="text-slate-400 mt-1 flex items-center gap-1" style="font-size:10px"><span>'+sub.failures.length+' FF</span><span>'+(isExp?'▲':'▼')+'</span></div>');
    card.dataset.nodeId=sub.id;
    card.addEventListener('click',e=>{if(!focusCard(e,sub.id,isExp?sub.failures.map(function(f){return f.id;}):[]))toggle(sub.id);});
    card.addEventListener('mouseenter',e=>startHover(e,'sub',sub));
    card.addEventListener('mouseleave',endHover);
    mel.appendChild(card);
    if(!isExp||!sub.failures.length)return;
    const subMY=s.y+SUB_H/2,ffBX=s.x+SUB_W+H_GAP/2;
    const ffL=sub.failures.map(f=>map[f.id]).filter(Boolean);
    if(!ffL.length)return;
    const hc=hln(s.x+SUB_W,subMY,ffBX);if(hc)mel.appendChild(hc);
    const vt=Math.min(subMY,ffL[0].y+FF_H/2),vb=Math.max(subMY,ffL[ffL.length-1].y+FF_H/2);
    if(vt<vb){const vc=vln(ffBX,vt,vb);if(vc)mel.appendChild(vc);}
    sub.failures.forEach(fail=>{
      const f=map[fail.id];if(!f)return;
      const fExp=expanded.has(fail.id),ffMY=f.y+FF_H/2;
      const fhc=hln(ffBX,ffMY,f.x);if(fhc)mel.appendChild(fhc);
      // FF card
      const fc=mk('c bg-white border border-slate-200 border-l-[5px] border-l-amber-500 rounded-lg p-2 shadow-sm',
        {left:f.x+'px',top:f.y+'px',width:FF_W+'px',height:FF_H+'px',zIndex:20},
        '<div class="font-bold text-xs text-slate-700 leading-tight clamp2">'+esc(fail.desc||'Unnamed')+'</div>'+
        '<div class="text-slate-400 mt-1 flex items-center gap-1" style="font-size:10px"><span>'+fail.modes.length+' FM</span><span>'+(fExp?'▲':'▼')+'</span></div>');
      fc.dataset.nodeId=fail.id;
      fc.addEventListener('click',e=>{if(!focusCard(e,fail.id,fExp?fail.modes.map(function(m){return m.id;}):[]))toggle(fail.id);});
      fc.addEventListener('mouseenter',e=>startHover(e,'ff',fail));
      fc.addEventListener('mouseleave',endHover);
      mel.appendChild(fc);
      if(!fExp||!fail.modes.length)return;
      const fmBX=f.x+FF_W+H_GAP/2;
      const fmL=fail.modes.map(m=>map[m.id]).filter(Boolean);
      if(!fmL.length)return;
      const fmhc=hln(f.x+FF_W,ffMY,fmBX);if(fmhc)mel.appendChild(fmhc);
      const fmvt=Math.min(ffMY,fmL[0].y+FM_H/2),fmvb=Math.max(ffMY,fmL[fmL.length-1].y+FM_H/2);
      if(fmvt<fmvb){const fmvc=vln(fmBX,fmvt,fmvb);if(fmvc)mel.appendChild(fmvc);}
      fail.modes.forEach(mode=>{
        const m=map[mode.id];if(!m)return;
        const mc=hln(fmBX,m.y+FM_H/2,m.x);if(mc)mel.appendChild(mc);
        const rv=rpnVal(mode);
        const cm=combineMit(mode);
        // FM card — exact same classes as React app
        const mcard=mk('c bg-white border border-slate-200 border-l-[5px] border-l-red-500 rounded-lg p-2 shadow-sm',
          {left:m.x+'px',top:m.y+'px',width:FM_W+'px',height:FM_H+'px',zIndex:20},
          '<div class="font-bold text-slate-700 mb-1 leading-tight clamp2" style="font-size:11px">'+esc(mode.mode||'Unnamed')+'</div>'+
          (mode.effect?'<div class="font-bold mb-1 leading-tight clamp1" style="font-size:10px;color:#ef4444">'+esc(mode.effect)+'</div>':'')+
          (mode.cause?'<div class="italic mb-1 leading-tight clamp1" style="font-size:10px;color:#64748b">'+esc(mode.cause)+'</div>':'')+
          (cm?'<div class="font-bold leading-tight clamp2" style="font-size:10px;background:#f0fdf4;color:#15803d;border:1px solid #bbf7d0;padding:3px 6px;border-radius:4px;margin-top:3px;white-space:pre-line">'+esc(cm)+'</div>':'')+
          (rv?'<div style="font-size:10px;color:#94a3b8;margin-top:4px">RPN: <span style="font-weight:700;color:#475569">'+rv+'</span></div>':''));
        mcard.dataset.nodeId=mode.id;
        mcard.addEventListener('click',e=>focusCard(e,mode.id,[]));
        mcard.addEventListener('mouseenter',e=>startHover(e,'fm',mode));
        mcard.addEventListener('mouseleave',endHover);
        mel.appendChild(mcard);
      });
    });
  });
  if(REVIEW)decorateNotes(mel);
  if(autoFit)applyFit();else applyZoom();
}
function toggle(id){if(expanded.has(id))expanded.delete(id);else expanded.add(id);render();}
function expandAll(){expanded=new Set([DATA.id]);DATA.subsystems.forEach(s=>{expanded.add(s.id);s.failures.forEach(f=>{expanded.add(f.id);f.modes.forEach(m=>expanded.add(m.id));});});render();}
function collapseAll(){expanded=new Set([DATA.id]);render();}
// ── Vector export ───────────────────────────────────────────────────────────
// Mirrors services/MapSvg.ts in the app: same layout, same colours, text as
// real text so it stays sharp and selectable at any print size.
function svgEsc(t){return String(t==null?'':t).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
// SVG has no line box, so the cards' line-clamp has to be reproduced by hand.
function wrapLines(text,widthPx,fontPx,maxLines,bold){
  const clean=String(text==null?'':text).replace(/\\s+/g,' ').trim();
  if(!clean)return [];
  const maxChars=Math.max(4,Math.floor(widthPx/(fontPx*(bold?0.55:0.52))));
  const lines=[];let line='';
  clean.split(' ').forEach(function(word){
    const next=line?line+' '+word:word;
    if(next.length<=maxChars){line=next;return;}
    if(line)lines.push(line);
    let rest=word;
    while(rest.length>maxChars){lines.push(rest.slice(0,maxChars));rest=rest.slice(maxChars);}
    line=rest;
  });
  if(line)lines.push(line);
  if(lines.length<=maxLines)return lines;
  const kept=lines.slice(0,maxLines);
  kept[maxLines-1]=kept[maxLines-1].slice(0,-1).replace(/\\s+$/,'')+'…';
  return kept;
}
function svgText(lines,x,y,fontPx,lineH,fill,bold,italic){
  if(!lines.length)return '';
  const sp=lines.map(function(l,i){return '<tspan x="'+x+'" dy="'+(i?lineH:0)+'">'+svgEsc(l)+'</tspan>';}).join('');
  return '<text x="'+x+'" y="'+y+'" font-size="'+fontPx+'" fill="'+fill+'"'+(bold?' font-weight="700"':'')+(italic?' font-style="italic"':'')+'>'+sp+'</text>';
}
let svgClip=0;
function svgCard(l,w,h,accent,body){
  const id='mc'+(svgClip++);
  return '<g transform="translate('+l.x+','+l.y+')">'
    +'<clipPath id="'+id+'"><rect width="'+w+'" height="'+h+'" rx="8"/></clipPath>'
    +'<rect width="'+w+'" height="'+h+'" rx="8" fill="#ffffff"/>'
    +'<rect width="5" height="'+h+'" fill="'+accent+'" clip-path="url(#'+id+')"/>'
    +'<rect width="'+w+'" height="'+h+'" rx="8" fill="none" stroke="#e2e8f0"/>'
    +body+'</g>';
}
function svgLine(x,y,w,h){return '<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" fill="#cbd5e1"/>';}
function svgH(x1,y,x2){const w=Math.abs(x2-x1);return w<1?'':svgLine(Math.min(x1,x2),Math.round(y)-1,w,CONN_W);}
function svgV(x,y1,y2){const h=Math.abs(y2-y1);return h<1?'':svgLine(Math.round(x)-1,Math.min(y1,y2),CONN_W,h);}
function buildSvg(){
  const L=layout(),map=L.map,cW=L.cW,cH=L.cH,busY=L.busY,colXs=L.colXs;
  const out=[];svgClip=0;
  const sys=map[DATA.id];
  if(sys&&DATA.subsystems.length){
    const sysCx=sys.x+SYS_W/2;
    out.push(svgV(sysCx,sys.y+SYS_H,busY));
    const subCxs=DATA.subsystems.map(function(_,i){return colXs[i]+SUB_W/2;});
    const bl=Math.min.apply(null,subCxs.concat([sysCx])),br=Math.max.apply(null,subCxs.concat([sysCx]));
    if(bl<br)out.push(svgH(bl,busY,br));
  }
  DATA.subsystems.forEach(function(sub){
    const s=map[sub.id];if(!s)return;
    const isExp=expanded.has(sub.id);
    out.push(svgV(s.x+SUB_W/2,busY,s.y));
    let body=svgText(wrapLines(sub.name,SUB_W-24,14,1,true),14,26,14,17,'#334155',true,false)
      +svgText(wrapLines(sub.func||'',SUB_W-24,12,2,false),14,46,12,15,'#64748b',false,false)
      +'<text x="14" y="'+(SUB_H-12)+'" font-size="10" fill="#94a3b8">'+sub.failures.length+' FF '+(isExp?'▲':'▼')+'</text>';
    out.push(svgCard(s,SUB_W,SUB_H,'#3b82f6',body));
    if(!isExp||!sub.failures.length)return;
    const subMY=s.y+SUB_H/2,ffBX=s.x+SUB_W+H_GAP/2;
    const ffL=sub.failures.map(function(f){return map[f.id];}).filter(Boolean);
    if(!ffL.length)return;
    out.push(svgH(s.x+SUB_W,subMY,ffBX));
    const vt=Math.min(subMY,ffL[0].y+FF_H/2),vb=Math.max(subMY,ffL[ffL.length-1].y+FF_H/2);
    if(vt<vb)out.push(svgV(ffBX,vt,vb));
    sub.failures.forEach(function(fail){
      const f=map[fail.id];if(!f)return;
      const fExp=expanded.has(fail.id),ffMY=f.y+FF_H/2;
      out.push(svgH(ffBX,ffMY,f.x));
      let fb=svgText(wrapLines(fail.desc||'Unnamed',FF_W-20,12,2,true),12,22,12,15,'#334155',true,false)
        +'<text x="12" y="'+(FF_H-10)+'" font-size="10" fill="#94a3b8">'+fail.modes.length+' FM '+(fExp?'▲':'▼')+'</text>';
      out.push(svgCard(f,FF_W,FF_H,'#f59e0b',fb));
      if(!fExp||!fail.modes.length)return;
      const fmBX=f.x+FF_W+H_GAP/2;
      const fmL=fail.modes.map(function(m){return map[m.id];}).filter(Boolean);
      if(!fmL.length)return;
      out.push(svgH(f.x+FF_W,ffMY,fmBX));
      const ft=Math.min(ffMY,fmL[0].y+FM_H/2),fbm=Math.max(ffMY,fmL[fmL.length-1].y+FM_H/2);
      if(ft<fbm)out.push(svgV(fmBX,ft,fbm));
      fail.modes.forEach(function(mode){
        const m=map[mode.id];if(!m)return;
        out.push(svgH(fmBX,m.y+FM_H/2,m.x));
        let y=22;
        const ml=wrapLines(mode.mode||'Unnamed',FM_W-20,12,2,true);
        let mb=svgText(ml,12,y,12,14,'#334155',true,false);y+=ml.length*14;
        const ef=wrapLines(mode.effect||'',FM_W-20,10,1,true);
        if(ef.length){mb+=svgText(ef,12,y+10,10,12,'#ef4444',true,false);y+=14;}
        const ca=wrapLines(mode.cause||'',FM_W-20,10,1,false);
        if(ca.length){mb+=svgText(ca,12,y+10,10,12,'#64748b',false,true);y+=14;}
        const ac=wrapLines(combineMit(mode),FM_W-32,10,2,true);
        if(ac.length){
          const bh=ac.length*12+8;
          mb+='<rect x="10" y="'+(y+2)+'" width="'+(FM_W-22)+'" height="'+bh+'" rx="4" fill="#f0fdf4" stroke="#bbf7d0"/>'
            +svgText(ac,16,y+13,10,12,'#15803d',true,false);
          y+=bh+4;
        }
        const rv=rpnVal(mode);
        if(rv)mb+='<text x="12" y="'+Math.min(y+12,FM_H-8)+'" font-size="10" fill="#94a3b8">RPN: <tspan font-weight="700" fill="#475569">'+svgEsc(rv)+'</tspan></text>';
        out.push(svgCard(m,FM_W,FM_H,'#ef4444',mb));
      });
    });
  });
  const sysName=wrapLines(DATA.name,SYS_W-48,16,1,true),sysDesc=wrapLines(DATA.desc||'',SYS_W-48,12,2,false);
  const nameY=sysDesc.length?30:42;
  if(sys)out.push('<g transform="translate('+sys.x+','+sys.y+')"><rect width="'+SYS_W+'" height="'+SYS_H+'" rx="12" fill="#0f172a" stroke="#1e293b"/>'
    +sysName.map(function(l){return '<text x="'+(SYS_W/2)+'" y="'+nameY+'" font-size="16" font-weight="700" fill="#ffffff" text-anchor="middle">'+svgEsc(l)+'</text>';}).join('')
    +sysDesc.map(function(l,i){return '<text x="'+(SYS_W/2)+'" y="'+(nameY+18+i*15)+'" font-size="12" fill="#94a3b8" text-anchor="middle">'+svgEsc(l)+'</text>';}).join('')
    +'</g>');
  return '<svg xmlns="http://www.w3.org/2000/svg" width="'+cW+'" height="'+cH+'" viewBox="0 0 '+cW+' '+cH+'" font-family="Inter, system-ui, -apple-system, sans-serif"><rect width="100%" height="100%" fill="#f8fafc"/>'+out.join('')+'</svg>';
}
function downloadSvg(){
  const blob=new Blob([buildSvg()],{type:'image/svg+xml;charset=utf-8'});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(blob);
  a.download=(DATA.name||'FMECA_Map').replace(/ /g,'_')+'_Map.svg';
  a.click();
  setTimeout(function(){URL.revokeObjectURL(a.href);},1000);
}
render();
syncFitBtn();
<\/script>
</body>
</html>`;
        const blob = new Blob([html], { type: 'text/html' });
        const link = document.createElement('a');
        link.download = `${fileBase}.html`;
        link.href = URL.createObjectURL(blob);
        link.click();
        URL.revokeObjectURL(link.href);
    };

    const updateHeader = (k: keyof Project, v: any) => { setActiveProject(p => p ? touchProject({ ...p, [k]: v }) : p); };
    const updateSub = (id: string, k: keyof Subsystem, v: any) => { setActiveProject(p => p ? touchProject({ ...p, subsystems: p.subsystems.map(s => s.id === id ? { ...s, [k]: v } : s) }) : p); };
    const addSub = () => { setActiveProject(p => p ? touchProject({ ...p, subsystems: [...p.subsystems, {id: generateId(), name: "", func: "", specs: "", imageData: "", imageName: "", imageJson: "", showImageJson: false, failures: []}] }) : p); };
    const deleteSub = (id: string) => { if (!activeProject) return; ask("Delete Subsystem?", () => { setActiveProject(p => p ? touchProject({ ...p, subsystems: p.subsystems.filter(s => s.id !== id) }) : p ); }); };
    const toggleSub = (id: string) => { setActiveProject(p => p ? touchProject({ ...p, subsystems: p.subsystems.map(s => s.id === id ? { ...s, collapsed: !s.collapsed } : s) }) : p); };
    const handleSubImageUpload = (subId: string, file: File) => { if (!file || !activeProject) return; const reader = new FileReader(); reader.onload = (e) => { const result = e.target && e.target.result ? String(e.target.result) : ""; const base64 = result.includes(",") ? result.split(",")[1] : result; setActiveProject(p => p ? touchProject({ ...p, subsystems: p.subsystems.map(s => s.id === subId ? { ...s, imageData: base64, imageName: file.name || "image" } : s) }) : null); }; reader.readAsDataURL(file); };
    const analyzeSubImage = async (subId: string) => { if(!activeProject) return; const sub = activeProject.subsystems.find(s => s.id === subId); if (!sub || !sub.imageData) { alert("Upload image."); return; } if (!apiKey) { alert("API Key required."); return; } try { const raw = await AIService.analyzeImageForSubsystem(sub.imageData, apiKey, modelName); let clean = (raw || "").trim(); if (clean.startsWith("```")) clean = clean.replace(/^```[a-zA-Z]*\s*/m, "").replace(/```$/m, "").trim(); let specs = ""; try { const parsed = JSON.parse(clean); if (parsed && parsed.specs) specs = parsed.specs.trim(); } catch (e) {} setActiveProject(p => p ? touchProject({ ...p, subsystems: p.subsystems.map(s => s.id === subId ? { ...s, imageJson: clean, showImageJson: true, specs: specs || s.specs } : s) }) : null); } catch (e) { alert("Error: " + e); } };
    const toggleImageJson = (subId: string) => { if(activeProject) setActiveProject(p => p ? touchProject({ ...p, subsystems: p.subsystems.map(s => s.id === subId ? { ...s, showImageJson: !s.showImageJson } : s) }) : null); };
    const addFail = (sId: string) => { if(activeProject) setActiveProject(p => p ? touchProject({...p, subsystems: p.subsystems.map(s => s.id === sId ? {...s, failures: [...s.failures, {id: generateId(), desc: "", modes: []}]} : s)}) : null); };
    const updateFail = (sId: string, fId: string, v: string) => { if(activeProject) setActiveProject(p => p ? touchProject({...p, subsystems: p.subsystems.map(s => s.id === sId ? {...s, failures: s.failures.map(f => f.id === fId ? {...f, desc: v} : f)} : s)}) : null); };
    const deleteFail = (sId: string, fId: string) => {if (!activeProject) return; ask("Delete Failure?", () => {setActiveProject(p => p? touchProject({...p, subsystems: p.subsystems.map(s => s.id === sId ? { ...s, failures: s.failures.filter(f => f.id !== fId) } : s )}) : p ); }); };
    const toggleFail = (sId: string, fId: string) => { if(activeProject) setActiveProject(p => p ? touchProject({...p, subsystems: p.subsystems.map(s => s.id === sId ? {...s, failures: s.failures.map(f => f.id === fId ? {...f, collapsed: !f.collapsed} : f)} : s)}) : null); };
    const addMode = (sId: string, fId: string, data?: Mode) => { if(activeProject) setActiveProject(p => p ? touchProject({...p, subsystems: p.subsystems.map(s => s.id === sId ? {...s, failures: s.failures.map(f => f.id === fId ? {...f, collapsed: false, modes: [...f.modes, data || {id: generateId(), mode:"", effect:"", cause:"", currentControls:"", mitigation:"", rpn: blankRpn(), rpnStatus: "unscored"}]} : f)} : s)}) : null); };
    const updateMode = (sId: string, fId: string, mId: string, k: keyof Mode, v: any) => { if(activeProject) setActiveProject(p => p ? touchProject({...p, subsystems: p.subsystems.map(s => s.id === sId ? {...s, failures: s.failures.map(f => f.id === fId ? {...f, modes: f.modes.map(m => m.id === mId ? {...m, [k]: v, ...(k === 'rpn' ? { rpnStatus: hasCompleteRpn(v) ? "manual" : "unscored" } : {})} : m)} : f)} : s)}) : null); };
    const deleteMode = (sId: string, fId: string, mId: string) => {if (!activeProject) return; ask("Delete Mode?", () => {setActiveProject(p => p? touchProject({...p, subsystems: p.subsystems.map(s => s.id === sId? {...s, failures: s.failures.map(f => f.id === fId ? { ...f, modes: f.modes.filter(m => m.id !== mId) } : f ) }: s )}) : p ); }); };
    // const handleDragOver = (e: React.DragEvent) => e.preventDefault();
    const handleDrop=(e:React.DragEvent,dropIndex:number)=>{ e.preventDefault(); setDragId(null); setDragAllowed(null); };


    const handleDragStart = (e: React.DragEvent, i: number) => { setDragId(i); e.dataTransfer.setData('subIndex', String(i)); e.dataTransfer.effectAllowed='move'; };
    const handleDragEnd = () => { setDragId(null); setDragAllowed(null); };
     
    const moveItem = (arr:any[], from:number, to:number) => { const a=[...arr]; const [x]=a.splice(from,1); a.splice(to,0,x); return a; };

    const handleDragEnter = (i:number) => { 
    if(!activeProject) return; 
    if(dragId===null || dragId===i) return; 
    const newSubs = moveItem(activeProject.subsystems, dragId, i); 
    setActiveProject(p=>p? touchProject({ ...p, subsystems:newSubs }) : p); 
    setDragId(i); 
    };


    const aiScoreModeRpn = async (sId: any, fId: any, mId: any) => {
        try {
            if (!activeProject) return;
            if (!apiKey && aiProvider !== 'copilot') return alert("API Key required.");
            const sid = String(sId), fid = String(fId), mid = String(mId);
            const sub = activeProject.subsystems.find(s => String(s.id) === sid);
            const fail = sub?.failures.find(f => String(f.id) === fid);
            const mode = fail?.modes.find(m => String(m.id) === mid);
            if (!sub || !fail || !mode) return alert("RPN AI error: Mode not found");
            if (rpnBusy.has(mid) || subsystemLocked(sid)) return;
            setBusy(mid, true);
            const modeSystemContext = scopedSystemContext(sub.name || '', sub.specs || '', sub.func || '');
            const modeSystemModes = scopedSystemModes(sub.name || '', sub.specs || '', sub.func || '');
            const r = await AIService.evaluateRpnFromText({
                project: activeProject.name,
                subName: sub.name || "",
                subSpecs: sub.specs || "",
                subFunc: sub.func || "",
                failDesc: fail.desc || "",
                mode: mode.mode || "",
                effect: mode.effect || "",
                cause: mode.cause || "",
                currentControls: mode.currentControls || "",
                mitigation: mode.mitigation || "",
                key: apiKey,
                modelName,
                modeSource: aiSourceMode as any,
                refText: knowledgeForAI || "",
                aiProvider,
                azureEndpoint,
                systemContext: modeSystemContext,
                systemType,
                systemModes: modeSystemModes,
                powerAutomateUrl,
                sessionId: newConversationId()
            });
            setActiveProject(p => !p ? p : ({
                ...p,
                subsystems: p.subsystems.map(s => String(s.id) !== sid ? s : ({
                    ...s,
                    failures: s.failures.map(f => String(f.id) !== fid ? f : ({
                        ...f,
	                        modes: f.modes.map(m => String(m.id) !== mid ? m : ({
	                            ...m,
	                            rpn: { ...m.rpn, s: r.s, o: r.o, d: r.d },
	                            rpnStatus: "ai_scored",
		                            rpnBaseline: r.baseline || m.rpnBaseline,
		                            rpnImprovement: r.improvement || m.rpnImprovement,
		                            rpnReason: r.reason || m.rpnReason || ""
		                        }))
                    }))
                }))
            }));
        } catch(e: any) {
            console.error(e);
            alert("RPN AI error: " + (e?.message || e));
        } finally {
            setBusy(String(mId), false);
        }
    };


    const setBusy = (id: string, on: boolean) => setRpnBusy(prev => { const next = new Set(prev); on ? next.add(id) : next.delete(id); return next; });

    // A subsystem whose function still reads as its knowledge card wrote it takes
    // the card's rows, as MasterGen does: re-deriving them lets the model add
    // duties from the operating context to a subsystem that does not own them.
    // An edited function is the engineer's own wording and is decomposed afresh.
    const cardRowsFor = async (name: string, func: string, sessionId: string): Promise<BreakdownRow[] | null> => {
        if (aiSourceMode === 'ai') return null;
        const card = findCardSubsystem(knowledgeForAI, name);
        if (!card?.rows.length || (func.trim() && func.trim() !== card.func.trim())) return null;
        const rows: BreakdownRow[] = card.rows.map(r => ({ ...r, snippet: r.function, id: generateId() }));
        const open = rows.filter(r => !r.failureShape);
        if (open.length) {
            const shapes = await AIService.classifyFailureShapes({ subsystemName: name, subsystemSpecs: card.specs, rows: open, key: apiKey, modelName, aiProvider, azureEndpoint, powerAutomateUrl, sessionId });
            open.forEach((r, i) => { if (shapes[i].length) { r.failureShape = shapes[i][0]; r.failureShapes = shapes[i]; } });
        }
        return rows;
    };

    const redecomposeFunction = async (sId: string) => {
        const sub = activeProject?.subsystems.find(s => s.id === sId);
        if (!sub?.func?.trim() || (!apiKey && aiProvider !== 'copilot')) return;
        if (redecomposeBusy.has(sId) || subsystemLocked(sId)) return;
        setRedecomposeBusyFor(sId, true);
        try {
        const session = newConversationId();
        const rows: BreakdownRow[] = (await cardRowsFor(sub.name, sub.func, session)) ?? (await AIService.decomposeFunction(
            sub.func, sub.name, activeProject!.name,
            apiKey, modelName, aiProvider, azureEndpoint, powerAutomateUrl, '', 'detailed', sub.specs || '', session,
            siblingSubsystemNames(sId)
        )).map(r => ({ ...r, id: generateId() }));
        if (rows.length > 0) {
            setActiveProject(p => p ? touchProject({
                ...p,
                subsystems: p.subsystems.map(s => s.id !== sId ? s : {
                    ...s,
                    functionBreakdown: rows,
                    breakdownMatches: undefined,
                    funcHashAtBreakdown: String(sub.func || '').split('').reduce((h, c) => (Math.imul(31, h) + c.charCodeAt(0)) | 0, 0).toString(36),
                }),
            }) : null);
        }
        } finally {
            setRedecomposeBusyFor(sId, false);
        }
    };

    const runBreakdownMatch = async (sId: string) => {
        const sub = activeProject?.subsystems.find(s => s.id === sId);
        if (!sub?.functionBreakdown?.length || (!apiKey && aiProvider !== 'copilot')) return;
        if (matchBusy.has(sId) || subsystemLocked(sId)) return;
        setMatchBusyFor(sId, true);
        try {
            const matches = await AIService.matchFFsToBreakdown(
                sub.func, sub.name, activeProject!.name,
                sub.functionBreakdown,
                sub.failures.filter(f => f.desc).map(f => ({ id: f.id, desc: f.desc })),
                apiKey, modelName, aiProvider, azureEndpoint, powerAutomateUrl, '', newConversationId()
            );
            setActiveProject(p => p ? touchProject({
                ...p,
                subsystems: p.subsystems.map(s => s.id === sId ? { ...s, breakdownMatches: matches } : s)
            }) : null);
        } finally {
            setMatchBusyFor(sId, false);
        }
    };

    const generateFFForRow = async (sId: string, row: BreakdownRow) => {
        const sub = activeProject?.subsystems.find(s => s.id === sId);
        if (!sub || (!apiKey && aiProvider !== 'copilot')) return;
        if (rowGenBusy.has(row.id) || subsystemLocked(sId)) return;
        setRowGenBusyFor(row.id, true);
        try {
        const gen = await AIService.generateFFForRow(
            activeProject!.name, sub.name, sub.specs || '', sub.func,
            row.snippet || row.function, row.standard,
            // Only this row's existing failures. Passing the whole subsystem's told
            // the model to avoid failures belonging to other functions, which is how
            // a legitimate gap on this row got treated as already covered.
            sub.failures.filter(f => f.desc && f.sourceBreakdownRowId === row.id).map(f => f.desc),
            apiKey, modelName, aiProvider, azureEndpoint, powerAutomateUrl, '', newConversationId(),
            row.evidence || 'evident', row.standardParameters || []
        );
        const desc = gen.desc;
        if (desc?.trim()) {
            const newId = generateId();
            const tags = hybridSourceTags();
            setActiveProject(p => p ? touchProject({
                ...p,
                subsystems: p.subsystems.map(s => {
                    if (s.id !== sId) return s;
                    const prevMatches = s.breakdownMatches || [];
                    const hit = prevMatches.find(m => m.rowId === row.id);
                    const nextMatches = hit
                        ? prevMatches.map(m => m.rowId === row.id ? { ...m, failureIds: [...m.failureIds, newId] } : m)
                        : [...prevMatches, { rowId: row.id, failureIds: [newId] }];
                    return {
                        ...s,
                        // parameter and failedState travel with the failure: CoverageCheck keys
                        // on both, so a top-up saved without them never clears the gap chip
                        // that prompted the user to click in the first place.
                        failures: [...s.failures, { id: newId, desc: desc.trim(), modes: [], collapsed: false, sourceTags: tags, sourceBreakdownRowId: row.id, sourceSnippet: row.snippet || row.function, parameter: gen.parameter, failedState: gen.failedState }],
                        breakdownMatches: nextMatches,
                    };
                }),
            }) : null);
        }
        } finally {
            setRowGenBusyFor(row.id, false);
        }
    };

    const normalizeGeneratedMode = (m: any, tags?: string[]): Mode => ({
        ...m,
        id: m.id || generateId(),
        mode: m.mode || "",
        effect: m.effect || "",
        cause: m.cause || "",
        currentControls: m.currentControls || "",
        mitigation: m.mitigation || "",
        rpn: blankRpn(),
        rpnStatus: "unscored",
        sourceTags: tags
    });

    /**
     * Score a subsystem's freshly generated modes in one call.
     *
     * RPN used to be left to the robot button, one press per mode, because a
     * call per mode was unaffordable at the end of a generation. Batched, it is
     * one more step in a chain that now runs beside every other subsystem's, so
     * a generated FMECA arrives scored instead of blank.
     *
     * Modes come back keyed by id, and a mode the scorer did not return keeps
     * its unscored blank — an empty row a reviewer can see is better than a
     * number nothing stands behind.
     */
    const scoreGeneratedModes = async (args: {
        subName: string;
        subSpecs: string;
        subFunc: string;
        failures: Array<{ desc: string; modes: Mode[] }>;
        systemContext: string;
        sessionId?: string;
    }): Promise<Mode[][]> => {
        const { subName, subSpecs, subFunc, failures, systemContext, sessionId } = args;
        const flat = failures.flatMap(f => f.modes.map(m => ({
            modeId: m.id,
            failDesc: f.desc,
            mode: m.mode || '',
            effect: m.effect || '',
            cause: m.cause || '',
            currentControls: m.currentControls || '',
            mitigation: m.mitigation || ''
        })));
        if (!flat.length) return failures.map(f => f.modes);

        const scores = await AIService.evaluateRpnBatch({
            project: activeProject?.name || '',
            subName,
            subSpecs,
            subFunc,
            modes: flat,
            key: apiKey,
            modelName,
            modeSource: aiSourceMode as any,
            refText: knowledgeForAI,
            aiProvider,
            azureEndpoint,
            systemContext,
            systemType,
            systemModes: scopedSystemModes(subName, subSpecs, subFunc),
            powerAutomateUrl,
            sessionId
        });
        const byId = new Map(scores.map(r => [r.modeId, r]));
        return failures.map(f => f.modes.map(m => {
            const r = byId.get(m.id);
            if (!r) return m;
            return {
                ...m,
                rpn: { s: r.s, o: r.o, d: r.d },
                rpnStatus: "ai_scored" as const,
                rpnBaseline: r.baseline,
                rpnImprovement: r.improvement,
                rpnReason: r.reason || ''
            };
        }));
    };

    const autoGen = async (sId: string, name: string, specs: string, func: string) => {
        if (genBusy.has(sId)) return;
        // Auto-Fill is five calls in sequence. They share one conversation so the
        // agent keeps a coherent thread across the steps of this press, while
        // every other press runs beside it on a conversation of its own.
        const runSession = newConversationId();
        setGenBusyFor(sId, true);
        try {
        if (activeProject) {
            const sub = activeProject.subsystems.find(s => s.id === sId);
            if (!sub) return;
            const tags = hybridSourceTags();
            const existingFFs = sub.failures.map(f => f.desc).filter(Boolean);
            const modeSystemContext = scopedSystemContext(name, specs, func);
            const modeTags = hybridSourceTags(Boolean(modeSystemContext));
            let workingFunc = (func || '').trim();
            if (!workingFunc) {
                workingFunc = (await AIService.generate("Function", "", apiKey, modelName, aiSourceMode, knowledgeForAI, { project: activeProject.name, projectDescription: activeProject.desc, subsystem: name, specs, siblingSubsystems: siblingSubsystemNames(sId) }, aiProvider, azureEndpoint, '', powerAutomateUrl, runSession) || '').trim();
            }
            const siblings = siblingSubsystemNames(sId);
            const rows = workingFunc
                ? (await cardRowsFor(name, workingFunc, runSession)) ?? (await AIService.decomposeFunction(workingFunc, name, activeProject.name, apiKey, modelName, aiProvider, azureEndpoint, powerAutomateUrl, '', 'detailed', specs || '', runSession, siblings)).map(r => ({ ...r, id: generateId() }))
                : [];
            if (!rows.length) {
                alert("Auto-Fill could not decompose the function.");
                return;
            }
            const ffBatch = await AIService.generateFFsForBreakdownRows({
                systemName: activeProject.name,
                subsystemName: name,
                subsystemSpecs: specs,
                funcDesc: workingFunc,
                rows,
                existingFailures: existingFFs,
                key: apiKey,
                modelName,
                aiProvider,
                azureEndpoint,
                powerAutomateUrl,
                // The operating philosophy establishes duty and redundancy, which is
                // what decides whether a function's failure is found on demand.
                systemContext: modeSystemContext,
                sessionId: runSession,
                siblingSubsystems: siblings
            });
            if (ffBatch.rejected.length) {
                console.warn(`[Auto-Fill] ${ffBatch.rejected.length} functional failures were unusable and were dropped, not replaced.`, ffBatch.rejected);
            }
            const generatedFailures = ffBatch.failures.map(f => ({
                id: generateId(),
                desc: f.desc,
                modes: [] as Mode[],
                collapsed: false,
                sourceTags: tags,
                sourceBreakdownRowId: f.rowId,
                sourceSnippet: f.sourceSnippet || rows.find(r => r.id === f.rowId)?.snippet || '',
                failedState: f.failedState,
                parameter: f.parameter,
                needsReview: f.needsReview
            }));
            if (!generatedFailures.length) {
                alert("Auto-Fill generated no functional failures.");
                return;
            }
            const existingModes = sub.failures.flatMap(f => f.modes.map(m => m.mode)).filter(Boolean);
            const modeBatch = await AIService.generateModesForFailuresBatch({
                project: activeProject.name,
                subName: name,
                subSpecs: specs,
                subFunc: workingFunc,
                failures: generatedFailures.map(f => ({ id: f.id, desc: f.desc })),
                key: apiKey,
                modelName,
                mode: aiSourceMode,
                refText: knowledgeForAI,
                aiProvider,
                azureEndpoint,
                systemContext: scopedSystemContext(name, specs, workingFunc),
                checklistText,
                powerAutomateUrl,
                existingModes,
                sessionId: runSession
            });
            // Normalize before scoring: the batch scorer keys its answer on mode
            // ids, and ids are minted here.
            const modesByFailure = new Map(generatedFailures.map(f => [
                f.id,
                (modeBatch.failures.find(r => r.failureId === f.id)?.modes || []).map((m: any) => normalizeGeneratedMode(m, modeTags))
            ]));
            const scoredByFailure = await scoreGeneratedModes({
                subName: name,
                subSpecs: specs,
                subFunc: workingFunc,
                failures: generatedFailures.map(f => ({ desc: f.desc, modes: modesByFailure.get(f.id) || [] })),
                systemContext: modeSystemContext,
                sessionId: runSession
            });
            // Group by row, one entry per row. Emitting one entry per FAILURE -- which
            // this did -- gave a row with five failures five entries carrying one id
            // each, and every reader assumed the grouped shape and kept a single one.
            // The breakdown modal showed one failure per function while the failures
            // themselves were all present and correct in the tree. MasterGen already
            // grouped; only this path did not.
            const autoFillByRow = new Map<string, string[]>();
            generatedFailures.filter(f => f.sourceBreakdownRowId).forEach(f => {
                const rowId = f.sourceBreakdownRowId as string;
                if (!autoFillByRow.has(rowId)) autoFillByRow.set(rowId, []);
                autoFillByRow.get(rowId)!.push(f.id);
            });
            const breakdownMatches: BreakdownMatch[] = Array.from(autoFillByRow, ([rowId, failureIds]) => ({ rowId, failureIds }));
            setActiveProject(p => p ? touchProject({
                ...p,
                subsystems: p.subsystems.map(s => s.id !== sId ? s : {
                    ...s,
                    func: workingFunc || s.func,
                    functionBreakdown: rows,
                    breakdownMatches: [...(s.breakdownMatches || []), ...breakdownMatches],
                    funcHashAtBreakdown: workingFunc ? String(workingFunc).split('').reduce((h, c) => (Math.imul(31, h) + c.charCodeAt(0)) | 0, 0).toString(36) : s.funcHashAtBreakdown,
                    failures: [
                        ...s.failures,
                        ...generatedFailures.map((f: any, i: number) => ({
                            ...f,
                            modes: scoredByFailure[i] || modesByFailure.get(f.id) || []
                        }))
                    ]
                })
            }) : null);
        }
        } finally {
            setGenBusyFor(sId, false);
        }
    };
    const genModes = async (sId: string, fId: string, name: string, specs: string, func: string, failDesc: string) => {
        if (modeGenBusy.has(fId) || subsystemLocked(sId)) return;
        setModeGenBusyFor(fId, true);
        try {
        if (activeProject) {
            const existingModes = activeProject.subsystems.find(s => s.id === sId)?.failures.flatMap(f => f.modes.map(m => m.mode)).filter(Boolean) || [];
            const modes = await AIService.generateModesForFailure(failDesc, name, specs, func, activeProject.name, apiKey, modelName, aiSourceMode, knowledgeForAI, aiProvider, azureEndpoint, scopedSystemContext(name, specs, func), checklistText, powerAutomateUrl, existingModes, newConversationId());
            const tags = hybridSourceTags(Boolean(scopedSystemContext(name, specs, func)));
            if (modes) setActiveProject(p => p ? touchProject({
                ...p,
                subsystems: p.subsystems.map(s => s.id === sId ? {
                    ...s,
                    failures: s.failures.map(f => f.id === fId ? {
                        ...f,
                        collapsed: false,
                        modes: [...f.modes, ...modes.map(m => normalizeGeneratedMode(m, tags))]
                    } : f)
                } : s)
            }) : null);
        }
        } finally {
            setModeGenBusyFor(fId, false);
        }
    };
    const cancelMasterGen = () => {
        masterCancelRef.current = true;
        // Several subsystems are in flight, and each has to come back before its
        // worker sees the flag. Naming that is better than a message implying it
        // stops at the next one.
        setMasterProgress(prev => ({ ...prev, step: 'Cancelling — waiting for in-flight requests to return...' }));
    };

    const runMasterGen = async (knowledge: string) => {
        if (!apiKey && aiProvider !== 'copilot') return alert("API Key required.");
        if (!activeProject?.name) return alert("Enter System Name.");
        if ((activeProject.subsystems || []).length > 0) return alert("MasterGen is available only when the FMECA is empty. Delete all subsystems first.");

        masterCancelRef.current = false;
        // The opening "identify the subsystems" call gets its own conversation;
        // each subsystem worker below mints another, since the pool runs several
        // at a time and a shared id would put them back in a queue.
        const runSession = newConversationId();
        setLoadingMaster(true);
        setMasterProgress({ percent: 1, done: 0, total: 0, step: 'Identifying subsystems' });

        const issues: string[] = [];
        let wasCancelled = false;

        try {
            // A knowledge file written in subsystem-card layout already decided the
            // subsystems, their specs and their functions from the full documents.
            // Taking them as written avoids a second, disagreeing decision.
            const cardSubs = aiSourceMode !== 'ai' ? subsystemsFromKnowledge(knowledge) : [];
            const rawSubs = cardSubs.length
                ? cardSubs.map(s => ({ ...s, funcFromCard: true }))
                : await AIService.generateMasterStructure(activeProject.name, activeProject.desc, apiKey, modelName, aiSourceMode, knowledge, aiProvider, azureEndpoint, masterSystemContext, powerAutomateUrl, runSession);
            if (masterCancelRef.current) { wasCancelled = true; return; }
            if (!rawSubs || !Array.isArray(rawSubs) || rawSubs.length === 0) { alert("Generation failed."); return; }

            // No slice here — the same doctrine as the knowledge files. The operating
            // philosophy lives at the end of a Context field, so an 800-char cut removed
            // exactly the redundancy and duty statements the function generator needs.
            const projectContext = activeProject.desc
                ? `${activeProject.name}: ${activeProject.desc}`
                : activeProject.name;
            const tags = hybridSourceTags();
            // Six steps per subsystem: function, breakdown, functional failures,
            // failure modes, RPN, and the subsystem itself.
            const progressTotal = 1 + rawSubs.length * 6;
            let progressDone = 1;
            let subsDone = 0;
            const mark = (step: string, units = 0, subsystemFinished = false) => {
                progressDone += units;
                if (subsystemFinished) subsDone += 1;
                const percent = Math.min(99, Math.max(1, Math.round((progressDone / progressTotal) * 100)));
                setMasterProgress(prev => ({ percent: Math.max(prev.percent, percent), done: subsDone, total: rawSubs.length, step }));
            };
            mark('Subsystem skeleton ready');

            const runPool = async <T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> => {
                const results: R[] = new Array(items.length);
                let next = 0;
                await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
                    while (next < items.length && !masterCancelRef.current) {
                        const idx = next++;
                        results[idx] = await worker(items[idx]);
                    }
                }));
                return results;
            };

            const poolLimit = MASTERGEN_CONCURRENCY[aiProvider as AIProvider] ?? DEFAULT_MASTERGEN_CONCURRENCY;
            const completedSubs: any[] = await runPool(rawSubs, poolLimit, (async (s: any) => {
                if (masterCancelRef.current) return { ...s, cancelled: true, failures: [] };
                // This subsystem's own thread — its steps build on each other,
                // and it must not queue behind the other pool workers.
                const subSession = newConversationId();
                try {
                    mark('Generating functions');
                    const funcDesc = s.funcFromCard
                        ? s.func
                        : await AIService.generate("Function", "", apiKey, modelName, aiSourceMode, knowledge, { project: activeProject.name, projectDescription: activeProject.desc, subsystem: s.name, specs: s.specs, siblingSubsystems: rawSubs.filter((o: any) => o !== s).map((o: any) => (o.name || '').trim()).filter(Boolean) }, aiProvider, azureEndpoint, '', powerAutomateUrl, subSession);
                    if (masterCancelRef.current) return { ...s, cancelled: true, failures: [] };
                    const func = (funcDesc || s.func || '').trim();
                    mark('Functions ready', 1);

                    const subSiblings = rawSubs.filter((o: any) => o !== s).map((o: any) => (o.name || '').trim()).filter(Boolean);
                    let breakdown: BreakdownRow[] = [];
                    if (s.funcFromCard && s.rows?.length) {
                        // The card's function lines are the rows: each states one
                        // owned duty with its standard, so re-deriving them would
                        // only re-add duties other subsystems own.
                        breakdown = s.rows.map((r: any) => ({ ...r, snippet: r.function, id: generateId() }));
                        const open = breakdown.filter(r => !r.failureShape);
                        if (open.length) {
                            mark('Classifying failure shapes');
                            const shapes = await AIService.classifyFailureShapes({ subsystemName: s.name, subsystemSpecs: s.specs || '', rows: open, key: apiKey, modelName, aiProvider, azureEndpoint, powerAutomateUrl, sessionId: subSession });
                            open.forEach((r, i) => { if (shapes[i].length) { r.failureShape = shapes[i][0]; r.failureShapes = shapes[i]; } });
                        }
                    } else if (func) {
                        mark('Decomposing functions');
                        const rows = await AIService.decomposeFunction(func, s.name, projectContext, apiKey, modelName, aiProvider, azureEndpoint, powerAutomateUrl, '', 'detailed', s.specs || '', subSession, subSiblings);
                        if (masterCancelRef.current) return { ...s, cancelled: true, failures: [] };
                        breakdown = rows.map(r => ({ ...r, id: generateId() }));
                    }
                    if (masterCancelRef.current) return { ...s, cancelled: true, failures: [] };
                    mark('Function breakdowns ready', 1);

                    let failures: any[] = [];
                    let breakdownMatches: BreakdownMatch[] = [];
                    if (breakdown.length) {
                        mark('Generating functional failures');
                        const ffBatch = await AIService.generateFFsForBreakdownRows({
                            systemName: projectContext,
                            subsystemName: s.name,
                            subsystemSpecs: s.specs || '',
                            funcDesc: func,
                            rows: breakdown,
                            existingFailures: [],
                            key: apiKey,
                            modelName,
                            aiProvider,
                            azureEndpoint,
                            powerAutomateUrl,
                            // Duty and redundancy live in the project description, and this
                            // step is where they decide whether a failure is found on demand.
                            systemContext: masterSystemContext,
                            sessionId: subSession,
                            siblingSubsystems: subSiblings
                        });
                        if (ffBatch.rejected.length) {
                            issues.push(`${s.name}: ${ffBatch.rejected.length} functional failures were unusable and were dropped`);
                        }
                        failures = ffBatch.failures.map(f => ({
                            id: generateId(),
                            desc: f.desc,
                            modes: [] as Mode[],
                            sourceTags: tags,
                            sourceBreakdownRowId: f.rowId,
                            sourceSnippet: f.sourceSnippet || breakdown.find(r => r.id === f.rowId)?.snippet || '',
                            failedState: f.failedState,
                            parameter: f.parameter,
                            needsReview: f.needsReview
                        }));
                        // One row now yields several failed states, so group by row instead
                        // of emitting a separate match per failure.
                        const byRow = new Map<string, string[]>();
                        failures.filter(f => f.sourceBreakdownRowId).forEach(f => {
                            const rowId = f.sourceBreakdownRowId as string;
                            if (!byRow.has(rowId)) byRow.set(rowId, []);
                            byRow.get(rowId)!.push(f.id);
                        });
                        breakdownMatches = Array.from(byRow, ([rowId, failureIds]) => ({ rowId, failureIds }));
                    }
                    if (masterCancelRef.current) return { ...s, cancelled: true, failures: [] };
                    if (failures.length === 0) issues.push(`${s.name}: no functional failures generated`);
                    mark('Functional failures ready', 1);

                    let subModeSystemContext = '';
                    if (failures.length) {
                        mark('Generating failure modes');
                        subModeSystemContext = scopedSystemContext(s.name, s.specs || '', func);
                        const subModeTags = hybridSourceTags(Boolean(subModeSystemContext));
                        const modeBatch = await AIService.generateModesForFailuresBatch({
                            project: projectContext,
                            subName: s.name,
                            subSpecs: s.specs || '',
                            subFunc: func,
                            failures: failures.map(f => ({ id: f.id, desc: f.desc })),
                            key: apiKey,
                            modelName,
                            mode: aiSourceMode,
                            refText: knowledge,
                            aiProvider,
                            azureEndpoint,
                            systemContext: subModeSystemContext,
                            checklistText,
                            powerAutomateUrl,
                            existingModes: [],
                            sessionId: subSession
                        });
                        const modesByFailure = new Map(modeBatch.failures.map(f => [f.failureId, f.modes || []]));
                        failures = failures.map(f => ({
                            ...f,
                            modes: (modesByFailure.get(f.id) || []).map((m: any) => normalizeGeneratedMode(m, subModeTags))
                        }));
                        failures.forEach(f => { if (!f.modes.length) issues.push(`${s.name} / "${String(f.desc || '').slice(0, 60)}": no failure modes generated`); });
                    }
                    if (masterCancelRef.current) return { ...s, cancelled: true, failures: [] };
                    mark('Failure modes ready', 1);

                    const modeCount = failures.reduce((n, f) => n + (f.modes?.length || 0), 0);
                    if (modeCount) {
                        mark('Scoring RPN');
                        const scored = await scoreGeneratedModes({
                            subName: s.name,
                            subSpecs: s.specs || '',
                            subFunc: func,
                            failures: failures.map(f => ({ desc: f.desc, modes: f.modes as Mode[] })),
                            systemContext: subModeSystemContext,
                            sessionId: subSession
                        });
                        failures = failures.map((f, i) => ({ ...f, modes: scored[i] || f.modes }));
                        const unscored = failures.reduce((n, f) => n + (f.modes as Mode[]).filter(m => m.rpnStatus !== 'ai_scored').length, 0);
                        if (unscored) issues.push(`${s.name}: ${unscored} of ${modeCount} failure mode(s) left unscored — use the RPN robot on those rows`);
                    }
                    mark('RPN ready', 1);
                    mark('Subsystem complete', 1, true);

                    return { ...s, func, breakdown, breakdownMatches, failures, sourceTags: tags };
                } catch (e: any) {
                    if (!masterCancelRef.current) issues.push(`${s.name}: ${e?.message || e}`);
                    return { ...s, func: s.func || '', breakdown: [], failures: [] };
                }
            }));

            if (masterCancelRef.current) { wasCancelled = true; return; }

            const newSubs = completedSubs.filter(s => !s?.cancelled).map(s => ({
                id: generateId(), name: s.name, specs: s.specs, func: s.func,
                imageData: "", imageName: "", imageJson: "", showImageJson: false,
                sourceTags: tags,
                functionBreakdown: s.breakdown?.length ? s.breakdown : undefined,
                breakdownMatches: s.breakdownMatches?.length ? s.breakdownMatches : undefined,
                funcHashAtBreakdown: s.breakdown?.length ? String(s.func || '').split('').reduce((h: number, c: string) => (Math.imul(31, h) + c.charCodeAt(0)) | 0, 0).toString(36) : undefined,
                failures: (s.failures || []).map((f: any) => ({
                    id: f.id || generateId(), desc: f.desc, sourceTags: f.sourceTags, sourceBreakdownRowId: f.sourceBreakdownRowId, sourceSnippet: f.sourceSnippet,
                    // Scores arrive with the modes now. A mode the batch scorer
                    // skipped still falls back to a blank, so an unscored row
                    // stays visibly unscored rather than inheriting a neighbour.
                    modes: (f.modes || []).map((m: any) => ({
                        id: m.id || generateId(),
                        mode: m.mode,
                        effect: m.effect,
                        cause: m.cause,
                        currentControls: m.currentControls || "",
                        mitigation: m.mitigation,
                        rpn: m.rpn && hasCompleteRpn(m.rpn) ? m.rpn : blankRpn(),
                        rpnStatus: m.rpnStatus === 'ai_scored' && hasCompleteRpn(m.rpn) ? "ai_scored" : "unscored",
                        rpnBaseline: m.rpnBaseline,
                        rpnImprovement: m.rpnImprovement,
                        rpnReason: m.rpnReason || "",
                        sourceTags: m.sourceTags
                    }))
                }))
            }));
            setActiveProject(p => p ? (p.subsystems.length === 0 ? touchProject({ ...p, subsystems: newSubs }) : p) : null);
            setMasterProgress(prev => ({ percent: 100, done: prev.total, total: prev.total, step: 'Complete' }));
            if (issues.length > 0) alert(`Master generation finished with issues:\n${issues.join('\n')}`);
        } catch (e: any) {
            alert("Master generation failed: " + (e?.message || e));
        } finally {
            if (wasCancelled) {
                setMasterProgress({ percent: 0, done: 0, total: 0, step: 'Cancelled' });
            }
            setLoadingMaster(false);
            masterCancelRef.current = false;
        }
    };

    // Before MasterGen reads a knowledge file's subsystem cards, the engineer
    // reviews what the extraction agent may have dropped or misfiled
    // (services/CardReview.ts). Decisions are kept on the project, so a rerun
    // asks only about flags it has not seen.
    const [cardReview, setCardReview] = useState<{ text: string; flags: ReviewFlag[]; suggested: Set<string> } | null>(null);
    const [reviewing, setReviewing] = useState(false);
    // The model's suggestions for one knowledge text: closing the review and
    // reopening it must not spend another call on the same file.
    const lastReviewRef = useRef<{ text: string; flags: ReviewFlag[]; suggested: Set<string> } | null>(null);

    const masterGen = async () => {
        if (!apiKey && aiProvider !== 'copilot') return alert("API Key required.");
        if (!activeProject?.name) return alert("Enter System Name.");
        if ((activeProject.subsystems || []).length > 0) return alert("MasterGen is available only when the FMECA is empty. Delete all subsystems first.");
        const text = globalFileText;
        const flags = aiSourceMode !== 'ai' && subsystemsFromKnowledge(text).length ? reviewKnowledge(text) : [];
        if (!flags.length) return runMasterGen(text);

        if (lastReviewRef.current?.text === text) return setCardReview(lastReviewRef.current);
        setReviewing(true);
        try {
            const picks = await AIService.selectMissingDuties({ cards: dutyCandidates(text, flags), key: apiKey, modelName, aiProvider, azureEndpoint, powerAutomateUrl, sessionId: newConversationId() });
            const byId = new Map(picks.map(p => [p.id, p.cls]));
            const withClass = flags.map(f => f.kind === 'uncovered' && byId.has(f.id) ? { ...f, suggestedClass: byId.get(f.id) } : f);
            const saved = activeProject.cardReview || {};
            const pending = withClass.filter(f => (f.kind === 'foreign' || byId.has(f.id)) && !isDecided(f, saved));
            if (!pending.length) return runMasterGen(applyReview(text, withClass, saved));
            lastReviewRef.current = { text, flags: withClass, suggested: new Set(byId.keys()) };
            setCardReview(lastReviewRef.current);
        } finally {
            setReviewing(false);
        }
    };

    const downloadCorrectedKnowledge = (text: string, flags: ReviewFlag[], decisions: Record<string, ReviewDecision>) => {
        const blob = new Blob([applyReview(text, flags, decisions)], { type: 'text/plain' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = (globalFileName || 'knowledge.txt').replace(/(\.txt)?$/i, '_reviewed.txt');
        a.click();
        URL.revokeObjectURL(a.href);
    };

    const injectLib = (item: LibraryItem) => { if(!activeProject) return; if(activeProject.subsystems.length === 0) return alert("Add Subsystem"); let targetSubId = activeSubId || activeProject.subsystems[0].id; const targetIndex = activeProject.subsystems.findIndex(s => s.id === targetSubId); if(targetIndex === -1) return; const nm: Mode = {id: generateId(), mode: item.mode, effect: item.effect || "", cause: item.cause, currentControls: "", mitigation: item.task, rpn: blankRpn(), rpnStatus: "unscored"}; const nf: Failure = {id: generateId(), desc: item.fail || `Failure`, modes: [nm]}; const newSubs = [...activeProject.subsystems]; newSubs[targetIndex] = {...newSubs[targetIndex], failures: [...newSubs[targetIndex].failures, nf]}; setActiveProject({...activeProject, subsystems: newSubs}); };
    const getRpnColor = (r: number | "") => r === "" ? "bg-slate-100 text-slate-500" : r >= 100 ? "bg-red-100 text-red-800" : r >= 40 ? "bg-yellow-100 text-yellow-800" : "bg-green-100 text-green-800";
    const getSubRowSpan = (sub: Subsystem) => { if (sub.failures.length === 0) return 1; return sub.failures.reduce((acc, f) => acc + (f.modes.length || 1), 0); };
    const getFailRowSpan = (fail: Failure) => fail.modes.length || 1;

    return (
        <div className="h-screen flex flex-col font-sans text-slate-700 bg-slate-50">
            <header className="h-14 bg-slate-900 text-white flex items-center justify-between px-6 shadow-md shrink-0 z-20">
                <div className="flex items-center gap-2 cursor-pointer" onClick={() => { if(view==='editor') closeEditor(); }}>
                    <img src="icon-512.png" className="w-12 h-12 rounded" alt="FMECA Studio"/><span className="font-bold">FMECA Studio</span>{activeProject && <span className="text-xs text-slate-400 ml-2 animate-pulse">• Auto-saved</span>}
                </div>
                {view === 'editor' && activeProject && (
                    <div className="flex items-center gap-2">
                        <div className={`flex items-center gap-2 overflow-hidden transition-all duration-300 ease-in-out ${showToolbar ? 'max-w-[500px] opacity-100 mr-2' : 'max-w-0 opacity-0'}`}>
                            <button onClick={() => setShowRPN(!showRPN)} className={`px-3 py-1 rounded text-xs font-bold whitespace-nowrap ${showRPN?'bg-green-600':'bg-slate-700'}`}>RPN</button>
                            <button onClick={downloadExcel} className="text-xs font-bold bg-green-700 px-3 py-1 rounded flex items-center gap-1 hover:bg-green-600 whitespace-nowrap"><Icon name="excel"/> Download</button>
                            <button onClick={exportJSON} className="text-xs font-bold bg-slate-800 px-3 py-1 rounded border border-slate-600 flex gap-1 items-center whitespace-nowrap"><Icon name="code"/> Export</button>
                            <button onClick={openRegisterModal} title={(activeProject as any).rcmRegister ? "Published — click to publish again (creates a new row)" : "Publish to RCM Register"} className="text-xs font-bold bg-slate-800 px-3 py-1 rounded border border-slate-600 flex gap-1 items-center whitespace-nowrap"><Icon name="upload"/> {(activeProject as any).rcmRegister?.rcmInternalNumber || 'Register'}</button>
                            <button onClick={() => setShowLib(!showLib)} className="text-xs font-bold bg-slate-800 px-3 py-1 rounded border border-slate-600 whitespace-nowrap">Library</button>
                        </div>
                        <button onClick={() => setShowToolbar(!showToolbar)} className="text-slate-400 hover:text-white transition p-2 bg-slate-800 rounded hover:bg-slate-700" title="Tools">
                            <Icon name={showToolbar ? "chevronRight" : "gear"} className="w-5 h-5" />
                        </button>
                        <div className="flex bg-slate-800 rounded p-1">
                            <button onClick={() => setTab('build')} className={`px-3 py-1 rounded text-xs font-bold ${tab==='build'?'bg-brand-600':'text-slate-400'}`}>Build</button>
                            <button onClick={() => setTab('viewTable')} className={`px-3 py-1 rounded text-xs font-bold ${tab==='viewTable'?'bg-brand-600':'text-slate-400'}`}>Table</button>
                            <button onClick={() => setTab('map')} className={`px-3 py-1 rounded text-xs font-bold ${tab==='map'?'bg-brand-600':'text-slate-400'}`}>Map</button>
                        </div>
                        <button onClick={closeEditor} className="text-xs font-bold text-slate-400 hover:text-white ml-2 flex items-center gap-1"><Icon name="arrowLeft"/> Exit</button>
                    </div>
                )}
            </header>
             {confirmBox.run && (
  <div className="fixed inset-0 z-[9999] bg-black/40 grid place-items-center" onMouseDown={closeAsk}>
    <div className="bg-white rounded-xl p-4 w-[92vw] max-w-sm border" onMouseDown={(e)=>e.stopPropagation()}>
      <div className="text-sm text-slate-700">{confirmBox.msg}</div>
      <div className="mt-4 flex justify-end gap-2">
        <button className="px-3 py-2 text-sm border rounded-lg" onClick={closeAsk}>Cancel</button>
        <button ref={confirmBtnRef} autoFocus className="px-3 py-2 text-sm bg-red-600 text-white rounded-lg focus:outline-none focus:ring-2 focus:ring-red-400 focus:ring-offset-1"
          onClick={() => { const fn = confirmBox.run; closeAsk(); fn?.(); }}>
          {confirmBox.okLabel || 'Delete'}
        </button>
      </div>
    </div>
  </div>
)}    
            {mapExportAsk.open && (
  <div className="fixed inset-0 z-[9999] bg-black/40 grid place-items-center" onMouseDown={() => setMapExportAsk(a => ({ ...a, open: false }))}>
    <div role="dialog" aria-modal="true" aria-labelledby="map-export-title" className="bg-white rounded-xl p-4 w-[92vw] max-w-sm border" onMouseDown={(e)=>e.stopPropagation()}>
      <div id="map-export-title" className="text-sm font-semibold text-slate-900">Download interactive map</div>
      <div className="text-sm text-slate-700 mt-1">Saves the map as a standalone HTML file that opens in any browser.</div>
      <label className="mt-4 flex items-start gap-2 cursor-pointer select-none">
        <input
          type="checkbox"
          className="mt-0.5 w-4 h-4 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
          checked={mapExportAsk.reviewNotes}
          onChange={e => setMapExportAsk(a => ({ ...a, reviewNotes: e.target.checked }))}
        />
        <span>
          <span className="block text-sm font-medium text-slate-700">Add review notes</span>
          <span className="block text-xs text-slate-400 mt-0.5">Puts a note icon on every card. Reviewers can pin a sticky note to any card and save a copy with their notes.</span>
        </span>
      </label>
      <div className="mt-4 flex justify-end gap-2">
        <button className="px-3 py-2 text-sm border rounded-lg" onClick={() => setMapExportAsk(a => ({ ...a, open: false }))}>Cancel</button>
        <button
          ref={mapExportGoRef}
          data-map-export-go="1"
          autoFocus
          className="px-3 py-2 text-sm bg-brand-600 text-white rounded-lg hover:bg-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-1"
          onClick={() => { const notes = mapExportAsk.reviewNotes; setMapExportAsk({ open: false, reviewNotes: notes }); downloadInteractiveMap(notes); }}>
          Download
        </button>
      </div>
    </div>
  </div>
)}
            {activeProject && enableChatbot && view === 'editor' && (
  <Chatbot
    activeProject={activeProject}
	    apiKey={apiKey}
	    modelName={modelName}
	    responseStyle={chatbotStyle}
	    aiProvider={aiProvider}
	    azureEndpoint={azureEndpoint}
	    systemContext={systemContext}
	    powerAutomateUrl={powerAutomateUrl}
	    referenceFileText={knowledgeForAI}
	    referenceFileName={globalFileName}
	    checklistText={checklistText}
	    checklistFileName={checklistFileName}
	  />
)}

            {view === 'dashboard' && (
                <div className="flex-1 p-10 overflow-y-auto flex flex-col">
                    <div className="max-w-5xl mx-auto w-full flex-1">
                        <div className="flex justify-between items-end mb-8">
                            <div><h1 className="text-3xl font-bold text-slate-900">FMECA Studio</h1><div className="mt-3 flex gap-2 text-xs"><button onClick={() => setDashboardTab('projects')} className={`px-3 py-1 rounded-full border font-semibold ` + (dashboardTab === 'projects' ? 'bg-slate-900 text-white border-slate-900' : 'bg-slate-100 text-slate-600 border-slate-300')}>Projects</button><button onClick={() => setDashboardTab('settings')} className={`px-3 py-1 rounded-full border font-semibold ` + (dashboardTab === 'settings' ? 'bg-slate-900 text-white border-slate-900' : 'bg-slate-100 text-slate-600 border-slate-300')}>Settings</button></div></div>
                            {dashboardTab === 'projects' && (<div className="flex gap-2"><button onClick={() => setShowImportPicker(true)} className="bg-white border text-slate-600 px-4 py-2 rounded font-bold flex gap-2 hover:bg-slate-50"><Icon name="upload" /> Import</button><button onClick={createProject} className="bg-slate-900 text-white px-4 py-2 rounded font-bold flex gap-2"><Icon name="plus" /> New</button><input ref={importInputRef} type="file" accept=".json" multiple className="hidden" onChange={importJSON}/></div>)}
                        </div>
                        {dashboardTab === 'projects' ? (
                            <div className="grid md:grid-cols-3 gap-6 mb-12">
                                {projects.map(p => (
                                    <div key={p.id} onClick={() => { setActiveProject(p); setView('editor'); }} className="bg-white p-6 rounded shadow hover:shadow-lg cursor-pointer relative group">
                                        <button onClick={(e) => deleteProject(p.id, e)} className="absolute top-4 right-4 text-slate-300 hover:text-red-500 transition z-10 p-1"><Icon name="trash"/></button>
                                        <h3 className="font-bold text-lg">{p.name}</h3><p className="text-sm text-slate-500 mt-1 line-clamp-2">{p.desc || "No description."}</p><div className="mt-4 flex justify-between items-center text-xs text-slate-400"><span>Created: {fmtDate((p as any).createdAt)}</span><span>Updated: {fmtDate((p as any).updatedAt)}</span></div>
                                    </div>
                                ))}
                            </div>
                        ) : (
                            <>
                                <div className="bg-white p-6 rounded border max-w-xl">
                                    <h2 className="text-lg font-semibold mb-4">OXY Connection</h2>
                                    <div className="space-y-3">
                                        <div>
                                            <label className="block text-xs font-semibold text-slate-500 mb-1">OXY Connection Flow URL</label>
                                            <input type="password" value={aiRouterUrl} onChange={e => setAiRouterUrl(e.target.value)} className="w-full border border-slate-200 rounded px-3 py-2 text-sm font-mono outline-none focus:border-brand-500" placeholder="https://..."/>
                                            <p className="text-xs text-slate-400 mt-1">One URL for all OXY flows.</p>
                                        </div>
                                        <div>
                                            <label className="block text-xs font-semibold text-slate-500 mb-1">AI mode</label>
                                            <div className="inline-flex rounded border border-slate-200 p-0.5 bg-slate-50">
                                                {(['standard', 'expert'] as const).map(mode => (
                                                    <button key={mode} type="button" onClick={() => setAiMode(mode)}
                                                        className={`px-4 py-1.5 rounded text-sm font-semibold transition ${aiMode === mode ? 'bg-white shadow-sm text-slate-900' : 'text-slate-500 hover:text-slate-800'}`}>
                                                        {mode === 'standard' ? 'Standard' : 'Expert'}
                                                    </button>
                                                ))}
                                            </div>
                                            <p className="text-xs text-slate-400 mt-1">
                                                {aiMode === 'standard'
                                                    ? 'Standard is the default and can see attachments.'
                                                    : 'Expert runs on the latest frontier models and uses more quota. Attachments and citation reads still use Standard.'}
                                            </p>
                                        </div>
                                        <div>
                                            <label className="block text-xs font-semibold text-slate-500 mb-1">Default engineer email</label>
                                            <input type="text" value={engineerEmail} onChange={e => setEngineerEmail(e.target.value)} className="w-full border border-slate-200 rounded px-3 py-2 text-sm font-mono outline-none focus:border-brand-500" placeholder="name@company.com"/>
                                        </div>
                                    </div>
                                </div>
                                <div className="bg-white p-6 rounded border max-w-xl mt-4">
                                    <h2 className="text-lg font-semibold mb-1">Attachments storage</h2>
                                    {inTeams ? (
                                        <p className="text-xs text-slate-500">FMECA Studio is running inside Teams, which blocks local folders, so attachments are kept in SharePoint through the OXY Connection Flow.</p>
                                    ) : (
                                        <>
                                            <p className="text-xs text-slate-500 mb-4">Where each project's reference files are kept. Inside Teams it is always SharePoint.</p>
                                            <div className="flex gap-1 bg-slate-100 p-1 rounded w-fit" role="radiogroup" aria-label="Attachments storage">
                                                {([['sharepoint', 'SharePoint'], ['local', 'Local folder']] as const).map(([value, label]) => (
                                                    <button key={value} role="radio" aria-checked={attachmentStorage === value} onClick={() => setAttachmentStorage(value)}
                                                        className={`px-3 py-1.5 rounded text-xs font-bold transition ${attachmentStorage === value ? 'bg-brand-600 text-white shadow' : 'text-slate-500 hover:text-slate-700 hover:bg-white'}`}>{label}</button>
                                                ))}
                                            </div>
                                            <p className="text-xs text-slate-400 mt-2">{attachmentStorage === 'sharepoint'
                                                ? 'Same files in the browser and in Teams. Needs the OXY Connection Flow URL above.'
                                                : 'A folder on this computer, as before. Inside Reliability Shell it opens a helper window. Not available in Teams.'}</p>
                                        </>
                                    )}
                                </div>
                                {/* Production offers Copilot only, through the OXY Connection Flow URL: nothing to choose. */}
                                {VISIBLE_PROVIDERS.length > 1 && (
                                <div className="bg-white p-6 rounded border max-w-xl mt-4">
                                    <h2 className="text-lg font-semibold mb-4">AI Provider</h2>
                                    <div className="flex flex-wrap gap-1 bg-slate-100 p-1 rounded mb-5">
                                        {VISIBLE_PROVIDERS.map(p => (
                                            <button key={p} onClick={() => { setAiProvider(p); setModelName(DEFAULT_MODELS[p]); }} className={`px-3 py-1.5 rounded text-xs font-bold transition ${aiProvider === p ? 'bg-brand-600 text-white shadow' : 'text-slate-500 hover:text-slate-700 hover:bg-white'}`}>{PROVIDER_LABELS[p]}</button>
                                        ))}
                                    </div>
                                    <div className="space-y-3">
                                        {aiProvider !== 'copilot' && (
                                        <div>
                                            <label className="block text-xs font-semibold text-slate-500 mb-1">API Key</label>
                                            <input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} className="w-full border border-slate-200 rounded px-3 py-2 text-sm font-mono outline-none focus:border-brand-500" placeholder={API_KEY_PLACEHOLDERS[aiProvider]}/>
                                        </div>
                                        )}
                                        {aiProvider === 'azure' && (
                                            <div>
                                                <label className="block text-xs font-semibold text-slate-500 mb-1">Azure Endpoint</label>
                                                <input type="text" value={azureEndpoint} onChange={e => setAzureEndpoint(e.target.value)} className="w-full border border-slate-200 rounded px-3 py-2 text-sm font-mono outline-none focus:border-brand-500" placeholder="https://your-resource.openai.azure.com"/>
                                            </div>
                                        )}
                                        {aiProvider === 'copilot' ? (
                                            <p className="text-xs text-slate-400 mt-1">Copilot runs through the OXY Connection Flow URL. Model selection is managed by Copilot Studio.</p>
                                        ) : aiProvider === 'azure' ? (
                                            <div>
                                                <label className="block text-xs font-semibold text-slate-500 mb-1">Deployment Name</label>
                                                <input type="text" value={modelName} onChange={e => setModelName(e.target.value)} className="w-full border border-slate-200 rounded px-3 py-2 text-sm font-mono outline-none focus:border-brand-500" placeholder="your-deployment-name"/>
                                            </div>
                                        ) : (
                                            <div>
                                                <div className="flex items-center justify-between mb-1">
                                                    <label className="block text-xs font-semibold text-slate-500">Model</label>
                                                    {(FETCHABLE_PROVIDERS as readonly string[]).includes(aiProvider) && (
                                                        <div className="flex items-center gap-2">
                                                            {liveModels[aiProvider] && (
                                                                <span className="text-[10px] text-slate-400">
                                                                    Updated {new Date(liveModels[aiProvider].fetchedAt).toLocaleDateString()}
                                                                </span>
                                                            )}
                                                            <button
                                                                onClick={() => doFetchModels(aiProvider as FetchableProvider, apiKey)}
                                                                disabled={modelsFetching || !apiKey}
                                                                title="Refresh model list from provider"
                                                                className="flex items-center gap-1 text-xs text-brand-600 hover:text-brand-700 disabled:text-slate-300 disabled:cursor-not-allowed transition"
                                                            >
                                                                {modelsFetching ? (
                                                                    <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><circle cx="12" cy="12" r="10" strokeOpacity=".25"/><path d="M12 2a10 10 0 0 1 10 10" /></svg>
                                                                ) : (
                                                                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><path d="M4 4v5h5M20 20v-5h-5"/><path d="M4 9a9 9 0 0 1 15-3M20 15a9 9 0 0 1-15 3"/></svg>
                                                                )}
                                                                <span>{modelsFetching ? 'Fetching…' : 'Refresh'}</span>
                                                            </button>
                                                        </div>
                                                    )}
                                                </div>
                                                <ModelSelector
                                                    value={modelName}
                                                    onChange={setModelName}
                                                    liveModels={liveModels[aiProvider] || null}
                                                    fallbackModels={PROVIDER_MODELS[aiProvider] || []}
                                                    provider={aiProvider}
                                                />
                                            </div>
                                        )}
                                    </div>
                                </div>
                                )}
                                <div className="bg-white p-6 rounded border max-w-xl mt-4">
                                    <h2 className="text-lg font-semibold mb-4">Send files to agent</h2>
                                    <div className="space-y-2">
                                        {([
                                            {
                                                value: 'text' as SendFilesMode,
                                                label: 'Text Only',
                                                desc: 'Only the extracted text of a PDF, Word or text file travels, inside the prompt. The agent answers from it and quotes it back, and those quotes become the citations. A scan, a photo or a drawing has no text, so nothing is sent for it.',
                                            },
                                            {
                                                value: 'all' as SendFilesMode,
                                                label: 'All Files',
                                                desc: 'The file itself travels: pages as images for any provider with a vision channel, and the original document for Copilot, which opens it directly. Needed for scans and drawings.',
                                            },
                                        ]).map(option => (
                                            <label key={option.value}
                                                className={`block rounded border p-3 cursor-pointer transition ${sendFilesMode === option.value ? 'border-brand-500 ring-2 ring-brand-100 bg-brand-50' : 'border-slate-200 hover:bg-slate-50'}`}>
                                                <div className="flex items-center gap-2">
                                                    <input type="radio" name="send-files" value={option.value}
                                                        checked={sendFilesMode === option.value}
                                                        onChange={() => setSendFilesMode(option.value)}
                                                        className="w-4 h-4 text-brand-600 focus:ring-brand-500"/>
                                                    <span className="text-sm font-bold text-slate-700">{option.label}</span>
                                                </div>
                                                <p className="text-xs text-slate-500 mt-1 ml-6">{option.desc}</p>
                                            </label>
                                        ))}
                                    </div>
                                    {/* Only the Copilot flow keeps state between calls, so only it can be
                                        told about a file once. Saying so beats implying savings that the
                                        stateless HTTP APIs cannot give. */}
                                    <p className="text-xs text-slate-400 mt-3">
                                        {aiProvider === 'copilot'
                                            ? 'Files are uploaded once per conversation and reused for later questions. The conversation is renewed after 25 minutes idle, or as soon as the agent shows it has lost the thread, and the files go again then.'
                                            : 'This provider has no file channel and keeps no state between calls, so in All Files mode the pages ride as images on every question.'}
                                    </p>
                                </div>
                                <div className="bg-white p-6 rounded border max-w-xl mt-4">
                                    <h2 className="text-lg font-semibold mb-4">FMECA Generation</h2>
                                    <p className="text-xs text-slate-500">
                                        MasterGen and Auto-Fill run the same five steps for every subsystem: function, function breakdown, functional failures, failure modes, then RPN. Each step feeds the next, so they stay in order — but every subsystem runs on a conversation of its own, several at a time, so a bigger system does not take proportionally longer.
                                    </p>
                                    <p className="text-xs text-slate-500 mt-2">
                                        RPN arrives scored by the AI. Scored rows are marked as AI-scored, so a reviewer can tell them from anything entered by hand — re-score any single row with the robot button.
                                    </p>
                                </div>
                                <div className="bg-white p-6 rounded border max-w-xl mt-4">
                                    <h2 className="text-lg font-semibold mb-4">Chatbot</h2>
                                    <div className="flex items-center gap-3">
                                        <input 
                                            type="checkbox" 
                                            id="enableChatbot" 
                                            checked={enableChatbot} 
                                            onChange={e => setEnableChatbot(e.target.checked)}
                                            className="w-4 h-4 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
                                        />
                                        <label htmlFor="enableChatbot" className="text-sm font-medium text-slate-700">Enable AI Chatbot Consultant</label>
                                    </div>
                                    <p className="text-xs text-slate-500 mt-1 ml-7">Shows a floating assistant button inside the editor.</p>
                                <div className="mt-4">
  <label className="block text-xs font-semibold text-slate-500 mb-1">
    Chatbot Response Style
  </label>

  <select
    value={chatbotStyle}
    onChange={(e) => setChatbotStyle(e.target.value as ChatbotResponseStyle)}
    className="w-full border border-slate-200 rounded px-3 py-2 text-sm outline-none focus:border-brand-500"
  >
    <option value="normal">Normal</option>
    <option value="concise">Concise</option>
    <option value="tldr">TL;DR</option>
  </select>

  <p className="text-xs text-slate-500 mt-1">
    Normal keeps current behavior. Concise shortens responses. TL;DR gives the shortest possible answer, adding a compact table only when it explains what brief text cannot.
  </p>
</div>

                                </div>
                                <div className="bg-white p-6 rounded border max-w-xl mt-4">
                                    <h2 className="text-lg font-semibold mb-4">AI Source</h2>
                                    <div className="space-y-4">
                                        <div className="space-y-2 text-xs">
                                            <div className="flex items-center gap-2"><input type="radio" id="source-ai" checked={aiSourceMode === 'ai'} onChange={() => setAiSourceMode('ai')}/><label htmlFor="source-ai">AI only</label></div>
	                                            <div className="flex items-center gap-2"><input type="radio" id="source-file" checked={aiSourceMode === 'file'} onChange={() => setAiSourceMode('file')}/><label htmlFor="source-file">File only (RAG)</label></div>
	                                            <div className="flex items-center gap-2"><input type="radio" id="source-hybrid" checked={aiSourceMode === 'hybrid'} onChange={() => setAiSourceMode('hybrid')}/><label htmlFor="source-hybrid">Hybrid</label></div>
	                                        </div>
                                            {aiSourceMode === 'hybrid' && (
                                                <div className="flex items-center gap-2 rounded border border-indigo-100 bg-indigo-50/60 px-3 py-2 text-xs">
                                                    <input
                                                        type="checkbox"
                                                        id="showHybridSourceLabels"
                                                        checked={showHybridSourceLabels}
                                                        onChange={e => setShowHybridSourceLabels(e.target.checked)}
                                                        className="w-4 h-4 rounded border-slate-300 text-brand-600 focus:ring-brand-500"
                                                    />
                                                    <label htmlFor="showHybridSourceLabels" className="font-medium text-slate-700">Show Hybrid source labels</label>
                                                </div>
                                            )}
	                                        <div className="border-t pt-4 mt-2">
                                            <label className="block text-xs font-semibold text-slate-500 mb-2">Global Reference File <span className="font-normal text-slate-400">(.txt)</span></label>
                                            {/* Plain text only. The file is read with file.text() and inlined into the
                                                prompt, so .pdf/.xlsx/.docx decoded to binary noise — the model received
                                                ZIP and PDF headers instead of the tag list. Accepting them advertised
                                                support that does not exist; parsing them client-side would. */}
                                            <label className="inline-flex items-center gap-2 px-3 py-2 border rounded bg-slate-50 cursor-pointer text-xs"><Icon name="upload" /><span>Upload</span><input type="file" accept=".txt,text/plain" className="hidden" onChange={async e => { const file = e.target.files && e.target.files[0]; if (!file) return; const text = await file.text(); setGlobalFileText(text); setGlobalFileName(file.name); }}/></label>
                                            {globalFileName && (
                                                <div className="mt-2 flex items-center gap-3 bg-slate-50 border rounded p-2">
                                                    <div className="text-[11px] text-slate-600 flex-1 truncate"><span className="font-bold">Loaded:</span> <span className="font-mono">{globalFileName}</span></div>
                                                    <button onClick={() => { setGlobalFileText(''); setGlobalFileName(''); }} className="text-[10px] bg-white border border-slate-300 px-2 py-1 rounded text-red-500 hover:bg-red-50 hover:border-red-200 font-bold transition">Clear</button>
                                                </div>
                                            )}
                                        </div>
                                        <div className="border-t pt-4 mt-2">
                                            <label className="block text-xs font-semibold text-slate-500 mb-2">Checklist Knowledge <span className="font-normal text-slate-400">(.txt)</span></label>
                                            <p className="text-[10px] text-slate-400 mb-2">PM checklists by team &amp; interval — used for mitigation in File/Hybrid mode</p>
                                            <label className="inline-flex items-center gap-2 px-3 py-2 border rounded bg-slate-50 cursor-pointer text-xs"><Icon name="upload" /><span>Upload</span><input type="file" accept=".txt,text/plain" className="hidden" onChange={async e => { const file = e.target.files?.[0]; if (!file) return; setChecklistText(await file.text()); setChecklistFileName(file.name); }}/></label>
                                            {checklistFileName && (
                                                <div className="mt-2 flex items-center gap-3 bg-slate-50 border rounded p-2">
                                                    <div className="text-[11px] text-slate-600 flex-1 truncate"><span className="font-bold">Loaded:</span> <span className="font-mono">{checklistFileName}</span></div>
                                                    <button onClick={() => { setChecklistText(''); setChecklistFileName(''); }} className="text-[10px] bg-white border border-slate-300 px-2 py-1 rounded text-red-500 hover:bg-red-50 hover:border-red-200 font-bold transition">Clear</button>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            
                            </>
                        )}
                    </div>
                    <div className="text-center text-xs text-slate-400 mt-8">Developed by Mohamed Al Amri | Reliability Engineer</div>
                </div>
            )}
            {view === 'editor' && activeProject && (
                <div className="flex-1 flex overflow-hidden relative">
                    <div ref={editorPaneRef} className="flex-1 bg-slate-100 overflow-y-auto scroll-thin p-8">
                        {tab === 'build' ? (
                            <div className="max-w-7xl mx-auto pb-40">
                                {activeProject.rcmFeedback && (
                                    <div className="bg-amber-50 border border-amber-200 rounded p-4 mb-4 text-sm">
                                        <div className="flex items-start justify-between gap-3">
                                            <div>
                                                <div className="font-bold text-amber-900">RCM Studio feedback applied — {activeProject.rcmFeedback.updatedModes} failure mode(s) updated from "{activeProject.rcmFeedback.rcmProjectName}"</div>
                                                <div className="text-xs text-amber-800">Imported {new Date(activeProject.rcmFeedback.importedAt).toLocaleString()}. Updated modes carry the RCM source tag.</div>
                                            </div>
                                            <button onClick={() => updateHeader('rcmFeedback', undefined)} className="text-xs font-bold text-amber-700 hover:text-amber-900 whitespace-nowrap">Dismiss</button>
                                        </div>
                                        {activeProject.rcmFeedback.gaps.length > 0 && (
                                            <ul className="mt-2 space-y-1 list-disc pl-5 text-amber-900">
                                                {activeProject.rcmFeedback.gaps.map((gap, index) => (
                                                    <li key={index}><span className="font-semibold">{gap.severity}</span> · {gap.text}</li>
                                                ))}
                                            </ul>
                                        )}
                                    </div>
                                )}
                                <div className="bg-white p-6 rounded shadow-sm mb-8">
                                    <div className="flex items-center gap-4 mb-2">
                                        <input className="text-2xl font-bold w-full outline-none flex-1" value={activeProject.name} onChange={e => updateHeader('name', e.target.value)} />
                                        {systemModes.length > 0 && systemContextEnabled && (
                                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-green-700 bg-green-50 border border-green-200 px-2 py-1 rounded whitespace-nowrap">
                                                <span className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse inline-block"></span>
                                                System Context Active
                                            </span>
                                        )}
                                        <button
                                            onClick={() => setShowOperatingContext(true)}
                                            className={`px-3 py-2 rounded border font-bold text-xs inline-flex items-center gap-1 whitespace-nowrap transition ${hasOperatingContext(activeProject.operatingContext) ? 'bg-green-50 text-green-700 border-green-200 hover:bg-green-100' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}
                                            title="Operating context (SAE JA1011 Q1) — exported with the project for the RCM study"
                                        >
                                            <Icon name="book" className="w-3.5 h-3.5" />
                                            Operating Context
                                        </button>
                                        <button
                                            onClick={() => setShowSystemModes(true)}
                                            className={`px-3 py-2 rounded border font-bold text-xs inline-flex items-center gap-1 whitespace-nowrap transition ${systemModes.length > 0 ? 'bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'}`}
                                            title="Configure System Modes context for AI"
                                        >
                                            <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"/></svg>
                                            System Modes
                                        </button>
	                                        <button
	                                            onClick={loadingMaster ? cancelMasterGen : masterGen}
	                                            disabled={reviewing || (!loadingMaster && activeProject.subsystems.length > 0)}
	                                            title={!loadingMaster && activeProject.subsystems.length > 0 ? "Available only when the FMECA is empty" : undefined}
	                                            className={`px-4 py-2 rounded shadow font-bold text-xs inline-flex items-center whitespace-nowrap transition ${
	                                                loadingMaster
	                                                    ? 'bg-white text-red-600 border border-red-200 hover:bg-red-50'
	                                                    : activeProject.subsystems.length > 0
	                                                    ? 'bg-slate-200 text-slate-400 cursor-not-allowed shadow-none'
	                                                    : 'bg-gradient-to-r from-brand-600 to-indigo-600 text-white hover:shadow-lg'
	                                            }`}
	                                        >
	                                            {loadingMaster ? (
	                                                <span>Cancel</span>
	                                            ) : (
	                                                <>
	                                                    <Icon name={reviewing ? 'spinner' : 'bolt'} className={`w-5 h-5 ${reviewing ? 'animate-spin' : ''}`} />
	                                                    <span className="whitespace-nowrap ml-1">{reviewing ? 'Reviewing knowledge…' : 'Generate'}</span>
	                                                </>
	                                            )}
	                                        </button>
	                                    </div>
	                                    {loadingMaster && (
	                                        <div className="mb-3 rounded border border-brand-100 bg-brand-50/60 px-3 py-2">
	                                            <div className="mb-1 flex items-center justify-between gap-3 text-[11px] font-semibold text-slate-600">
	                                                <span className="truncate">
	                                                    {masterProgress.total > 0
	                                                        ? `${masterProgress.done} of ${masterProgress.total} subsystems · ${masterProgress.step}`
	                                                        : masterProgress.step}
	                                                </span>
	                                                <span className="font-mono text-brand-700">{masterProgress.percent}%</span>
	                                            </div>
	                                            <div className="h-1.5 overflow-hidden rounded bg-white">
	                                                <div className="h-full rounded bg-brand-600 transition-all duration-300" style={{ width: `${masterProgress.percent}%` }} />
	                                            </div>
	                                        </div>
	                                    )}
	                                    <SmartInput label="Context" value={activeProject.desc} onChange={v => updateHeader('desc', v)} isTextArea apiKey={apiKey} modelName={modelName} aiSourceMode={aiSourceMode} referenceFileText={knowledgeForAI} aiProvider={aiProvider} azureEndpoint={azureEndpoint} powerAutomateUrl={powerAutomateUrl} />
                                </div>
                                {activeProject.subsystems.map((sub, i) => (
                                    <div key={sub.id} draggable={dragAllowed===i||dragId===i} onDragStart={(e)=>handleDragStart(e,i)} onDragEnd={handleDragEnd} onDragOver={(e)=>e.preventDefault()} onDragEnter={()=>handleDragEnter(i)} onDrop={(e)=>{ e.preventDefault(); setDragId(null); setDragAllowed(null); }} onClick={()=>setActiveSubId(sub.id)} className={`bg-white rounded border shadow-sm mb-8 overflow-hidden animate-enter transition-all cursor-pointer border-2 ${activeSubId===sub.id?'border-brand-500 ring-2 ring-brand-100':'border-slate-200'} ${dragId===i?'is-dragging opacity-50 border-dashed border-brand-500':''} ${dragId!==null&&dragId!==i?'':' '}`}>
                                        <div className="bg-slate-50 p-4 border-b flex justify-between items-start">
                                            <div className="flex-1 grid grid-cols-2 gap-4">
	                                                <div className="flex gap-2 items-start">
	                                                    <div className="text-slate-400 cursor-grab hover:text-brand-600 drag-handle p-1" title="Reorder" onMouseEnter={()=>setDragAllowed(i)} onMouseLeave={()=>{ if(dragId===null) setDragAllowed(null); }}><Icon name="move"/></div>
	                                                    <button onClick={(e) => {e.stopPropagation(); toggleSub(sub.id)}} className="text-slate-400"><Icon name={sub.collapsed ? "chevronDown" : "chevronUp"} /></button>
	                                                    <div className="flex-1">
	                                                        <SmartInput label="Subsystem" labelAddon={<BulkCiteButton {...bulkCiteProps(sub)} />} locked={subsystemLocked(sub.id)} value={sub.name} onChange={v => updateSub(sub.id, 'name', v)} apiKey={apiKey} modelName={modelName} aiSourceMode={aiSourceMode} referenceFileText={knowledgeForAI} aiProvider={aiProvider} azureEndpoint={azureEndpoint} powerAutomateUrl={powerAutomateUrl} contextData={{project: activeProject.name, subsystem: sub.name}} />
	                                                        <SourceBadges tags={sub.sourceTags} />
	                                                    </div>
	                                                </div>
                                                <SmartInput label="Specs" locked={subsystemLocked(sub.id)} value={sub.specs} onChange={v => updateSub(sub.id, 'specs', v)} {...citeProps({subId: sub.id, field: 'specs', label: 'Specs'}, sub)} apiKey={apiKey} modelName={modelName} aiSourceMode={aiSourceMode} referenceFileText={knowledgeForAI} aiProvider={aiProvider} azureEndpoint={azureEndpoint} powerAutomateUrl={powerAutomateUrl} contextData={{project: activeProject.name, subsystem: sub.name, subsystemFunction: sub.func, siblingSubsystems: siblingSubsystemNames(sub.id)}} />
                                                <div className="mt-2 space-y-1">
                                                    <div className="text-[10px] font-semibold uppercase text-slate-500">Subsystem image (AI)</div>
                                                    <div className="flex items-center gap-2 flex-nowrap">
                                                        <label title="Upload Image for Datasheet or Nameplate" className="inline-flex items-center gap-1 px-2 py-1 border rounded-full text-[11px] bg-white hover:bg-slate-50 cursor-pointer">
                                                            <span className="text-xs">📷</span>
                                                            <span></span>
                                                            <input 
                                                                type="file" 
                                                                accept="image/*" 
                                                                className="hidden" 
                                                                onChange={e => { 
                                                                    const file = e.target.files && e.target.files[0]; 
                                                                    if (file) handleSubImageUpload(sub.id, file); 
                                                                }}
                                                            />
                                                        </label>
                                                        <button 
                                                            title="Extract Specs"
                                                            type="button" 
                                                            onClick={e => { e.stopPropagation(); analyzeSubImage(sub.id); }} 
                                                            className="inline-flex items-center gap-1 px-2 py-1 rounded-full border border-emerald-400 text-[11px] text-emerald-700 bg-emerald-50 hover:bg-emerald-100"
                                                        >
                                                            <span className="text-xs">⚡</span>
                                                        </button>
                                                        {sub.imageName && (<span className="text-[10px] text-slate-500 truncate max-w-[140px]">{sub.imageName}</span>)}
                                                    </div>
                                                    {sub.imageJson && (
                                                        <div className="mt-1 flex flex-col gap-1">
                                                            <button type="button" onClick={e => { e.stopPropagation(); toggleImageJson(sub.id); }} className="self-start text-[10px] px-2 py-1 rounded border border-slate-300 text-slate-600 hover:bg-slate-50">{sub.showImageJson ? '︿' : '﹀'}</button>
                                                            {sub.showImageJson && (<pre className="border border-slate-200 rounded bg-slate-50 p-2 max-h-40 overflow-auto text-[10px] font-mono text-slate-700 whitespace-pre-wrap">{sub.imageJson}</pre>)}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                            <div className="ml-2 flex flex-col gap-2 pt-1">
                                                <button onClick={(e) => {e.stopPropagation(); deleteSub(sub.id)}} className="text-red-500 hover:text-red-700 p-1"><Icon name="trash"/></button>
                                                <button onClick={(e) => {e.stopPropagation(); openAttachments('sub', sub)}} className="text-slate-400 hover:text-brand-600 p-1" title="Attachments / References"><Icon name="clip"/></button>
                                            </div>
                                        </div>
                                        {!sub.collapsed && (
                                            <div className="animate-enter">
                                                <div className="p-4 border-b bg-slate-50/30 flex items-end gap-4"><div className="flex-1"><SmartInput label="Function" locked={subsystemLocked(sub.id)} labelAddon={<button onClick={(e) => { e.stopPropagation(); setBreakdownSubId(sub.id); }} title="View Function Breakdown" className="text-slate-400 hover:text-brand-600 transition text-[11px] leading-none">⊞</button>} value={sub.func} onChange={v => updateSub(sub.id, 'func', v)} {...citeProps({subId: sub.id, field: 'func', label: 'Function'}, sub)} apiKey={apiKey} modelName={modelName} aiSourceMode={aiSourceMode} referenceFileText={knowledgeForAI} aiProvider={aiProvider} azureEndpoint={azureEndpoint} powerAutomateUrl={powerAutomateUrl} contextData={{project: activeProject.name, projectDescription: activeProject.desc, subsystem: sub.name, specs: sub.specs, siblingSubsystems: siblingSubsystemNames(sub.id)}} /></div><button onClick={(e) => {e.stopPropagation(); autoGen(sub.id, sub.name, sub.specs, sub.func)}} disabled={genBusy.has(sub.id)} className="h-9 px-3 border bg-white rounded text-xs font-bold text-brand-600 hover:bg-brand-50 transition border-brand-200 flex items-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed">{genBusy.has(sub.id) ? "..." : <span><Icon name="wand"/> Auto-Fill</span>}</button></div>
                                                <div className="overflow-x-auto">
                                                    <table className="w-full text-left text-sm border-collapse">
                                                        <thead className="bg-slate-50 text-slate-500 text-xs font-bold uppercase"><tr><th className="p-2 border-r w-1/5">Functional Failure</th><th className="p-2 border-r w-1/6">Mode</th><th className="p-2 border-r w-1/6">Effect</th><th className="p-2 border-r w-1/6">Cause</th><th className="p-2 border-r w-1/5">Controls &amp; Mitigation</th>{showRPN && <th className="p-2 text-center">RPN</th>}<th className="p-2 text-center">Edit</th></tr></thead>
                                                        <tbody>
                                                            {sub.failures.map((fail) => (
                                                                <React.Fragment key={fail.id}>
                                                                    <tr>
                                                                        <td colSpan={showRPN?7:6} className="p-0 border-b border-slate-100 bg-slate-50/20">
                                                                            <div className="flex items-start p-2 gap-2 group">
                                                                                <button onClick={(e)=>{e.stopPropagation(); toggleFail(sub.id, fail.id)}} className="mt-1 text-slate-400"><Icon name={fail.collapsed?"chevronDown":"chevronUp"}/></button>
                                                                                <div className="flex-1">
	                                                                                    <SmartInput label="Functional Failure" locked={subsystemLocked(sub.id)} value={fail.desc} onChange={v => updateFail(sub.id, fail.id, v)} isTextArea placeholder="Functional Failure..." apiKey={apiKey} modelName={modelName} aiSourceMode={aiSourceMode} referenceFileText={knowledgeForAI} aiProvider={aiProvider} azureEndpoint={azureEndpoint} powerAutomateUrl={powerAutomateUrl} contextData={{project: activeProject.name, subsystem: sub.name, specs: sub.specs, subsystemFunction: sub.func}} />
	                                                                                    <SourceBadges tags={fail.sourceTags} />
                                                                                    {(fail.failedState || fail.parameter || fail.needsReview) && (
                                                                                        <div className="flex flex-wrap items-center gap-1 mt-1">
                                                                                            {fail.failedState && (
                                                                                                <span title="JA1011 5.2 failed state covered by this functional failure" className="text-[9px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 font-semibold">
                                                                                                    {fail.failedState.replace('_', ' ')}
                                                                                                </span>
                                                                                            )}
                                                                                            {fail.parameter && (
                                                                                                <span title="Requirement inside the performance standard that this failure violates" className="text-[9px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 font-mono">
                                                                                                    {fail.parameter}
                                                                                                </span>
                                                                                            )}
                                                                                            {fail.needsReview && (
                                                                                                <span title="Template text saved before generation was fixed — a placeholder, not analysis. Re-run Auto-Fill on this subsystem to replace it." className="text-[9px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-semibold">
                                                                                                    Placeholder
                                                                                                </span>
                                                                                            )}
                                                                                        </div>
                                                                                    )}
                                                                                    <div className="flex gap-4 mt-1">
                                                                                        <button onClick={(e)=>{e.stopPropagation(); genModes(sub.id, fail.id, sub.name, sub.specs, sub.func, fail.desc)}} disabled={modeGenBusy.has(fail.id) || subsystemLocked(sub.id)} title={subsystemLocked(sub.id) ? "Auto-Fill is running on this subsystem" : undefined} className="text-xs text-brand-600 font-bold flex gap-1 items-center hover:underline disabled:opacity-40 disabled:no-underline disabled:cursor-not-allowed">{modeGenBusy.has(fail.id) ? "..." : <span><Icon name="bolt"/> Generate Modes</span>}</button>
                                                                                        <button onClick={(e)=>{e.stopPropagation(); openAttachments('fail', sub, fail)}} className="text-xs text-slate-500 font-bold flex gap-1 items-center hover:text-brand-600"><Icon name="clip" className="w-3 h-3"/> References</button>
                                                                                    </div>
                                                                                </div>
                                                                                <button onClick={(e)=>{e.stopPropagation(); deleteFail(sub.id, fail.id)}} className="text-red-400 opacity-0 group-hover:opacity-100"><Icon name="trash"/></button>
                                                                            </div>
                                                                        </td>
                                                                    </tr>
                                                                    {!fail.collapsed && fail.modes.map((mode, mIdx) => (
                                                                        <tr key={mode.id} className="group hover:bg-slate-50">
                                                                            <td className="p-2 border-r bg-slate-50/10 text-right text-xs text-slate-300">M{mIdx+1}</td>
	                                                                            <td className="p-2 border-r"><SmartInput label="Failure Mode" locked={subsystemLocked(sub.id)} value={mode.mode} onChange={v=>updateMode(sub.id, fail.id, mode.id, 'mode', v)} isTextArea heightClass="min-h-[150px]" apiKey={apiKey} modelName={modelName} aiSourceMode={aiSourceMode} referenceFileText={knowledgeForAI} aiProvider={aiProvider} azureEndpoint={azureEndpoint} systemContext={scopedSystemContext(sub.name, sub.specs, sub.func)} powerAutomateUrl={powerAutomateUrl} contextData={{project: activeProject.name, subsystem: sub.name, specs: sub.specs, subsystemFunction: sub.func, functionalFailure: fail.desc, failureMode: mode.mode, failureEffect: mode.effect, failureCause: mode.cause, siblingFailureModes: fail.modes.filter(other => other.id !== mode.id).map(other => ({ mode: other.mode, cause: other.cause, effect: other.effect }))}} /><SourceBadges tags={mode.sourceTags} /></td>
                                                                            <td className="p-2 border-r"><SmartInput label="Failure Effect" locked={subsystemLocked(sub.id)} value={mode.effect} onChange={v=>updateMode(sub.id, fail.id, mode.id, 'effect', v)} isTextArea heightClass="min-h-[150px]" apiKey={apiKey} modelName={modelName} placeholder="Consequence..." aiSourceMode={aiSourceMode} referenceFileText={knowledgeForAI} aiProvider={aiProvider} azureEndpoint={azureEndpoint} powerAutomateUrl={powerAutomateUrl} contextData={{project: activeProject.name, subsystem: sub.name, specs: sub.specs, subsystemFunction: sub.func, functionalFailure: fail.desc, failureMode: mode.mode, failureEffect: mode.effect, failureCause: mode.cause, siblingFailureModes: fail.modes.filter(other => other.id !== mode.id).map(other => ({ mode: other.mode, cause: other.cause, effect: other.effect }))}} /></td>
                                                                            <td className="p-2 border-r"><SmartInput label="Failure Cause" locked={subsystemLocked(sub.id)} value={mode.cause} onChange={v=>updateMode(sub.id, fail.id, mode.id, 'cause', v)} isTextArea heightClass="min-h-[150px]" apiKey={apiKey} modelName={modelName} aiSourceMode={aiSourceMode} referenceFileText={knowledgeForAI} aiProvider={aiProvider} azureEndpoint={azureEndpoint} powerAutomateUrl={powerAutomateUrl} contextData={{project: activeProject.name, subsystem: sub.name, specs: sub.specs, subsystemFunction: sub.func, functionalFailure: fail.desc, failureMode: mode.mode, failureEffect: mode.effect, failureCause: mode.cause, siblingFailureModes: fail.modes.filter(other => other.id !== mode.id).map(other => ({ mode: other.mode, cause: other.cause, effect: other.effect }))}} /></td>
	                                                                            <td className="p-2 border-r"><div className="mb-2"><MitigationBuilder label="Current Controls" locked={subsystemLocked(sub.id)} placeholder="Existing controls (D scored against these)..." value={mode.currentControls || ""} onChange={v=>updateMode(sub.id, fail.id, mode.id, 'currentControls', v)} {...citeProps({subId: sub.id, failId: fail.id, modeId: mode.id, field: 'currentControls', label: 'Current Controls'}, mode)} apiKey={apiKey} modelName={modelName} aiSourceMode={aiSourceMode} referenceFileText={knowledgeForAI} aiProvider={aiProvider} azureEndpoint={azureEndpoint} powerAutomateUrl={powerAutomateUrl} contextData={{project: activeProject.name, subsystem: sub.name, specs: sub.specs, subsystemFunction: sub.func, functionalFailure: fail.desc, failureMode: mode.mode, failureEffect: mode.effect, failureCause: mode.cause, checklistText: checklistText, siblingFailureModes: fail.modes.filter(other => other.id !== mode.id).map(other => ({ mode: other.mode, cause: other.cause, effect: other.effect }))}} /></div><MitigationBuilder locked={subsystemLocked(sub.id)} value={mode.mitigation} onChange={v=>updateMode(sub.id, fail.id, mode.id, 'mitigation', v)} {...citeProps({subId: sub.id, failId: fail.id, modeId: mode.id, field: 'mitigation', label: 'Mitigation'}, mode)} apiKey={apiKey} modelName={modelName} aiSourceMode={aiSourceMode} referenceFileText={knowledgeForAI} aiProvider={aiProvider} azureEndpoint={azureEndpoint} powerAutomateUrl={powerAutomateUrl} contextData={{project: activeProject.name, subsystem: sub.name, specs: sub.specs, subsystemFunction: sub.func, functionalFailure: fail.desc, failureMode: mode.mode, failureEffect: mode.effect, failureCause: mode.cause, checklistText: checklistText, detectionScore: Number(mode.rpn?.d) || 5, currentControls: mode.currentControls || "", siblingFailureModes: fail.modes.filter(other => other.id !== mode.id).map(other => ({ mode: other.mode, cause: other.cause, effect: other.effect }))}} /></td>
                                                                            {showRPN && <td className="p-2 text-center"><div className="flex justify-center gap-0.5 mb-1"><RpnScoreInput mode={mode} scoreKey="s" value={mode.rpn.s} onChange={v=>updateMode(sub.id, fail.id, mode.id, 'rpn', {...mode.rpn, s:v})}/><RpnScoreInput mode={mode} scoreKey="o" value={mode.rpn.o} onChange={v=>updateMode(sub.id, fail.id, mode.id, 'rpn', {...mode.rpn, o:v})}/><RpnScoreInput mode={mode} scoreKey="d" value={mode.rpn.d} onChange={v=>updateMode(sub.id, fail.id, mode.id, 'rpn', {...mode.rpn, d:v})}/></div><RpnTotalBadge mode={mode} colorClass={getRpnColor(rpnTotal(mode.rpn))} /></td>}
                                                                            <td className="p-2 text-center opacity-0 group-hover:opacity-100"><div className="flex flex-col items-center gap-1"><button onClick={(e)=>{e.stopPropagation();deleteMode(sub.id,fail.id,mode.id)}} className="text-red-500 mb-2"><Icon name="trash"/></button><button onClick={(e)=>{e.stopPropagation();aiScoreModeRpn(sub.id,fail.id,mode.id)}} disabled={rpnBusy.has(String(mode.id)) || subsystemLocked(sub.id)} className={`text-blue-500 text-sm disabled:cursor-not-allowed ${rpnBusy.has(String(mode.id)) ? "animate-pulse scale-110 drop-shadow-[0_0_6px_rgba(59,130,246,0.6)]" : subsystemLocked(sub.id) ? "opacity-40" : ""}`} title={subsystemLocked(sub.id) ? "Auto-Fill is running on this subsystem" : "AI score S/O/D"}>🤖</button></div></td>
                                                                        </tr>
                                                                    ))}
                                                                    {!fail.collapsed && (<tr><td colSpan={showRPN?7:6} className="p-1 text-center border-b-4 border-slate-100"><button onClick={(e)=>{e.stopPropagation(); addMode(sub.id, fail.id)}} className="text-xs font-bold text-brand-600">+ Add Mode</button></td></tr>)}
                                                                </React.Fragment>
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                    <button onClick={(e)=>{e.stopPropagation(); addFail(sub.id)}} className="w-full py-2 text-xs font-bold text-slate-400 hover:text-brand-600 border-t">+ Add Failure</button>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                ))}
                                <button onClick={addSub} className="w-full py-4 border-2 border-dashed border-slate-300 rounded font-bold text-slate-400 hover:border-brand-500 hover:text-brand-500">Add Subsystem</button>
                            </div>
                        ) : tab === 'viewTable' ? (
                            <div className="max-w-full mx-auto p-8 overflow-auto">
                                <div className="bg-white rounded shadow border border-slate-200">
                                    <table className="w-full text-left border-collapse merged-table">
                                        <thead>
                                            <tr><th>Subsystem</th><th>Specs</th><th>Function</th><th>Functional Failure</th><th>Failure Mode</th><th>Failure Effect</th><th>Failure Cause</th><th>Current Controls</th><th>Mitigation</th><th className="text-center">S</th><th className="text-center">O</th><th className="text-center">D</th><th className="text-center">RPN</th></tr>
                                        </thead>
                                        <tbody>
                                            {activeProject.subsystems.map((sub) => {
                                                const subRowSpan = getSubRowSpan(sub);
                                                if (sub.failures.length === 0) {
                                                    return (<tr key={sub.id}><td rowSpan={1} className="font-bold">{sub.name}</td><td rowSpan={1}>{sub.specs}</td><td rowSpan={1}>{sub.func}</td><td colSpan={10} className="text-center text-slate-400 italic">No Failures Defined</td></tr>);
                                                }
                                                return sub.failures.map((fail, fIndex) => {
                                                    const failRowSpan = getFailRowSpan(fail);
                                                    if (fail.modes.length === 0) {
                                                        return (
                                                            <tr key={fail.id}>
                                                                {fIndex === 0 && (<React.Fragment><td rowSpan={subRowSpan} className="font-bold">{sub.name}</td><td rowSpan={subRowSpan}>{sub.specs}</td><td rowSpan={subRowSpan}>{sub.func}</td></React.Fragment>)}
                                                                <td rowSpan={1} className="font-medium text-slate-700">{fail.desc}</td><td colSpan={9} className="text-center text-slate-400 italic">No Modes Defined</td>
                                                            </tr>
                                                        );
                                                    }
                                                    return fail.modes.map((mode, mIndex) => {
                                                        const rpn = rpnTotal(mode.rpn);
                                                        return (
                                                            <tr key={mode.id}>
                                                                {fIndex === 0 && mIndex === 0 && (<React.Fragment><td rowSpan={subRowSpan} className="font-bold">{sub.name}</td><td rowSpan={subRowSpan}>{sub.specs}</td><td rowSpan={subRowSpan}>{sub.func}</td></React.Fragment>)}
                                                                {mIndex === 0 && (<td rowSpan={failRowSpan} className="font-medium text-slate-700">{fail.desc}</td>)}
                                                                <td>{mode.mode}</td><td>{mode.effect}</td><td>{mode.cause}</td><td className="whitespace-pre-wrap">{mode.currentControls}</td><td className="whitespace-pre-wrap">{mode.mitigation}</td><td className="text-center">{mode.rpn.s}</td><td className="text-center">{mode.rpn.o}</td><td className="text-center">{mode.rpn.d}</td><td className="text-center font-bold">{rpn === "" ? "Unscored" : rpn}</td>
                                                            </tr>
                                                        );
                                                    });
                                                });
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        ) : (
                            <div
                                ref={mapViewportRef}
                                className="tree-viewport cursor-grab select-none"
                                onPointerDown={onMapPointerDown}
                                onPointerMove={onMapPointerMove}
                                onPointerUp={endMapPan}
                                onPointerCancel={endMapPan}
                            >
  <div className={`fixed ${mapFullscreen ? 'top-4 right-4' : 'top-20 right-10'} z-50 map-export-hide`}>
    <div className="relative flex items-center gap-2">

      {/* Subsystem filter */}
      <div className="relative">
        <button
          onClick={() => setShowSubFilter(s => !s)}
          className="bg-white border px-2 py-2 rounded shadow text-[11px] font-bold hover:bg-brand-50 flex items-center gap-1"
          title="Filter subsystems"
        >
          Subsystems
          {mapHiddenSubs.size > 0 && (
            <span className="bg-brand-500 text-white text-[9px] rounded-full px-1">
              {activeProject!.subsystems.length - mapHiddenSubs.size}/{activeProject!.subsystems.length}
            </span>
          )}
          <span className="text-slate-400">▼</span>
        </button>
        {showSubFilter && (
          <div className="absolute top-10 left-0 bg-white border rounded shadow-xl z-30 min-w-[180px] py-1">
            <button
              onClick={() => setMapHiddenSubs(new Set())}
              className="w-full text-left px-3 py-1.5 text-[11px] font-bold text-brand-600 hover:bg-brand-50 border-b"
            >Select All</button>
            <button
              onClick={() => setMapHiddenSubs(new Set(activeProject!.subsystems.map(s => s.id)))}
              className="w-full text-left px-3 py-1.5 text-[11px] font-bold text-slate-500 hover:bg-slate-50 border-b"
            >Deselect All</button>
            {activeProject!.subsystems.map(sub => (
              <label key={sub.id} className="flex items-center gap-2 px-3 py-1.5 text-[11px] hover:bg-slate-50 cursor-pointer">
                <input type="checkbox" checked={!mapHiddenSubs.has(sub.id)} onChange={() => toggleSubVisibility(sub.id)} />
                <span className="truncate max-w-[140px]" title={sub.name}>{sub.name}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      {/* Expand all */}
      <button
        onClick={expandAllTree}
        className="bg-white border px-2 py-2 rounded shadow text-[11px] font-bold hover:bg-brand-50"
        title="Expand all"
      >
        Expand
      </button>

      {/* Collapse all */}
      <button
        onClick={collapseAllTree}
        className="bg-white border px-2 py-2 rounded shadow text-[11px] font-bold hover:bg-brand-50"
        title="Collapse all"
      >
        Collapse
      </button>

      {/* Zoom controls */}
      <div className="flex items-center gap-1 bg-white border rounded shadow px-1 py-1">
        <button
          onClick={() => zoomMap(-0.1)}
          className="w-6 h-6 flex items-center justify-center text-slate-600 hover:bg-slate-100 rounded font-bold text-base leading-none"
          title="Zoom out"
        >−</button>
        <span className="text-[11px] font-bold w-10 text-center select-none">{Math.round(mapZoom * 100)}%</span>
        <button
          onClick={() => zoomMap(0.1)}
          className="w-6 h-6 flex items-center justify-center text-slate-600 hover:bg-slate-100 rounded font-bold text-base leading-none"
          title="Zoom in"
        >+</button>
      </div>

      {/* Fit view — also re-arms auto fit after a manual zoom */}
      <button
        onClick={fitMapToView}
        className={`border px-2 py-2 rounded shadow text-[11px] font-bold ${mapAutoFit ? 'bg-brand-600 text-white border-brand-600' : 'bg-white text-slate-600 hover:bg-brand-50'}`}
        title={mapAutoFit ? 'Auto fit is on — the map refits itself as it changes' : 'Fit the whole map in view and turn auto fit back on'}
      >
        Fit view
      </button>

      {/* Full screen */}
      <button
        onClick={toggleMapFullscreen}
        className="bg-white border px-2 py-2 rounded shadow text-[11px] font-bold hover:bg-brand-50"
        title={mapFullscreen ? 'Exit full screen' : 'Full screen'}
      >
        {mapFullscreen ? 'Exit full' : 'Full screen'}
      </button>

      {/* Download */}
      <div className="relative">
        <button
          onClick={() => setShowDownloadOptions(!showDownloadOptions)}
          className="bg-white border px-4 py-2 rounded font-bold shadow text-xs flex items-center gap-2 hover:bg-brand-50"
        >
          <Icon name="image" /> Download
        </button>

        {showDownloadOptions && (
          <div className="absolute top-10 right-0 bg-white border rounded shadow-xl flex flex-col w-52 z-30">
            <button
              onClick={downloadPDF}
              className="text-left px-4 py-2 hover:bg-slate-50 text-xs font-medium flex items-center gap-2"
            >
              <span>📄</span> PDF
            </button>
            <button
              onClick={() => { setShowDownloadOptions(false); setMapExportAsk({ open: true, reviewNotes: false }); }}
              className="text-left px-4 py-2 hover:bg-slate-50 text-xs font-medium border-t flex items-center gap-2"
            >
              <span>🗺️</span> Interactive Map
            </button>
            <button
              onClick={() => downloadMap(2)}
              className="text-left px-4 py-2 hover:bg-slate-50 text-xs font-medium border-t flex items-center gap-2"
            >
              <span>🖼️</span> Standard Quality IMG
            </button>
            <button
              onClick={() => downloadMap(4)}
              className="text-left px-4 py-2 hover:bg-slate-50 text-xs font-medium border-t flex items-center gap-2"
            >
              <span>🖼️</span> High Resolution IMG
            </button>
            <button
              onClick={downloadMapSvg}
              className="text-left px-4 py-2 hover:bg-slate-50 text-xs font-medium border-t flex items-center gap-2"
            >
              <span>📐</span> Vector SVG
            </button>
          </div>
        )}
      </div>

    </div>
  </div>
                                {/* Scaled rather than zoomed: `zoom` snaps, and the
                                    whole point here is that a refit glides. The outer
                                    box carries the scaled size so the pane still
                                    scrolls to the right extent. */}
                                {/* The window the map is panned inside; its box is
                                    the origin every pan and zoom offset is measured
                                    from. Scaled rather than zoomed: `zoom` snaps, and
                                    the whole point here is that a refit glides. */}
                                <div ref={mapWindowRef} className="relative w-full h-full">
                                <div ref={mapContentRef} style={{
                                    position: 'absolute',
                                    left: 0,
                                    top: 0,
                                    width:  mapCanvas.w || undefined,
                                    height: mapCanvas.h || undefined,
                                    transform: `translate(${mapOffset.x}px, ${mapOffset.y}px) scale(${mapZoom})`,
                                    transformOrigin: 'top left',
                                    transition: mapEased ? 'transform 220ms ease' : undefined,
                                }}>
                                <HybridMapView
                                    project={filteredProject!}
                                    treeExpanded={treeExpanded}
                                    treeSelected={treeSelected}
                                    onToggle={toggleTree}
                                    onSelect={selectTree}
                                    onFocus={focusMapCard}
                                    onCanvasSize={reportMapCanvas}
                                />
                                </div>
                                </div>

                            </div>
                        )}
                    </div>
                    {showLib && (
                        <div className="w-80 border-l border-slate-200 bg-white h-full overflow-y-auto shadow-xl p-4 absolute right-0 top-0 bottom-0 animate-enter z-30">
                            <div className="flex justify-between items-center mb-6"><h3 className="font-bold text-brand-600 flex items-center gap-2"><Icon name="book"/> Library</h3><div className="flex gap-2"><button onClick={downloadTemplate} className="text-[10px] text-blue-600 underline">Get Template</button><label className="text-xs font-bold text-slate-400 cursor-pointer hover:text-slate-600"><Icon name="upload"/> <input type="file" accept=".json" className="hidden" onChange={importLibrary}/></label><button onClick={()=>setShowLib(false)} className="text-slate-400 hover:text-slate-600">×</button></div></div>
                            {Object.entries(library).map(([k, v]) => (<div key={k} className="mb-6"><h4 className="text-xs font-bold uppercase text-slate-400 border-b pb-1 mb-2">{k}</h4>{(v as any[]).map((item, i) => (<div key={i} onClick={()=>injectLib(item)} className="p-3 border rounded-lg mb-2 text-xs hover:bg-brand-50 cursor-pointer shadow-sm bg-white"><div className="font-bold text-brand-700 mb-1">{item.fail}</div><div><b>Mode:</b> {item.mode}</div><div><b>Effect:</b> {item.effect}</div><div><b>Cause:</b> {item.cause}</div><div className="mt-1 text-slate-400">Task: {item.task}</div></div>))}</div>))}
                        </div>
                    )}
                    <AttachmentModal
                        isOpen={attachModal.open}
                        onClose={()=>setAttachModal({...attachModal, open: false})}
                        entityType={attachModal.type}
                        entityName={attachModal.type==='sub' ? (attachModal.entity && attachModal.entity.name) : (attachModal.entity && attachModal.entity.desc)}
                        provider={storageProvider}
                        projectId={activeProject && activeProject.id}
                        pathParts={getAttachmentPath()}
                        ai={{ apiKey, model: modelName, provider: aiProvider, azureEndpoint, powerAutomateUrl }}
                        sendFiles={sendFilesMode}
                    />
                    <SharePointPicker
                        isOpen={!!spPick}
                        mode="folder"
                        client={spClient}
                        title="Choose this project's SharePoint folder"
                        initial={spPick?.initial ?? null}
                        onClose={() => { spPick?.resolve(null); setSpPick(null); }}
                        onPickFolder={loc => { spPick?.resolve({ site: loc.site, path: loc.path }); setSpPick(null); }}
                    />
                    {citeModal && (() => {
                        const subName = activeProject.subsystems.find(s => s.id === citeModal.targets[0]?.subId)?.name || '';
                        const groups: CitationGroup[] = citeModal.targets.map(target => {
                            const stored = storedCitations(target);
                            return {
                                id: citeKey(target),
                                label: citeGroupLabel(target),
                                claims: stored?.claims || [],
                                citations: stored?.items || [],
                                emptySources: stored?.emptySources,
                                // Silent: the modal is already open, and this run
                                // replaces one section inside it, not the modal.
                                onRecite: () => { void runCitation(target, { silent: true }); },
                                reciting: citeRunning.has(citeKey(target)),
                            };
                        });
                        return (
                            <CitationModal
                                isOpen={true}
                                onClose={() => setCiteModal(null)}
                                provider={storageProvider}
                                sources={citeModal.sources}
                                groups={groups}
                                ai={{ apiKey, model: modelName, provider: aiProvider as any, azureEndpoint, powerAutomateUrl }}
                                sendFiles={sendFilesMode}
                                entityName={citeModal.targets.length > 1
                                    ? [subName, `${citeModal.targets.length} fields`].filter(Boolean).join(' · ')
                                    : [citeModal.targets[0]?.label, subName].filter(Boolean).join(' · ')}
                            />
                        );
                    })()}
                    {citeError && (
                        <div className="fixed bottom-4 left-1/2 z-[10000] -translate-x-1/2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800 shadow-lg flex items-center gap-3">
                            <span>{citeError}</span>
                            <button onClick={() => setCiteError(null)} className="font-bold text-amber-600 hover:text-amber-800">×</button>
                        </div>
                    )}
                </div>
            )}
            {cardReview && activeProject && (
                <CardReviewModal
                    flags={cardReview.flags}
                    suggested={cardReview.suggested}
                    initial={activeProject.cardReview || {}}
                    onClose={() => setCardReview(null)}
                    onDownload={decisions => downloadCorrectedKnowledge(cardReview.text, cardReview.flags, decisions)}
                    onGenerateAnyway={() => { const text = cardReview.text; setCardReview(null); runMasterGen(text); }}
                    onGenerate={decisions => {
                        const { text, flags } = cardReview;
                        updateHeader('cardReview', { ...(activeProject.cardReview || {}), ...decisions });
                        setCardReview(null);
                        runMasterGen(applyReview(text, flags, decisions));
                    }}
                />
            )}
            {showOperatingContext && activeProject && (
                <OperatingContextModal
                    context={activeProject.operatingContext}
                    projectDescription={activeProject.desc}
                    onSave={context => updateHeader('operatingContext', context)}
                    onClose={() => setShowOperatingContext(false)}
                />
            )}
            {showSystemModes && (
                <SystemModesModal
                    systemType={systemType}
                    systemModes={systemModes}
                    systemContextEnabled={systemContextEnabled}
                    onInsert={(type, modes) => { setSystemType(type); setSystemModes(modes); setSystemContextEnabled(true); }}
                    onClear={() => { setSystemType(''); setSystemModes([]); setSystemContextEnabled(true); }}
                    onToggle={() => setSystemContextEnabled(e => !e)}
                    onClose={() => setShowSystemModes(false)}
                />
            )}
            {showImportPicker && (
                <ImportProjectModal
                    flowUrl={aiRouterUrl}
                    onPickLocal={() => { setShowImportPicker(false); importInputRef.current?.click(); }}
                    onPickRegisterRow={openRegisterRow}
                    onClose={() => setShowImportPicker(false)}
                />
            )}
            {showRegisterModal && activeProject && registerAttachment && (
                <RcmRegisterModal
                    project={activeProject}
                    defaultEngineerEmail={engineerEmail}
                    attachments={[
                        { fileName: registerAttachment.fileName, sizeBytes: Math.round(registerAttachment.base64.length * 3 / 4) },
                        { fileName: registerAttachment.jsonFileName, sizeBytes: Math.round(registerAttachment.jsonBase64.length * 3 / 4) },
                        ...registerAttachment.extra.map(a => ({ fileName: a.name, sizeBytes: Math.round(a.contentBase64.length * 3 / 4) })),
                    ]}
                    onPublish={publishRegister}
                    onGenerateDescription={generateRegisterDescription}
                    onClose={() => { setShowRegisterModal(false); setRegisterAttachment(null); }}
                />
            )}
            {breakdownSubId && (() => {
                const activeSub = activeProject?.subsystems.find(s => s.id === breakdownSubId);
                return activeSub ? (
                    <FunctionBreakdownModal
                        sub={activeSub}
                        onClose={() => setBreakdownSubId(null)}
                        onRedecompose={() => redecomposeFunction(breakdownSubId)}
                        isRedecomposing={redecomposeBusy.has(breakdownSubId)}
                        onMatch={() => runBreakdownMatch(breakdownSubId)}
                        isMatching={matchBusy.has(breakdownSubId)}
	                        matchResults={activeSub.breakdownMatches ?? null}
                        onGenerateFF={(row) => generateFFForRow(breakdownSubId, row)}
                        generatingRowIds={rowGenBusy}
                        locked={subsystemLocked(breakdownSubId)}
                        project={activeProject}
                    />
                ) : null;
            })()}
        </div>
    );
};

export default App;
