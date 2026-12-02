import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { toolHandlers } from '../dist/tools/handlers.js';
import { withDiskLock } from '../dist/utils/disk_state.js';
import { MAX_ERROR_BYTES, MAX_RESULT_BYTES, redactCallbackStream } from '../dist/utils/job_output.js';
import { getJobsDir, isPidAlive } from '../dist/utils/jobs.js';
import { eventually, listJobIds, readSpec, setupJobs, waitForJob } from './fixtures/jobs.mjs';

const exec = promisify(execFile);
const serverScript = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const waitScript = fileURLToPath(new URL('../dist/wait-job.js', import.meta.url));
const local = async (tool, args) => (await toolHandlers[tool].execute(args)).structuredContent;
const status = (jobId, options) => local('job_status', { jobId, ...options });

async function connect(t) {
    const transport = new StdioClientTransport({
        command: process.execPath, args: [serverScript], env: { ...process.env }, stderr: 'pipe',
    });
    const client = new Client({ name: 'antigravity-codex-mcp-test', version: '1' });
    t.after(() => client.close());
    await client.connect(transport);
    return { client, transport };
}

function waitCli(jobId, ...options) {
    return exec(process.execPath, [waitScript, jobId, '--jobs-dir', getJobsDir(), ...options], { timeout: 10_000 });
}

function runWaitCommand(command) {
    if (process.platform !== 'win32') return exec('/bin/sh', ['-c', command], { timeout: 10_000 });
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', command + '; exit $LASTEXITCODE'], { timeout: 10_000 });
}

test('all four work tools return running job handles over MCP while Codex is still blocked', async (t) => {
    const root = setupJobs(t.after.bind(t));
    const gate = path.join(root, 'release');
    process.env.FAKE_CODEX_GATE = gate;
    const { client } = await connect(t);
    const { tools } = await client.listTools();
    assert.equal(client.getServerVersion().name, 'antigravity-codex-mcp');
    assert.equal(client.getServerVersion().version, '1.0.0');
    const examples = {
        codex: { prompt: 'Build example', fullAuto: true, sandbox: 'workspace-write' },
        review: { uncommitted: true, serviceTier: 'ultrafast' },
        adversarial_review: { proposal: 'Audit example', focus: 'one invariant' },
        websearch: { query: 'example', numResults: 4, searchDepth: 'full', speed: 'fast' },
    };
    const jobs = await Promise.all(Object.entries(examples).map(async ([name, args]) => {
        assert.ok(tools.find((tool) => tool.name === name).outputSchema.required.includes('waitCommand'));
        assert.ok(tools.find((tool) => tool.name === name).outputSchema.required.includes('waitCommandPosix'));
        const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 5_000 });
        assert.ok(!reply.isError, reply.content[0]?.text);
        const job = reply.structuredContent;
        assert.deepEqual(JSON.parse(reply.content[0].text), job);
        assert.equal(job.status, 'running');
        assert.equal(job.tool, name);
        assert.ok(job.runnerPid > 0);
        assert.match(job.jobId, /^job-\d{13}-[a-f0-9]{12}$/);
        assert.match(job.waitCommand, /wait-job\.js.*--jobs-dir/);
        assert.match(job.waitCommandPosix, /wait-job\.js.*--jobs-dir/);
        assert.ok([job.logFile, job.stdoutFile, job.stderrFile].every(existsSync));
        assert.equal((await status(job.jobId)).status, 'running');
        return job;
    }));
    assert.equal(new Set(jobs.map((job) => job.runnerPid)).size, 4);
    assert.equal(jobs.find((job) => job.tool === 'review').serviceTier, 'ultrafast');
    writeFileSync(gate, '');
    const completed = await Promise.all(jobs.map((job) => waitForJob(job.jobId)));
    assert.ok(completed.every((job) => job.status === 'done'));
    const reply = Object.fromEntries(completed.map((job) => [job.tool, JSON.parse(job.result)]));
    assert.equal(reply.codex.prompt, 'Build example');
    assert.ok(reply.codex.argv.includes('--approve-for-me'));
    assert.ok(!reply.codex.argv.includes('--sandbox'));
    assert.match(reply.adversarial_review.prompt, /Audit example[\s\S]*one invariant/);
    assert.match(reply.websearch.prompt, /4 key findings.*detailed analysis/);
    assert.ok(reply.review.argv.includes('--uncommitted'));
    assert.equal(readSpec(jobs.find((job) => job.tool === 'review').jobId).useStreamingJson, false);
});

