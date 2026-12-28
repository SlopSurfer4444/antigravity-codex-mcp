import assert from 'node:assert/strict';
import childProcess, { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { toolHandlers } from '../dist/tools/handlers.js';
import { getSession, listSessions } from '../dist/session/persistent.js';
import { resolveAgyExecutable, resolveAgyOnPath } from '../dist/utils/agy_bridge.js';
import { isAbsoluteWindowsPath, resolveCodexExecutable } from '../dist/utils/codex_bridge.js';
import { checkProcessIdentity, readProcessStartTime, withDiskLocks } from '../dist/utils/disk_state.js';
import { mcpEnvelopeBytes } from '../dist/utils/job_output.js';
import { getJob, getJobsDir, isPidAlive, publicJob, recoverCompletedSessions, startJob } from '../dist/utils/jobs.js';
import { eventually, listJobIds, readSpec, setupJobs, waitForJob } from './fixtures/jobs.mjs';

const setup = (t) => setupJobs(t.after.bind(t));
const local = async (tool, args) => (await toolHandlers[tool].execute(args)).structuredContent;
const validation = { name: 'ValidationError' };
const workTools = {
    codex: { prompt: 'test' }, review: {}, adversarial_review: {}, websearch: { query: 'test' },
    agy: { prompt: 'test' }, agy_review: { uncommitted: true },
};

test('INV-01 rejects invalid depth before validation, Git, discovery or locking on all six tools', async (t) => {
    const root = setup(t);
    const probe = path.join(root, 'git-called');
    if (!windows) fs.writeFileSync(path.join(root, 'git'), '#!/bin/sh\ntouch "$CODEX_HOME/git-called"\n', { mode: 0o755 });
    process.env.CODEX_CLI_PATH = process.env.AGY_CLI_PATH = 'missing';
    for (const [depth, max] of [['bad', ''], ['-1', '2'], [' 0', ''], ['1.0', '3'], ['', 'x'],
        ['', '-1'], ['', '0'], ['', '5'], ['1', ''], ['2', '2'], ['42', '4']]) {
        process.env.BRIDGE_DEPTH = depth;
        process.env.BRIDGE_MAX_DEPTH = max;
        for (const [tool, args] of Object.entries(workTools)) {
            await assert.rejects(local(tool, args), { ...validation, message: /BRIDGE_/ });
        }
        assert.equal(fs.existsSync(getJobsDir()), false);
        assert.equal(fs.existsSync(probe), false);
    }
});

test('INV-03 agy defaults to plan and consumes exactly one user event before EOF', async (t) => {
    setup(t);
    const prompt = 'hello "world"\nnext line';
    const job = await local('agy', { prompt });
    const done = await waitForJob(job.jobId);
    assert.equal(done.status, 'done', done.error);
    const { stdin, args } = JSON.parse(done.result);
    assert.equal(stdin, JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');
    assert.ok(!args.includes(prompt));
    assert.equal(args[args.indexOf('--mode') + 1], 'plan');
    assert.equal(readSpec(job.jobId).bridgeDepth, 1);
});

const windows = process.platform === 'win32';
const exec = promisify(execFile);
const script = (name) => fileURLToPath(new URL('../dist/' + name + '.js', import.meta.url));
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const flag = (args, key) => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
const sessions = () => process.env.CODEX_MCP_SESSIONS_DIR;
const allJobs = () => [...listJobIds(), ...listJobIds(path.join(getJobsDir(), 'agy'))];
const sessionFile = (id, namespace = '') => path.join(sessions(), namespace, createHash('sha256').update(id).digest('hex') + '.json');
const dir = (job) => path.dirname(job.logFile);

async function completed(name, args) {
    const state = await waitForJob((await local(name, args)).jobId);
    assert.equal(state.status, 'done', state.error?.slice(0, 500));
    return state;
}

async function connect(t, env = {}) {
    const transport = new StdioClientTransport({
        command: process.execPath, args: [script('index')], env: { ...process.env, ...env }, stderr: 'pipe',
    });
    const client = new Client({ name: 'bridge-test', version: '1' });
    t.after(() => client.close());
    await client.connect(transport);
    return client;
}

test('INV-01/02 depth propagates over MCP through detached runners into both CLI families', async (t) => {
    setup(t);
    const client = await connect(t, { BRIDGE_DEPTH: '2', BRIDGE_MAX_DEPTH: '4' });
    for (const name of ['agy', 'codex']) {
        const { structuredContent: job } = await client.callTool({ name, arguments: { prompt: 'depth' } });
        const spec = readSpec(job.jobId);
        assert.equal(spec.bridgeDepth, 3);
        assert.deepEqual(spec.env, {});
        if (name === 'codex') assert.ok(spec.args.includes('mcp_servers={}'));
        assert.equal(JSON.parse((await waitForJob(job.jobId)).result).depth, '3');
    }
});

test('INV-01 runner independently rejects unsafe spec depth, resists env overrides and accepts v1 jobs', async (t) => {
    setup(t);
    const base = await completed('codex', { prompt: 'depth' });
    const spec = readSpec(base.jobId);
    const folder = dir(base);
    const stateFile = path.join(folder, 'state.json');
    delete spec.backend;
    for (const bridgeDepth of [0, 1, 4, -1, 2.1, '2', null, 3, undefined]) {
        const state = { ...base, status: 'running', childPid: null, result: null };
        delete state.backend;
        write(stateFile, state);
        write(path.join(folder, 'spec.json'), {
            ...spec, bridgeDepth, env: { BRIDGE_DEPTH: '0', bridge_depth: '-4', BRIDGE_MAX_DEPTH: '99' },
        });
        fs.truncateSync(state.stdoutFile);
        await exec(process.execPath, [script('job_runner'), folder], {
            env: { ...process.env, BRIDGE_DEPTH: '1', BRIDGE_MAX_DEPTH: '3' }, timeout: 5_000,
        });
        const done = getJob(base.jobId);
        if (bridgeDepth === 3 || bridgeDepth === undefined) {
            assert.equal(done.status, 'done', done.error);
            assert.equal(done.backend, 'codex');
            assert.equal(JSON.parse(done.result).depth, bridgeDepth === 3 ? '3' : '2');
        } else {
            assert.equal(done.status, 'failed');
            assert.match(done.error, /BRIDGE_DEPTH/);
            assert.equal(done.childPid, null);
            assert.equal(fs.statSync(done.stdoutFile).size, 0);
        }
    }
});

test('INV-02 thirteen tools, unchanged server version, additive models, ping and help', async (t) => {
    setup(t);
    const client = await connect(t);
    const { tools } = await client.listTools();
    const { name, version } = client.getServerVersion();
    assert.equal(name, 'antigravity-codex-mcp');
    assert.equal(version, '1.0.0');
    assert.deepEqual(tools.map((entry) => entry.name).sort(), [...Object.keys(workTools),
        'listModels', 'listSessions', 'ping', 'help', 'job_status', 'list_jobs', 'cancel_job'].sort());
    const review = tools.find((entry) => entry.name === 'agy_review');
    assert.equal(review.annotations.readOnlyHint, true);
    assert.equal(review.annotations.destructiveHint, false);
    assert.equal(review.inputSchema.properties.mode, undefined);
    for (const name of Object.keys(workTools)) {
        assert.ok(tools.find((entry) => entry.name === name).outputSchema.required.includes('waitCommandPosix'));
    }
    for (const name of ['ping', 'help', 'listModels']) {
        const reply = await client.callTool({ name, arguments: {} });
        assert.match(JSON.stringify(reply), name === 'listModels' ? /neon-xhigh/ : /agy_review/);
    }
});

test('INV-03 every mode sets explicit permissions, including resolved and real storage paths', async (t) => {
    const root = setup(t);
    for (const key of ['CODEX_MCP_JOBS_DIR', 'CODEX_MCP_SESSIONS_DIR']) {
        const target = path.join(root, key);
        fs.mkdirSync(target);
        fs.symlinkSync(target, process.env[key], 'junction');
    }
    for (const mode of ['plan', 'default', 'accept-edits', 'auto', 'review']) {
        const review = mode === 'review';
        const job = review ? await completed('agy_review', { proposal: 'idea', mode: 'auto', agent: 'override' })
            : await completed('agy', { prompt: 'mode', mode });
        const { args } = JSON.parse(job.result);
        const settings = json(flag(args, '--settings'));
        const expected = review ? 'plan' : mode;
        assert.equal(job.details.mode, expected);
        assert.equal(flag(args, '--mode'), mode === 'default' ? undefined : expected);
        assert.equal(flag(args, '--input-format'), 'stream-json');
        assert.equal(flag(args, '--output-format'), 'stream-json');
        assert.ok(args.includes('--no-server') && args.includes('--sandbox'));
        assert.ok(!args.includes('--dangerously-skip-permissions') && !args.includes('--agent'));
        assert.equal(args.includes('--disable-slash-commands'), expected !== 'plan');
        const deny = ['mcp(*)'];
        for (const root of [getJobsDir(), sessions()]) {
            for (const file of [root, fs.realpathSync.native(root)]) {
                deny.push('read_file(' + file.replaceAll('\\', '/').replace(/^[a-z]:/i, '') + ')');
            }
        }
        if (expected === 'plan') deny.push('write_file(*)', 'command(*)', 'execute_url(*)');
        if (review) deny.push('read_url(*)');
        assert.deepEqual(settings, {
            agentMode: mode === 'default' ? '' : expected,
            toolPermission: mode === 'auto' ? 'proceed-in-sandbox' : 'request-review',
            artifactReviewPolicy: 'always-proceed', enableTerminalSandbox: true, allowNonWorkspaceAccess: false,
            sharedServer: 'off', notifications: false, showTips: false, showFeedbackSurvey: false,
            permissions: { deny },
        });
    }
});

function git(cwd, ...args) {
    return execFileSync('git', ['-c', 'user.name=Bridge Test', '-c', 'user.email=test@example.invalid',
        '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {
        cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null' },
    }).trim();
}

function repo(t) {
    const root = setup(t);
    git(root, 'init', '-q');
    fs.writeFileSync(path.join(root, 'README.md'), 'first revision\n');
    git(root, 'add', 'README.md');
    return root;
}

async function reviewText(workingDirectory, args = {}) {
    const job = await completed('agy_review', { workingDirectory, ...args });
    return JSON.parse(JSON.parse(job.result).stdin).message.content;
}

test('INV-03 Git review handles unborn HEAD, validates refs, and honors commit and base selectors', async (t) => {
    const root = repo(t);
    for (const ref of ['HEAD:README.md', 'HEAD..HEAD', 'HEAD@{0}', 'bad ref', 'HEAD\n', 'missing']) {
        for (const field of ['base', 'commit']) await assert.rejects(reviewText(root, { [field]: ref }), validation);
    }
    await assert.rejects(reviewText(root, { base: 'HEAD', uncommitted: true }), validation);
    assert.deepEqual(allJobs(), []);
    fs.appendFileSync(path.join(root, 'README.md'), 'unstaged line\n');
    const text = await reviewText(root);
    assert.match(text, /\+first revision/);
    assert.match(text, /\+unstaged line/);
    git(root, 'commit', '-qm', 'base');
    git(root, 'commit', '-qam', 'second');
    for (const selector of [{ base: 'HEAD~1' }, { commit: 'HEAD' }]) {
        const context = await reviewText(root, { ...selector, focus: 'performance', title: 'audit' });
        assert.match(context, /audit[\s\S]*performance[\s\S]*\+unstaged line/);
    }
    const blob = git(root, 'rev-parse', 'HEAD:README.md');
    await assert.rejects(reviewText(root, { commit: blob }), validation);
});

test('INV-03 proposal and prompt work outside Git, uncommitted fails without creating a job', async (t) => {
    const root = setup(t);
    fs.writeFileSync(path.join(root, '.git'), 'invalid repository\n');
    await assert.rejects(reviewText(root, { uncommitted: true }), validation);
    assert.deepEqual(allJobs(), []);
    for (const field of ['proposal', 'prompt']) assert.match(await reviewText(root, { [field]: 'standalone' }), /standalone/);
});

test('INV-03/06 Git restricts scope to cwd and excludes staged jobs and session storage', async (t) => {
    const root = repo(t);
    git(root, 'commit', '-qm', 'initial');
    for (const folder of ['sub', 'sibling', 'jobs', 'saved sessions']) {
        fs.mkdirSync(path.join(root, folder));
        fs.writeFileSync(path.join(root, folder, 'data'), folder + '-content\n');
        git(root, 'add', folder);
    }
    fs.appendFileSync(path.join(root, 'README.md'), 'parent-change\n');
    const sub = await reviewText(path.join(root, 'sub'));
    assert.match(sub, /\+sub-content/);
    assert.doesNotMatch(sub, /sibling|README.md|parent-change|jobs-content|sessions-content/);
    const full = await reviewText(root);
    assert.match(full, /parent-change/);
    assert.match(full, /sibling-content/);
    assert.doesNotMatch(full, /jobs-content|sessions-content|jobs\/|saved sessions\//);
    for (const directory of [getJobsDir(), sessions()]) {
        await assert.rejects(reviewText(directory), validation);
        await assert.rejects(reviewText(directory, { proposal: 'inside' }), validation);
        await assert.rejects(local('agy', { prompt: 'inside', workingDirectory: directory }), validation);
    }
    assert.equal(allJobs().length, 2);
});

test('INV-03 Git streams a large diff to the 256 KiB boundary and terminates cleanly', async (t) => {
    const root = repo(t);
    git(root, 'commit', '-qm', 'initial');
    fs.appendFileSync(path.join(root, 'README.md'), '🙂'.repeat(800_000) + 'beyond-cap\n');
    const text = await reviewText(root);
    assert.match(text, /🙂[\s\S]*\[Git diff truncated at 256 KiB; inspect full files directly in the workspace\]$/);
    assert.doesNotMatch(text, /beyond-cap|ENOBUFS|�/);
    const bytes = Buffer.byteLength(text.split('Git review context:\n')[1].split('\n[Git diff')[0]);
    assert.ok(bytes <= 262144 && bytes >= 262141);
});

test('INV-03 Git neutralizes local clean and included process filters before inspecting files', async (t) => {
    const root = repo(t);
    git(root, 'commit', '-qm', 'initial');
    fs.writeFileSync(path.join(root, '.gitattributes'), 'README.md filter=example\n');
    fs.appendFileSync(path.join(root, 'README.md'), 'modified\n');
    const marker = path.join(root, 'filter-ran');
    const config = path.join(root, 'filters');
    git(root, 'config', 'include.path', config);
    for (const driver of ['clean', 'process']) {
        git(root, 'config', ...(driver === 'process' ? ['-f', config] : []),
            'filter.example.' + driver, 'echo invoked >>filter-ran; ' + (driver === 'clean' ? 'cat' : 'exit 1'));
        const text = await reviewText(root);
        assert.equal(fs.existsSync(marker), false);
        assert.match(text, /\+modified/);
    }
});

for (const mode of ['ERROR', 'WAITING', 'CANCELED', 'INTERRUPTED', 'missing', 'duplicate', 'contradiction',
    'conflict', 'oversize', 'oversize-then-success', 'invalid', 'no-id', 'bad-id']) {
    test('INV-04 fails closed on ' + mode + ' with exit code zero and no pending session', async (t) => {
        setup(t);
        process.env.FAKE_AGY_MODE = mode;
        const job = await local('agy', { prompt: 'turn', sessionId: 'strict' });
        const state = await waitForJob(job.jobId);
        assert.equal(state.status, 'failed');
        assert.equal(state.exitCode, 0);
        assert.match(state.error, /Antigravity CLI \(agy\)/);
        if (mode === mode.toUpperCase()) {
            assert.ok(state.error.includes(mode));
            assert.match(state.error, /backend refused turn/);
        }
        assert.ok(Buffer.byteLength(JSON.stringify(state.error)) <= 256 * 1024 + 2);
        assert.equal(fs.existsSync(path.join(dir(job), 'agy-session.pending')), false);
        assert.equal(fs.existsSync(sessionFile('strict', 'agy')), false);
        assert.equal(state.structuredOutput, undefined);
    });
}

test('INV-04 early nonzero exit preserves backend envelope and code despite broken stdin', async (t) => {
    setup(t);
    process.env.FAKE_AGY_MODE = 'early-exit';
    const job = await local('agy', { prompt: 'x'.repeat(3 * 1024 * 1024) });
    const state = await waitForJob(job.jobId);
    assert.equal(state.status, 'failed');
    assert.equal(state.exitCode, 9);
    assert.match(state.error, /Antigravity CLI \(agy\) exited with code 9[\s\S]*authentication required/);
    assert.doesNotMatch(state.error, /EPIPE|EOF/);
});

test('INV-04 exposes structuredOutput only in completed output, never in metadata or listings', async (t) => {
    setup(t);
    const state = await completed('agy', { prompt: 'output', jsonSchema: { type: 'object' } });
    const { jobId } = state;
    const output = { verdict: 'accepted' };
    assert.deepEqual(state.structuredOutput, output);
    assert.deepEqual(state.details.usage, {
        input_tokens: 2, output_tokens: 3, thinking_tokens: 1, cache_read_tokens: 0, total_tokens: 5,
    });
    assert.equal(state.details.structuredOutput, undefined);
    const reply = await toolHandlers.job_status.execute({ jobId, includeOutput: true });
    assert.deepEqual(reply.structuredContent.structuredOutput, output);
    assert.deepEqual(JSON.parse(reply.content[0].text).structuredOutput, output);
    const wait = await exec(process.execPath, [script('wait-job'), jobId]);
    assert.deepEqual(JSON.parse(wait.stdout).structuredOutput, output);
    for (const summary of [publicJob(state), reply.content[0]._meta, await local('list_jobs', {}),
        await toolHandlers.job_status.execute({ jobId, includeOutput: false })]) {
        assert.doesNotMatch(JSON.stringify(summary), /structuredOutput|accepted|"result":/);
    }
});

test('INV-04 omits schema output beyond 2 MiB and preserves stdout pointer', async (t) => {
    setup(t);
    process.env.FAKE_AGY_MODE = 'big-schema';
    const job = await completed('agy', { prompt: 'output' });
    assert.equal(Object.hasOwn(job, 'structuredOutput'), false);
    assert.ok(job.result.includes(job.stdoutFile));
});

function checkWire(reply) {
    assert.equal(reply.isError, undefined);
    const id = 123;
    const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id, result: reply }) + '\n');
    assert.ok(bytes < 9_500_000, 'actual JSON-RPC response size ' + bytes);
    assert.equal(mcpEnvelopeBytes(reply.structuredContent, id), bytes);
    return bytes;
}

