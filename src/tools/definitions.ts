import { TOOLS, getModelDescription, type ToolDefinition } from '../types.js';
import { DEFAULT_SERVICE_TIER_ENV } from '../utils/codex_bridge.js';

const EFFORT_PROPERTY = {
    type: 'string',
    pattern: '^[a-z0-9][a-z0-9_-]{0,31}$',
    description: 'Reasoning effort depth: none, minimal, low, medium, high, xhigh, max, ultra (also accepts snake_case reasoning_effort).',
};
const serviceTierProperties = {
    serviceTier: {
        type: 'string',
        description: `Speed tier: fast (priority), ultrafast, or default/standard to disable the override. Case-insensitive. Falls back to ${DEFAULT_SERVICE_TIER_ENV}. Check listModels for supported tiers.`,
    },
    service_tier: { type: 'string', description: 'Alias for serviceTier.' },
    speed: { type: 'string', description: 'Alias for serviceTier.' },
};
const backgroundJobHelp = 'Returns a background job immediately. Run waitCommand or waitCommandPosix (Bash or Zsh), or call job_status with jobId for output.';
const backgroundJobOutput: ToolDefinition['outputSchema'] = {
    type: 'object',
    properties: {
        jobId: { type: 'string' },
        status: { const: 'running' },
        runnerPid: { type: ['integer', 'null'] },
        tool: { type: 'string' },
        model: { type: ['string', 'null'] },
        serviceTier: { type: ['string', 'null'] },
        sessionId: { type: ['string', 'null'] },
        logFile: { type: 'string' },
        stdoutFile: { type: 'string' },
        stderrFile: { type: 'string' },
        waitCommand: { type: 'string' },
        waitCommandPosix: { type: 'string' },
    },
    required: ['jobId', 'status', 'runnerPid', 'tool', 'model', 'serviceTier', 'sessionId', 'logFile', 'stdoutFile', 'stderrFile', 'waitCommand', 'waitCommandPosix'],
};
const jobIdProperty = { type: 'string', description: 'Job ID returned by a background tool.' };

const agyEffort = { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] };
const agyProperties = {
    model: { type: 'string', description: 'Antigravity alias (e.g. neon-xhigh, carbon, flash) or exact slug. See listModels.' },
    effort: agyEffort,
    reasoningEffort: { ...agyEffort, description: 'Alias for effort.' },
    reasoning_effort: { ...agyEffort, description: 'Alias for effort.' },
    timeoutSeconds: { type: 'integer', minimum: 1, maximum: 7200 },
    workingDirectory: { type: 'string', description: 'Workspace directory. Use the same directory to resume.' },
};

