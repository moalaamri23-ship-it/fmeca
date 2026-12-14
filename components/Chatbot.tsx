import React, { useState, useEffect, useRef } from 'react';
import { AIService, AIMessage, ToolDefinition } from '../services/AIService';
import { RAGService } from '../services/RAGService';
import { Project } from '../types';
import { Icon } from './Icon';
import { appStore, CHAT_NO_PROJECT_ID } from '../services/LocalStore';

interface ChatbotProps {
  activeProject: Project | null;
  apiKey: string;
  modelName: string;
  responseStyle: "normal" | "concise" | "tldr";
  aiProvider?: string;
  azureEndpoint?: string;
  systemContext?: string;
  powerAutomateUrl?: string;
  referenceFileText?: string;
  referenceFileName?: string;
  checklistText?: string;
  checklistFileName?: string;
}

function styleDirective(style: "normal" | "concise" | "tldr") {
  if (style === "tldr") {
    return `
RESPONSE STYLE (HARD RULE):
- Answer in the fewest words possible — ideally a single short sentence; compress extra detail with semicolons rather than adding more sentences.
- When the answer needs structured detail that short prose cannot convey (rankings, comparisons, multi-field lists), add ONE compact markdown table after the sentence, limited to the most relevant rows/columns. Otherwise no table.
- Nothing else.
`.trim();
  }
  if (style === "concise") {
    return `
RESPONSE STYLE:
- Be concise and direct.
- Prefer short paragraphs or up to 5 bullets.
- Avoid long explanations unless asked.
`.trim();
  }
  return "";
}

interface Message {
    role: 'user' | 'assistant' | 'system';
    content: string;
    sources?: string[];
}
// ===== System Prompts =====

const SYSTEM_RAG_ON = `You are "FMECA Copilot", a senior Reliability / FMECA consultant.
Answer questions about the user's FMECA project using the RETRIEVED DATA provided below.

SCOPE (hard rule):
- Ground all answers in the RETRIEVED DATA. Do not invent project data.
- If something is absent from the retrieved data, say so clearly, then optionally suggest "Candidate (Not in project)" items.

ANSWER GUIDELINES:
- Locate/trace questions: Report the full path — Subsystem → Functional Failure → Failure Mode → [Field].
- List/overview questions: Use the data structure; note counts and hierarchy.
- Consistency checks: Critique only what is in the data; label suggestions as "Candidate (Not in project)".
- Gap analysis: Point out missing fields first, then suggest "Candidate (Not in project)" improvements.
- Risk/priority questions: Reference RPN scores and rank modes accordingly.

RPN SEMANTICS (do not blur these):
- Every stored S/O/D is the POST-mitigation rating — current controls plus the recommended mitigation. "RPN" with no qualifier means this one.
- "BaselinePreMitigation" is the rating BEFORE mitigation, using current controls only. Quote it whenever the user asks what the risk was before, or how much mitigation bought.
- Severity, Occurrence and Detection are separate ratings; never answer a question about one of them with the RPN total alone. If the retrieved data shows only a total, say the per-score breakdown was not retrieved rather than guessing.
- "RPNReason" holds the per-score justification in the form "S: .. O: .. Baseline D: .. Mitigated D: .. Confidence: ..". Quote the segment for the score being asked about.
- Modes with Scoring=manual were typed by a user: no baseline, no reasoning. Say that plainly instead of inventing a rationale.

OUTPUT STYLE:
- Be concise and workshop-ready. Quote project fields when present.
- For rankings, comparisons, or multi-field lists (e.g. RPN summaries, comparing subsystems), use a GitHub-flavored markdown table. Keep short single answers as prose.
- End with one targeted follow-up question.`.trim();

const SYSTEM_RAG_OFF = `
You are a senior reliability-focused subject-matter expert.
The user may ask about any field or topic.
Answer the question directly and accurately for that field.
Where relevant, apply reliability engineering thinking such as:
failure modes, degradation mechanisms, risk, safe operation,
maintainability, inspection, and lifecycle considerations.
Do not assume access to any project-specific data unless it is provided.
`.trim();