test('INV-04 quote-heavy response and aggregate errors fit real MCP ReadBuffer', async (t) => {
    setup(t);
    const client = await connect(t, { FAKE_AGY_MODE: 'quotes' });
    const call = (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 12_000 });
    const { structuredContent: job } = await call('agy', { prompt: 'wire' });
    const state = await waitForJob(job.jobId);
    assert.equal(state.status, 'done');
    assert.ok(Buffer.byteLength(JSON.stringify(state.result)) <= 3 * 1024 * 1024);
    assert.ok(state.structuredOutput === undefined);
    assert.ok(state.result.endsWith(state.stdoutFile + ']'));
    const status = await call('job_status', { jobId: job.jobId });
    assert.ok(checkWire(status) > 9_000_000);
    assert.equal(status.structuredContent.result, state.result);
    const longId = 'q'.repeat(100_000);
    const adjusted = await toolHandlers.job_status.execute({ jobId: job.jobId }, longId);
    assert.ok(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: longId, result: adjusted }) + '\n') < 9_500_000);
    assert.ok(adjusted.structuredContent.result.endsWith(state.stdoutFile + ']'));
    const error = '"'.repeat(128 * 1024 - 10);
    for (let i = 0; i < 16; i++) {
        const jobId = 'job-1000000000000-' + String(i).padStart(12, '0');
        const folder = path.join(getJobsDir(), 'agy', jobId);
        fs.mkdirSync(folder);
        write(path.join(folder, 'state.json'), {
            jobId, backend: 'agy', status: 'failed', error, startedAt: state.startedAt, finishedAt: state.finishedAt,
            logFile: path.join(folder, 'output.log'),
        });
    }
    const preview = await toolHandlers.list_jobs.execute({ status: 'failed', limit: 100 });
    checkWire(preview);
    const listed = await call('list_jobs', { status: 'failed', limit: 100 });
    checkWire(listed);
    const { jobs } = listed.structuredContent;
    assert.equal(jobs.length, 16);
    assert.ok(jobs.every((job) => job.error.includes(job.logFile) && job.error.length < error.length));
    const full = await call('job_status', { jobId: jobs[0].jobId });
    assert.equal(full.structuredContent.error, error);
});

