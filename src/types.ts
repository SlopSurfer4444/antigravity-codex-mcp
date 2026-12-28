import { z } from 'zod';
import { EFFORT_SYNTAX_RE, resolveEffectiveAliases } from './utils/codex_bridge.js';
import type { SpawnWindow } from './utils/disk_state.js';

export const TOOLS = {
    CODEX: 'codex',
    AGY: 'agy',
    AGY_REVIEW: 'agy_review',
    REVIEW: 'review',
    ADVERSARIAL_REVIEW: 'adversarial_review',
    LIST_MODELS: 'listModels',
    PING: 'ping',
    HELP: 'help',
    LIST_SESSIONS: 'listSessions',
    WEBSEARCH: 'websearch',
    JOB_STATUS: 'job_status',
    LIST_JOBS: 'list_jobs',
    CANCEL_JOB: 'cancel_job',
} as const;

export type ToolName = typeof TOOLS[keyof typeof TOOLS];
export type JobBackend = 'codex' | 'agy';
export type AgyMode = 'plan' | 'default' | 'accept-edits' | 'auto';
export type AgyUsage = Partial<Record<'input_tokens' | 'output_tokens' | 'thinking_tokens' | 'cache_read_tokens' | 'total_tokens', number>>;
export type JobTool = typeof TOOLS.AGY | typeof TOOLS.AGY_REVIEW | typeof TOOLS.CODEX | typeof TOOLS.REVIEW | typeof TOOLS.ADVERSARIAL_REVIEW | typeof TOOLS.WEBSEARCH;
export type JobStatus = 'running' | 'done' | 'failed' | 'cancelled';
export type ServiceTier = 'priority' | 'ultrafast' | null;

export interface ServerConfig {
    name: string;
    version: string;
}

export interface ToolDefinition {
    name: ToolName;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, unknown>; required: string[] };
    outputSchema?: { type: 'object'; properties?: Record<string, unknown>; required?: string[] };
    annotations?: {
        title?: string;
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
    };
}

export type ToolResult = {
    content: { type: 'text'; text: string; _meta?: Record<string, unknown> }[];
};

export type JobDetails = {
    mode?: AgyMode;
    usage?: AgyUsage;
    sandbox?: string;
    base?: string;
    commit?: string;
    query?: string;
    numResults?: number;
    searchDepth?: 'basic' | 'full';
    timestamp?: string;
};

export interface JobMetadata {
    backend?: JobBackend;
    agyConversationId?: string | null;
    jobId: string;
    status: JobStatus;
    tool: JobTool;
    model: string | null;
    reasoningEffort: string | null;
    serviceTier: ServiceTier;
    sessionId: string | null;
    codexSessionId: string | null;
    workingDirectory: string;
    startedAt: string;
    finishedAt: string | null;
    durationMs: number | null;
    runnerPid: number | null;
    childPid: number | null;
    exitCode: number | null;
    error: string | null;
    logFile: string;
    stdoutFile: string;
    stderrFile: string;
}

export type PublicJob<Status extends JobStatus = JobStatus> = Omit<JobMetadata, 'status'> & JobDetails & {
    status: Status;
};

export type JobWaitCommands = {
    waitCommand: string;
    waitCommandPosix: string;
};

export type StartedJob = PublicJob<'running'> & JobWaitCommands;
export type JobStatusResult = PublicJob & Partial<JobWaitCommands> & {
    logTail?: string;
    result?: string | null;
    structuredOutput?: unknown;
};

export interface JobState extends JobMetadata {
    result?: string | null;
    structuredOutput?: unknown;
    sessionRevision?: number;
    runnerStartTime?: string | null;
    childStartTime?: string | null;
    runnerStartUtc?: string | null;
    childStartUtc?: string | null;
    runnerSpawnWindow?: SpawnWindow;
    childSpawnWindow?: SpawnWindow;
    details?: JobDetails;
}

export interface JobSpecMetadata {
    backend?: JobBackend;
    bridgeDepth?: number;
    agyConversationId?: string;
    workingDirectory: string;
    model?: string;
    reasoningEffort?: string;
    serviceTier: ServiceTier;
    sessionId?: string;
    codexSessionId?: string | null;
    sessionDirectory?: string;
    sessionRevision?: number;
    sessionBaseRevision?: number | null;
    resetSession?: boolean;
    prompt?: string;
    details?: JobDetails;
}

export interface JobSpec extends JobSpecMetadata {
    tool: JobTool;
    executable: string;
    args: string[];
    shell: false;
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdinPrompt: string | null;
    useStreamingJson: boolean;
}

export const getModelDescription = (toolType: 'codex' | 'review' | 'adversarial_review') => {
    const aliases = resolveEffectiveAliases();
    const aliasHint = `Aliases auto-resolve from ~/.codex/models_cache.json: sol (${aliases.sol}), astra (${aliases.astra}), terra (${aliases.terra}), or pass any exact slug.`;
    if (toolType === 'adversarial_review') {
        return `Model or alias for skeptical audit (defaults to astra -> ${aliases.astra}). ${aliasHint}`;
    }
    if (toolType === 'review') {
        return `Model or alias for code review (defaults to sol -> ${aliases.sol}). ${aliasHint}`;
    }
    return `Model or alias to use (defaults to sol -> ${aliases.sol}). ${aliasHint}`;
};

export const SandboxMode = z.enum([
    'read-only',
    'workspace-write',
    'danger-full-access',
]);

