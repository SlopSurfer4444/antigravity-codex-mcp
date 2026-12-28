import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorCode } from '../errors.js';
import type { JobBackend, JobSpec, JobState, ServiceTier } from '../types.js';
import { readJson, writeJson } from '../utils/disk_state.js';

const sessionTtlMs = 24 * 60 * 60 * 1_000;

export interface ConversationTurn {
    prompt: string;
    response: string;
    timestamp: string;
}

export interface SessionRecord {
    backend?: JobBackend;
    agyConversationId?: string | null;
    workingDirectory?: string;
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

function namespace(directory: string, backend: JobBackend) {
    return backend === 'agy' ? path.join(directory, 'agy') : directory;
}

export function getSession(directory: string, sessionId: string, backend: JobBackend = 'codex') {
    return readJson<SessionRecord>(sessionFile(namespace(directory, backend), sessionId));
}

function records<T>(directory: string) {
    let files;
    try {
        files = fs.readdirSync(directory);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT') return [];
        throw error;
    }
    return files.filter((file) => /^[a-f0-9]{64}\.json$/.test(file))
        .map((file) => readJson<T>(path.join(directory, file)));
}

export function listSessions(directory: string, backend: JobBackend = 'codex') {
    const cutoff = Date.now() - sessionTtlMs;
    return records<SessionRecord>(namespace(directory, backend))
        .filter((session): session is SessionRecord => !!session && Date.parse(session.lastAccessedAt) >= cutoff)
        .sort((a, b) => b.lastAccessedAt.localeCompare(a.lastAccessedAt))
        .slice(0, 100);
}

export function getActiveSession(session: SessionRecord | undefined, at = Date.now()) {
    return session && at - Date.parse(session.lastAccessedAt) < sessionTtlMs ? session : undefined;
}

export interface Reservation {
    maxRevision: number;
    active: { jobId: string; jobsRoot: string; backend: JobBackend; revision: number }[];
}

export function readReservation(directory: string, id: string): Reservation {
    return readJson<Reservation>(sessionFile(path.join(directory, 'reservations'), id)) ?? { maxRevision: 0, active: [] };
}

export function reservedJobs(directory: string, id?: string) {
    if (id) return readReservation(directory, id).active;
    return records<Reservation>(path.join(directory, 'reservations')).flatMap((record) => record?.active ?? []);
}

export function writeReservation(directory: string, id: string, reservation: Reservation) {
    const root = path.join(directory, 'reservations');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    writeJson(sessionFile(root, id), reservation);
}

export function releaseReservation(directory: string, id: string, jobId: string) {
    const reservation = readReservation(directory, id);
    const active = reservation.active.filter((entry) => entry.jobId !== jobId);
    if (active.length !== reservation.active.length) writeReservation(directory, id, { ...reservation, active });
}

export function isSessionSuperseded(directory: string, id: string, revision: number) {
    return Math.max(getSession(directory, id)?.revision ?? 0, getSession(directory, id, 'agy')?.revision ?? 0) >= revision;
}

export function sessionProjectionPath(jobDir: string, backend: JobBackend = 'codex') {
    return path.join(jobDir, backend === 'agy' ? 'agy-session.pending' : 'session.pending');
}

export function hasPendingSessionProjection(jobDir: string) {
    return fs.existsSync(sessionProjectionPath(jobDir)) || fs.existsSync(sessionProjectionPath(jobDir, 'agy'));
}

// Called with the job store locked, after atomic publication of a done job.
export function applyCompletedSession(jobDir: string, state: JobState | undefined, spec?: JobSpec) {
    if (state?.status !== 'done' || !state.sessionId) return;
    const backend = state.backend ?? 'codex';
    const pending = sessionProjectionPath(jobDir, backend);
    if (!fs.existsSync(pending)) return;
    spec ??= readJson<JobSpec>(path.join(jobDir, 'spec.json'));
    if (!spec) throw new Error(`Missing session spec for ${state.jobId}`);
    const { sessionDirectory, sessionId, sessionRevision, sessionBaseRevision, resetSession, serviceTier, prompt } = spec;
    if (!sessionDirectory || !sessionId || sessionRevision === undefined || prompt === undefined ||
        state.finishedAt === null || typeof state.result !== 'string') {
        throw new Error(`Incomplete session projection for ${state.jobId}`);
    }
    const opposite = backend === 'agy' ? 'codex' : 'agy';
    const stored = getSession(sessionDirectory, sessionId, backend);
    const other = getSession(sessionDirectory, sessionId, opposite);
    const target = namespace(sessionDirectory, backend);
    const newer = Math.max(stored?.revision ?? 0, other?.revision ?? 0) < sessionRevision;
    if (newer) {
        const previous = sessionBaseRevision === undefined
            ? getActiveSession(stored, Date.parse(state.startedAt))
            : stored?.revision === sessionBaseRevision ? stored : undefined;
        const timestamp = state.finishedAt;
        const turns = (resetSession ? [] : previous?.turns) ?? [];
        fs.mkdirSync(target, { recursive: true, mode: 0o700 });
        writeJson(sessionFile(target, sessionId), {
            backend,
            id: sessionId,
            createdAt: previous?.createdAt ?? state.startedAt,
            lastAccessedAt: timestamp,
            turns: [...turns, { prompt, response: state.result, timestamp }],
            ...(backend === 'agy'
                ? { agyConversationId: state.agyConversationId, workingDirectory: spec.workingDirectory }
                : { codexConversationId: state.codexSessionId, serviceTier }),
            revision: sessionRevision,
            jobId: state.jobId,
        } satisfies SessionRecord);
    }
    // A crash after publishing the target can leave the old namespace behind.
    const replay = stored?.jobId === state.jobId && stored.revision === sessionRevision;
    if (other && (newer || (replay && (other.revision ?? 0) < sessionRevision))) {
        fs.rmSync(sessionFile(namespace(sessionDirectory, opposite), sessionId), { force: true });
    }
    // Keep the originating jobs root discoverable until v1 can no longer replay this job.
    fs.rmSync(pending, { force: true });
    releaseReservation(sessionDirectory, sessionId, state.jobId);
}
