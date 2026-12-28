import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cancelJob, getJob, getJobsDir } from '../../dist/utils/jobs.js';

export const models = [
    { slug: 'gpt-6.2-sol', visibility: 'list',
        service_tiers: [{ id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }],
        additional_speed_tiers: ['fast', 'ultrafast'] },
    { slug: 'gpt-6.2-astra', visibility: 'list',
        service_tiers: [{ id: 'priority', name: 'Fast' }], additional_speed_tiers: ['fast', 'ultrafast'] },
    { slug: 'gpt-6.1-terra', visibility: 'list', additional_speed_tiers: ['fast'] },
    { slug: 'hidden-slug', visibility: 'hide', service_tiers: [], additional_speed_tiers: ['fast'] },
    { slug: 'legacy-unknown', visibility: 'hide' },
];

export function setupJobs(cleanup) {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "codex mcp's jobs-")));
    // Let executable discovery succeed on a fresh machine. The preload below
    // intercepts the runner's spawn and invokes the Node fixture instead.
    const launcher = path.join(root, process.platform === 'win32' ? 'codex.exe' : 'codex');
    writeFileSync(launcher, '', { mode: 0o755 });
    const agy = path.join(root, process.platform === 'win32' ? 'agy.exe' : 'agy');
    writeFileSync(agy, process.platform === 'win32' ? '' : '#!/bin/sh\nexec "$FAKE_NODE" "$FAKE_AGY" "$@"\n', { mode: 0o755 });
    const preload = fileURLToPath(new URL('./fake-codex-preload.cjs', import.meta.url)).replaceAll('\\', '/');
    const overrides = {
        BRIDGE_DEPTH: undefined,
        BRIDGE_MAX_DEPTH: undefined,
        CODEX_CLI_PATH: undefined,
        AGY_CLI_PATH: undefined,
        AGY_DEFAULT_MODEL: undefined,
        AGY_DEFAULT_REVIEW_MODEL: undefined,
        FAKE_NODE: process.execPath,
        FAKE_AGY: fileURLToPath(new URL('./fake-agy.mjs', import.meta.url)),
        FAKE_AGY_MODE: undefined,
        FAKE_AGY_TREE: undefined,
        FAKE_AGY_GATE: undefined,
        CODEX_HOME: root,
        CODEX_DEFAULT_MODEL: 'sol',
        CODEX_DEFAULT_SERVICE_TIER: undefined,
        CODEX_MCP_JOBS_DIR: path.join(root, 'jobs'),
        CODEX_MCP_SESSIONS_DIR: path.join(root, 'saved sessions'),
        CODEX_MCP_CALLBACK_URI: undefined,
        PATH: [root, process.env.PATH].filter(Boolean).join(path.delimiter),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require="${preload}"`].filter(Boolean).join(' '),
        FAKE_CODEX_GATE: undefined,
        FAKE_CODEX_SESSION_ID: undefined,
        FAKE_CODEX_TREE: undefined,
        FAKE_CODEX_EXIT_CODE: undefined,
        FAKE_CODEX_OUTPUT_MODE: undefined,
        FAKE_CODEX_CRASH_ON_PUBLISH: undefined,
    };
    const previousEnv = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    writeFileSync(path.join(root, 'models_cache.json'), JSON.stringify({ models }));
    cleanup(() => {
        const jobsDir = getJobsDir();
        try {
            for (const jobId of [...listJobIds(jobsDir), ...listJobIds(path.join(jobsDir, 'agy'))]) {
                if (getJob(jobId, jobsDir).status === 'running') cancelJob(jobId, jobsDir);
            }
        }
        finally {
            for (const [key, value] of Object.entries(previousEnv)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
            rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
    });
    return root;
}

export function listJobIds(root = getJobsDir()) {
    try {
        return readdirSync(root).filter((entry) => entry.startsWith('job-')).sort();
    }
    catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
}

export function readSpec(jobId) {
    const root = getJobsDir();
    const directory = existsSync(path.join(root, jobId)) ? root : path.join(root, 'agy');
    return JSON.parse(readFileSync(path.join(directory, jobId, 'spec.json'), 'utf8'));
}

export async function eventually(check, timeout = 8_000) {
    const deadline = Date.now() + timeout;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() >= deadline) assert.fail('Timed out waiting for test condition');
        await sleep(24);
    }
}

export function waitForJob(jobId) {
    return eventually(() => {
        const state = getJob(jobId);
        return state.status !== 'running' && state;
    });
}
