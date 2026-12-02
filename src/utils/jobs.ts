import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorCode } from '../errors.js';
import { applyCompletedSession, sessionProjectionPath } from '../session/persistent.js';
import type { JobDetails, JobSpec, JobState, JobStatus, JobWaitCommands, PublicJob, StartedJob } from '../types.js';
import { redactCallback } from './job_output.js';
import { isPidAlive, isProcessAlive, legacySpawnToleranceMs, readJson, readProcessStartTime, windowsPowershell, withDiskLock, writeJson } from './disk_state.js';
import type { SpawnWindow } from './disk_state.js';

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

function getJobDir(root: string, jobId: string) {
    if (!jobIdPattern.test(jobId)) throw new Error('Invalid jobId');
    return path.join(root, jobId);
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
    const sanitized = { ...metadata, details: publicDetails(details) };
    if (legacyCallback) legacyJobCallbacks.set(sanitized, legacyCallback);
    return sanitized;
}

export function writeJobState(jobDir: string, state: JobState) {
    writeJson(path.join(jobDir, 'state.json'), state);
    return state;
}

export function finishJob(jobDir: string, state: JobState, update: TerminalJobUpdate) {
    const finishedAt = new Date();
    return writeJobState(jobDir, {
        ...state,
        ...update,
        finishedAt: finishedAt.toISOString(),
        durationMs: Math.max(0, finishedAt.getTime() - Date.parse(state.startedAt)),
    });
}

function shouldReconcile(state: JobState | undefined) {
    return state?.status === 'running'
        && Date.now() - Date.parse(state.startedAt) >= startupGraceMs
        && !isProcessAlive(state.runnerPid, state.runnerStartTime, state.runnerSpawnWindow)
        && !isProcessAlive(state.childPid, state.childStartTime, state.childSpawnWindow);
}

function reconcile(jobDir: string, state: JobState): JobState;
function reconcile(jobDir: string, state: JobState | undefined): JobState | undefined;
function reconcile(jobDir: string, state: JobState | undefined) {
    if (!state || !shouldReconcile(state)) return state;
    return finishJob(jobDir, state, {
        status: 'failed',
        error: 'Job runner and Codex process exited before saving the result. See the job logs.',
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
            const { result, ...summary } = state;
            return summary;
        })
        .filter((state) => state !== undefined)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

// Pending projections survive a worker exit after publishing the done state.
// Callers hold the job store lock before reading or updating session history.
export function recoverCompletedSessions(root: string, sessionId?: string) {
    const pending = jobDirectories(root).filter((jobDir) => fs.existsSync(sessionProjectionPath(jobDir)));
    const completed = [];
    for (const jobDir of pending) {
        const state = readJobState(jobDir);
        if (state?.status !== 'done' || !state.sessionId || (sessionId && state.sessionId !== sessionId)) continue;
        completed.push({ jobDir, revision: state.sessionRevision ?? 0 });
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
    for (const { jobId, status } of expired) {
        const jobDir = getJobDir(root, jobId);
        if (status === 'done' && fs.existsSync(sessionProjectionPath(jobDir))) continue;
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

export function startJob(prepare: (root: string) => JobSpec): StartedJob {
    const root = getJobsDir();
    return withDiskLock(root, () => {
        const spec = prepare(root);
        if (lastCleanup?.root !== root || Date.now() - lastCleanup.at > 60_000) {
            cleanup(root, jobStates(root));
        }
        const jobId = `job-${Date.now()}-${randomBytes(6).toString('hex')}`;
        const jobDir = getJobDir(root, jobId);
        fs.mkdirSync(jobDir, { mode: 0o700 });
        const state: JobState & { status: 'running' } = {
            jobId,
            status: 'running',
            tool: spec.tool,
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
            writeJson(path.join(jobDir, 'spec.json'), spec);
            for (const file of [state.logFile, state.stdoutFile, state.stderrFile]) {
                fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
            }
            writeJobState(jobDir, state);
            const spawnedAfter = Date.now();
            runner = spawn(process.execPath, [runnerScript, jobDir], {
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
            });
            runner.unref();
            runner.once('error', (error) => {
                try {
                    withDiskLock(root, () => {
                        const current = readJobState(jobDir);
                        if (current?.status === 'running') {
                            finishJob(jobDir, current, { status: 'failed', error: `Could not start job runner: ${error.message}` });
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
                if (!isWindows) state.runnerStartTime = readProcessStartTime(runner.pid);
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
            if (!runner) fs.rmSync(jobDir, { recursive: true, force: true });
            throw error;
        }
        return { ...publicJob(state), ...getWaitCommands(jobId, root) };
    });
}

function publicDetails(details?: JobDetails): JobDetails | undefined {
    if (!details) return;
    const { sandbox, base, commit, query, numResults, searchDepth, timestamp } = details;
    return Object.fromEntries(Object.entries({ sandbox, base, commit, query, numResults, searchDepth, timestamp })
        .filter(([, value]) => value !== undefined));
}

export function publicJob<Status extends JobStatus>({
    result, sessionRevision, details, runnerStartTime, childStartTime, runnerSpawnWindow, childSpawnWindow,
    callbackUri, CODEX_MCP_CALLBACK_URI, ...state
}: DiskJobState & { status: Status }): PublicJob<Status> {
    return { ...publicDetails(details), ...state };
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

function stopPosixProcess(pid: number | null, startTime?: string | null) {
    if (pid === null || !startTime || readProcessStartTime(pid) !== startTime) return;
    // Signal once so a group that exits has no grace-period gap for PGID reuse.
    if (!signalProcess(-pid, 'SIGKILL')) signalProcess(pid, 'SIGKILL');
}

export function cancelJob(jobId: string, root = getJobsDir()) {
    const jobDir = getJobDir(root, jobId);
    return withDiskLock(root, () => {
        const state = reconcile(jobDir, readJobState(jobDir));
        if (!state) throw new Error(`Job "${jobId}" not found`);
        if (state.status !== 'running') return state;
        if (isWindows) {
            if (isPidAlive(state.childPid)) stopWindowsTree(state.childPid, state.childStartTime, state.childSpawnWindow);
            if (isPidAlive(state.runnerPid)) stopWindowsTree(state.runnerPid, state.runnerStartTime, state.runnerSpawnWindow);
        }
        else {
            stopPosixProcess(state.runnerPid, state.runnerStartTime);
            // Older runners used a separate group for Codex. A live child can
            // also be stopped if its runner has already died.
            stopPosixProcess(state.childPid, state.childStartTime);
        }
        return finishJob(jobDir, state, { status: 'cancelled', error: 'Cancelled by cancel_job' });
    });
}