for (const deadRunner of [false, true]) {
    test('INV-05 cancel_job kills agy and grandchild with ' + (deadRunner ? 'dead runner' : 'live runner'),
        { skip: deadRunner && windows }, async (t) => {
            const root = setup(t);
            process.env.FAKE_AGY_TREE = '1';
            process.env.FAKE_AGY_GATE = path.join(root, 'gate');
            const { jobId, runnerPid } = await local('agy', { prompt: 'cancel me', sessionId: 'cancel' });
            const { childPid, grandchild } = await eventually(async () => {
                const state = await local('job_status', { jobId });
                const match = state.logTail?.match(/descendantPid=(\d+)/);
                return match && { childPid: state.childPid, grandchild: Number(match[1]) };
            });
            t.after(() => {
                for (const pid of [grandchild, childPid, runnerPid]) if (isPidAlive(pid)) process.kill(pid, 'SIGKILL');
            });
            assert.ok([childPid, grandchild, runnerPid].every(isPidAlive));
            if (deadRunner) {
                process.kill(runnerPid, 'SIGKILL');
                await eventually(() => !isPidAlive(runnerPid));
            }
            assert.equal((await local('cancel_job', { jobId })).status, 'cancelled');
            await eventually(() => [childPid, grandchild, runnerPid].every((pid) => !isPidAlive(pid)), 2500);
            assert.equal(fs.existsSync(sessionFile('cancel', 'agy')), false);
        });
}

test('INV-05 refuses missing and unreadable live identities and keeps job running', { skip: windows }, async (t) => {
    setup(t);
    const proc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
    const jobId = 'job-1000000000000-000000000005';
    const folder = path.join(getJobsDir(), 'agy', jobId);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'state.json');
    const start = readProcessStartTime(proc.pid);
    assert.ok(start);
    const fsRead = fs.readFileSync;
    const execSync = childProcess.execFileSync;
    const denied = () => { throw Object.assign(new Error('identity unavailable'), { code: 'EACCES' }); };
    try {
        for (const missing of [true, false]) {
            if (!missing) {
                t.mock.method(fs, 'readFileSync', (file, ...args) =>
                    file === '/proc/' + proc.pid + '/stat' ? denied() : fsRead(file, ...args));
                t.mock.method(childProcess, 'execFileSync', (command, args, options) =>
                    command === '/bin/ps' && args.includes(String(proc.pid)) ? denied() : execSync(command, args, options));
                syncBuiltinESMExports();
                assert.equal(readProcessStartTime(proc.pid), undefined);
            }
            for (const role of ['runner', 'child']) {
                write(file, {
                    jobId, backend: 'agy', status: 'running', startedAt: new Date().toISOString(),
                    [role + 'Pid']: proc.pid, [role + 'StartTime']: missing ? null : start,
                });
                await assert.rejects(local('cancel_job', { jobId }), /Cannot verify start time/);
                assert.equal(json(file).status, 'running');
                assert.ok(isPidAlive(proc.pid));
            }
        }
    } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        proc.kill();
        fs.rmSync(folder, { recursive: true });
    }
});