test('waitCommandPosix works with quoted paths in a POSIX shell', async (t) => {
    const root = setupJobs(t.after.bind(t));
    const gate = path.join(root, 'release');
    process.env.FAKE_CODEX_GATE = gate;
    const job = await local('codex', { prompt: 'POSIX example', workingDirectory: root });
    const current = await status(job.jobId);
    assert.equal(current.waitCommandPosix, job.waitCommandPosix);
    assert.ok(job.waitCommandPosix.includes("'\\''"));
    const windows = process.platform === 'win32';
    const bash = windows ? [
        process.env.CLAUDE_CODE_GIT_BASH_PATH,
        ...[process.env.ProgramW6432, process.env.ProgramFiles]
            .filter(Boolean).map((directory) => path.join(directory, 'Git', 'bin', 'bash.exe')),
    ].find((candidate) => candidate && existsSync(candidate)) : '/bin/sh';
    if (windows) {
        assert.match(job.waitCommand, /^& /);
        assert.doesNotMatch(job.waitCommandPosix, /^& /);
        assert.ok(job.waitCommandPosix.includes(root.replaceAll('\\', '/').replaceAll("'", "'\\''")));
    } else {
        assert.equal(job.waitCommandPosix, job.waitCommand);
    }

    writeFileSync(gate, '');
    if (!bash) {
        t.diagnostic('Git Bash is unavailable. Checked Windows path and quoting syntax.');
        assert.equal((await waitForJob(job.jobId)).status, 'done');
        return;
    }
    const result = JSON.parse((await exec(bash, ['-c', job.waitCommandPosix], { timeout: 10_000 })).stdout);
    assert.equal(result.status, 'done');
    assert.equal(result.jobId, job.jobId);
    assert.equal(JSON.parse(result.result).prompt, 'POSIX example');
});

test('detached runner survives MCP shutdown, records live logs and accepts a long multiline stdin prompt', async (t) => {
    const root = setupJobs(t.after.bind(t));
    const gate = path.join(root, "release ' gate");
    process.env.FAKE_CODEX_GATE = gate;
    const { client, transport } = await connect(t);
    const serverPid = transport.pid;
    const prompt = 'длинный многострочный запрос %PATH% | & < > ^ " 😊\r\n'.repeat(2_000);
    const { structuredContent: job } = await client.callTool({
        name: 'codex',
        arguments: { prompt, sessionId: 'restart', speed: 'fast', callbackUri: 'http://localhost/callback', workingDirectory: root },
    });
    const running = await eventually(async () => {
        const current = await status(job.jobId, { tailLines: 1 });
        return current.logTail === 'fake: waiting for release' && current;
    });
    assert.equal(running.status, 'running');
    assert.ok(running.childPid > 0);
    assert.notEqual(running.childPid, running.runnerPid);
    assert.equal((await status(job.jobId, { includeOutput: false })).logTail, undefined);
    assert.equal(readSpec(job.jobId).stdinPrompt, prompt);
    process.kill(serverPid, 'SIGKILL');
    await eventually(() => !isPidAlive(serverPid));
    await client.close();
    assert.ok(isPidAlive(job.runnerPid));
    assert.ok(isPidAlive(running.childPid));

    await assert.rejects(waitCli(job.jobId, '--timeout', '0.05'), (error) => {
        assert.equal(error.code, 124);
        assert.equal(JSON.parse(error.stdout).status, 'timeout');
        return true;
    });
    const waiting = runWaitCommand(job.waitCommand);
    writeFileSync(gate, '');
    const completion = JSON.parse((await waiting).stdout);
    assert.equal(completion.status, 'done');
    assert.equal(completion.jobId, job.jobId);
    assert.equal(completion.serviceTier, 'priority');
    const answer = JSON.parse(completion.result);
    assert.equal(answer.prompt, prompt);
    assert.equal(answer.cwd, root);
    assert.equal(answer.observedCallback, '[redacted callback URI]');
    assert.equal((await status(job.jobId)).result, completion.result);
    assert.equal((await status(job.jobId, { includeOutput: false })).result, undefined);
    assert.match(readFileSync(running.stdoutFile, 'utf8'), /"type":"thread.started"/);
    assert.match(readFileSync(running.stderrFile, 'utf8'), /fake: stdin received/);

    const { client: restarted } = await connect(t);
    const sessions = JSON.parse((await restarted.callTool({ name: 'listSessions' })).content[0].text);
    assert.equal(sessions[0].id, 'restart');
    assert.equal(sessions[0].codexSessionId, completion.codexSessionId);
    assert.equal(sessions[0].serviceTier, 'priority');
    const { structuredContent: next } = await restarted.callTool({
        name: 'codex', arguments: { prompt: 'resume after restart', sessionId: 'restart' },
    });
    const resumed = await waitForJob(next.jobId);
    assert.equal(resumed.status, 'done');
    assert.equal(resumed.codexSessionId, completion.codexSessionId);
    assert.deepEqual(JSON.parse(resumed.result).argv.slice(-3), ['resume', completion.codexSessionId, '-']);
});

