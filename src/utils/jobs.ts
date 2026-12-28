import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorCode, ValidationError } from '../errors.js';
import {
    applyCompletedSession, getActiveSession, getSession, getSessionsDir, hasPendingSessionProjection,
    readReservation, releaseReservation, reservedJobs, sessionProjectionPath, writeReservation, type SessionRecord,
} from '../session/persistent.js';
import type { JobBackend, JobDetails, JobSpec, JobState, JobStatus, JobWaitCommands, PublicJob, StartedJob } from '../types.js';
import { limitLogText, MAX_AGY_RESULT_BYTES, mcpEnvelopeBytes, MCP_MAX_TRANSPORT_BYTES, redactCallback } from './job_output.js';
import {
    checkProcessIdentity, existingRealpath, isPidAlive, isProcessAlive, legacySpawnToleranceMs, readJson, readProcessGroupId,
    readProcessStartTime, readProcessStartTimeUtc, samePhysicalDirectory, windowsPowershell, withDiskLock, withDiskLocks,
    writeJson, type SpawnWindow,
} from './disk_state.js';

type LegacyCallbackFields = { callbackUri?: string; CODEX_MCP_CALLBACK_URI?: string };
type DiskJobState = JobState & LegacyCallbackFields & { details?: JobDetails & LegacyCallbackFields };
type TerminalJobUpdate = Partial<JobState> & { status: Exclude<JobStatus, 'running'> };

const jobIdPattern = /^job-\d{13}-[a-f0-9]{12}$/;
const startupGraceMs = 2_000;
const maxFinishedAgeMs = 7 * 24 * 60 * 60 * 1_000;
const maxFinishedJobs = 100;
const runnerScript = fileURLToPath(new URL('../job_runner.js', import.meta.url));
const waitScript = fileURLToPath(new URL('../wait-job.js', import.meta.url));
const stopTreeScript = fileURLToPath(new URL('./stop-process-tree.ps1', import.meta.url));
const isWindows = process.platform === 'win32';
const legacyJobCallbacks = new WeakMap<JobState, string>();
let lastCleanup: { root: string; at: number } | undefined;

export { isPidAlive };

export function getJobsDir() {
    return path.resolve(process.env.CODEX_MCP_JOBS_DIR || path.join(os.homedir(), '.codex', 'mcp-jobs'));
}

export function jobStoreRoot(jobDir: string, backend?: JobBackend) {
    const directory = path.dirname(jobDir);
    const nested = backend ? backend === 'agy' : path.basename(directory) === 'agy';
    return nested ? path.dirname(directory) : directory;
}

function getJobDir(root: string, jobId: string, backend?: JobBackend) {
    if (!jobIdPattern.test(jobId)) throw new Error('Invalid jobId');
    const flat = path.join(root, jobId);
    return backend === 'agy' || (!backend && !fs.existsSync(flat)) ? path.join(root, 'agy', jobId) : flat;
}

export function readJobState(jobDir: string): JobState | undefined {
    const state = readJson<DiskJobState>(path.join(jobDir, 'state.json'));
    if (!state) return;
    const { callbackUri, CODEX_MCP_CALLBACK_URI, details, ...metadata } = state;
    const legacyCallback = callbackUri ?? CODEX_MCP_CALLBACK_URI ?? details?.callbackUri ?? details?.CODEX_MCP_CALLBACK_URI;
    if (legacyCallback) {
        if (metadata.result) metadata.result = redactCallback(metadata.result, legacyCallback);
        if (metadata.error) metadata.error = redactCallback(metadata.error, legacyCallback);
    }
    const sanitized = { backend: 'codex' as const, ...metadata, details: publicDetails(details) };
    if (legacyCallback) legacyJobCallbacks.set(sanitized, legacyCallback);
    return sanitized;
}

export function writeJobState(jobDir: string, state: JobState) {
    writeJson(path.join(jobDir, 'state.json'), state);
    return state;
}

export function finishJob(jobDir: string, state: JobState, update: TerminalJobUpdate) {
    const finishedAt = new Date();
    const finished = {
        ...state, ...update,
        finishedAt: finishedAt.toISOString(),
        durationMs: Math.max(0, finishedAt.getTime() - Date.parse(state.startedAt)),
    };
    if (finished.backend === 'agy' && finished.status === 'done') boundAgyOutput(finished);
    // A runner can die between publishing the pending marker and the done state.
    if (finished.status !== 'done' && state.sessionId) fs.rmSync(sessionProjectionPath(jobDir, state.backend), { force: true });
    return writeJobState(jobDir, finished);
}