test('INV-05/06 private settings and schema are separate, retained while pending, then pruned', async (t) => {
    setup(t);
    const schema = { title: 'unique schema title', type: 'object' };
    const job = await completed('agy', { prompt: 'prune', jsonSchema: schema });
    const spec = readSpec(job.jobId);
    const settings = flag(spec.args, '--settings');
    const schemaPath = flag(spec.args, '--json-schema');
    assert.equal(settings, path.join(dir(job), 'agy-settings.json'));
    assert.equal(schemaPath, path.join(dir(job), 'agy-schema.json'));
    assert.deepEqual(json(schemaPath), schema);
    assert.doesNotMatch(JSON.stringify(spec), /unique schema title|artifactReviewPolicy|permissions|agyFiles/);
    if (!windows) {
        assert.equal(fs.statSync(dir(job)).mode & 0o777, 0o700);
        for (const file of [schemaPath, settings]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    const file = path.join(dir(job), 'state.json');
    const pending = path.join(dir(job), 'agy-session.pending');
    fs.writeFileSync(pending, '');
    write(file, { ...job, finishedAt: '2000-01-01T00:00:00.000Z' });
    await local('list_jobs', {});
    assert.ok(fs.existsSync(settings) && fs.existsSync(schemaPath));
    fs.unlinkSync(pending);
    await local('list_jobs', {});
    assert.ok(!fs.existsSync(dir(job)));
});

test('INV-06 child and models strip case variants and spec never snapshots process.env', async (t) => {
    setup(t);
    const keys = ['CODEX_API_KEY', 'Codex_Api_Key', 'CODEX_MCP_CALLBACK_URI', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OpenAI_Api_Key',
        'anthropic_api_key', 'Codex_Mcp_Callback_Uri', 'UNRELATED_PARENT_VALUE'];
    const previous = keys.map((key) => process.env[key]);
    try {
        for (const key of keys) process.env[key] = key === 'UNRELATED_PARENT_VALUE' ? 'other' : 'fixture-credential:' + key;
        const job = await completed('agy', { prompt: 'env' });
        const modelList = windows ? undefined : JSON.parse((await toolHandlers.listModels.execute({})).content[0].text);
        assert.deepEqual(JSON.parse(job.result).leaked, []);
        assert.deepEqual(readSpec(job.jobId).env, {});
        assert.doesNotMatch(JSON.stringify(readSpec(job.jobId)), /fixture-credential|UNRELATED_PARENT_VALUE/);
        if (!windows) assert.deepEqual(modelList.agy.models, ['gemini-4-neon-xhigh']);
    } finally {
        keys.forEach((key, i) => {
            if (previous[i] === undefined) delete process.env[key];
            else process.env[key] = previous[i];
        });
    }
});

test('INV-07 CLI overrides take precedence and fail closed, discovery skips unsafe PATH entries and shims', async (t) => {
    const root = setup(t);
    assert.ok(!isAbsoluteWindowsPath('C:relative'));
    assert.ok(!isAbsoluteWindowsPath('\\rooted'));
    assert.ok(isAbsoluteWindowsPath('C:\\absolute'));
    const original = process.cwd();
    const trusted = path.join(root, 'trusted');
    fs.mkdirSync(trusted);
    const file = path.join(trusted, windows ? 'agy.exe' : 'agy');
    fs.writeFileSync(file, '', { mode: 0o755 });
    process.chdir(root);
    try {
        const unsafe = ['', '.', 'trusted'].join(path.delimiter);
        assert.equal(resolveAgyOnPath(unsafe), undefined);
        assert.equal(resolveAgyOnPath(unsafe + path.delimiter + trusted), file);
        process.env.AGY_CLI_PATH = process.env.CODEX_CLI_PATH = file;
        assert.equal(resolveAgyExecutable(), file);
        assert.equal(resolveCodexExecutable().command, file);
        for (const suffix of ['.cmd', '.BAT', '.ps1']) fs.writeFileSync(file + suffix, '', { mode: 0o755 });
        for (const override of ['', 'relative', path.join(root, 'missing'), file + '.cmd', file + '.BAT', file + '.ps1']) {
            process.env.AGY_CLI_PATH = process.env.CODEX_CLI_PATH = override;
            assert.equal(resolveAgyExecutable(), undefined);
            assert.equal(resolveCodexExecutable(), undefined);
            for (const tool of ['agy', 'codex']) await assert.rejects(local(tool, { prompt: 'probe' }), /CLI_PATH/);
        }
        assert.deepEqual(allJobs(), []);
    } finally {
        process.chdir(original);
    }
});

test('INV-07 validates schema, effort conflicts, leading flags and control characters before job creation', async (t) => {
    setup(t);
    for (const tool of ['agy', 'agy_review']) {
        const fields = tool === 'agy' ? ['agent', 'model', 'effort'] : ['model', 'effort', 'base', 'commit'];
        for (const field of fields) {
            for (const value of ['--dangerously-skip-permissions', 'a\nb', '\0']) {
                await assert.rejects(local(tool, { prompt: 'test', [field]: value }), validation);
            }
        }
        await assert.rejects(local(tool, { prompt: 'test', effort: 'high', reasoning_effort: 'max' }), validation);
    }
    for (const jsonSchema of ['./schema.json', '/tmp/a.json', '--flag', '[]', 'null', true, { title: 'a'.repeat(262144) }]) {
        await assert.rejects(local('agy', { prompt: 'schema', jsonSchema }), validation);
    }
    for (const args of [{ prompt: '' }, { sessionId: '../' }, { mode: 'unsafe' }, { timeoutSeconds: 0 }, { timeoutSeconds: 7201 }]) {
        await assert.rejects(local('agy', { prompt: 'check', ...args }), validation);
    }
    for (const tool of ['codex', 'review', 'adversarial_review', 'websearch']) {
        await assert.rejects(local(tool, { ...workTools[tool], model: '--bad' }), validation);
    }
    assert.deepEqual(allJobs(), []);
});

test('INV-07 primitive vs object JSON schemas, aliases, effort, timeout, agent and model defaults', async (t) => {
    setup(t);
    for (const jsonSchema of ['string', 'integer', 'number', 'boolean', '{"type":"object"}']) {
        const job = await completed('agy', { prompt: 'schema', jsonSchema });
        const { args } = readSpec(job.jobId);
        assert.equal(flag(args, '--model'), undefined);
        const value = flag(args, '--json-schema');
        if (jsonSchema.startsWith('{')) assert.deepEqual(json(value), { type: 'object' });
        else {
            assert.equal(value, jsonSchema);
            assert.equal(fs.existsSync(path.join(dir(job), 'agy-schema.json')), false);
        }
    }
    const review = () => completed('agy_review', { proposal: 'model' });
    assert.equal((await review()).model, 'gemini-4-neon-xhigh');
    process.env.AGY_DEFAULT_MODEL = 'carbon';
    assert.equal((await review()).model, 'gemini-4-carbon-high');
    process.env.AGY_DEFAULT_REVIEW_MODEL = 'helium-xhigh';
    assert.equal((await review()).model, 'gemini-helium-xhigh');
    const job = await completed('agy', {
        prompt: 'model', agent: 'repo_expert', reasoningEffort: 'max', reasoning_effort: 'max', timeoutSeconds: 7200,
    });
    const { args } = JSON.parse(job.result);
    assert.equal(flag(args, '--agent'), 'repo_expert');
    assert.equal(flag(args, '--effort'), 'max');
    assert.equal(flag(args, '--model'), 'gemini-4-carbon-high');
    assert.equal(flag(args, '--print-timeout'), '7200s');
});

test('INV-08 pending agy jobs and history stay invisible to flat v1 readers, recovery runs exactly once', async (t) => {
    const root = setup(t);
    const sessionId = 'v1-invisible';
    process.env.FAKE_CODEX_CRASH_ON_PUBLISH = 'session';
    const job = await completed('agy', { sessionId, workingDirectory: root, prompt: 'secret history' });
    await eventually(() => !isPidAlive(job.runnerPid));
    const folder = path.join(getJobsDir(), 'agy', job.jobId);
    assert.equal(dir(job), folder);
    const marker = path.join(folder, 'agy-session.pending');
    assert.equal(fs.existsSync(marker), true);
    assert.equal(fs.existsSync(path.join(folder, 'session.pending')), false);
    assert.equal(fs.existsSync(sessionFile(sessionId, 'agy')), false);
    delete process.env.FAKE_CODEX_CRASH_ON_PUBLISH;
    for (let i = 0; i < 2; i++) {
        const list = JSON.parse((await toolHandlers.listSessions.execute({})).content[0].text);
        assert.equal(list.length, 1);
        assert.equal(list[0].backend, 'agy');
        assert.equal(list[0].agyConversationId, job.agyConversationId);
        assert.equal(list[0].turnCount, 1);
    }
    assert.equal(fs.existsSync(marker), false);
    assert.deepEqual(listJobIds(), []);
    assert.equal(fs.existsSync(path.join(getJobsDir(), job.jobId)), false);
    assert.deepEqual(fs.readdirSync(sessions()).filter((file) => file.endsWith('.json')), []);
    assert.equal(getSession(sessions(), sessionId), undefined);
    assert.deepEqual(listSessions(sessions()), []);
    assert.equal(json(sessionFile(sessionId, 'agy')).turns[0].prompt, 'secret history');
    assert.deepEqual(json(sessionFile(sessionId, 'reservations')).active, []);
    assert.equal((await local('list_jobs', {})).jobs[0].jobId, job.jobId);
});

test('INV-08 agy resumes only in canonical workspace and rejects corrupt saved conversation flags', async (t) => {
    const root = setup(t);
    const sessionId = 'bound';
    const folder = path.join(root, 'workspace');
    const alias = path.join(root, 'alias');
    fs.mkdirSync(folder);
    fs.symlinkSync(folder, alias, 'junction');
    const first = await completed('agy', { sessionId, prompt: 'first', workingDirectory: alias });
    const second = await completed('agy', { sessionId, prompt: 'second', workingDirectory: folder });
    assert.equal(flag(readSpec(second.jobId).args, '--conversation'), first.agyConversationId);
    assert.equal(second.workingDirectory, fs.realpathSync.native(folder));
    await assert.rejects(local('agy', { sessionId, prompt: 'wrong', workingDirectory: root }), /workingDirectory/);
    await toolHandlers.listSessions.execute({});
    const file = sessionFile(sessionId, 'agy');
    const stored = json(file);
    assert.equal(stored.turns.length, 2);
    write(file, { ...stored, agyConversationId: '--flag' });
    await assert.rejects(local('agy', { sessionId, prompt: 'unsafe', workingDirectory: alias }), /agyConversationId/);
    assert.equal(allJobs().length, 2);
    const fresh = await completed('agy', { sessionId, resetSession: true, prompt: 'new', workingDirectory: root });
    assert.notEqual(fresh.agyConversationId, first.agyConversationId);
    assert.ok(!readSpec(fresh.jobId).args.includes('--conversation'));
});

test('INV-08 cross-backend switch is success-only and late jobs cannot resurrect stale history', async (t) => {
    const root = setup(t);
    const sessionId = 'switch';
    const initial = await completed('codex', { prompt: 'initial', sessionId });
    const file = sessionFile(sessionId);
    const agyFile = sessionFile(sessionId, 'agy');
    await assert.rejects(local('agy', { prompt: 'other', sessionId }), /resetSession/);
    process.env.FAKE_AGY_MODE = 'ERROR';
    const failed = await local('agy', { prompt: 'failed', sessionId, resetSession: true });
    assert.equal((await waitForJob(failed.jobId)).status, 'failed');
    assert.equal(json(file).jobId, initial.jobId);
    delete process.env.FAKE_AGY_MODE;
    const gate = path.join(root, 'resume');
    process.env.FAKE_CODEX_GATE = gate;
    const late = await local('codex', { prompt: 'late', sessionId });
    const switched = await completed('agy', { prompt: 'first agy', sessionId, resetSession: true });
    await toolHandlers.listSessions.execute({});
    assert.equal(fs.existsSync(file), false);
    fs.writeFileSync(gate, '');
    assert.equal((await waitForJob(late.jobId)).status, 'done');
    await toolHandlers.listSessions.execute({});
    assert.equal(fs.existsSync(file), false);
    assert.equal(json(agyFile).jobId, switched.jobId);
    assert.equal(json(agyFile).revision, 4);
    await assert.rejects(local('codex', { prompt: 'other', sessionId }), /resetSession/);
    const fresh = await completed('codex', { prompt: 'fresh', sessionId, resetSession: true });
    assert.equal(JSON.parse(fresh.result).prompt, 'fresh');
    await toolHandlers.listSessions.execute({});
    assert.equal(json(file).revision, 5);
    assert.equal(fs.existsSync(agyFile), false);
    assert.deepEqual(json(sessionFile(sessionId, 'reservations')), { maxRevision: 5, active: [] });
});

test('INV-08 two independent MCP roots sharing sessions serialize concurrent and sequential admission', async (t) => {
    const root = setup(t);
    const roots = [getJobsDir(), path.join(root, 'second-jobs')];
    const gate = path.join(root, 'gate');
    const clients = await Promise.all(roots.map((jobs) => connect(t, {
        CODEX_MCP_JOBS_DIR: jobs, FAKE_AGY_GATE: gate, FAKE_CODEX_GATE: gate,
    })));
    const sessionId = 'cross-root';
    const call = (i, name = 'agy', extra = {}) => clients[i].callTool({
        name, arguments: { prompt: 'parallel', sessionId, ...extra },
    });
    try {
        const pair = await Promise.all([call(0), call(1)]);
        assert.equal(pair.filter((reply) => reply.isError).length, 1);
        const loser = pair.findIndex((reply) => reply.isError);
        const winner = 1 - loser;
        assert.match(pair[loser].content[0].text, /already has a running job/);
        assert.match((await call(loser, 'codex')).content[0].text, /already has a running job/);
        const { jobId } = pair[winner].structuredContent;
        const reservation = sessionFile(sessionId, 'reservations');
        assert.deepEqual(json(reservation).active, [{ jobsRoot: roots[winner], jobId, backend: 'agy', revision: 1 }]);
        fs.writeFileSync(gate, '');
        await eventually(() => getJob(jobId, roots[winner]).status === 'done');
        const first = getJob(jobId, roots[winner]);
        const second = (await call(loser)).structuredContent;
        assert.equal(second.agyConversationId, first.agyConversationId);
        await eventually(() => getJob(second.jobId, roots[loser]).status === 'done');
        await eventually(() => json(reservation).active.length === 0);
        assert.equal(json(sessionFile(sessionId, 'agy')).turns.length, 2);
        assert.equal(json(reservation).maxRevision, 2);
        assert.match((await call(winner, 'codex')).content[0].text, /resetSession/);
        fs.unlinkSync(gate);
        const resets = await Promise.all([call(0, 'agy', { resetSession: true }), call(1, 'codex', { resetSession: true })]);
        const entries = json(reservation).active;
        assert.deepEqual(entries.map((entry) => entry.revision), [3, 4]);
        fs.writeFileSync(gate, '');
        await eventually(() => resets.every((reply, i) => getJob(reply.structuredContent.jobId, roots[i]).status === 'done'));
        await eventually(() => json(reservation).active.length === 0);
        const last = entries[1];
        assert.equal(json(sessionFile(sessionId, last.backend === 'agy' ? 'agy' : '')).jobId, last.jobId);
        assert.equal(fs.existsSync(sessionFile(sessionId, last.backend === 'agy' ? '' : 'agy')), false);
    } finally {
        fs.writeFileSync(gate, '');
        for (const client of clients) {
            const { jobs } = (await client.callTool({ name: 'list_jobs', arguments: { status: 'running' } })).structuredContent;
            for (const { jobId } of jobs) await client.callTool({ name: 'cancel_job', arguments: { jobId } });
        }
    }
});

test('INV-08 expired history allows backend change and a crashed projection recovers from another root', async (t) => {
    const root = setup(t);
    const sessionId = 'expiry';
    process.env.FAKE_CODEX_CRASH_ON_PUBLISH = 'session';
    const first = await completed('agy', { prompt: 'v1', sessionId });
    await eventually(() => !isPidAlive(first.runnerPid));
    delete process.env.FAKE_CODEX_CRASH_ON_PUBLISH;
    process.env.CODEX_MCP_JOBS_DIR = path.join(root, 'other');
    const listed = JSON.parse((await toolHandlers.listSessions.execute({})).content[0].text);
    assert.equal(listed[0].agyConversationId, first.agyConversationId);
    const next = await completed('agy', { prompt: 'v2', sessionId });
    assert.equal(next.agyConversationId, first.agyConversationId);
    await toolHandlers.listSessions.execute({});
    const file = sessionFile(sessionId, 'agy');
    assert.equal(json(file).turns.length, 2);
    write(file, { ...json(file), lastAccessedAt: '2000-01-01T00:00:00Z' });
    const fresh = await completed('codex', { prompt: 'new', sessionId });
    assert.equal(JSON.parse(fresh.result).prompt, 'new');
    assert.equal(fresh.sessionRevision, 3);
    await toolHandlers.listSessions.execute({});
    assert.equal(fs.existsSync(file), false);
});

test('INV-08 disk locks deduplicate aliases before sorting and release in reverse order', (t) => {
    const root = setup(t);
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    const alias = path.join(root, 'z');
    fs.mkdirSync(a);
    fs.symlinkSync(a, alias, 'junction');
    const events = [];
    const rename = fs.renameSync;
    const rmdir = fs.rmdirSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
        rename(from, to);
        if (path.basename(to) === '.lock') events.push('+' + path.basename(path.dirname(to)));
    });
    t.mock.method(fs, 'rmdirSync', (file, options) => {
        if (path.basename(file) === '.lock') events.push('-' + path.basename(path.dirname(file)));
        return rmdir(file, options);
    });
    assert.throws(() => withDiskLocks([b, alias, a, b], () => {
        assert.ok([a, b, alias].every((entry) => fs.existsSync(path.join(entry, '.lock'))));
        throw new Error('release test');
    }), /release test/);
    assert.deepEqual(events, ['+a', '+b', '-b', '-a']);
    assert.equal(withDiskLocks([alias, a], () => 42), 42);
});