test('cancel_job kills the runner, Codex and its descendants and stays cancelled', async (t) => {
    const root = setupJobs(t.after.bind(t));
    const gate = path.join(root, 'release');
    process.env.FAKE_CODEX_GATE = gate;
    process.env.FAKE_CODEX_TREE = '1';
    const job = await local('codex', { prompt: 'long-lived process' });
    const { state, descendantPid } = await eventually(async () => {
        const state = await status(job.jobId);
        const match = state.logTail?.match(/descendantPid=(\d+)/);
        return match && { state, descendantPid: Number(match[1]) };
    });
    assert.ok([state.runnerPid, state.childPid, descendantPid].every(isPidAlive));
    const cancelled = await local('cancel_job', { jobId: job.jobId });
    assert.equal(cancelled.status, 'cancelled');
    await eventually(() => [state.runnerPid, state.childPid, descendantPid].every((pid) => !isPidAlive(pid)));
    writeFileSync(gate, '');
    await assert.rejects(waitCli(job.jobId), (error) => {
        assert.equal(error.code, 1);
        assert.equal(JSON.parse(error.stdout).status, 'cancelled');
        return true;
    });
    assert.equal((await status(job.jobId)).status, 'cancelled');
    assert.deepEqual(await local('cancel_job', { jobId: job.jobId }), cancelled);
});

test('POSIX cancel_job kills a descendant holding stdout after Codex exits', {
    skip: process.platform === 'win32',
}, async (t) => {
    setupJobs(t.after.bind(t));
    process.env.FAKE_CODEX_TREE = 'hold-stdout';
    const job = await local('codex', { prompt: 'leave the stdout pipe open' });
    const { state, descendantPid } = await eventually(async () => {
        const state = await status(job.jobId);
        const match = state.logTail?.match(/descendantPid=(\d+)/);
        return match && { state, descendantPid: Number(match[1]) };
    });
    t.after(() => {
        if (isPidAlive(descendantPid)) process.kill(descendantPid, 'SIGKILL');
    });
    assert.ok(state.childPid > 0);
    await eventually(() => !isPidAlive(state.childPid));
    assert.ok(isPidAlive(descendantPid));
    assert.ok(isPidAlive(state.runnerPid));
    assert.equal((await status(job.jobId)).status, 'running');

    assert.equal((await local('cancel_job', { jobId: job.jobId })).status, 'cancelled');
    await eventually(() => !isPidAlive(state.runnerPid) && !isPidAlive(descendantPid));
    assert.equal((await status(job.jobId)).status, 'cancelled');
});

test('job_status and cancel_job ignore a reused process ID', async (t) => {
    setupJobs(t.after.bind(t));
    const processWithReusedPid = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], {
        stdio: 'ignore', windowsHide: true,
    });
    t.after(() => processWithReusedPid.kill());
    const jobId = 'job-1000000000000-000000000002';
    const jobDir = path.join(getJobsDir(), jobId);
    mkdirSync(jobDir, { recursive: true });
    const started = Date.now() - 60_000;
    writeFileSync(path.join(jobDir, 'state.json'), JSON.stringify({
        jobId, status: 'running', startedAt: new Date(started).toISOString(),
        runnerPid: processWithReusedPid.pid, runnerStartTime: '1', runnerSpawnWindow: [started, started + 10],
    }));
    assert.equal((await status(jobId)).status, 'failed');
    assert.equal((await local('cancel_job', { jobId })).status, 'failed');
    assert.ok(isPidAlive(processWithReusedPid.pid));

    // Inside the startup grace period, cancel_job sends the saved identity
    // to the Windows script without relying on reconcile to reject this PID.
    const freshState = path.join(jobDir, 'state.json');
    writeFileSync(freshState, JSON.stringify({
        jobId, status: 'running', startedAt: new Date().toISOString(),
        runnerPid: processWithReusedPid.pid, runnerStartTime: '1', runnerSpawnWindow: [started, started + 10],
    }));
    assert.equal((await local('cancel_job', { jobId })).status, 'cancelled');
    assert.ok(isPidAlive(processWithReusedPid.pid));
});