const EffortSchema = z.string().regex(EFFORT_SYNTAX_RE, {
    error: 'Invalid reasoning effort (use low, medium, high, xhigh, max, ultra, etc.)',
}).optional();
const ServiceTierSchema = z.string().optional();
const serviceTierFields = {
    serviceTier: ServiceTierSchema,
    service_tier: ServiceTierSchema,
    speed: ServiceTierSchema,
};

const CliValue = z.string().refine((s) => !/^\s*-|[\x00-\x1f\x7f]/.test(s), 'Invalid CLI argument');
export const CodexToolSchema = z.object({
    prompt: z.string(),
    sessionId: z
        .string()
        .max(256, { error: 'Session ID must be 256 characters or fewer' })
        .regex(/^[a-zA-Z0-9_-]+$/, {
            error: 'Session ID can only contain letters, numbers, hyphens, and underscores',
        })
        .optional(),
    resetSession: z.boolean().optional(),
    model: CliValue.optional(),
    reasoningEffort: EffortSchema,
    reasoning_effort: EffortSchema,
    ...serviceTierFields,
    sandbox: SandboxMode.optional(),
    fullAuto: z.boolean().optional(),
    workingDirectory: z.string().optional(),
    callbackUri: z.string().optional(),
});

export const ReviewToolSchema = z.object({
    prompt: z.string().optional(),
    uncommitted: z.boolean().optional(),
    base: CliValue.optional(),
    commit: CliValue.optional(),
    title: z.string().optional(),
    model: CliValue.optional(),
    reasoningEffort: EffortSchema,
    reasoning_effort: EffortSchema,
    ...serviceTierFields,
    workingDirectory: z.string().optional(),
});

export const AdversarialReviewToolSchema = z.object({
    proposal: z.string().optional(),
    prompt: z.string().optional(),
    focus: z.string().optional(),
    model: CliValue.optional(),
    reasoningEffort: EffortSchema,
    reasoning_effort: EffortSchema,
    ...serviceTierFields,
    workingDirectory: z.string().optional(),
});

export const ListModelsToolSchema = z.object({
    includeHidden: z.boolean().optional(),
});

export const PingToolSchema = z.object({
    message: z.string().optional(),
});
export const HelpToolSchema = z.object({});
export const ListSessionsToolSchema = z.object({});
export const WebSearchToolSchema = z.object({
    query: z.string().min(1, 'Search query cannot be empty'),
    model: CliValue.optional(),
    reasoningEffort: EffortSchema,
    reasoning_effort: EffortSchema,
    workingDirectory: z.string().optional(),
    ...serviceTierFields,
    numResults: z.number().int().min(1).max(50).optional().default(10),
    searchDepth: z.enum(['basic', 'full']).optional().default('basic'),
});

const JobIdSchema = z.string().regex(/^job-\d{13}-[a-f0-9]{12}$/, 'Invalid jobId');

export const JobStatusToolSchema = z.object({
    jobId: JobIdSchema,
    tailLines: z.number().int().min(0).max(200).default(40),
    includeOutput: z.boolean().default(true),
});

export const ListJobsToolSchema = z.object({
    status: z.enum(['all', 'running', 'done', 'failed', 'cancelled']).default('all'),
    limit: z.number().int().min(1).max(100).default(20),
});

export const CancelJobToolSchema = z.object({ jobId: JobIdSchema });

const agyEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional();
const agyFields = {
    model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/).optional(),
    effort: agyEffort,
    reasoningEffort: agyEffort,
    reasoning_effort: agyEffort,
    timeoutSeconds: z.number().int().min(1).max(7200).optional(),
    workingDirectory: z.string().optional(),
};

const schemaObject = z.record(z.string(), z.json());
const agySchema = z.union([z.string(), schemaObject]).transform((value, ctx) => {
    if (typeof value === 'string' && /^(string|number|integer|boolean)$/.test(value)) return value;
    const json = typeof value === 'string' ? value : JSON.stringify(value);
    if (Buffer.byteLength(json) <= 256 * 1024 && json.trimStart().startsWith('{')) {
        try {
            return JSON.parse(json) as Record<string, unknown>;
        }
        catch { /* invalid JSON */ }
    }
    ctx.addIssue({ code: 'custom', message: 'Expected a primitive schema name or JSON Schema object up to 256 KiB' });
    return z.NEVER;
});

export const AgyToolSchema = z.object({
    ...agyFields,
    prompt: z.string().min(1),
    sessionId: z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/).optional(),
    resetSession: z.boolean().optional(),
    mode: z.enum(['plan', 'default', 'accept-edits', 'auto']).default('plan'),
    agent: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).optional(),
    jsonSchema: agySchema.optional(),
});

const gitRef = z.string().min(1).refine((ref) => !/^-|[\s\x00-\x1f\x7f:]|\.\.|@\{/.test(ref), 'Invalid Git ref');
export const AgyReviewToolSchema = z.object({
    ...agyFields,
    proposal: z.string().optional(),
    prompt: z.string().optional(),
    focus: z.string().optional(),
    uncommitted: z.boolean().optional(),
    base: gitRef.optional(),
    commit: gitRef.optional(),
    title: z.string().optional(),
}).refine(({ uncommitted, base, commit }) => [uncommitted, base, commit].filter(Boolean).length <= 1,
    'Choose one of uncommitted, base or commit');