function boundAgyOutput(state: JobState) {
    const metadata = publicJob(state);
    const text = state.result ?? '';
    let limit = MAX_AGY_RESULT_BYTES - 2;
    let result = limitLogText(text, limit, state.stdoutFile);
    const output = state.structuredOutput;
    if (output !== undefined && (Buffer.byteLength(JSON.stringify(output)) > 2 * 1024 * 1024
        || mcpEnvelopeBytes({ ...metadata, result, structuredOutput: output }) >= MCP_MAX_TRANSPORT_BYTES)) {
        delete state.structuredOutput;
        result = limitLogText(text, limit, state.stdoutFile, true);
    }
    while (mcpEnvelopeBytes({ ...metadata, result }) >= MCP_MAX_TRANSPORT_BYTES) {
        limit -= 64 * 1024;
        if (limit <= 0) throw new Error('Job metadata exceeds MCP transport budget');
        result = limitLogText(text, limit, state.stdoutFile, true);
    }
    state.result = result;
}

function shouldReconcile(state: JobState | undefined) {
    return state?.status === 'running'
        && Date.now() - Date.parse(state.startedAt) >= startupGraceMs
        && !isProcessAlive(state.runnerPid, state.runnerStartTime, state.runnerSpawnWindow, state.runnerStartUtc)
        && !isProcessAlive(state.childPid, state.childStartTime, state.childSpawnWindow, state.childStartUtc);
}

function reconcile(jobDir: string, state: JobState): JobState;
function reconcile(jobDir: string, state: JobState | undefined): JobState | undefined;
function reconcile(jobDir: string, state: JobState | undefined) {
    if (!state || !shouldReconcile(state)) return state;
    return finishJob(jobDir, state, {
        status: 'failed',
        error: 'Job runner and ' + (state.backend === 'agy' ? 'Antigravity CLI (agy)' : 'Codex')
            + ' process exited before saving the result. See the job logs.',
    });
}

export function getJob(jobId: string, root = getJobsDir()) {
    const jobDir = getJobDir(root, jobId);
    let state = readJobState(jobDir);
    if (shouldReconcile(state)) {
        state = withDiskLock(root, () => reconcile(jobDir, readJobState(jobDir)));
    }
    if (!state) throw new Error(`Job "${jobId}" not found`);
    return state;
}

function jobDirectories(root: string) {
    return [...namespaceJobs(root), ...namespaceJobs(path.join(root, 'agy'))];
}

function namespaceJobs(root: string) {
    let entries;
    try {
        entries = fs.readdirSync(root, { withFileTypes: true });
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT') return [];
        throw error;
    }
    return entries.filter((entry) => entry.isDirectory() && jobIdPattern.test(entry.name))
        .map((entry) => path.join(root, entry.name));
}