test('a stale disk lock is reclaimed even when its PID still belongs to another process', (t) => {
    setupJobs(t.after.bind(t));
    const lock = path.join(getJobsDir(), '.lock');
    mkdirSync(lock, { recursive: true });
    writeFileSync(path.join(lock, `${process.pid}-old-owner`), '1');
    assert.equal(withDiskLock(getJobsDir(), () => 'acquired'), 'acquired');
    assert.equal(existsSync(lock), false);
});

test('list_jobs filters and sorts, and prunes old terminal jobs while preserving active jobs', async (t) => {
    const root = setupJobs(t.after.bind(t));
    const first = await local('codex', { prompt: 'finished' });
    await waitForJob(first.jobId);
    process.env.FAKE_CODEX_GATE = path.join(root, 'release');
    const second = await local('codex', { prompt: 'running' });
    const expiredId = 'job-1000000000000-000000000001';
    const expiredDir = path.join(getJobsDir(), expiredId);
    mkdirSync(expiredDir);
    const expiredAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000).toISOString();
    writeFileSync(path.join(expiredDir, 'state.json'), JSON.stringify({
        jobId: expiredId, status: 'done', startedAt: expiredAt, finishedAt: expiredAt,
    }));
    const ids = async (args) => (await local('list_jobs', args)).jobs.map((job) => job.jobId);
    assert.deepEqual(await ids({}), [second.jobId, first.jobId]);
    assert.equal(existsSync(expiredDir), false);
    assert.deepEqual(await ids({ status: 'running' }), [second.jobId]);
    assert.deepEqual(await ids({ status: 'done' }), [first.jobId]);
    assert.deepEqual(await ids({ status: 'failed' }), []);
    assert.deepEqual(await ids({ limit: 1, status: 'all' }), [second.jobId]);
    await local('cancel_job', { jobId: second.jobId });
    assert.deepEqual(await ids({ status: 'cancelled' }), [second.jobId]);
});

test('session admission is atomic across MCP processes and a late resume cannot overwrite a successful reset', async (t) => {
    const root = setupJobs(t.after.bind(t));
    const sessionId = 'cross-server';
    const initial = await local('codex', { prompt: 'first', sessionId, speed: 'fast' });
    const previous = await waitForJob(initial.jobId);
    const gate = path.join(root, 'release resume');
    process.env.FAKE_CODEX_GATE = gate;
    const [{ client: one }, { client: two }] = await Promise.all([connect(t), connect(t)]);
    const request = { name: 'codex', arguments: { prompt: 'parallel resume', sessionId } };
    const responses = await Promise.all([one.callTool(request), two.callTool(request)]);
    const [rejected] = responses.filter((reply) => reply.isError);
    const [accepted] = responses.filter((reply) => !reply.isError);
    assert.match(rejected?.content[0].text, /already has a running job/);
    assert.equal(listJobIds().length, 2);
    const old = accepted.structuredContent;
    assert.deepEqual(readSpec(old.jobId).args.slice(-3), ['resume', previous.codexSessionId, '-']);
    assert.equal(old.serviceTier, 'priority');
    await assert.rejects(local('codex', { prompt: 'wrong tier', sessionId, speed: 'ultrafast' }), /cannot change serviceTier/);

    delete process.env.FAKE_CODEX_GATE;
    const reset = await local('codex', { prompt: 'reset', sessionId, resetSession: true, speed: 'ultrafast' });
    const updated = await waitForJob(reset.jobId);
    assert.equal(updated.status, 'done');
    assert.notEqual(updated.codexSessionId, previous.codexSessionId);
    writeFileSync(gate, '');
    assert.equal((await waitForJob(old.jobId)).status, 'done');
    const sessions = JSON.parse((await one.callTool({ name: 'listSessions' })).content[0].text);
    assert.equal(sessions[0].turnCount, 1);
    assert.equal(sessions[0].codexSessionId, updated.codexSessionId);
    assert.equal(sessions[0].serviceTier, 'ultrafast');
});