test('INV-03/06 Git runs asynchronously outside locks with a clean environment', { skip: windows }, async (t) => {
    const root = repo(t);
    const realGit = process.env.PATH.split(path.delimiter).filter((entry) => path.isAbsolute(entry))
        .map((entry) => path.join(entry, 'git')).find((file) => fs.existsSync(file));
    const client = await connect(t, {
        REAL_GIT: realGit, GiT_CONFIG_COUNT: '123', GIT_DIR: 'no-such-directory',
        ...Object.fromEntries(['CODEX_API_KEY', 'Codex_Api_Key', 'OPENAI_API_KEY', 'OpenAI_API_Key',
            'ANTHROPIC_API_KEY', 'CODEX_MCP_CALLBACK_URI'].map((key) => [key, 'fixture-credential:' + key])),
    });
    fs.writeFileSync(path.join(root, 'git'), `#!/bin/sh
set -eu
test ! -e "$CODEX_MCP_JOBS_DIR/.lock"
test ! -e "$CODEX_MCP_SESSIONS_DIR/.lock"
test -z "\${GiT_CONFIG_COUNT-}\${GIT_DIR-}"
if env | grep -q "=fixture-credential:"; then touch leaked; exit 88; fi
test "$GIT_OPTIONAL_LOCKS:$GIT_CONFIG_NOSYSTEM:$GIT_CONFIG_GLOBAL:$GIT_TERMINAL_PROMPT:$LC_ALL" = "0:1:/dev/null:0:C"
touch entered
while [ ! -e release ]; do sleep 0.05; done
exec "$REAL_GIT" "$@"
`, { mode: 0o755 });
    const pending = client.callTool({ name: 'agy_review', arguments: { workingDirectory: root } });
    try {
        await eventually(() => ['entered', 'leaked'].some((name) => fs.existsSync(path.join(root, name))), 2500);
        assert.equal(fs.existsSync(path.join(root, 'leaked')), false);
        const reply = await client.callTool({ name: 'ping', arguments: {} }, undefined, { timeout: 2000 });
        assert.equal(reply.content[0].text, 'pong');
        assert.equal(allJobs().length, 0);
    } finally {
        fs.writeFileSync(path.join(root, 'release'), '');
    }
    const result = await pending;
    assert.ok(!result.isError, result.content[0].text);
    assert.equal((await waitForJob(result.structuredContent.jobId)).status, 'done');
});

test('INV-08 synchronous launch failure rolls back the reservation and unlaunched job', async (t) => {
    setup(t);
    const sessionId = 'launch-failure';
    const reservation = sessionFile(sessionId, 'reservations');
    const failure = t.mock.method(childProcess, 'spawn', () => { throw new Error('fixture launch failed'); });
    syncBuiltinESMExports();
    try {
        await assert.rejects(local('agy', { prompt: 'fail', sessionId }), /fixture launch failed/);
    } finally {
        failure.mock.restore();
        syncBuiltinESMExports();
    }
    assert.deepEqual(allJobs(), []);
    assert.deepEqual(json(reservation), { active: [], maxRevision: 1 });
    const retry = await completed('agy', { prompt: 'retry', sessionId });
    assert.equal(retry.sessionRevision, 2);
});

test('INV-05 a verified runner group cannot cover an unrelated live child with missing identity', { skip: windows }, async (t) => {
    setup(t);
    const start = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: 'ignore' });
    const runner = start();
    const child = start();
    const jobId = 'job-1000000000000-000000000010';
    const folder = path.join(getJobsDir(), 'agy', jobId);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'state.json');
    try {
        write(file, {
            jobId, backend: 'agy', status: 'running', startedAt: new Date().toISOString(),
            runnerPid: runner.pid, runnerStartTime: readProcessStartTime(runner.pid), childPid: child.pid,
        });
        await assert.rejects(local('cancel_job', { jobId }), /Cannot verify start time/);
        assert.ok(isPidAlive(child.pid));
        assert.equal(json(file).status, 'running');
    } finally {
        runner.kill();
        child.kill();
        fs.rmSync(folder, { recursive: true });
    }
});

test('INV-04 a SUCCESS event cannot override a nonzero exit or termination signal', async (t) => {
    setup(t);
    for (const mode of windows ? ['nonzero'] : ['nonzero', 'signal']) {
        process.env.FAKE_AGY_MODE = mode;
        const job = await local('agy', { prompt: 'fail', sessionId: 'terminal' });
        const state = await waitForJob(job.jobId);
        assert.equal(state.status, 'failed');
        assert.match(state.error, mode === 'nonzero' ? /agy\) exited with code 7/ : /agy\) was terminated by SIGTERM/);
        assert.match(fs.readFileSync(job.stdoutFile, 'utf8'), /"status":"SUCCESS"/);
        assert.equal(fs.existsSync(sessionFile('terminal', 'agy')), false);
    }
});