function jobStates(root: string) {
    return jobDirectories(root)
        .map((jobDir) => {
            const state = readJobState(jobDir);
            if (!state) return;
            const { result, structuredOutput, ...summary } = state;
            return summary;
        })
        .filter((state) => state !== undefined)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

// Pending projections survive a worker exit after publishing the done state.
// Callers hold the job store lock before reading or updating session history.
export function recoverCompletedSessions(root: string, sessionId?: string, directory = getSessionsDir(root), before = Infinity) {
    const target = existingRealpath(directory);
    if (!target) return;
    const roots = new Set([root, ...reservedJobs(directory, sessionId).map((entry) => entry.jobsRoot)]);
    const candidates = new Set([...roots].flatMap(jobDirectories));
    const pending = [...candidates].filter(hasPendingSessionProjection);
    const completed = [];
    for (const jobDir of pending) {
        const state = readJobState(jobDir);
        if (!state?.sessionId || (sessionId && state.sessionId !== sessionId)) continue;
        const revision = state.sessionRevision ?? 0;
        if (revision >= before) continue;
        const spec = readJson<JobSpec>(path.join(jobDir, 'spec.json'));
        const destination = spec?.sessionDirectory && existingRealpath(spec.sessionDirectory);
        if (!destination || !samePhysicalDirectory(destination, target)) continue;
        if (state.status === 'done') completed.push({ jobDir, revision });
        else if (before !== Infinity) fs.rmSync(sessionProjectionPath(jobDir, state.backend), { force: true });
    }
    for (const { jobDir } of completed.sort((a, b) => a.revision - b.revision)) {
        applyCompletedSession(jobDir, readJobState(jobDir));
    }
}

// Called with the job store locked, including the subsequent session validation and launch.
export function runningJobsForSession(root: string, sessionId: string) {
    return jobStates(root)
        .filter((state) => state.status === 'running' && state.sessionId === sessionId)
        .map((state) => reconcile(getJobDir(root, state.jobId), state))
        .filter((state) => state.status === 'running');
}

function cleanup(root: string, states: JobState[]) {
    const now = Date.now();
    const finished = states.filter((state): state is JobState & { finishedAt: string } =>
        state.status !== 'running' && state.finishedAt !== null)
        .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
    const expired = finished.filter((state, index) => (
        index >= maxFinishedJobs || now - Date.parse(state.finishedAt) > maxFinishedAgeMs
    ));
    const removed = new Set<string>();
    for (const { jobId } of expired) {
        const jobDir = getJobDir(root, jobId);
        if (hasPendingSessionProjection(jobDir)) continue;
        try {
            removeFinishedJob(jobDir);
            removed.add(jobId);
        }
        catch (error) {
            if (!['EACCES', 'EBUSY', 'EPERM', 'ENOTEMPTY'].includes(errorCode(error))) throw error;
        }
    }
    lastCleanup = { root, at: now };
    return states.filter(({ jobId }) => !removed.has(jobId));
}

function removeFinishedJob(jobDir: string) {
    const stateFile = path.join(jobDir, 'state.json');
    const options = { recursive: true, force: true, maxRetries: 2, retryDelay: 20 };
    for (const name of fs.readdirSync(jobDir)) {
        if (name !== 'state.json') fs.rmSync(path.join(jobDir, name), options);
    }
    // Keep the catalogue record until the other files are deletable.
    const state = readJobState(jobDir);
    fs.rmSync(stateFile, { force: true });
    try {
        fs.rmdirSync(jobDir);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT') return;
        if (state) writeJobState(jobDir, state);
        throw error;
    }
}

export function listJobs({ status = 'all', limit = 20 }: { status?: JobStatus | 'all'; limit?: number } = {}, root = getJobsDir()) {
    return withDiskLock(root, () => cleanup(root, jobStates(root)
        .map((state) => reconcile(getJobDir(root, state.jobId), state)))
        .filter((state) => status === 'all' || state.status === status)
        .slice(0, limit));
}

export function getWaitCommands(jobId: string, root = getJobsDir()): JobWaitCommands {
    const posixPath = (file: string) => isWindows ? file.replaceAll('\\', '/') : file;
    const quotePosix = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const quotePowerShell = (value: string) => "'" + value.replaceAll("'", "''") + "'";
    const waitCommandPosix = [posixPath(process.execPath), posixPath(waitScript), jobId, '--jobs-dir', posixPath(root)]
        .map(quotePosix).join(' ');
    const waitCommand = isWindows
        ? `& ${[process.execPath, waitScript, jobId, '--jobs-dir', root].map(quotePowerShell).join(' ')}`
        : waitCommandPosix;
    return { waitCommand, waitCommandPosix };
}

type PreparedJob = JobSpec & { agyFiles?: { settings: object; schema?: string | Record<string, unknown> } };
type SessionScope = { backend: JobBackend; sessionId?: string; resetSession?: boolean; workingDirectory: string };

function prepareSession(root: string, directory: string, scope: SessionScope, prepare: (session?: SessionRecord) => PreparedJob) {
    const { backend, sessionId, resetSession, workingDirectory } = scope;
    if (!sessionId) return { job: prepare() };
    recoverCompletedSessions(root, sessionId);
    const stored = getSession(directory, sessionId, backend);
    const other = getSession(directory, sessionId, backend === 'agy' ? 'codex' : 'agy');
    const active = getActiveSession(stored);
    const session = resetSession ? undefined : active;
    if (!resetSession && getActiveSession(other)) {
        throw new ValidationError(backend, 'sessionId belongs to the other backend. Pass resetSession: true or use a new sessionId.');
    }
    if (backend === 'agy' && session
        && (!session.workingDirectory || !samePhysicalDirectory(session.workingDirectory, workingDirectory))) {
        throw new ValidationError(backend, 'Cannot resume agy in another workingDirectory. Pass resetSession: true.');
    }
    if (backend === 'agy' && session && !session.agyConversationId) {
        throw new ValidationError(backend, 'Missing saved agyConversationId. Pass resetSession: true.');
    }
    const spec = prepare(session);
    const running = runningJobsForSession(root, sessionId);
    const reservation = readReservation(directory, sessionId);
    // Other roots can publish only under this same sessions lock. Do not
    // update another root's job state while holding just the local jobs lock.
    reservation.active = reservation.active.filter((entry) => {
        const state = readJobState(getJobDir(entry.jobsRoot, entry.jobId, entry.backend));
        return state?.status === 'running' && !shouldReconcile(state);
    });
    const conflict = running[0] ?? reservation.active[0];
    if (conflict && !resetSession) {
        throw new ValidationError(backend, `sessionId "${sessionId}" already has a running job (${conflict.jobId}).`);
    }
    const revision = Math.max(stored?.revision ?? 0, other?.revision ?? 0, reservation.maxRevision,
        ...running.map((job) => job.sessionRevision ?? 0)) + 1;
    Object.assign(spec, {
        sessionId, resetSession, sessionDirectory: directory, sessionRevision: revision, sessionBaseRevision: active?.revision ?? null,
    });
    return { job: spec, reservation };
}

function writeAgyFiles(jobDir: string, args: string[], files: NonNullable<PreparedJob['agyFiles']>) {
    function write(name: string, data: object) {
        const file = path.join(jobDir, name);
        fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
        return file;
    }
    args.push('--settings', write('agy-settings.json', files.settings));
    if (files.schema) args.push('--json-schema', typeof files.schema === 'string' ? files.schema : write('agy-schema.json', files.schema));
}

export function startJob(bridgeDepth: number, prepare: (session?: SessionRecord) => PreparedJob, scope?: SessionScope): StartedJob {
    const root = getJobsDir();
    const directory = getSessionsDir(root);
    const roots = scope?.sessionId ? [root, directory] : [root];
    return withDiskLocks(roots, () => {
        const { job, reservation } = scope ? prepareSession(root, directory, scope, prepare) : { job: prepare() };
        const { agyFiles, ...spec } = job;
        spec.backend ??= 'codex';
        spec.bridgeDepth = bridgeDepth;
        if (lastCleanup?.root !== root || Date.now() - lastCleanup.at > 60_000) {
            cleanup(root, jobStates(root));
        }
        const jobId = `job-${Date.now()}-${randomBytes(6).toString('hex')}`;
        const jobDir = getJobDir(root, jobId, spec.backend);
        if (spec.backend === 'agy') fs.mkdirSync(path.dirname(jobDir), { recursive: true, mode: 0o700 });
        fs.mkdirSync(jobDir, { mode: 0o700 });
        const state: JobState & { status: 'running' } = {
            jobId,
            status: 'running',
            tool: spec.tool,
            backend: spec.backend,
            agyConversationId: spec.agyConversationId,
            model: spec.model ?? null,
            reasoningEffort: spec.reasoningEffort ?? null,
            serviceTier: spec.serviceTier ?? null,
            sessionId: spec.sessionId ?? null,
            codexSessionId: spec.codexSessionId ?? null,
            workingDirectory: spec.workingDirectory,
            startedAt: new Date().toISOString(),
            finishedAt: null,
            durationMs: null,
            runnerPid: null,
            childPid: null,
            exitCode: null,
            result: null,
            error: null,
            logFile: path.join(jobDir, 'output.log'),
            stdoutFile: path.join(jobDir, 'stdout.log'),
            stderrFile: path.join(jobDir, 'stderr.log'),
            sessionRevision: spec.sessionRevision,
            details: publicDetails(spec.details),
        };
        let runner;
        try {
            if (agyFiles) writeAgyFiles(jobDir, spec.args, agyFiles);
            writeJson(path.join(jobDir, 'spec.json'), spec);
            for (const file of [state.logFile, state.stdoutFile, state.stderrFile]) {
                fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
            }
            writeJobState(jobDir, state);
            if (reservation && spec.sessionId && spec.sessionRevision) {
                reservation.maxRevision = spec.sessionRevision;
                reservation.active.push({ jobId, jobsRoot: fs.realpathSync.native(root), backend: spec.backend, revision: spec.sessionRevision });
                writeReservation(directory, spec.sessionId, reservation);
            }
            const spawnedAfter = Date.now();
            runner = spawn(process.execPath, [runnerScript, jobDir], {
                detached: true, shell: false,
                stdio: 'ignore',
                windowsHide: true,
            });
            runner.unref();
            runner.once('error', (error) => {
                try {
                    withDiskLocks(roots, () => {
                        const current = readJobState(jobDir);
                        if (current?.status === 'running') {
                            finishJob(jobDir, current, { status: 'failed', error: `Could not start job runner: ${error.message}` });
                            if (spec.sessionId) releaseReservation(directory, spec.sessionId, jobId);
                        }
                    });
                }
                catch (writeError) {
                    console.error('Could not record job runner launch failure:', writeError);
                }
            });
            if (runner.pid) {
                state.runnerPid = runner.pid;
                state.runnerSpawnWindow = [spawnedAfter, Date.now()];
                if (!isWindows) {
                    state.runnerStartTime = readProcessStartTime(runner.pid);
                    state.runnerStartUtc = readProcessStartTimeUtc(runner.pid);
                }
            }
            try {
                writeJobState(jobDir, state);
            }
            catch (error) {
                // The worker has been launched and will publish its own PID.
                console.error('Could not record job runner PID:', error);
            }
        }
        catch (error) {
            if (!runner) {
                fs.rmSync(jobDir, { recursive: true, force: true });
                if (spec.sessionId) releaseReservation(directory, spec.sessionId, jobId);
            }
            throw error;
        }
        return { ...publicJob(state), ...getWaitCommands(jobId, root) };
    });
}

export function publicDetails(details?: JobDetails): JobDetails | undefined {
    if (!details) return;
    const { sandbox, base, commit, query, numResults, searchDepth, timestamp } = details;
    const mode = details.mode && ['plan', 'default', 'accept-edits', 'auto'].includes(details.mode) ? details.mode : undefined;
    const usage = details.usage && Object.fromEntries(
        Object.entries(details.usage).filter(([key, value]) =>
            ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens'].includes(key)
            && Number.isSafeInteger(value) && value >= 0));
    return Object.fromEntries(Object.entries({ sandbox, base, commit, query, numResults, searchDepth, timestamp, mode, usage })
        .filter(([, value]) => value !== undefined));
}

export function publicJob<Status extends JobStatus>({
    result, structuredOutput, sessionRevision, details, runnerStartTime, childStartTime, runnerStartUtc, childStartUtc,
    runnerSpawnWindow, childSpawnWindow,
    callbackUri, CODEX_MCP_CALLBACK_URI, ...state
}: DiskJobState & { status: Status }): PublicJob<Status> {
    const job = { ...publicDetails(details), ...state };
    // Metadata is repeated in text, structuredContent and _meta, including on launch and cancel.
    for (const key of ['query', 'base', 'commit', 'model', 'codexSessionId'] as const) {
        const value = job[key];
        if (value && value.length > 32 * 1024) job[key] = value.slice(0, 32 * 1024) + '…';
    }
    return job;
}

export function tailLog(file: string, lines = 40, maxBytes = 256 * 1024) {
    if (lines === 0) return '';
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        const size = fs.fstatSync(fd).size;
        const buffer = Buffer.alloc(Math.min(size, maxBytes));
        const count = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
        let text = buffer.toString('utf8', 0, count).replace(/\r?\n$/, '');
        if (size > maxBytes) {
            const firstLineEnd = text.indexOf('\n');
            if (firstLineEnd !== -1) text = text.slice(firstLineEnd + 1);
        }
        return text.split(/\r?\n/).slice(-lines).join('\n');
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT') return '';
        throw error;
    }
    finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

export function tailJobOutput(state: JobState, lines: number) {
    const callback = legacyJobCallbacks.get(state);
    const text = tailLog(state.logFile, lines);
    return callback ? redactCallback(text, callback) : text;
}

function signalProcess(target: number, signal: NodeJS.Signals) {
    try {
        process.kill(target, signal);
        return true;
    }
    catch (error) {
        if (errorCode(error) !== 'ESRCH') throw error;
        return false;
    }
}

function stopWindowsTree(pid: number, startTime?: string | null, spawnWindow?: SpawnWindow) {
    if (!startTime && !spawnWindow) throw new Error(`Missing start time for job process ${pid}`);
    const [after, before] = spawnWindow ?? [legacySpawnToleranceMs, -legacySpawnToleranceMs];
    const expected = /^\d+$/.test(startTime ?? '') ? String(startTime) : '0';
    const ps = path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');
    const bounds = [after - legacySpawnToleranceMs, before + legacySpawnToleranceMs];
    if (!bounds.every(Number.isSafeInteger)) throw new Error(`Invalid spawn time for job process ${pid}`);
    const parameters = [String(pid), expected, ...bounds.map(String)];
    const options = { windowsHide: true, stdio: 'pipe' as const, timeout: 4_000 };
    const common = ['-NoProfile', '-NonInteractive'];
    if (fs.existsSync(ps)) {
        execFileSync(ps, [...common, '-File', stopTreeScript, ...parameters], options);
    }
    else {
        const command = `& {\n${fs.readFileSync(stopTreeScript, 'utf8')}\n} ${parameters.join(' ')}`;
        execFileSync(windowsPowershell, [...common, '-Command', command], options);
    }
}

function verifiedPid(pid: number | null, expected?: string | null, utc?: string | null): pid is number {
    const identity = checkProcessIdentity(pid, expected, utc);
    if (identity === 'unverifiable') {
        throw new Error(`Cannot verify start time for live job process ${pid}. Check process identity before retrying cancellation.`);
    }
    return identity === 'match';
}

function stopPosixTree(state: JobState) {
    const { runnerPid, childPid } = state;
    if (verifiedPid(runnerPid, state.runnerStartTime, state.runnerStartUtc)) {
        const group = readProcessGroupId(runnerPid);
        const own = readProcessGroupId(process.pid);
        if (!own || (!group && isPidAlive(runnerPid))) throw new Error('Cannot verify runner process group for cancellation');
        const signalled = group === runnerPid && runnerPid !== own && signalProcess(-runnerPid, 'SIGKILL');
        if (!signalled && verifiedPid(runnerPid, state.runnerStartTime, state.runnerStartUtc)) signalProcess(runnerPid, 'SIGKILL');
    }
    if (!verifiedPid(childPid, state.childStartTime, state.childStartUtc)) return;
    // A dead runner may still have a live group. Older children led their own groups.
    const pgid = readProcessGroupId(childPid);
    if (!pgid && isPidAlive(childPid)) {
        throw new Error(`Cannot verify child process group for PID ${childPid}. Check its group before retrying cancellation.`);
    }
    if (pgid && (pgid === runnerPid || pgid === childPid)) {
        const own = readProcessGroupId(process.pid);
        if (!own) throw new Error('Cannot verify own process group for cancellation');
        if (pgid !== own) signalProcess(-pgid, 'SIGKILL');
    }
    if (verifiedPid(childPid, state.childStartTime, state.childStartUtc)) signalProcess(childPid, 'SIGKILL');
}

export function cancelJob(jobId: string, root = getJobsDir()) {
    const jobDir = getJobDir(root, jobId);
    const directory = readJson<JobSpec>(path.join(jobDir, 'spec.json'))?.sessionDirectory;
    return withDiskLocks(directory ? [root, directory] : [root], () => {
        const state = reconcile(jobDir, readJobState(jobDir));
        if (!state) throw new Error(`Job "${jobId}" not found`);
        if (state.status !== 'running') return state;
        if (isWindows) {
            if (isPidAlive(state.childPid)) stopWindowsTree(state.childPid, state.childStartTime, state.childSpawnWindow);
            if (isPidAlive(state.runnerPid)) stopWindowsTree(state.runnerPid, state.runnerStartTime, state.runnerSpawnWindow);
        }
        else stopPosixTree(state);
        const cancelled = finishJob(jobDir, state, { status: 'cancelled', error: 'Cancelled by cancel_job' });
        if (directory && state.sessionId) releaseReservation(directory, state.sessionId, jobId);
        return cancelled;
    });
}