test('nonzero exit preserves the valid session and returns stderr/stdout to status and wait', async (t) => {
    setupJobs(t.after.bind(t));
    const sessionId = 'keep-on-failure';
    const first = await local('codex', { prompt: 'first', sessionId, speed: 'fast' });
    const previous = await waitForJob(first.jobId);
    process.env.FAKE_CODEX_EXIT_CODE = '9';
    const job = await local('codex', { prompt: 'failed reset', sessionId, resetSession: true, speed: 'ultrafast' });
    const failed = await waitForJob(job.jobId);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.exitCode, 9);
    assert.match((await status(job.jobId)).error, /Codex exited with code 9[\s\S]*fake: Codex failure[\s\S]*failed reset/);
    await assert.rejects(waitCli(job.jobId), (error) => error.code === 1 && JSON.parse(error.stdout).status === 'failed');
    delete process.env.FAKE_CODEX_EXIT_CODE;
    const next = await local('codex', { prompt: 'continue', sessionId });
    assert.equal(next.codexSessionId, previous.codexSessionId);
    assert.equal(next.serviceTier, 'priority');
    await waitForJob(next.jobId);
});

test('validation errors create no jobs, including tier and effort conflicts and unsupported model tiers', async (t) => {
    setupJobs(t.after.bind(t));
    const { client } = await connect(t);
    const examples = [
        ['codex', { prompt: 'a', speed: 'turbo' }, /Invalid speed/],
        ['review', { serviceTier: 'fast', speed: 'ultrafast' }, /Conflicting serviceTier and speed/],
        ['review', { base: 'main', commit: 'abc' }, /Choose one/],
        ['review', { uncommitted: true, title: 'unsupported' }, /title requires commit/],
        ['adversarial_review', { speed: 'ultrafast' }, /gpt-6\.2-astra.*does not support/],
        ['websearch', { query: 'a', model: 'terra', speed: 'ultrafast' }, /gpt-6\.1-terra.*does not support/],
        ['codex', { prompt: 'a', reasoningEffort: 'high', reasoning_effort: 'low' }, /Conflicting reasoningEffort/],
        ['codex', { prompt: 'a', sessionId: '../outside' }, /Session ID/],
        ['codex', { prompt: 'a', fullAuto: true, sandbox: 'read-only' }, /fullAuto uses the workspace-write/],
    ];
    for (const [name, args, expected] of examples) {
        const reply = await client.callTool({ name, arguments: args });
        assert.equal(reply.isError, true);
        assert.match(reply.content[0].text, expected);
    }
    assert.deepEqual(listJobIds(), []);
});

test('job_status reconciles a crashed runner after its Codex process exits', async (t) => {
    const root = setupJobs(t.after.bind(t));
    const gate = path.join(root, 'release');
    process.env.FAKE_CODEX_GATE = gate;
    const job = await local('codex', { prompt: 'crash example' });
    const running = await eventually(async () => {
        const current = await status(job.jobId);
        return current.logTail?.includes('fake: waiting') && current;
    });
    process.kill(running.runnerPid, 'SIGKILL');
    await eventually(() => !isPidAlive(running.runnerPid));
    assert.equal((await status(job.jobId)).status, 'running');
    writeFileSync(gate, '');
    await eventually(() => !isPidAlive(running.childPid));
    const reconciled = await eventually(async () => {
        const current = await status(job.jobId);
        return current.status === 'failed' && current;
    });
    assert.match(reconciled.error, /exited before saving the result/);
    assert.ok(reconciled.finishedAt);
    assert.ok(reconciled.durationMs >= 2_000);
});