export const toolDefinitions: ToolDefinition[] = [
    {
        name: TOOLS.AGY,
        description: 'Run Antigravity CLI in a sandbox. Defaults to read-only plan mode. ' + backgroundJobHelp,
        inputSchema: {
            type: 'object',
            properties: {
                ...agyProperties,
                prompt: { type: 'string', minLength: 1 },
                sessionId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,256}$' },
                resetSession: { type: 'boolean', description: 'Start a fresh conversation and replace this session on success.' },
                mode: { type: 'string', enum: ['plan', 'default', 'accept-edits', 'auto'], default: 'plan' },
                agent: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$' },
                jsonSchema: { type: ['string', 'object'], description: 'string, number, integer, boolean or a JSON Schema object (up to 256 KiB).' },
            },
            required: ['prompt'],
        },
        outputSchema: backgroundJobOutput,
        annotations: { title: 'Execute Antigravity CLI', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    {
        name: TOOLS.AGY_REVIEW,
        description: 'Read-only Antigravity review of a proposal or Git changes. Defaults to uncommitted changes and Neon XHigh. ' + backgroundJobHelp,
        inputSchema: {
            type: 'object',
            properties: {
                ...agyProperties,
                proposal: { type: 'string', description: 'Plan, design or diff to review.' },
                prompt: { type: 'string', description: 'Custom instructions or review target.' },
                focus: { type: 'string' }, title: { type: 'string' },
                uncommitted: { type: 'boolean', description: 'Include working tree status and diff.' },
                base: { type: 'string', description: 'Compare HEAD with this base ref.' },
                commit: { type: 'string', description: 'Review changes in a single commit.' },
            },
            required: [],
        },
        outputSchema: backgroundJobOutput,
        annotations: { title: 'Antigravity Review', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    {
        name: TOOLS.CODEX,
        description: 'Start Codex CLI for coding, architecture, or read-only consultation with optional sessionId resume. ' + backgroundJobHelp,
        inputSchema: {
            type: 'object',
            properties: {
                prompt: {
                    type: 'string',
                    description: 'The coding task, question, or analysis request (passed cleanly via stdin; no Windows cmd length limits).',
                },
                sessionId: {
                    type: 'string',
                    description: 'Optional session ID for multi-turn conversational context.',
                },
                resetSession: {
                    type: 'boolean',
                    description: 'Start a fresh Codex thread. A successful reset replaces the session history.',
                },
                model: {
                    type: 'string',
                    description: getModelDescription('codex'),
                },
                reasoningEffort: EFFORT_PROPERTY,
                reasoning_effort: {
                    ...EFFORT_PROPERTY,
                    description: 'Alias for reasoningEffort.',
                },
                ...serviceTierProperties,
                sandbox: {
                    type: 'string',
                    enum: ['read-only', 'workspace-write', 'danger-full-access'],
                    description: 'Sandbox policy for shell command execution (read-only recommended for reviews/consults).',
                },
                fullAuto: {
                    type: 'boolean',
                    description: 'Enable automatic approval review in the workspace-write sandbox.',
                },
                workingDirectory: {
                    type: 'string',
                    description: 'Working directory for the agent (passed via -C and process cwd).',
                },
                callbackUri: {
                    type: 'string',
                    description: 'Optional MCP callback URI passed via environment.',
                },
            },
            required: ['prompt'],
        },
        outputSchema: backgroundJobOutput,
        annotations: {
            title: 'Execute Codex CLI',
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
        },
    },
    {
        name: TOOLS.REVIEW,
        description: 'Start a read-only code review against a repository. Supports uncommitted changes with a custom review prompt. ' + backgroundJobHelp,
        inputSchema: {
            type: 'object',
            properties: {
                prompt: {
                    type: 'string',
                    description: 'Custom review instructions or focus areas (works both standalone and together with uncommitted=true).',
                },
                uncommitted: {
                    type: 'boolean',
                    description: 'Review staged, unstaged, and untracked changes in the working tree.',
                },
                base: {
                    type: 'string',
                    description: 'Review changes against a specific base branch (e.g., "main").',
                },
                commit: {
                    type: 'string',
                    description: 'Review the changes introduced by a specific commit SHA.',
                },
                title: {
                    type: 'string',
                    description: 'Title for a commit review or for uncommitted changes with a custom prompt.',
                },
                model: {
                    type: 'string',
                    description: getModelDescription('review'),
                },
                reasoningEffort: EFFORT_PROPERTY,
                reasoning_effort: {
                    ...EFFORT_PROPERTY,
                    description: 'Alias for reasoningEffort.',
                },
                ...serviceTierProperties,
                workingDirectory: {
                    type: 'string',
                    description: 'Working directory to run the review in.',
                },
            },
            required: [],
        },
        outputSchema: backgroundJobOutput,
        annotations: {
            title: 'Code Review',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
        },
    },
    {
        name: TOOLS.ADVERSARIAL_REVIEW,
        description: 'Start a skeptical, read-only architecture, plan, or diff audit. Defaults to Astra with high effort. ' + backgroundJobHelp,
        inputSchema: {
            type: 'object',
            properties: {
                proposal: {
                    type: 'string',
                    description: 'Architecture proposal, plan, diff summary, or design decision to challenge.',
                },
                prompt: {
                    type: 'string',
                    description: 'Alias for proposal (additional instructions or target diff/files to inspect).',
                },
                focus: {
                    type: 'string',
                    description: 'Optional specific invariants, security boundaries, or failure modes to scrutinize.',
                },
                model: {
                    type: 'string',
                    description: getModelDescription('adversarial_review'),
                },
                reasoningEffort: {
                    ...EFFORT_PROPERTY,
                    description: 'Reasoning effort (defaults to "high"; supports low, medium, high, xhigh, max, ultra).',
                },
                reasoning_effort: {
                    ...EFFORT_PROPERTY,
                    description: 'Alias for reasoningEffort (defaults to "high").',
                },
                ...serviceTierProperties,
                workingDirectory: {
                    type: 'string',
                    description: 'Repository root directory to inspect read-only.',
                },
            },
            required: [],
        },
        outputSchema: backgroundJobOutput,
        annotations: {
            title: 'Adversarial Audit',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
        },
    },
    {
        name: TOOLS.LIST_MODELS,
        description: `List Antigravity models and aliases from agy models plus Codex models, supported reasoning efforts and service tiers, and resolved model aliases from ~/.codex/models_cache.json. Shows ${DEFAULT_SERVICE_TIER_ENV}.`,
        inputSchema: {
            type: 'object',
            properties: {
                includeHidden: {
                    type: 'boolean',
                    description: 'Include hidden/internal models from models_cache.json.',
                },
            },
            required: [],
        },
        annotations: {
            title: 'List Models',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
    },
    {
        name: TOOLS.PING,
        description: `Test the MCP connection. Response metadata lists background job commands, serviceTier options and ${DEFAULT_SERVICE_TIER_ENV}.`,
        inputSchema: {
            type: 'object',
            properties: {
                message: {
                    type: 'string',
                    description: 'Message to echo back',
                },
            },
            required: [],
        },
        annotations: {
            title: 'Ping Server',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
    },
    {
        name: TOOLS.HELP,
        description: `Get MCP usage for background jobs, serviceTier and ${DEFAULT_SERVICE_TIER_ENV}.`,
        inputSchema: {
            type: 'object',
            properties: {},
            required: [],
        },
        annotations: {
            title: 'Get Help',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
    },
    {
        name: TOOLS.LIST_SESSIONS,
        description: 'List active saved conversation sessions, including Antigravity conversations, Codex thread IDs and service tiers.',
        inputSchema: {
            type: 'object',
            properties: {},
            required: [],
        },
        annotations: {
            title: 'List Sessions',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
    },
    {
        name: TOOLS.WEBSEARCH,
        description: 'Start a search using the native Codex web search tool in a read-only session. ' + backgroundJobHelp,
        inputSchema: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Search query string',
                },
                model: {
                    type: 'string',
                    description: 'Model slug or alias. When a speed tier is active, defaults to CODEX_DEFAULT_MODEL or sol. Otherwise uses the Codex CLI model if omitted.',
                },
                reasoningEffort: EFFORT_PROPERTY,
                reasoning_effort: { ...EFFORT_PROPERTY, description: 'Alias for reasoningEffort.' },
                workingDirectory: { type: 'string', description: 'Working directory for Codex CLI.' },
                ...serviceTierProperties,
                numResults: {
                    type: 'number',
                    description: 'Number of results to return (default: 10)',
                },
                searchDepth: {
                    type: 'string',
                    enum: ['basic', 'full'],
                    description: 'Search depth: basic or full',
                },
            },
            required: ['query'],
        },
        outputSchema: backgroundJobOutput,
        annotations: {
            title: 'Web Search',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
        },
    },
    {
        name: TOOLS.JOB_STATUS,
        description: 'Read the job status, a live output tail while running, or its full result or error after completion.',
        inputSchema: {
            type: 'object',
            properties: {
                jobId: jobIdProperty,
                tailLines: { type: 'integer', minimum: 0, maximum: 200, default: 40 },
                includeOutput: { type: 'boolean', default: true, description: 'Include the live log tail or the final result.' },
            },
            required: ['jobId'],
        },
        annotations: { title: 'Job Status', readOnlyHint: true, openWorldHint: false },
    },
    {
        name: TOOLS.LIST_JOBS,
        description: 'List background jobs from newest to oldest, with optional status filtering.',
        inputSchema: {
            type: 'object',
            properties: {
                status: { type: 'string', enum: ['all', 'running', 'done', 'failed', 'cancelled'], default: 'all' },
                limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
            },
            required: [],
        },
        annotations: { title: 'List Jobs', readOnlyHint: true, openWorldHint: false },
    },
    {
        name: TOOLS.CANCEL_JOB,
        description: 'Stop the process tree for a running background job and return its final status.',
        inputSchema: { type: 'object', properties: { jobId: jobIdProperty }, required: ['jobId'] },
        annotations: { title: 'Cancel Job', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
];