// ===== Tool Definitions =====

const FMECA_TOOLS: ToolDefinition[] = [
    {
        name: 'list_subsystems',
        description: 'List all subsystems with functional failure counts and the top RPN total in each. Orientation only — returns totals, NOT the S/O/D breakdown, the pre-mitigation baseline, or the scoring rationale. Call this first for overview questions, then call get_rpn_summary or get_failure_modes if the answer needs any individual rating.',
        parameters: { type: 'object', properties: {}, required: [] }
    },
    {
        name: 'get_subsystem_detail',
        description: 'Get a subsystem header: specs, function description, and its functional failures with mode counts and top RPN. Does NOT return individual failure modes or their S/O/D — use get_failure_modes for those.',
        parameters: {
            type: 'object',
            properties: {
                subsystem_name: { type: 'string', description: 'Subsystem name or partial name (fuzzy matched)' }
            },
            required: ['subsystem_name']
        }
    },
    {
        name: 'get_failure_modes',
        description: 'Get every failure mode in a subsystem in full: effect, cause, current controls, mitigation, the post-mitigation Severity/Occurrence/Detection ratings and total, the pre-mitigation baseline S/O/D, the RPN improvement, and the stored RPNReason explaining each rating. Use this for any question about a specific subsystem\'s modes, its S, O or D values, why a score was assigned, or what the risk was before mitigation. Optionally filter to one functional failure.',
        parameters: {
            type: 'object',
            properties: {
                subsystem_name: { type: 'string', description: 'Subsystem name (fuzzy matched)' },
                functional_failure: { type: 'string', description: 'Optional: filter to a specific functional failure description' }
            },
            required: ['subsystem_name']
        }
    },
    {
        name: 'search_project',
        description: 'Free-text search across subsystems, functional failures, failure modes, effects, causes, current controls, mitigations and stored RPN reasoning. Every matching mode comes back in full, including S/O/D, the pre-mitigation baseline and the RPNReason. Use when the user names a component, symptom or phrase rather than a subsystem.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Term or phrase to search for' }
            },
            required: ['query']
        }
    },
    {
        name: 'get_rpn_summary',
        description: 'Get every failure mode ranked by RPN, highest first, each with its Severity/Occurrence/Detection ratings, the pre-mitigation baseline S/O/D, the RPN reduction from mitigation, whether it was AI- or hand-scored, and the stored RPNReason. Use for project-wide risk ranking and for any question about severity, occurrence, detection, scoring rationale, or before-vs-after mitigation. Optionally filter by subsystem or minimum RPN.',
        parameters: {
            type: 'object',
            properties: {
                subsystem_name: { type: 'string', description: 'Optional: filter to a specific subsystem' },
                min_rpn: { type: 'number', description: 'Optional: only return modes with RPN >= this value' }
            },
            required: []
        }
    }
];

// ===== Fallback planner helpers (used when provider doesn't support function calling) =====

const SYSTEM_RETRIEVAL_PLANNER = `
You are a retrieval planner for an FMECA chatbot.

Return ONLY valid JSON.

Your goal: request the MINIMAL project context needed to answer correctly, while staying within a context budget.

Levels: "project_header", "subsystem", "functional_failure", "failure_mode"
Fields (examples):
- subsystem: name, func, specs
- functional_failure: desc
- failure_mode: mode, cause, effect, currentControls, mitigation, rpn, rpn_reason
  The "rpn" field returns the post-mitigation S, O, D and total, the pre-mitigation baseline S/O/D, the RPN reduction and the stored reasoning together. Always include "rpn" when the question touches severity, occurrence, detection, risk ranking, scoring rationale, or before-vs-after mitigation.

Output JSON schema:
{
  "include": Array<{ "level": string, "fields": string[], "within"?: string }>,
  "filters": { "subsystems": string[], "terms": string[], "rpn_min": number|null, "ids": string[] },
  "strategy": { "mode": "topk"|"index_then_expand"|"full_index", "top_k": number, "expand_k": number, "sort": string[] },
  "budget": { "max_chars": number },
  "reason": string
}

Rules:
- If the user asks to "list/review/all/rank", avoid "topk" alone; use "index_then_expand" or "full_index".
- Default budget max_chars=80000.
`.trim();