test('callback URIs stay out of public jobs and inherited values stay out of the spec', async (t) => {
    setupJobs(t.after.bind(t));
    const inherited = 'https://example.test/callback?token=inherited_secret';
    const explicit = 'https://example.test/callback?token=explicit_secret';
    process.env.CODEX_MCP_CALLBACK_URI = inherited;
    for (const uri of [undefined, explicit]) {
        const job = await local('codex', { prompt: 'Check the callback', callbackUri: uri });
        const spec = readSpec(job.jobId);
        assert.ok(path.isAbsolute(spec.executable));
        assert.equal(spec.shell, false);
        assert.deepEqual(spec.env, uri === undefined ? {} : { CODEX_MCP_CALLBACK_URI: explicit });
        const done = await waitForJob(job.jobId);
        assert.equal(done.status, 'done', done.error);
        const answer = JSON.parse(done.result);
        assert.equal(answer.callbackHash, createHash('sha256').update(uri ?? inherited).digest('hex'));
        assert.equal(answer.observedCallback, '[redacted callback URI]');
        const file = path.join(getJobsDir(), job.jobId, 'state.json');
        const contents = [
            JSON.stringify(job), JSON.stringify(await status(job.jobId)),
            JSON.stringify(await local('list_jobs', {})), readFileSync(file, 'utf8'),
            readFileSync(job.logFile, 'utf8'), readFileSync(job.stdoutFile, 'utf8'),
        ];
        assert.ok(contents.every((text) => !/callbackUri|CODEX_MCP_CALLBACK_URI|inherited_secret|explicit_secret/.test(text)));

        const legacy = JSON.parse(readFileSync(file, 'utf8'));
        legacy.details = { ...legacy.details, callbackUri: inherited };
        legacy.result = `legacy CLI echo: ${inherited}`;
        writeFileSync(file, JSON.stringify(legacy));
        assert.doesNotMatch(JSON.stringify(await status(job.jobId)), /inherited_secret|callbackUri/);
        assert.doesNotMatch(JSON.stringify(await local('list_jobs', {})), /inherited_secret|callbackUri/);
        writeFileSync(job.logFile, `legacy CLI echo: ${inherited}\n`);
        writeFileSync(file, JSON.stringify({ ...legacy, status: 'running', startedAt: new Date().toISOString() }));
        assert.equal((await status(job.jobId)).logTail, 'legacy CLI echo: [redacted callback URI]');
        writeFileSync(file, JSON.stringify(legacy));
    }

    let output = '';
    const redactor = redactCallbackStream(explicit, (part) => { output += part; });
    redactor.push(Buffer.from('prefix ' + explicit.slice(0, -6)));
    assert.equal(output, 'prefix ');
    redactor.push(Buffer.from(explicit.slice(-6) + ' suffix'));
    redactor.end();
    assert.equal(output, 'prefix [redacted callback URI] suffix');
});

function storedSessionFile() {
    const directory = process.env.CODEX_MCP_SESSIONS_DIR;
    const [file] = readdirSync(directory).filter((entry) => entry.endsWith('.json'));
    return path.join(directory, file);
}

test('a crash before publishing done leaves the session unchanged', async (t) => {
    setupJobs(t.after.bind(t));
    const sessionId = 'commit-before-session';
    const first = await local('codex', { prompt: 'keep this turn', sessionId, speed: 'fast' });
    await waitForJob(first.jobId);
    await toolHandlers.listSessions.execute({});
    const file = storedSessionFile();
    const original = readFileSync(file, 'utf8');
    process.env.FAKE_CODEX_CRASH_ON_PUBLISH = 'job';
    const reset = await local('codex', { prompt: 'reset', sessionId, resetSession: true, speed: 'ultrafast' });
    assert.equal((await waitForJob(reset.jobId)).status, 'failed');
    assert.equal(readFileSync(file, 'utf8'), original);
    const listed = JSON.parse((await toolHandlers.listSessions.execute({})).content[0].text);
    assert.equal(listed[0].serviceTier, 'priority');
});

test('a crash after publishing done projects the session once before the next resume', async (t) => {
    setupJobs(t.after.bind(t));
    const sessionId = 'recover-after-commit';
    const first = await local('codex', { prompt: 'first', sessionId, speed: 'fast' });
    await waitForJob(first.jobId);
    await toolHandlers.listSessions.execute({});
    const file = storedSessionFile();
    const previous = JSON.parse(readFileSync(file, 'utf8'));
    process.env.FAKE_CODEX_CRASH_ON_PUBLISH = 'session';
    const reset = await local('codex', { prompt: 'reset', sessionId, resetSession: true, speed: 'ultrafast' });
    const completed = await waitForJob(reset.jobId);
    assert.equal(completed.status, 'done');
    await eventually(() => !isPidAlive(reset.runnerPid));
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).jobId, previous.jobId);
    delete process.env.FAKE_CODEX_CRASH_ON_PUBLISH;
    const gate = path.join(path.dirname(file), 'release');
    process.env.FAKE_CODEX_GATE = gate;
    const resumed = await local('codex', { prompt: 'resume', sessionId });
    assert.equal(resumed.serviceTier, 'ultrafast');
    assert.equal(resumed.codexSessionId, completed.codexSessionId);
    assert.deepEqual(readSpec(resumed.jobId).args.slice(-3), ['resume', completed.codexSessionId, '-']);
    const projected = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(projected.jobId, reset.jobId);
    assert.deepEqual(projected.turns.map((turn) => turn.prompt), ['reset']);
    await toolHandlers.listSessions.execute({});
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).turns.length, 1);
    writeFileSync(gate, '');
    assert.equal((await waitForJob(resumed.jobId)).status, 'done');
});

