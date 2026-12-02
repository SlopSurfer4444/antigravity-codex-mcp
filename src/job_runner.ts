import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { JobSpec, JobState } from './types.js';
import { applyCompletedSession, sessionProjectionPath } from './session/persistent.js';
import { getCurrentProcessStartTime, readJson, readProcessStartTime, withDiskLock } from './utils/disk_state.js';
import { limitLogText, MAX_ERROR_BYTES, MAX_RESULT_BYTES, readJsonLines, readLogPrefix, redactCallback, redactCallbackStream } from './utils/job_output.js';
import { finishJob, readJobState, tailLog, writeJobState } from './utils/jobs.js';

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

function runCodex(jobDir: string, spec: JobSpec, env: NodeJS.ProcessEnv) {
    const root = path.dirname(jobDir);
    return withDiskLock(root, () => {
        const state = readJobState(jobDir);
        if (state?.status !== 'running' || state.childPid) return;
        const now = Date.now();
        const starting: JobState = {
            ...state,
            runnerPid: process.pid,
            runnerSpawnWindow: state.runnerSpawnWindow ?? [Date.parse(state.startedAt), now],
            runnerStartTime: getCurrentProcessStartTime(),
        };
        writeJobState(jobDir, starting);
        if (!path.isAbsolute(spec.executable) || spec.shell) throw new Error('Job spec requires an absolute Codex executable and shell-free launch');
        const spawnedAfter = Date.now();
        const child = spawn(spec.executable, spec.args, {
            cwd: spec.cwd,
            env,
            shell: false,
            windowsHide: true,
            // On POSIX, Codex inherits the detached runner's process group.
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
                resolve({ exitCode, signal, error: processError ?? logError ?? stdinError });
            });
        });
        try {
            writeJobState(jobDir, {
                ...starting,
                childPid: child.pid ?? null,
                childSpawnWindow: child.pid ? [spawnedAfter, Date.now()] : undefined,
                childStartTime: child.pid ? readProcessStartTime(child.pid) : undefined,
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
    const root = path.dirname(jobDir);
    let callbackUri: string | undefined;
    try {
        const spec = readJson<JobSpec>(path.join(jobDir, 'spec.json'));
        if (!spec) throw new Error('Job spec.json is missing');
        const env = { ...process.env, ...spec.env };
        callbackUri = env.CODEX_MCP_CALLBACK_URI;
        const running = runCodex(jobDir, spec, env);
        if (!running) return;
        const { exitCode, signal, error } = await running.completion;
        const { state } = running;
        let update: Parameters<typeof finishJob>[2];
        if (exitCode !== 0 || error) {
            const message = error ? (error instanceof Error ? error.message : String(error))
                : signal ? `Codex was terminated by ${signal}` : `Codex exited with code ${exitCode}`;
            update = { status: 'failed', exitCode, error: errorOutput(state, redactCallback(message, callbackUri)) };
        }
        else {
            update = { status: 'done', exitCode, ...await extractResult(spec, state) };
        }
        withDiskLock(root, () => {
            const current = readJobState(jobDir);
            if (current?.status !== 'running') return;
            if (update.status === 'done' && current.sessionId) {
                fs.writeFileSync(sessionProjectionPath(jobDir), '', { mode: 0o600 });
            }
            const completed = finishJob(jobDir, current, update);
            applyCompletedSession(jobDir, completed, spec);
        });
    }
    catch (error) {
        withDiskLock(root, () => {
            const state = readJobState(jobDir);
            if (!state || state.status === 'cancelled') return;
            const message = error instanceof Error ? error.message : String(error);
            const diagnostic = redactCallback(error instanceof Error ? error.stack ?? message : message, callbackUri);
            fs.appendFileSync(state.logFile, `Job runner error: ${diagnostic}\n`);
            if (state.status === 'running') {
                finishJob(jobDir, state, {
                    status: 'failed', error: limitLogText(redactCallback(message, callbackUri), MAX_ERROR_BYTES, state.logFile),
                });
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
