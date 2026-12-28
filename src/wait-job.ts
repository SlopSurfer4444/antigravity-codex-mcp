#!/usr/bin/env node
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { getJob, getJobsDir } from './utils/jobs.js';

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: { timeout: { type: 'string' }, 'jobs-dir': { type: 'string' } },
    });
    const [jobId] = positionals;
    if (positionals.length !== 1) throw new Error('Usage: node wait-job.js <jobId> [--timeout <seconds>] [--jobs-dir <dir>]');
    const timeout = values.timeout === undefined ? Infinity : Number(values.timeout);
    if (values.timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0 || !values.timeout.trim())) {
        throw new Error('--timeout must be a nonnegative number of seconds');
    }
    const root = values['jobs-dir'] === undefined ? getJobsDir() : path.resolve(values['jobs-dir']);
    const deadline = performance.now() + timeout * 1_000;
    for (;;) {
        const {
            status, model, serviceTier, durationMs, sessionId, codexSessionId,
            backend, agyConversationId, result, structuredOutput, error,
        } = getJob(jobId, root);
        const summary = {
            status, jobId, model, serviceTier, durationMs, sessionId, codexSessionId,
            ...(backend === 'agy' && { backend, agyConversationId }),
        };
        if (status !== 'running') {
            console.log(JSON.stringify({ ...summary, ...(status === 'done' ? { result, structuredOutput } : { error }) }));
            return status === 'done' ? 0 : 1;
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
            console.log(JSON.stringify({ ...summary, status: 'timeout', error: 'Timed out waiting for job' }));
            return 124;
        }
        await sleep(Math.min(500, remaining));
    }
}

try {
    process.exitCode = await main();
}
catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
}
