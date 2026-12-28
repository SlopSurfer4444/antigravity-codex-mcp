import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { JobSpec, JobState } from './types.js';
import { errorCode } from './errors.js';
import { applyCompletedSession, isSessionSuperseded, releaseReservation, sessionProjectionPath } from './session/persistent.js';
import { getCurrentProcessStartTime, readJson, readProcessStartTime, readProcessStartTimeUtc, withDiskLocks } from './utils/disk_state.js';
import { limitLogText, MAX_ERROR_BYTES, MAX_RESULT_BYTES, readJsonLines, readLogPrefix, redactCallback, redactCallbackStream } from './utils/job_output.js';
import { AGY_CONVERSATION_ID } from './utils/agy_bridge.js';
import { checkBridgeDepth, sanitizeChildEnv, setEnvKeyCaseInsensitive } from './utils/loop_guard.js';
import { isExecutable } from './utils/codex_bridge.js';
import { finishJob, jobStoreRoot, publicDetails, readJobState, recoverCompletedSessions, tailLog, writeJobState } from './utils/jobs.js';

async function extractResult(spec: JobSpec, state: JobState) {
    let codexSessionId = state.codexSessionId;
    let response;
    let sawJsonEvent = false;
    let skippedLine = false;
    if (spec.useStreamingJson) {
        for await (const line of readJsonLines(state.stdoutFile)) {
            if (line === null) {
                skippedLine = true;
                continue;
            }
            let event: unknown;
            try {
                event = JSON.parse(line);
            }
            catch {
                continue;
            }
            if (typeof event !== 'object' || event === null || !('type' in event)) continue;
            sawJsonEvent ||= typeof event.type === 'string';
            if (event.type === 'thread.started' && 'thread_id' in event && typeof event.thread_id === 'string') {
                codexSessionId = event.thread_id;
            }
            if (event.type === 'item.completed' && 'item' in event) {
                const item = event.item;
                if (typeof item === 'object' && item !== null && 'type' in item && item.type === 'agent_message'
                    && 'text' in item && typeof item.text === 'string') {
                    response = item.text;
                    skippedLine = false;
                }
            }
        }
    }

    const stderr = readLogPrefix(state.stderrFile, MAX_ERROR_BYTES);
    const stdout = response === undefined ? readLogPrefix(state.stdoutFile, MAX_RESULT_BYTES) : undefined;
    const idPattern = /(?:conversation|session|thread)\s*id\s*:\s*([a-zA-Z0-9_-]+)/i;
    codexSessionId ??= stderr.text.match(idPattern)?.[1] ?? stdout?.text.match(idPattern)?.[1] ?? null;
    let result;
    if (skippedLine && sawJsonEvent) result = limitLogText('', MAX_RESULT_BYTES, state.stdoutFile, true).trimStart();
    else if (response !== undefined) result = limitLogText(response, MAX_RESULT_BYTES, state.stdoutFile);
    else if (stdout?.text) result = limitLogText(stdout.text, MAX_RESULT_BYTES, state.stdoutFile, stdout.truncated);
    else result = limitLogText(stderr.text || 'No output from Codex', MAX_ERROR_BYTES, state.stderrFile, stderr.truncated);
    return { result, codexSessionId };
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function extractAgyResult(spec: JobSpec, state: JobState) {
    let agyConversationId: string | undefined;
    let result: Record<string, unknown> | undefined;
    for await (const line of readJsonLines(state.stdoutFile)) {
        if (line === null) throw new Error('Oversized stream-json event skipped');
        if (!line.trim()) continue;
        if (result) throw new Error('Unexpected event after terminal result');
        const event: unknown = JSON.parse(line);
        if (!record(event)) throw new Error('Invalid stream-json event');
        const type = event.event;
        if (type !== 'init' && type !== 'step_update' && type !== 'result') {
            if (event.error) throw new Error(typeof event.error === 'string' ? event.error : JSON.stringify(event.error));
            continue;
        }
        const payload = event[type];
        for (const id of [event.conversation_id, record(payload) ? payload.conversation_id : undefined]) {
            if (id == null || id === '') continue;
            if (typeof id !== 'string' || !AGY_CONVERSATION_ID.test(id)) throw new Error('Invalid agyConversationId');
            if (agyConversationId && id !== agyConversationId) throw new Error('Conflicting agyConversationId values');
            agyConversationId = id;
        }
        if (type === 'result') {
            if (!record(payload)) throw new Error('Invalid result event');
            result = payload;
        }
    }
    if (!result) throw new Error('Missing result event');
    if (result.status !== 'SUCCESS') {
        throw new Error(`result.status=${result.status}${result.error ? ': ' + JSON.stringify(result.error) : ''}`);
    }
    if (typeof result.response !== 'string') throw new Error('Expected a string result.response');
    if (spec.sessionId && !agyConversationId) throw new Error('Missing agyConversationId for session');
    return {
        result: result.response, agyConversationId, structuredOutput: result.structured_output,
        details: publicDetails({ ...state.details, usage: record(result.usage) ? result.usage : undefined }),
    };
}

function errorOutput(state: JobState, message: string) {
    const sources: [file: string, lines: number, limit: number][] = [
        [state.stderrFile, 40, MAX_ERROR_BYTES / 2],
        [state.stdoutFile, 20, MAX_ERROR_BYTES / 4],
    ];
    const logs = sources.map(([file, lines, limit]) => limitLogText(
        tailLog(file, lines, limit), limit, file, fs.statSync(file).size > limit,
    ));
    return limitLogText([message, ...logs].filter(Boolean).join('\n'), MAX_ERROR_BYTES, state.logFile);
}

interface ProcessCompletion {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    error?: unknown;
}

function runChild(jobDir: string, roots: string[], spec: JobSpec, env: NodeJS.ProcessEnv) {
    return withDiskLocks(roots, () => {
        const state = readJobState(jobDir);
        if (state?.status !== 'running' || state.childPid) return;
        const now = Date.now();
        const starting: JobState = {
            ...state,
            runnerPid: process.pid,
            runnerSpawnWindow: state.runnerSpawnWindow ?? [Date.parse(state.startedAt), now],
            runnerStartTime: getCurrentProcessStartTime(),
            runnerStartUtc: readProcessStartTimeUtc(process.pid),
        };
        writeJobState(jobDir, starting);
        if (!isExecutable(spec.executable) || spec.shell !== false) throw new Error('Job spec requires an absolute executable and shell-free launch');
        const spawnedAfter = Date.now();
        const child = spawn(spec.executable, spec.args, {
            cwd: spec.cwd,
            env,
            shell: false,
            windowsHide: true,
            // On POSIX, the child inherits the detached runner's process group.
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        const completion = new Promise<ProcessCompletion>((resolve) => {
            let processError: Error | undefined;
            let logError: unknown;
            let stdinError: Error | undefined;
            const log = (file: string) => redactCallbackStream(env.CODEX_MCP_CALLBACK_URI, (chunk) => {
                try {
                    fs.appendFileSync(file, chunk);
                    fs.appendFileSync(state.logFile, chunk);
                }
                catch (error) {
                    logError ??= error;
                }
            });
            const stdout = log(state.stdoutFile);
            const stderr = log(state.stderrFile);
            child.on('error', (error) => { processError = error; });
            child.stdout.on('data', stdout.push);
            child.stderr.on('data', stderr.push);
            child.stdin.on('error', (error) => { stdinError = error; });
            child.once('close', (exitCode, signal) => {
                stdout.end();
                stderr.end();
                if ((exitCode !== 0 || signal) && ['EPIPE', 'EOF', 'ECONNRESET'].includes(errorCode(stdinError))) {
                    stdinError = undefined;
                }
                resolve({ exitCode, signal, error: processError ?? logError ?? stdinError });
            });
        });
        try {
            writeJobState(jobDir, {
                ...starting,
                childPid: child.pid ?? null,
                childSpawnWindow: child.pid ? [spawnedAfter, Date.now()] : undefined,
                childStartTime: child.pid ? readProcessStartTime(child.pid) : undefined,
                childStartUtc: child.pid ? readProcessStartTimeUtc(child.pid) : undefined,
            });
        }
        catch (error) {
            child.kill();
            child.stdin.destroy();
            throw error;
        }
        child.stdin.end(spec.stdinPrompt ?? undefined, 'utf8');
        return { completion, state };
    });
}

async function main(jobDir: string) {
    let roots = [jobStoreRoot(jobDir)];
    let callbackUri: string | undefined;
    let spec: JobSpec | undefined;
    try {
        spec = readJson<JobSpec>(path.join(jobDir, 'spec.json'));
        if (!spec) throw new Error('Job spec.json is missing');
        roots = [jobStoreRoot(jobDir, spec.backend ?? 'codex')];
        if (spec.sessionDirectory) roots.push(spec.sessionDirectory);
        const depth = checkBridgeDepth(spec.tool, spec.bridgeDepth);
        const agy = spec.backend === 'agy';
        const backend = agy ? 'Antigravity CLI (agy)' : 'Codex';
        const merged = { ...process.env, ...spec.env };
        const env = agy ? sanitizeChildEnv(merged) : merged;
        setEnvKeyCaseInsensitive(env, 'BRIDGE_DEPTH', String(depth));
        setEnvKeyCaseInsensitive(env, 'BRIDGE_MAX_DEPTH', process.env.BRIDGE_MAX_DEPTH || '1');
        callbackUri = env.CODEX_MCP_CALLBACK_URI;
        const running = runChild(jobDir, roots, spec, env);
        if (!running) return;
        const { exitCode, signal, error } = await running.completion;
        const { state } = running;
        let output: Partial<JobState> | undefined;
        let failure = error ? (error instanceof Error ? error.message : String(error))
            : signal ? `${backend} was terminated by ${signal}`
            : exitCode !== 0 ? `${backend} exited with code ${exitCode}` : undefined;
        try {
            // A nonzero agy exit can still carry a useful result.error envelope.
            if (agy) output = await extractAgyResult(spec, state);
            else if (failure === undefined) output = await extractResult(spec, state);
        }
        catch (error) {
            failure = (failure ?? backend) + ': ' + (error instanceof Error ? error.message : String(error));
        }
        const update = failure === undefined ? { ...output, status: 'done' as const, exitCode }
            : { status: 'failed' as const, exitCode, error: errorOutput(state, redactCallback(failure, callbackUri)) };
        const { sessionDirectory, sessionId, sessionRevision } = spec;
        withDiskLocks(roots, () => {
            const current = readJobState(jobDir);
            if (current?.status !== 'running') return;
            const publish = update.status === 'done' && sessionDirectory && sessionId && sessionRevision !== undefined
                && !isSessionSuperseded(sessionDirectory, sessionId, sessionRevision);
            if (publish) fs.writeFileSync(sessionProjectionPath(jobDir, current.backend), '', { mode: 0o600 });
            const completed = finishJob(jobDir, current, update);
            if (publish) {
                // Drain older flat markers before a backend switch removes the only revision visible to v1.
                recoverCompletedSessions(roots[0], sessionId, sessionDirectory, sessionRevision);
                applyCompletedSession(jobDir, completed, spec);
            }
            else if (sessionDirectory && sessionId) releaseReservation(sessionDirectory, sessionId, current.jobId);
        });
    }
    catch (error) {
        withDiskLocks(roots, () => {
            const state = readJobState(jobDir);
            if (!state || state.status === 'cancelled') return;
            const message = error instanceof Error ? error.message : String(error);
            const diagnostic = redactCallback(error instanceof Error ? error.stack ?? message : message, callbackUri);
            fs.appendFileSync(state.logFile, `Job runner error: ${diagnostic}\n`);
            if (state.status === 'running') {
                finishJob(jobDir, state, {
                    status: 'failed', error: limitLogText(redactCallback(message, callbackUri), MAX_ERROR_BYTES, state.logFile),
                });
                if (spec?.sessionDirectory && state.sessionId) releaseReservation(spec.sessionDirectory, state.sessionId, state.jobId);
            }
        });
    }
}

if (process.argv.length !== 3) {
    process.exitCode = 2;
}
else {
    await main(path.resolve(process.argv[2]));
}