const runInZone = (TZ, code) => exec(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs';
        import { isProcessAlive, readProcessStartTime, withDiskLock, sleepSync } from './dist/utils/disk_state.js';
        import { cancelJob, getJob } from './dist/utils/jobs.js';
        const root = process.env.CODEX_HOME;
        ${code}`], { env: { ...process.env, TZ }, timeout: 8000 });

test('R1 INV-05 UTC owner survives Moscow lock contention', { skip: windows }, async (t) => {
    const root = setup(t);
    const ready = path.join(root, 'ready');
    const release = path.join(root, 'release');
    const entered = path.join(root, 'entered');
    const owner = runInZone('UTC', `
        withDiskLock(root, () => {
            fs.writeFileSync(root + '/ready', JSON.stringify([process.pid, readProcessStartTime(process.pid)]));
            for (let i = 0; i < 500 && !fs.existsSync(root + '/release'); i++) sleepSync(10);
        });`);
    await eventually(() => fs.existsSync(ready));
    const waiter = runInZone('Europe/Moscow', `
        const [pid, birth] = JSON.parse(fs.readFileSync(root + '/ready'));
        if (process.platform === 'darwin') {
            const legacy = readProcessStartTime(pid, false);
            fs.writeFileSync(root + '/legacy', JSON.stringify([legacy, isProcessAlive(pid, legacy)]));
        }
        fs.writeFileSync(root + '/checked', JSON.stringify(isProcessAlive(pid, birth)));
        withDiskLock(root, () => fs.writeFileSync(root + '/entered', ''));`);
    try {
        await eventually(() => fs.existsSync(path.join(root, 'checked')));
        await eventually(() => fs.existsSync(entered) || fs.readdirSync(root).some((n) => n.startsWith('.lock-')));
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(fs.existsSync(entered), false, 'live owner was reclaimed');
        assert.equal(json(path.join(root, 'checked')), true);
        if (process.platform === 'darwin') {
            const [legacy, live] = json(path.join(root, 'legacy'));
            assert.doesNotMatch(json(ready)[1], /^utc:/);
            assert.notEqual(legacy, json(ready)[1]);
            assert.equal(live, true);
        }
    } finally {
        fs.writeFileSync(release, '');
        await Promise.all([owner, waiter]);
    }
    assert.ok(fs.existsSync(entered));
});

test('R2 INV-05 upgraded UTC job cancels in Moscow using private UTC identities', { skip: windows }, async (t) => {
    const root = setup(t);
    const gate = path.join(root, 'blocked');
    const client = await connect(t, { TZ: 'UTC', FAKE_AGY_GATE: gate });
    const job = (await client.callTool({ name: 'agy', arguments: { prompt: 'long' } })).structuredContent;
    const pid = await eventually(() => getJob(job.jobId).childPid);
    try {
        const state = getJob(job.jobId);
        for (const role of ['runner', 'child']) {
            const birth = state[role + 'StartTime'];
            assert.ok(birth);
            assert.doesNotMatch(birth, /^utc:/);
            assert.equal(state[role + 'StartUtc'], process.platform === 'darwin' ? 'utc:' + birth : undefined);
            assert.ok(!(role + 'StartUtc' in publicJob(state)));
        }
        await runInZone('Europe/Moscow', `cancelJob('${job.jobId}');`);
        await eventually(() => !isPidAlive(pid) && !isPidAlive(job.runnerPid));
        assert.equal(getJob(job.jobId).status, 'cancelled');
    } finally {
        // Let the fixture finish even if cancellation itself regresses.
        fs.writeFileSync(gate, '');
        await eventually(() => !isPidAlive(pid) && !isPidAlive(job.runnerPid));
    }
});

for (const driver of ['worktreeConfig', 'required']) {
    test('R1 INV-03 Git neutralizes ' + driver + ' filters without running them', async (t) => {
        const root = repo(t);
        git(root, 'commit', '-qm', 'initial');
        fs.writeFileSync(path.join(root, '.gitattributes'), 'README.md filter=example\n');
        fs.appendFileSync(path.join(root, 'README.md'), 'changed\n');
        if (driver === 'worktreeConfig') git(root, 'config', 'extensions.worktreeConfig', 'true');
        else git(root, 'config', 'filter.example.required', 'true');
        git(root, 'config', ...(driver === 'worktreeConfig' ? ['--worktree'] : []),
            'filter.example.clean', 'echo fired >>filter-ran; cat');
        const text = await reviewText(root);
        assert.equal(fs.existsSync(path.join(root, 'filter-ran')), false);
        assert.match(text, /\+changed/);
    });
}

test('R1 INV-03 decoded Git bytes stay within the UTF-8 cap', async (t) => {
    const root = repo(t);
    git(root, 'commit', '-qm', 'base');
    fs.appendFileSync(path.join(root, 'README.md'), Buffer.alloc(200 * 1024, 0xff));
    const context = (await reviewText(root)).split('Git review context:\n')[1];
    const [body, marker] = context.split('\n[Git diff truncated');
    assert.ok(marker);
    assert.ok(Buffer.byteLength(body) <= 262144 && Buffer.byteLength(body) > 262140);
    assert.ok(body.endsWith('\ufffd'));
});

test('R1 INV-03 failed Git and CLI validation create no storage under a symlinked ancestor', async (t) => {
    const root = repo(t);
    const alias = path.join(root, 'alias');
    fs.symlinkSync(root, alias, 'junction');
    for (const key of ['CODEX_MCP_JOBS_DIR', 'CODEX_MCP_SESSIONS_DIR']) process.env[key] = path.join(alias, 'absent', key);
    await assert.rejects(reviewText(root, { commit: 'missing' }), validation);
    assert.equal(fs.existsSync(path.join(root, 'absent')), false);
    process.env.AGY_CLI_PATH = 'invalid';
    await assert.rejects(local('agy', { prompt: 'invalid' }), /AGY_CLI_PATH/);
    assert.equal(fs.existsSync(path.join(root, 'absent')), false);
});

test('R1 INV-03 POSIX denies the exact literal backslash storage path', { skip: windows }, async (t) => {
    const root = setup(t);
    process.env.CODEX_MCP_JOBS_DIR = path.join(root, 'jobs\\literal');
    const job = await completed('agy', { prompt: 'test' });
    const settings = json(path.join(dir(job), 'agy-settings.json'));
    assert.ok(settings.permissions.deny.includes('read_file(' + root + '/jobs\\literal)'));
});

test('R1 INV-04 trailing ACTIVE after result fails without projection', async (t) => {
    setup(t);
    process.env.FAKE_AGY_MODE = 'trailing';
    const state = await waitForJob((await local('agy', { prompt: 'test', sessionId: 'tail' })).jobId);
    assert.equal(state.status, 'failed');
    assert.match(state.error, /after.*result/i);
    assert.equal(fs.existsSync(sessionFile('tail', 'agy')), false);
});

test('R1 INV-04 object errors preserve structured diagnostics', async (t) => {
    setup(t);
    process.env.FAKE_AGY_MODE = 'object-error';
    const state = await waitForJob((await local('agy', { prompt: 'test' })).jobId);
    assert.equal(state.status, 'failed');
    assert.doesNotMatch(state.error, /\[object Object\]/);
    assert.match(state.error.split('\n')[0], /403.*access denied/);
});

function hideProcessGroup(t, child) {
    const read = fs.readFileSync;
    const sync = childProcess.execFileSync;
    t.mock.method(childProcess, 'execFileSync', (exe, args, opts) => {
        if (exe === '/bin/ps' && args.includes('pgid=') && args.includes(String(child.pid))) throw new Error('no PGID');
        return sync(exe, args, opts);
    });
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
        const value = read(file, ...args);
        return file === '/proc/' + child.pid + '/stat' ? value.replace(/(\) \S+ \d+ )\d+/, '$1?') : value;
    });
    syncBuiltinESMExports();
}

test('R1 INV-05 unknown child PGID with absent runner refuses cancellation', { skip: windows }, async (t) => {
    setup(t);
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', detached: true });
    const jobId = 'job-1000000000000-000000000012';
    const folder = path.join(getJobsDir(), 'agy', jobId);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'state.json');
    try {
        write(file, { jobId, status: 'running', startedAt: new Date().toISOString(),
            childPid: child.pid, childStartTime: readProcessStartTime(child.pid), runnerPid: null });
        hideProcessGroup(t, child);
        await assert.rejects(local('cancel_job', { jobId }), /process group/);
        assert.equal(json(file).status, 'running');
        assert.ok(isPidAlive(child.pid));
    } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        child.kill();
        fs.rmSync(folder, { recursive: true });
    }
});

test('R1 INV-04 launch, status, listing and cancel bound large websearch metadata on stdio', async (t) => {
    const root = setup(t);
    const client = await connect(t, { FAKE_CODEX_GATE: path.join(root, 'hold') });
    const query = '"'.repeat(1_300_000);
    const call = async (name, args) => {
        const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
        checkWire(reply);
        assert.ok((reply.structuredContent.jobs?.[0] ?? reply.structuredContent).query.startsWith('""'));
        return reply.structuredContent;
    };
    const { jobId } = await call('websearch', { query });
    assert.ok(readSpec(jobId).stdinPrompt.includes(query));
    await call('job_status', { jobId, includeOutput: false });
    await call('list_jobs', {});
    await call('cancel_job', { jobId });
    assert.equal((await call('job_status', { jobId })).result, null);
});

// Reproduce the v1 single-turn recovery path. A v1 reader only sees flat files.
function recoverFlatV1(root) {
    for (const id of listJobIds(root)) {
        const folder = path.join(root, id);
        const pending = path.join(folder, 'session.pending');
        if (!fs.existsSync(pending)) continue;
        const state = json(path.join(folder, 'state.json'));
        if (state.status !== 'done') continue;
        const spec = json(path.join(folder, 'spec.json'));
        const file = sessionFile(spec.sessionId);
        if (!fs.existsSync(file) || json(file).revision < spec.sessionRevision) {
            write(file, { id: spec.sessionId, revision: spec.sessionRevision, jobId: id,
                lastAccessedAt: state.finishedAt, codexConversationId: state.codexSessionId,
                turns: [{ prompt: spec.prompt, response: state.result, timestamp: state.finishedAt }] });
        }
        fs.unlinkSync(pending);
    }
}

for (const staleFirst of [true, false]) {
    test('R1 INV-08 rollback ' + (staleFirst ? 'recovers interrupted rev 1 before switch' : 'never publishes superseded marker'), async (t) => {
        const root = setup(t);
        const oldRoot = getJobsDir();
        const sessionId = 'rollback';
        const gate1 = path.join(root, 'release1');
        const gate2 = path.join(root, 'release2');
        process.env.FAKE_CODEX_GATE = gate1;
        process.env.FAKE_CODEX_CRASH_ON_PUBLISH = staleFirst ? 'session' : 'detect-marker';
        const old = await local('codex', { sessionId, prompt: 'old' });
        const marker = path.join(dir(old), 'session.pending');
        delete process.env.FAKE_CODEX_CRASH_ON_PUBLISH;
        process.env.FAKE_AGY_GATE = gate2;
        process.env.CODEX_MCP_JOBS_DIR = path.join(root, 'other-root');
        const reset = await local('agy', { sessionId, prompt: 'new', resetSession: true });
        const finishOld = async () => {
            fs.writeFileSync(gate1, '');
            await eventually(() => !isPidAlive(old.runnerPid));
            assert.equal(getJob(old.jobId, oldRoot).status, 'done');
        };
        if (staleFirst) {
            await finishOld();
            assert.ok(fs.existsSync(marker));
        }
        fs.writeFileSync(gate2, '');
        await eventually(() => !isPidAlive(reset.runnerPid));
        assert.equal(json(sessionFile(sessionId, 'agy')).revision, 2);
        if (!staleFirst) await finishOld();
        recoverFlatV1(oldRoot);
        assert.equal(fs.existsSync(sessionFile(sessionId)), false);
        assert.equal(fs.existsSync(path.join(dir(old), 'marker-written')), false);
        assert.deepEqual(json(sessionFile(sessionId, 'reservations')).active, []);
        const resumed = await completed('agy', { sessionId, prompt: 'resume' });
        assert.equal(resumed.agyConversationId, getJob(reset.jobId).agyConversationId);
        await toolHandlers.listSessions.execute({});
    });
}

test('R1 INV-08 missing alternate sessions directory leaves unrelated jobs usable', async (t) => {
    const root = setup(t);
    process.env.FAKE_CODEX_CRASH_ON_PUBLISH = 'session';
    const job = await completed('codex', { sessionId: 'alternate', prompt: 'old' });
    await eventually(() => !isPidAlive(job.runnerPid));
    delete process.env.FAKE_CODEX_CRASH_ON_PUBLISH;
    const old = sessions();
    fs.rmSync(old, { recursive: true });
    process.env.CODEX_MCP_SESSIONS_DIR = path.join(root, 'new');
    await toolHandlers.listSessions.execute({});
    await completed('agy', { sessionId: 'alternate', prompt: 'new' });
    await toolHandlers.listSessions.execute({});
    assert.equal(fs.existsSync(old), false);
    assert.equal(json(sessionFile('alternate', 'agy')).revision, 1);
});

function submoduleRepo(t, attribute) {
    const root = repo(t);
    const nested = path.join(root, 'sub');
    fs.mkdirSync(nested);
    git(nested, 'init', '-q');
    fs.writeFileSync(path.join(nested, 'file'), 'initial\n');
    fs.writeFileSync(path.join(nested, '.gitattributes'), 'file ' + attribute + '=inner\n');
    git(nested, 'add', 'file', '.gitattributes');
    git(nested, 'commit', '-qm', 'submodule');
    git(root, 'update-index', '--add', '--cacheinfo', '160000,' + git(nested, 'rev-parse', 'HEAD') + ',sub');
    git(root, 'config', '-f', '.gitmodules', 'submodule.sub.path', 'sub');
    git(root, 'config', '-f', '.gitmodules', 'submodule.sub.url', './sub');
    git(root, 'add', '.gitmodules');
    git(root, 'commit', '-qm', 'superproject');
    return { root, nested };
}

test('R1 INV-03 dirty submodule filters are never invoked by status or diff', async (t) => {
    const { root, nested } = submoduleRepo(t, 'filter');
    git(root, 'config', 'submodule.sub.ignore', 'none');
    git(nested, 'config', 'filter.inner.clean', 'echo invoked >>ran; cat');
    // Same size forces Git to inspect content instead of relying on the stat change.
    fs.writeFileSync(path.join(nested, 'file'), 'changed\n');
    fs.appendFileSync(path.join(root, 'README.md'), 'visible\n');
    const text = await reviewText(root);
    assert.match(text, /\+visible/);
    assert.equal(fs.existsSync(path.join(nested, 'ran')), false);
    assert.doesNotMatch(text, /Subproject commit .*?-dirty/);
});

test('R1 INV-03 Git spawn failure clears the deadline immediately', { skip: windows }, async (t) => {
    const root = setup(t);
    fs.writeFileSync(path.join(root, 'git'), '#!/no/such/git-interpreter\n', { mode: 0o755 });
    const timers = () => process.getActiveResourcesInfo().filter((type) => type === 'Timeout').length;
    const before = timers();
    await assert.rejects(reviewText(root), /ENOENT/);
    assert.ok(timers() <= before);
    assert.deepEqual(allJobs(), []);
});

test('R1 INV-05 pre-spec agy failures wait on the top-level jobs lock', async (t) => {
    setup(t);
    const root = getJobsDir();
    const jobId = 'job-1000000000000-000000000013';
    const folder = path.join(root, 'agy', jobId);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'state.json');
    write(file, { jobId, backend: 'agy', status: 'running', startedAt: new Date().toISOString(), logFile: path.join(folder, 'log') });
    const lock = path.join(root, '.lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, process.pid + '-owner'), readProcessStartTime(process.pid) ?? '');
    const runner = exec(process.execPath, [script('job_runner'), folder]);
    try {
        await eventually(() => fs.readdirSync(root).some((name) => name.startsWith('.lock-')) || json(file).status !== 'running');
        assert.equal(json(file).status, 'running');
    } finally {
        fs.rmSync(lock, { recursive: true });
        await runner;
    }
    assert.match(json(file).error, /spec.json is missing/);
});

test('R1 INV-08 lock acquisition uses original directory casing and distinct physical paths', (t) => {
    const root = setup(t);
    const upper = path.join(root, 'MiXeD');
    const lower = path.join(root, 'mixed');
    fs.mkdirSync(upper);
    fs.mkdirSync(lower, { recursive: true });
    const expected = [...new Set([upper, lower].map((entry) => fs.realpathSync.native(entry)))];
    const acquired = [];
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
        rename(from, to);
        if (path.basename(to) === '.lock') acquired.push(path.dirname(to));
    });
    withDiskLocks([upper, lower, upper], () => {
        for (const directory of expected) assert.ok(fs.existsSync(path.join(directory, '.lock')));
    });
    assert.deepEqual(acquired.sort(), expected.sort());
});

test('R1 INV-04 stdin ECONNRESET preserves early exit and backend diagnostics', async (t) => {
    setup(t);
    process.env.FAKE_AGY_MODE = 'reset-stdin';
    const job = await local('agy', { prompt: 'small' });
    const state = await waitForJob(job.jobId);
    assert.equal(state.status, 'failed');
    assert.match(state.error, /exited with code 9[\s\S]*authentication required/);
    assert.doesNotMatch(state.error, /ECONNRESET/);
});

test('R1 INV-05 cancellation never signals a runner group for a non-leader', { skip: windows }, async (t) => {
    setup(t);
    const runner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { stdio: 'ignore' });
    const jobId = 'job-1000000000000-000000000014';
    const folder = path.join(getJobsDir(), jobId);
    fs.mkdirSync(folder, { recursive: true });
    const signals = [];
    const kill = process.kill;
    try {
        write(path.join(folder, 'state.json'), {
            jobId, status: 'running', startedAt: new Date().toISOString(),
            runnerPid: runner.pid, runnerStartTime: readProcessStartTime(runner.pid),
        });
        t.mock.method(process, 'kill', (pid, signal) => {
            if (signal === 'SIGKILL') signals.push(pid);
            return kill(pid, signal);
        });
        assert.equal((await local('cancel_job', { jobId })).status, 'cancelled');
        assert.deepEqual(signals, [runner.pid]);
        await eventually(() => !isPidAlive(runner.pid));
    } finally {
        runner.kill();
        fs.rmSync(folder, { recursive: true });
    }
});

test('R2 INV-05/08 v1.0.0 reader recognizes the single upgraded Darwin lock owner',
    { skip: process.platform !== 'darwin' }, async (t) => {
        const root = setup(t);
        const ts = await import('typescript');
        // Pin the v1 reader even after HEAD advances.
        const source = git(process.cwd(), 'show', '5b672cb:src/utils/disk_state.ts');
        const { outputText } = ts.transpileModule(source, {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        });
        const reader = path.join(root, 'v1.mjs');
        fs.writeFileSync(reader, outputText.replace('../errors.js', new URL('../dist/errors.js', import.meta.url).href));
        const v1 = await import(pathToFileURL(reader).href);
        const localBirth = readProcessStartTime(process.pid, false);
        assert.ok(localBirth);
        withDiskLocks([root], () => {
            const lock = path.join(root, '.lock');
            const files = fs.readdirSync(lock);
            assert.equal(files.length, 1);
            const pid = Number(files[0].split('-')[0]);
            assert.equal(pid, process.pid);
            const birth = fs.readFileSync(path.join(lock, files[0]), 'utf8');
            // Sandboxed Darwin blocks setuid ps. Supply its local lstart from proc_pidinfo
            // so the actual v1 comparator cannot pass by treating a read failure as live.
            const sync = childProcess.execFileSync;
            try {
                t.mock.method(childProcess, 'execFileSync', (exe, args, options) => {
                    try { return sync(exe, args, options); }
                    catch (error) {
                        if (exe === '/bin/ps' && error.code === 'EPERM' && args.includes(String(pid))) return localBirth;
                        throw error;
                    }
                });
                syncBuiltinESMExports();
                assert.equal(v1.isProcessAlive(pid, '1'), false);
                assert.equal(v1.isProcessAlive(pid, birth), true);
                assert.equal(birth, localBirth);
            } finally {
                t.mock.restoreAll();
                syncBuiltinESMExports();
            }
        });
    });

test('R2 INV-05 Darwin legacy ambiguity requires a ctime and an exact civil timezone offset',
    { skip: process.platform !== 'darwin' }, (t) => {
        // Date.parse('1 UTC') is also Jan 1, 2001. It is not a v1 timestamp.
        const birth = 'Mon Jan  1 00:00:00 2001';
        const sync = childProcess.execFileSync;
        try {
            t.mock.method(childProcess, 'execFileSync', (exe, args, options) =>
                exe === '/bin/ps' && args.includes('lstart=') ? birth : sync(exe, args, options));
            syncBuiltinESMExports();
            const check = (local, utc) => checkProcessIdentity(process.pid, local, utc);
            assert.equal(check('1'), 'mismatch');
            assert.equal(check(birth), 'match');
            assert.equal(check('utc:' + birth), 'match');
            assert.equal(check('1', 'utc:' + birth), 'match');
            assert.equal(check(birth, 'utc:Mon Jan  1 00:00:01 2001'), 'mismatch');
            assert.equal(check('Mon Jan  1 00:15:00 2001'), 'unverifiable');
            assert.equal(check('Sun Dec 31 10:00:00 2000'), 'unverifiable');
            assert.equal(check('Mon Jan  1 14:15:00 2001'), 'mismatch');
            assert.equal(check('Mon Jan  1 03:00:01 2001'), 'mismatch');
        } finally {
            t.mock.restoreAll();
            syncBuiltinESMExports();
        }
    });

test('R2 INV-05 Moscow preserves a live v1 UTC job and refuses ambiguous cancellation',
    { skip: process.platform !== 'darwin' }, async (t) => {
        setup(t);
        const jobId = 'job-1000000000000-000000000015';
        const folder = path.join(getJobsDir(), jobId);
        fs.mkdirSync(folder, { recursive: true });
        const file = path.join(folder, 'state.json');
        const runner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { detached: true, stdio: 'ignore' });
        try {
            const { stdout } = await runInZone('UTC', 'console.log(readProcessStartTime(' + runner.pid + ', false));');
            assert.match(stdout, /^[A-Z][a-z]{2} /);
            write(file, {
                jobId, status: 'running', startedAt: new Date(0).toISOString(),
                runnerPid: runner.pid, runnerStartTime: stdout.trim(), childPid: null,
            });
            const result = await runInZone('Europe/Moscow', `
                const id = '${jobId}';
                console.log(getJob(id).status);
                try { cancelJob(id); } catch (e) { console.log(e.message); }`);
            assert.match(result.stdout, /^running\nCannot verify start time/);
            assert.equal(json(file).status, 'running');
            assert.ok(isPidAlive(runner.pid));
        } finally {
            runner.kill();
            fs.rmSync(folder, { recursive: true });
        }
    });

test('R2 INV-03 bumped gitlinks never invoke nested diff drivers in either review mode', async (t) => {
    const { root, nested } = submoduleRepo(t, 'diff');
    const bump = (value) => {
        fs.writeFileSync(path.join(nested, 'file'), value + '\n');
        git(nested, 'commit', '-qam', value);
        git(root, 'add', 'sub');
    };
    bump('second');
    git(root, 'commit', '-qm', 'bump submodule');
    bump('third');
    git(root, 'config', 'diff.submodule', 'diff');
    git(nested, 'config', 'diff.inner.textconv', 'echo textconv >>ran; cat');
    git(nested, 'config', 'diff.inner.command', 'echo command >>ran; true');
    const commit = await reviewText(root, { commit: 'HEAD' });
    const working = await reviewText(root, { uncommitted: true });
    assert.equal(fs.existsSync(path.join(nested, 'ran')), false, 'nested diff driver ran');
    for (const text of [commit, working]) assert.match(text, /\+Subproject commit [a-f0-9]+/);
});

test('R2 INV-03 git show ignores signature and pretty-format GPG requests', async (t) => {
    const root = repo(t);
    git(root, 'commit', '-qm', 'review subject');
    const raw = git(root, 'cat-file', 'commit', 'HEAD');
    const header = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n dGVzdA==\n -----END PGP SIGNATURE-----';
    fs.writeFileSync(path.join(root, 'object'), raw.replace('\n\n', '\n' + header + '\n\n') + '\n');
    const commit = git(root, 'hash-object', '-t', 'commit', '-w', 'object');
    const probe = path.join(root, 'probe');
    fs.writeFileSync(probe, '#!/bin/sh\necho invoked >>gpg-ran\ncat >/dev/null\nexit 1\n', { mode: 0o755 });
    git(root, 'config', 'gpg.program', probe);
    git(root, 'config', 'log.showSignature', 'true');
    git(root, 'config', 'format.pretty', '%G?');
    const text = await reviewText(root, { commit });
    assert.equal(fs.existsSync(path.join(root, 'gpg-ran')), false, 'GPG probe ran');
    assert.match(text, /review subject[\s\S]*\+first revision/);
});

test('R2 INV-05 unknown child PGID after killing a separate runner group refuses cancellation',
    { skip: windows }, async (t) => {
        const root = setup(t);
        const jobId = 'job-1000000000000-000000000016';
        const folder = path.join(getJobsDir(), 'agy', jobId);
        fs.mkdirSync(folder, { recursive: true });
        const file = path.join(folder, 'state.json');
        const ready = path.join(root, 'grandchild');
        const start = (code) => spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore' });
        const runner = start('setTimeout(() => {}, 15000)');
        const child = start(`
            const descendant = require('node:child_process').spawn(process.execPath,
                ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
            require('node:fs').writeFileSync(process.env.CODEX_HOME + '/grandchild', String(descendant.pid));`);
        let grandchild;
        try {
            grandchild = await eventually(() => fs.existsSync(ready) && Number(fs.readFileSync(ready, 'utf8')));
            write(file, {
                jobId, backend: 'agy', status: 'running', startedAt: new Date().toISOString(),
                runnerPid: runner.pid, runnerStartTime: readProcessStartTime(runner.pid),
                childPid: child.pid, childStartTime: readProcessStartTime(child.pid),
            });
            hideProcessGroup(t, child);
            await assert.rejects(local('cancel_job', { jobId }), /child process group/);
            await eventually(() => !isPidAlive(runner.pid));
            assert.equal(json(file).status, 'running');
            assert.ok(isPidAlive(child.pid) && isPidAlive(grandchild));
        } finally {
            t.mock.restoreAll();
            syncBuiltinESMExports();
            runner.kill();
            try { process.kill(-child.pid, 'SIGKILL'); }
            catch (error) { if (error.code !== 'ESRCH') throw error; }
            await eventually(() => [runner.pid, child.pid, grandchild].every((pid) => !isPidAlive(pid)));
            fs.rmSync(folder, { recursive: true });
        }
    });

const upperDir = 'C:\\Bridge\\Mixed';
const lowerDir = 'C:\\Bridge\\mixed';

function caseSensitiveWindows(t, aliases = new Map()) {
    const native = fs.realpathSync.native;
    const stat = fs.statSync;
    const relative = path.relative;
    const winRelative = path.win32.relative;
    const ids = new Map([[upperDir, 41n], [lowerDir, 42n]]);
    t.mock.method(fs.realpathSync, 'native', (file, ...args) =>
        aliases.get(file) ?? (ids.has(file) ? file : native(file, ...args)));
    t.mock.method(fs, 'statSync', (file, ...args) =>
        ids.has(file) ? { dev: 7n, ino: ids.get(file) } : stat(file, ...args));
    t.mock.method(path, 'relative', (a, b) =>
        ids.has(a) && ids.has(b) ? winRelative(a, b) : relative(a, b));
    assert.equal(path.relative(upperDir, lowerDir), '');
}

test('R2 INV-08 recovery leaves the unlocked case-distinct Windows directory untouched', async (t) => {
    const root = setup(t);
    const sessionId = 'case-recovery';
    process.env.FAKE_CODEX_CRASH_ON_PUBLISH = 'session';
    const job = await completed('agy', { sessionId, prompt: 'pending' });
    await eventually(() => !isPidAlive(job.runnerPid));
    const pending = path.join(dir(job), 'agy-session.pending');
    assert.ok(fs.existsSync(pending));
    const locked = path.join(root, 'other');
    withDiskLocks([getJobsDir(), locked], () => {
        caseSensitiveWindows(t, new Map([[sessions(), upperDir], [locked, lowerDir]]));
        recoverCompletedSessions(getJobsDir(), sessionId, locked);
        assert.equal(fs.existsSync(sessionFile(sessionId, 'agy')), false);
        assert.ok(fs.existsSync(pending));
    });
});

test('R2 INV-08 resume rejects case-distinct Windows workspaces', (t) => {
    setup(t);
    const sessionId = 'case-resume';
    fs.mkdirSync(path.join(sessions(), 'agy'), { recursive: true });
    write(sessionFile(sessionId, 'agy'), {
        id: sessionId, workingDirectory: upperDir, lastAccessedAt: new Date().toISOString(), agyConversationId: 'saved',
    });
    caseSensitiveWindows(t);
    assert.throws(() => startJob(1, () => assert.fail('resumed in a different workspace'),
        { backend: 'agy', sessionId, workingDirectory: lowerDir }), /Cannot resume agy in another workingDirectory/);
});