test('a resume admitted before TTL expiry keeps the previous turns', async (t) => {
    const root = setupJobs(t.after.bind(t));
    const sessionId = 'expire-while-running';
    const first = await local('codex', { prompt: 'earlier turn', sessionId });
    const initial = await waitForJob(first.jobId);
    await toolHandlers.listSessions.execute({});
    const file = storedSessionFile();
    process.env.FAKE_CODEX_GATE = path.join(root, 'release');
    const resumed = await local('codex', { prompt: 'later turn', sessionId });
    assert.equal(resumed.codexSessionId, initial.codexSessionId);
    const session = JSON.parse(readFileSync(file, 'utf8'));
    session.lastAccessedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    writeFileSync(file, JSON.stringify(session));
    writeFileSync(process.env.FAKE_CODEX_GATE, '');
    assert.equal((await waitForJob(resumed.jobId)).status, 'done');
    await toolHandlers.listSessions.execute({});
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(saved.turns.map((turn) => turn.prompt), ['earlier turn', 'later turn']);
});

test('state output is bounded for large plain, oversized JSONL, escaped JSON and errors', async (t) => {
    setupJobs(t.after.bind(t));
    for (const mode of ['plain', 'json', 'escaped', 'failed']) {
        process.env.FAKE_CODEX_OUTPUT_MODE = mode;
        if (mode === 'failed') process.env.FAKE_CODEX_EXIT_CODE = '9';
        const job = mode === 'plain' ? await local('review', { uncommitted: true }) : await local('codex', { prompt: mode });
        const done = await waitForJob(job.jobId);
        const failed = mode === 'failed';
        assert.equal(done.status, failed ? 'failed' : 'done', done.error?.slice(0, 1000));
        const output = failed ? done.error : done.result;
        const budget = failed ? MAX_ERROR_BYTES : MAX_RESULT_BYTES;
        const reference = failed ? done.stderrFile : done.stdoutFile;
        assert.ok(Buffer.byteLength(JSON.stringify(output)) - 2 <= budget);
        assert.match(output, /Output truncated\. Full log:/);
        assert.ok(output.includes(reference));
        assert.ok(statSync(reference).size > (failed ? MAX_ERROR_BYTES : MAX_RESULT_BYTES));
        if (mode === 'json') assert.doesNotMatch(output, /Interim commentary/);
        if (mode === 'escaped') assert.ok(output.startsWith('\n'));
        const { jobs } = await local('list_jobs', {});
        assert.ok(jobs.every((state) => !Object.hasOwn(state, 'result')));
    }
});

test('retention keeps a job visible while one of its files is locked', async (t) => {
    setupJobs(t.after.bind(t));
    const jobId = 'job-1000000000000-000000000003';
    const directory = path.join(getJobsDir(), jobId);
    mkdirSync(directory, { recursive: true });
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const blockedFile = path.join(directory, 'stdout.log');
    writeFileSync(blockedFile, '');
    writeFileSync(path.join(directory, 'state.json'), JSON.stringify({ jobId, status: 'done', startedAt: old, finishedAt: old }));
    const remove = fs.rmSync;
    let code;
    const mock = t.mock.method(fs, 'rmSync', (file, options) => {
        if (file === blockedFile) throw Object.assign(new Error('Fixture lock'), { code });
        return remove(file, options);
    });
    try {
        for (code of ['EACCES', 'EBUSY']) {
            assert.deepEqual((await local('list_jobs', {})).jobs.map((job) => job.jobId), [jobId]);
            assert.ok(existsSync(path.join(directory, 'state.json')));
        }
    } finally {
        mock.mock.restore();
    }
    assert.deepEqual((await local('list_jobs', {})).jobs, []);
    assert.equal(existsSync(directory), false);
});