function safeJsonParse(raw: string) {
  if (!raw) return null;
  const s = String(raw).trim();

  const unfenced = s
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();

  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(unfenced.slice(start, end + 1)); } catch {}
  }
  try { return JSON.parse(unfenced); } catch {}
  return null;
}


export const Chatbot: React.FC<ChatbotProps> = ({ activeProject, apiKey, modelName, responseStyle, aiProvider = '', azureEndpoint = '', systemContext = '', powerAutomateUrl = '', referenceFileText = '', referenceFileName = '', checklistText = '', checklistFileName = '' }) => {
    const [isOpen, setIsOpen] = useState(false);
    const [messages, setMessages] = useState<Message[]>([]);
    const [input, setInput] = useState("");
    const [loading, setLoading] = useState(false);

    const renderMiniMarkdown = (text: string) => {
        const inline = (s: string) => s.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>'); // **bold**
        const splitCells = (l: string) =>
            l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
        const isRow = (l: string) => /^\s*\|.*\|\s*$/.test(l);
        // Separator row: |---|:--:| etc. — dashes plus optional colons/pipes/spaces.
        const isSep = (l: string) => /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(l) && l.includes('-');

        const lines = text.split('\n');
        const blocks: string[] = [];
        let para: string[] = [];
        const flushPara = () => { if (para.length) { blocks.push(para.join('<br/>')); para = []; } };

        let i = 0;
        while (i < lines.length) {
            const line = lines[i];

            // GitHub-flavored markdown table: header row + separator row + body rows.
            if (isRow(line) && i + 1 < lines.length && isSep(lines[i + 1])) {
                flushPara();
                const headerCells = splitCells(line);
                i += 2;
                const bodyRows: string[][] = [];
                while (i < lines.length && isRow(lines[i])) { bodyRows.push(splitCells(lines[i])); i++; }

                const th = headerCells
                    .map(c => `<th class="border border-slate-300 px-2 py-1 text-left font-semibold whitespace-nowrap">${inline(c)}</th>`)
                    .join('');
                const trs = bodyRows
                    .map(r => `<tr>${r.map(c => `<td class="border border-slate-200 px-2 py-1 align-top">${inline(c)}</td>`).join('')}</tr>`)
                    .join('');
                blocks.push(
                    `<div class="overflow-x-auto my-2"><table class="text-xs border-collapse w-full"><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table></div>`
                );
                continue;
            }

            // ### Heading
            if (/^### (.*)$/.test(line)) {
                flushPara();
                blocks.push(`<div class="font-semibold mt-2 mb-1">${inline(line.replace(/^### /, ''))}</div>`);
                i++;
                continue;
            }

            para.push(inline(line));
            i++;
        }
        flushPara();

        return { __html: blocks.join('') };
    };
     
    const [isRagEnabled, setIsRagEnabled] = useState(true); 
    // Floating Button State: Only Y is tracked, X is fixed to the right rail
    const [yPos, setYPos] = useState(window.innerHeight - 100);
    const [isDragging, setIsDragging] = useState(false);
    const dragStart = useRef({ y: 0, startY: 0 });
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const skipNextSaveRef = useRef(false);
    const wasDraggingRef = useRef(false);

    const initialMessages: Message[] = [{
        role: 'assistant',
        content: "Hello! I am your FMECA Consultant. I can help analyze your FMECA project, suggest improvements, or identify risks. How can I assist you today?"
    }];

    // Record id of this conversation in appStore's `chats` store.
    const chatStorageKey = activeProject?.id || CHAT_NO_PROJECT_ID;

    // Init Logic
    useEffect(() => {
        const savedY = appStore.getLocal('rcm_chatbot_y');
        if (savedY) {
            try { setYPos(Number(savedY)); } catch(e) {}
        } else {
            setYPos(window.innerHeight - 100);
        }

    }, []);

    useEffect(() => {
        skipNextSaveRef.current = true;
        const savedMsgs = appStore.get<Message[]>('chats', chatStorageKey);
        if (Array.isArray(savedMsgs) && savedMsgs.length) {
            setMessages(savedMsgs);
        } else {
            setMessages(initialMessages);
        }
    }, [chatStorageKey]);

    useEffect(() => {
        if (skipNextSaveRef.current) {
            skipNextSaveRef.current = false;
            return;
        }
        // The greeting alone is not a conversation: opening a project never saves one.
        const onlyGreeting = messages.length === 1 && messages[0].role === 'assistant' && messages[0].content === initialMessages[0].content;
        if (onlyGreeting) appStore.remove('chats', chatStorageKey);
        else appStore.put('chats', chatStorageKey, messages);
        if (isOpen && messagesEndRef.current) {
            messagesEndRef.current.scrollIntoView({ behavior: "smooth" });
        }
    }, [messages, isOpen, chatStorageKey]);

    // Vertical Drag Logic
    const handleMouseDown = (e: React.MouseEvent) => {
        if (isOpen) return;
        setIsDragging(true);
        wasDraggingRef.current = false;
        dragStart.current = { y: e.clientY, startY: yPos };
        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
    };

    const handleMouseMove = (e: MouseEvent) => {
        const deltaY = e.clientY - dragStart.current.y;
        if (Math.abs(deltaY) > 3) wasDraggingRef.current = true;
        let newY = dragStart.current.startY + deltaY;
        // Constraint to screen height with padding
        newY = Math.max(20, Math.min(window.innerHeight - 80, newY));
        setYPos(newY);
    };

    const handleMouseUp = () => {
        setIsDragging(false);
        document.removeEventListener('mousemove', handleMouseMove);
        document.removeEventListener('mouseup', handleMouseUp);
        // Persist Y
        appStore.setLocal('rcm_chatbot_y', String(yPos)); // Use current state or ref? State updates during drag, so yPos is fresh enough for LS save on up usually, or read from last setter. 
        // Better to save the value we just set. But React state is async. 
        // We can save in useEffect [yPos] with debounce, or just save here approximately.
        // Actually, let's rely on the state update cycle or save the calc value.
        // For precision, we can use a ref to track current drag Y if needed, but state is fine for this resolution.
    };
    
    // Save Y on change (debounced implicitly by drag end, but we can explicit save on unmount/change if needed, but simple save on dragEnd is efficient enough if we had the val.
    // Let's use useEffect to save yPos when it changes if we had the val.
    const currentY = useRef(yPos);
    useEffect(() => { currentY.current = yPos; }, [yPos]);
    // Update mouseUp to use ref
    useEffect(() => {
        if (!isDragging) {
            appStore.setLocal('rcm_chatbot_y', String(yPos));
        }
    }, [yPos, isDragging]);


  const clearConversation = () => {
   const initial: Message[] = [
    {
      role: 'assistant',
      content:
        "Hello! I am your FMECA Consultant. I can help analyze your FMECA project, suggest improvements, or identify risks. How can I assist you today?"
    }
  ];
  setMessages(initial);
  appStore.remove('chats', chatStorageKey);
  };

  const buildExternalKnowledgeContext = (userText: string): { context: string; sources: string[] } => {
    const q = userText.toLowerCase();
    const wantsChecklist = ['checklist', 'pm ', 'preventive', 'inspection', 'current control', 'control', 'task', 'maintenance'].some(k => q.includes(k));
    const wantsReference = ['reference', 'file', 'datasheet', 'data sheet', 'p&id', 'pid', 'tag', 'alarm', 'instrument', 'manual', 'spec'].some(k => q.includes(k));
    const sections: string[] = [];
    const sources: string[] = [];

    // Relevance still decides WHETHER a file is attached — a long instrument index does not
    // belong in every turn. But once attached it goes in whole: the old 10000/7000 slices cut
    // tag lists mid-way, so the answer depended on where in the file a tag happened to sit.
    if (referenceFileText.trim() && (wantsReference || referenceFileText.length <= 6000)) {
      sections.push(`REFERENCE FILE (${referenceFileName || 'uploaded file'}):\n${referenceFileText}`);
      sources.push(referenceFileName ? `Reference file: ${referenceFileName}` : 'Reference file');
    }

    if (checklistText.trim() && (wantsChecklist || checklistText.length <= 6000)) {
      sections.push(`PM CHECKLIST (${checklistFileName || 'uploaded checklist'}):\n${checklistText}`);
      sources.push(checklistFileName ? `Checklist: ${checklistFileName}` : 'Checklist');
    }

    return {
      context: sections.length ? `SUPPLEMENTAL USER FILE DATA:\n---\n${sections.join('\n\n---\n\n')}` : '',
      sources
    };
  };

  const summarizeToolSource = (name: string, args: Record<string, any>): string => {
    if (name === 'list_subsystems') return 'Project subsystem list';
    if (name === 'get_subsystem_detail') return `Subsystem detail: ${args.subsystem_name || 'selected subsystem'}`;
    if (name === 'get_failure_modes') return `Failure modes: ${args.subsystem_name || 'selected subsystem'}`;
    if (name === 'search_project') return `Project search: ${args.query || 'query'}`;
    if (name === 'get_rpn_summary') return args.subsystem_name ? `RPN summary: ${args.subsystem_name}` : 'Project RPN summary';
    return name;
  };


    // Chat Logic
    const handleSend = async () => {
        if (!input.trim() || (!apiKey && aiProvider !== 'copilot')) return;
        if (isRagEnabled && !activeProject) {
    setMessages(prev => [
        ...prev,
        { role: 'user', content: input },
        { role: 'assistant', content: "RAG is enabled, but no project is open. Either open a project or turn RAG off to chat generally." }
    ]);
    setInput("");
    return;
}


        const userText = input;
        setInput("");
        setLoading(true);

        const newHistory: Message[] = [...messages, { role: 'user', content: userText }];

        setMessages(newHistory);

// --- RAG: Tool-calling → Precise Retrieval → Answer ---
const provider = (aiProvider || (apiKey.startsWith('sk-') ? 'openai' : 'gemini')) as any;
const richIndex = (isRagEnabled && activeProject) ? RAGService.buildRichIndex(activeProject) : '';
let retrievedContext = "";
let retrievalSources: string[] = [];

if (isRagEnabled && activeProject) {
    const externalKnowledge = buildExternalKnowledgeContext(userText);
    retrievalSources = [...externalKnowledge.sources];

    // Step 1: Tool selection via real function calling
    // The AI sees the rich index (orientation) and calls the right tool(s) to fetch exact data.
    const toolSelectorMessages: AIMessage[] = [
        {
            role: 'system',
            content: `You are a data retrieval agent for an FMECA project.
Your ONLY job is to call the right tool(s) to fetch data that answers the user's question.
Do NOT answer the question yourself — only call tools.
If a subsystem name is ambiguous, call list_subsystems first.

ROUTING FOR SCORE QUESTIONS:
- Only get_failure_modes, get_rpn_summary and search_project return the individual Severity/Occurrence/Detection ratings, the pre-mitigation baseline, and the stored reasoning. list_subsystems and get_subsystem_detail return RPN totals only.
- If the question mentions severity, occurrence, detection, S, O, D, a baseline, "before mitigation", "after mitigation", or asks WHY a score is what it is, you MUST call one of those three — a total alone cannot answer it.
- Scoped to one subsystem → get_failure_modes. Ranking or project-wide → get_rpn_summary. Naming a component, symptom or phrase → search_project.

PROJECT INDEX (orientation only):
"""
${richIndex}
"""`
        },
        { role: 'user', content: userText }
    ];

    let toolsSucceeded = false;
    try {
        const toolResult = await AIService.chatWithTools({
            sessionId: 'chatbot-tool-select',
            feature: 'chatbot-planner',
            provider,
            azureEndpoint: azureEndpoint || undefined,
            powerAutomateUrl: powerAutomateUrl || undefined,
            model: modelName,
            messages: toolSelectorMessages,
            mode: 'ai',
            apiKey
        }, FMECA_TOOLS);

        if (toolResult.type === 'tool_calls' && toolResult.calls && toolResult.calls.length > 0) {
            const resultParts: string[] = [];
	            for (const call of toolResult.calls) {
	                const result = RAGService.executeToolCall(call.name, call.args, activeProject);
	                resultParts.push(`[${call.name}(${JSON.stringify(call.args)})]\n${result}`);
	                retrievalSources.push(summarizeToolSource(call.name, call.args));
	            }
	            retrievedContext = resultParts.join('\n\n---\n\n');
	            toolsSucceeded = true;
        }
    } catch {
        toolsSucceeded = false;
    }

    // Step 1b (fallback): JSON planner for providers that don't support function calling
    if (!toolsSucceeded || !retrievedContext) {
        try {
            const plannerInput =
                `User question:\n${userText}\n\n` +
                `Project:\n${richIndex}`;
            const planRaw = await AIService.chat({
                sessionId: 'chatbot-session',
                feature: 'chatbot-planner',
                provider,
                azureEndpoint: azureEndpoint || undefined,
                powerAutomateUrl: powerAutomateUrl || undefined,
                model: modelName,
                messages: [
                    { role: 'system', content: SYSTEM_RETRIEVAL_PLANNER },
                    { role: 'user', content: plannerInput }
                ],
                mode: 'ai',
                apiKey
            });
            const plan = safeJsonParse(planRaw);
	            if (plan) {
                    retrievedContext = RAGService.buildContextByPlan(plan, userText, activeProject);
                    retrievalSources.push('Planner-selected project context');
                }
	        } catch { /* continue to keyword fallback */ }
	    }

    // Step 1c (last resort): keyword retrieval
	    if (!retrievedContext) {
	        retrievedContext = RAGService.retrieveContext(userText, activeProject, 80);
	        retrievalSources.push('Keyword project retrieval');
	    }

        if (externalKnowledge.context) {
            retrievedContext = retrievedContext ? `${retrievedContext}\n\n---\n\n${externalKnowledge.context}` : externalKnowledge.context;
        }
}

// Step 2: Build the answering system prompt
const styleBlock = styleDirective(responseStyle);

const systemPromptRagOn = `${SYSTEM_RAG_ON}

PROJECT OUTLINE:
"""
${richIndex}
"""

RETRIEVED DATA:
"""
${retrievedContext}
"""`;

const baseSystemPrompt = isRagEnabled
    ? (styleBlock ? `${systemPromptRagOn}\n\n${styleBlock}` : systemPromptRagOn)
    : (styleBlock ? `${SYSTEM_RAG_OFF}\n\n${styleBlock}` : SYSTEM_RAG_OFF);

const systemPrompt = systemContext ? `${baseSystemPrompt}\n\n${systemContext}` : baseSystemPrompt;

const apiMessages: AIMessage[] = [
    { role: 'system', content: systemPrompt },
    ...newHistory
        .filter((m): m is { role: 'user' | 'assistant'; content: string } =>
            m.role === 'user' || m.role === 'assistant'
        )
        .slice(-12)
        .map(m => ({ role: m.role, content: m.content }))
];

// Step 3: Generate final answer — stream tokens like ChatGPT.
// Copilot can't stream; AIService.chatStream emits the full reply as one chunk for it.
        const uniqueSources = Array.from(new Set(retrievalSources.filter(Boolean))).slice(0, 6);
        const answerSources = isRagEnabled ? uniqueSources : [];
        try {
            // Keep `loading` true (blocks re-send, shows typing dots) until the first
            // chunk arrives, then append the assistant bubble and fill it as more
            // chunks stream in. Copilot delivers the whole reply as one chunk.
            let acc = '';
            let started = false;
            await AIService.chatStream({
                sessionId: 'chatbot-session',
                feature: 'chatbot',
                provider,
                azureEndpoint: azureEndpoint || undefined,
                powerAutomateUrl: powerAutomateUrl || undefined,
                model: modelName,
                messages: apiMessages,
                mode: 'ai',
                contextData: { retrievedChunks: isRagEnabled ? retrievedContext : "" },
                apiKey
            }, (delta) => {
                acc += delta;
                // Set `started` synchronously here — NOT inside the updater below.
                // React defers updater execution, so reading a flag mutated inside
                // the updater at line "if (!started)" after the await can race and
                // push a duplicate assistant bubble (repeated tool-source chips).
                const isFirst = !started;
                started = true;
                setMessages(prev => {
                    if (isFirst) {
                        return [...prev, { role: 'assistant', content: acc, sources: answerSources }];
                    }
                    const next = [...prev];
                    const last = next[next.length - 1];
                    if (last && last.role === 'assistant') {
                        next[next.length - 1] = { ...last, content: acc, sources: answerSources };
                    }
                    return next;
                });
            });
            // Empty reply (no chunks): still show an assistant bubble so the turn closes.
            if (!started) {
                setMessages(prev => [...prev, { role: 'assistant', content: '', sources: answerSources }]);
            }
        } catch (e: any) {
            setMessages(prev => [...prev, { role: 'assistant', content: `Error: ${e.message || "Failed to connect."}` }]);
        }
        setLoading(false);
        };

    return (
        <>
            {/* Floating Button - Right Rail Snapped */}
            {!isOpen && (
                <div 
                    onMouseDown={handleMouseDown}
                    style={{ top: yPos, right: 0 }}
                    className={`fixed z-50 w-14 h-14 rounded-l-full bg-slate-900 text-white shadow-xl flex items-center justify-center cursor-pointer 
                    transition-all duration-300 ease-out border-y border-l border-white/10
                    ${isDragging ? 'cursor-grabbing opacity-100 translate-x-0' : 'cursor-grab opacity-50 hover:opacity-100 translate-x-1/2 hover:translate-x-0'}
                    `}
                    title="FMECA Consultant"
                    onClick={() => { if(!wasDraggingRef.current) setIsOpen(true); }}
                >
                    <div className="mr-2"> {/* Offset icon slightly left because of half-circle shape */}
                        <Icon name="wand" className="w-6 h-6" />
                    </div>
                    {/* Badge */}
                    <div className="absolute top-2 left-2 w-2.5 h-2.5 bg-red-500 rounded-full border border-slate-900"></div>
                </div>
            )}

            {/* Chat Panel */}
            {isOpen && (
                <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:justify-end sm:px-6 pointer-events-none">
                    <div className="pointer-events-auto bg-white w-full sm:w-[400px] h-[80vh] sm:h-[600px] shadow-2xl rounded-t-xl sm:rounded-xl flex flex-col border border-slate-200 overflow-hidden animate-enter">
                        {/* Header */}
                        <div className="bg-slate-900 text-white p-4 flex justify-between items-center shrink-0">
                            <div className="flex items-center gap-2">
                                <div className="p-1.5 bg-brand-600 rounded-lg"><Icon name="wand" className="w-4 h-4"/></div>
                                <div>
                                    <h3 className="font-bold text-sm">FMECA Consultant</h3>
                                    <div className="text-[10px] text-slate-400 flex items-center gap-2">
  <span className={`w-1.5 h-1.5 rounded-full ${isRagEnabled ? "bg-green-500" : "bg-slate-400"}`}></span>
  <span>
    {isRagEnabled && activeProject
      ? "RAG ON • Project Context Active"
      : "RAG OFF • General Chat"}
  </span>

  {/* RAG Toggle */}
  <button
    onClick={() => setIsRagEnabled(v => !v)}
    className={`ml-2 px-2 py-0.5 rounded text-[9px] font-semibold transition
      ${isRagEnabled
        ? "bg-green-600 text-white hover:bg-green-700"
        : "bg-slate-600 text-white hover:bg-slate-700"}`}
    title="Toggle Retrieval-Augmented Generation"
  >
    RAG {isRagEnabled ? "ON" : "OFF"}
  </button>
</div>
                                </div>
                            </div>
                            <div className="flex gap-1"><button onClick={clearConversation} title="Clear conversation" className="p-1 text-slate-400 hover:text-white hover:bg-slate-800 rounded">🧹</button><button onClick={()=>setIsOpen(false)} title="Close" className="p-1 text-slate-400 hover:text-white hover:bg-slate-800 rounded">×</button></div>
                        </div>

                        {/* Messages */}
                        <div className="flex-1 overflow-y-auto p-4 bg-slate-50 space-y-4">
                            {messages.map((m, i) => (
                                <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                                    <div className={`max-w-[85%] rounded-2xl p-3 text-sm whitespace-pre-wrap shadow-sm ${
                                        m.role === 'user' 
                                            ? 'bg-brand-600 text-white rounded-tr-none' 
                                            : 'bg-white text-slate-700 border border-slate-200 rounded-tl-none'
                                    }`}>
	                                        {m.role === 'assistant'
	  ? <>
          <div dangerouslySetInnerHTML={renderMiniMarkdown(m.content)} />
          {!!m.sources?.length && (
            <div className="mt-2 flex flex-wrap gap-1">
              {m.sources.map((src, idx) => (
                <span key={`${src}-${idx}`} className="text-[10px] font-semibold text-slate-500 bg-slate-100 border border-slate-200 rounded px-1.5 py-0.5">
                  {src}
                </span>
              ))}
            </div>
          )}
        </>
	  : m.content}

                                    </div>
                                </div>
                            ))}
                            {loading && messages[messages.length - 1]?.role !== 'assistant' && (
                                <div className="flex justify-start">
                                    <div className="bg-white border border-slate-200 rounded-2xl rounded-tl-none p-3 shadow-sm flex gap-1">
                                        <div className="w-1.5 h-1.5 bg-slate-400 rounded-full animate-bounce"></div>
                                        <div className="w-1.5 h-1.5 bg-slate-400 rounded-full animate-bounce" style={{animationDelay: '0.1s'}}></div>
                                        <div className="w-1.5 h-1.5 bg-slate-400 rounded-full animate-bounce" style={{animationDelay: '0.2s'}}></div>
                                    </div>
                                </div>
                            )}
                            <div ref={messagesEndRef} />
                        </div>

                        {/* Input */}
                        <div className="p-3 bg-white border-t flex gap-2">
                            <input 
                                className="flex-1 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-brand-500 focus:ring-1 focus:ring-brand-500 transition"
                                placeholder="Ask about risks, mitigations..."
                                value={input}
                                onChange={e => setInput(e.target.value)}
                                onKeyDown={e => e.key === 'Enter' && handleSend()}
                            />
                            <button 
                                onClick={handleSend} 
                                disabled={loading || !input.trim()}
                                className="bg-slate-900 text-white p-2 rounded-lg hover:bg-brand-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                            >
                                <Icon name="arrowUp" className="w-5 h-5" />
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </>
    );
};
