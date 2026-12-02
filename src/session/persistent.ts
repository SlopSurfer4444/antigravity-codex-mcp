import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorCode } from '../errors.js';
import type { JobSpec, JobState, ServiceTier } from '../types.js';
import { readJson, writeJson } from '../utils/disk_state.js';

const sessionTtlMs = 24 * 60 * 60 * 1_000;

export interface ConversationTurn {
    prompt: string;
    response: string;
    timestamp: string;
}

interface SessionRecord {
    id: string;
    createdAt: string;
    lastAccessedAt: string;
    turns: ConversationTurn[];
    codexConversationId?: string | null;
    serviceTier?: ServiceTier;
    revision?: number;
    jobId?: string;
}

export function getSessionsDir(jobsDir: string) {
    if (process.env.CODEX_MCP_SESSIONS_DIR) return path.resolve(process.env.CODEX_MCP_SESSIONS_DIR);
    if (process.env.CODEX_MCP_JOBS_DIR) return path.join(jobsDir, 'sessions');
    return path.join(os.homedir(), '.codex', 'mcp-sessions');
}

function sessionFile(directory: string, sessionId: string) {
    // Hash IDs so a 256-character ID and Windows reserved names work on disk.
    const key = createHash('sha256').update(sessionId).digest('hex');
    return path.join(directory, `${key}.json`);
}

export function getSession(directory: string, sessionId: string) {
    return readJson<SessionRecord>(sessionFile(directory, sessionId));
}

export function listSessions(directory: string) {
    let files;
    try {
        files = fs.readdirSync(directory);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT') return [];
        throw error;
    }
    const cutoff = Date.now() - sessionTtlMs;
    return files.filter((file) => /^[a-f0-9]{64}\.json$/.test(file))
        .map((file) => readJson<SessionRecord>(path.join(directory, file)))
        .filter((session): session is SessionRecord => !!session && Date.parse(session.lastAccessedAt) >= cutoff)
        .sort((a, b) => b.lastAccessedAt.localeCompare(a.lastAccessedAt))
        .slice(0, 100);
}

export function getActiveSession(session: SessionRecord | undefined, at = Date.now()) {
    return session && at - Date.parse(session.lastAccessedAt) < sessionTtlMs ? session : undefined;
}

export function sessionProjectionPath(jobDir: string) {
    return path.join(jobDir, 'session.pending');
}

// Called with the job store locked, after atomic publication of a done job.
export function applyCompletedSession(jobDir: string, state: JobState | undefined, spec?: JobSpec) {
    if (state?.status !== 'done' || !state.sessionId) return;
    const pending = sessionProjectionPath(jobDir);
    if (!fs.existsSync(pending)) return;
    spec ??= readJson<JobSpec>(path.join(jobDir, 'spec.json'));
    if (!spec) throw new Error(`Missing session spec for ${state.jobId}`);
    const { sessionDirectory, sessionId, sessionRevision, sessionBaseRevision, resetSession, serviceTier, prompt } = spec;
    if (!sessionDirectory || !sessionId || sessionRevision === undefined || prompt === undefined ||
        state.finishedAt === null || typeof state.result !== 'string') {
        throw new Error(`Incomplete session projection for ${state.jobId}`);
    }
    const stored = getSession(sessionDirectory, sessionId);
    if ((stored?.revision ?? 0) < sessionRevision) {
        const previous = sessionBaseRevision === undefined
            ? getActiveSession(stored, Date.parse(state.startedAt))
            : stored?.revision === sessionBaseRevision ? stored : undefined;
        const timestamp = state.finishedAt;
        const turns = (resetSession ? [] : previous?.turns) ?? [];
        fs.mkdirSync(sessionDirectory, { recursive: true, mode: 0o700 });
        writeJson(sessionFile(sessionDirectory, sessionId), {
            id: sessionId,
            createdAt: previous?.createdAt ?? state.startedAt,
            lastAccessedAt: timestamp,
            turns: [...turns, { prompt, response: state.result, timestamp }],
            codexConversationId: state.codexSessionId,
            serviceTier,
            revision: sessionRevision,
            jobId: state.jobId,
        } satisfies SessionRecord);
    }
    fs.rmSync(pending, { force: true });
}
