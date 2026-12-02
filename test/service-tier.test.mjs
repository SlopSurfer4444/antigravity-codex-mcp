import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs, { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { after, test } from 'node:test';
import { setupJobs, listJobIds, readSpec, waitForJob } from './fixtures/jobs.mjs';

const tempDir = setupJobs(after);
const calls = [];
const sessionId = '084b29a4-a019-4f77-af99-7f86ff3855a2';
process.env.FAKE_CODEX_SESSION_ID = sessionId;

const { toolHandlers } = await import('../dist/tools/handlers.js');
const { toolDefinitions } = await import('../dist/tools/definitions.js');

async function call(name, args) {
    const response = await toolHandlers[name].execute(args);
    const launch = response.structuredContent;
    if (!launch?.jobId) return response;
    assert.equal(launch.status, 'running');
    assert.match(launch.waitCommand, /wait-job\.js/);
    calls.push(readSpec(launch.jobId));
    const completed = await waitForJob(launch.jobId);
    assert.equal(completed.status, 'done', completed.error);
    return completed;
}

function assertTier(expected) {
    const args = calls.at(-1).args;
    const overrides = args.filter((arg) => arg.includes('service_tier='));
    assert.deepEqual(overrides, expected ? [`service_tier=${expected}`] : []);
    if (expected) assert.equal(args[args.indexOf(overrides[0]) - 1], '-c');
}

for (const [args, expected] of [
    [{ serviceTier: ' Fast ' }, 'priority'],
    [{ serviceTier: 'priority' }, 'priority'],
    [{ service_tier: 'ULTRAFAST' }, 'ultrafast'],
    [{ speed: 'ultrafast' }, 'ultrafast'],
    [{ serviceTier: 'fast', service_tier: 'priority', speed: 'FAST' }, 'priority'],
    [{ serviceTier: 'standard', speed: 'default' }, null],
    [{}, null],
]) {
    test(`codex normalizes ${JSON.stringify(args)}`, async () => {
        const prompt = 'ответь OK\n"quotes" %PATH% & | < > ^ ' + 'x'.repeat(10000);
        const result = await call('codex', { prompt, model: 'SOL', reasoning_effort: 'high', ...args });
        assertTier(expected);
        assert.equal(result.model, 'gpt-6.2-sol');
        assert.equal(result.reasoningEffort, 'high');
        assert.equal(result.serviceTier, expected);
        assert.equal(JSON.parse(result.result).prompt, prompt);
        assert.equal(calls.at(-1).args.at(-1), '-');
    });
}

test('environment default and explicit overrides', async () => {
    process.env.CODEX_DEFAULT_SERVICE_TIER = ' FAST ';
    try {
        await call('codex', { prompt: 'OK' });
        assertTier('priority');
        await call('codex', { prompt: 'OK', serviceTier: 'ultrafast' });
        assertTier('ultrafast');
        await call('codex', { prompt: 'OK', serviceTier: 'default' });
        assertTier(null);
        await call('codex', { prompt: 'OK', speed: 'standard' });
        assertTier(null);
    } finally {
        delete process.env.CODEX_DEFAULT_SERVICE_TIER;
    }
});

test('invalid input and conflicting aliases fail before calling CLI', async () => {
    const count = calls.length;
    const before = listJobIds();
    await assert.rejects(call('codex', { prompt: 'OK', speed: 'turbo' }), /Invalid speed.*ultrafast/);
    await assert.rejects(call('codex', { prompt: 'OK', speed: 2 }), /speed/);
    await assert.rejects(call('codex', { prompt: 'OK', serviceTier: 'fast', service_tier: 'ultrafast' }), /Conflicting serviceTier and service_tier/);
    await assert.rejects(call('codex', { prompt: 'OK', serviceTier: 'default', speed: 'fast' }), /Conflicting serviceTier and speed/);
    process.env.CODEX_DEFAULT_SERVICE_TIER = 'invalid';
    try {
        await assert.rejects(call('codex', { prompt: 'OK' }), /Invalid CODEX_DEFAULT_SERVICE_TIER/);
        assert.equal(calls.length, count);
        assert.deepEqual(listJobIds(), before);
        await call('codex', { prompt: 'OK', speed: 'default' });
        assertTier(null);
    } finally {
        delete process.env.CODEX_DEFAULT_SERVICE_TIER;
    }
});

test('legacy cache entries and uncached custom model slugs', async () => {
    await call('codex', { prompt: 'OK', model: 'terra', serviceTier: 'fast' });
    assertTier('priority');
    await assert.rejects(call('codex', { prompt: 'OK', model: 'terra', speed: 'ultrafast' }), /gpt-6\.1-terra.*fast \(priority\)/);
    await call('codex', { prompt: 'OK', model: 'legacy-unknown', speed: 'ultrafast' });
    assertTier('ultrafast');
    await call('codex', { prompt: 'OK', model: 'custom-test-model', speed: 'ultrafast' });
    assertTier('ultrafast');
    assert.ok(calls.at(-1).args.includes('custom-test-model'));
});

test('canonical service_tiers takes precedence over conflicting legacy fields', async () => {
    const count = calls.length;
    await assert.rejects(call('codex', { prompt: 'OK', model: 'astra', speed: 'ultrafast' }), /gpt-6\.2-astra.*Supported tiers: default\/standard, fast \(priority\)\./);
    await assert.rejects(call('codex', { prompt: 'OK', model: 'hidden-slug', speed: 'fast' }), /hidden-slug.*Supported tiers: default\/standard\./);
    assert.equal(calls.length, count);
    await call('codex', { prompt: 'OK', model: 'astra', speed: 'fast' });
    assertTier('priority');
});

test('unsupported env tier names the environment variable and its override', async () => {
    const count = calls.length;
    process.env.CODEX_DEFAULT_SERVICE_TIER = 'ultrafast';
    try {
        await assert.rejects(call('adversarial_review', {}), /gpt-6\.2-astra.*CODEX_DEFAULT_SERVICE_TIER.*serviceTier: "default"/);
        await assert.rejects(call('adversarial_review', { speed: 'ultrafast' }), (error) => {
            assert.match(error.message, /gpt-6\.2-astra/);
            assert.doesNotMatch(error.message, /CODEX_DEFAULT_SERVICE_TIER/);
            return true;
        });
        assert.equal(calls.length, count);
        await call('adversarial_review', { serviceTier: 'default' });
        assertTier(null);
    } finally {
        delete process.env.CODEX_DEFAULT_SERVICE_TIER;
    }
});

test('resume preserves the matching tier and streams stdin', async () => {
    const mcpSession = 'mcp-speed-test';
    await call('codex', { prompt: 'first turn', sessionId: mcpSession, speed: 'fast' });
    assertTier('priority');
    const prompt = 'Продолжай & | %';
    const result = await call('codex', { prompt, sessionId: mcpSession, service_tier: 'priority' });
    assert.equal(result.sessionId, mcpSession);
    assert.equal(result.serviceTier, 'priority');
    assert.equal(JSON.parse(result.result).prompt, prompt);
    assert.deepEqual(calls.at(-1).args.slice(-3), ['resume', sessionId, '-']);
    assertTier(null);
});

test('resume rejects a model that does not support the stored tier before spawning', async () => {
    const mcpSession = 'mcp-resume-model-conflict';
    await call('codex', { prompt: 'first', sessionId: mcpSession, model: 'sol', speed: 'ultrafast' });
    const count = calls.length;
    await assert.rejects(
        call('codex', { prompt: 'resume', sessionId: mcpSession, model: 'astra' }),
        /gpt-6\.2-astra.*ultrafast.*resetSession: true.*compatible model/,
    );
    assert.equal(calls.length, count);

    const result = await call('codex', { prompt: 'resume', sessionId: mcpSession, model: 'sol' });
    assert.deepEqual(calls.at(-1).args.slice(-3), ['resume', sessionId, '-']);
    assertTier(null);
    assert.equal(result.serviceTier, 'ultrafast');
});

test('resume inherits the stored tier when the env default changes', async () => {
    try {
        for (const [label, initialEnv, nextEnv, tier] of [
            ['fast', 'fast', 'ultrafast', 'priority'],
            ['default', undefined, 'fast', null],
        ]) {
            const mcpSession = `mcp-inherited-${label}`;
            if (initialEnv) process.env.CODEX_DEFAULT_SERVICE_TIER = initialEnv;
            else delete process.env.CODEX_DEFAULT_SERVICE_TIER;
            await call('codex', { prompt: 'first', sessionId: mcpSession });
            process.env.CODEX_DEFAULT_SERVICE_TIER = nextEnv;
            const result = await call('codex', { prompt: 'resume', sessionId: mcpSession });
            assert.deepEqual(calls.at(-1).args.slice(-3), ['resume', sessionId, '-']);
            assert.equal(result.serviceTier, tier);
            assertTier(null);
        }
    } finally {
        delete process.env.CODEX_DEFAULT_SERVICE_TIER;
    }
});

test('resume rejects tier changes before spawning and reset starts a new thread', async () => {
    for (const [initial, requested, nextTier] of [
        ['fast', 'ultrafast', 'ultrafast'],
        ['ultrafast', 'priority', 'priority'],
        ['fast', 'default', null],
        ['ultrafast', 'standard', null],
        ['default', 'fast', 'priority'],
    ]) {
        const mcpSession = `mcp-change-${initial}-${requested}`;
        await call('codex', { prompt: 'first', sessionId: mcpSession, speed: initial });
        const count = calls.length;
        await assert.rejects(
            call('codex', { prompt: 'resume', sessionId: mcpSession, speed: requested }),
            /codex exec resume cannot change serviceTier.*resetSession: true or use a new sessionId/,
        );
        assert.equal(calls.length, count);
        const result = await call('codex', { prompt: 'reset', sessionId: mcpSession, resetSession: true, speed: requested });
        assert.ok(!calls.at(-1).args.includes('resume'));
        assertTier(nextTier);
        assert.equal(JSON.parse(result.result).prompt, 'reset');
        assert.equal(result.serviceTier, nextTier);
        const resumed = await call('codex', { prompt: 'after reset', sessionId: mcpSession });
        assert.deepEqual(calls.at(-1).args.slice(-3), ['resume', sessionId, '-']);
        assertTier(null);
        assert.equal(resumed.serviceTier, nextTier);
    }
});

test('review native and exec routes both forward the tier', async () => {
    const native = await call('review', { uncommitted: true, model: 'sol', service_tier: 'ultrafast' });
    assertTier('ultrafast');
    const nativeArgs = calls.at(-1).args;
    const overrideIndex = nativeArgs.findIndex((arg) => arg.includes('review_model='));
    assert.match(nativeArgs[overrideIndex], /review_model="+gpt-6\.2-sol"+/);
    assert.equal(nativeArgs[overrideIndex - 1], '-c');
    assert.ok(overrideIndex < nativeArgs.indexOf('review'));
    assert.equal(native.model, 'gpt-6.2-sol');
    assert.equal(native.serviceTier, 'ultrafast');
    const result = await call('review', { uncommitted: true, prompt: 'look here', speed: 'ultrafast' });
    assertTier('ultrafast');
    const args = calls.at(-1).args;
    assert.equal(args[0], 'exec');
    assert.ok(!args.some((arg) => arg.includes('review_model=')));
    assert.deepEqual(args.slice(args.indexOf('--sandbox'), args.indexOf('--sandbox') + 2), ['--sandbox', 'read-only']);
    assert.match(JSON.parse(result.result).prompt, /look here/);
});

test('adversarial_review validates against Astra unless the model is overridden', async () => {
    await call('adversarial_review', { proposal: 'OK', speed: 'fast' });
    assertTier('priority');
    await assert.rejects(call('adversarial_review', { speed: 'ultrafast' }), /gpt-6\.2-astra/);
    await call('adversarial_review', { model: 'sol', serviceTier: 'ultrafast' });
    assertTier('ultrafast');
});

test('websearch keeps its legacy CLI model selection without a tier or model option', async () => {
    assert.equal(toolDefinitions.find(({ name }) => name === 'websearch').annotations.readOnlyHint, true);
    await call('websearch', { query: 'legacy' });
    assertTier(null);
    assert.deepEqual(calls.at(-1).args.slice(0, 5), ['--search', 'exec', '--json', '--sandbox', 'read-only']);
    assert.ok(!calls.at(-1).args.includes('--model'));
    const result = await call('websearch', { query: 'new', speed: 'ultrafast' });
    assertTier('ultrafast');
    assert.deepEqual(calls.at(-1).args.slice(0, 5), ['--search', 'exec', '--json', '--sandbox', 'read-only']);
    assert.equal(result.model, 'gpt-6.2-sol');
    await assert.rejects(call('websearch', { query: 'new', model: 'astra', speed: 'ultrafast' }), /gpt-6\.2-astra/);
});

test('tool definitions, listModels, help and ping advertise the service tier controls', async () => {
    for (const name of ['codex', 'review', 'adversarial_review', 'websearch']) {
        const { properties } = toolDefinitions.find((definition) => definition.name === name).inputSchema;
        for (const field of ['serviceTier', 'service_tier', 'speed']) assert.equal(properties[field].type, 'string');
    }
    process.env.CODEX_DEFAULT_SERVICE_TIER = 'fast';
    try {
        const list = JSON.parse((await call('listModels', {})).content[0].text);
        assert.equal(list.CODEX_DEFAULT_SERVICE_TIER, 'fast');
        assert.equal(list.defaultServiceTier, 'priority');
        assert.equal(list.resolvedAliases.sol, 'gpt-6.2-sol');
        assert.deepEqual(list.models[0].service_tiers.map((tier) => tier.id), ['priority', 'ultrafast']);
        assert.deepEqual(list.models[2].additional_speed_tiers, ['fast']);
        assert.ok(!list.models.some((model) => model.slug === 'hidden-slug'));
        const ping = await call('ping', { message: 'check' });
        assert.equal(ping.content.length, 1);
        assert.equal(ping.content[0].text, 'check');
        assert.match(ping.content[0]._meta.serviceTierHelp, /serviceTier.*\nCODEX_DEFAULT_SERVICE_TIER=fast/);
        const help = (await call('help', {})).content[0].text;
        assert.match(help, /serviceTier.*\nCODEX_DEFAULT_SERVICE_TIER=fast/);
        assert.match(help, /waitCommand.*job_status.*list_jobs.*cancel_job/);
    } finally {
        delete process.env.CODEX_DEFAULT_SERVICE_TIER;
    }
});

test('AppX uses system PowerShell and caches misses and lookup failures for 60 seconds', {
    skip: process.platform !== 'win32',
}, async (t) => {
    const packagePath = path.join(tempDir, 'appx');
    const appResources = path.join(packagePath, 'app', 'resources');
    fs.mkdirSync(appResources, { recursive: true });
    const codexExe = path.join(appResources, 'codex.exe');
    writeFileSync(codexExe, '');
    const trusted = path.join(tempDir, 'trusted binary');
    fs.mkdirSync(trusted);
    const pathFallback = { command: path.join(trusted, 'codex.exe'), directExe: true };
    writeFileSync(pathFallback.command, '');
    const previousPath = process.env.PATH;
    process.env.PATH = path.delimiter + '.' + path.delimiter + trusted;

    let now = 1_000;
    const calls = [];
    t.mock.method(Date, 'now', () => now);
    const listMock = t.mock.method(fs, 'readdirSync', () => { throw new Error('WindowsApps is not listable'); });
    const execMock = t.mock.method(childProcess, 'execFileSync', (file, args) => {
        calls.push({ file, args });
        if (calls.length === 1) return '';
        if (calls.length === 2) throw new Error('AppX lookup timed out');
        return packagePath;
    });
    syncBuiltinESMExports();
    try {
        const { resolveCodexExecutable } = await import('../dist/utils/codex_bridge.js?appx-cache-test');
        assert.deepEqual(resolveCodexExecutable(), pathFallback);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].file, path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
        assert.match(calls[0].args.at(-1), /Get-AppxPackage -Name OpenAI\.Codex/);
        now += 59_999;
        assert.deepEqual(resolveCodexExecutable(), pathFallback);
        assert.equal(calls.length, 1);
        now += 1;
        assert.deepEqual(resolveCodexExecutable(), pathFallback);
        assert.deepEqual(resolveCodexExecutable(), pathFallback);
        assert.equal(calls.length, 2);
        now += 60_000;
        const direct = { command: codexExe, directExe: true };
        assert.deepEqual(resolveCodexExecutable(), direct);
        assert.deepEqual(resolveCodexExecutable(), direct);
        assert.equal(calls.length, 3);
    } finally {
        process.env.PATH = previousPath;
        execMock.mock.restore();
        listMock.mock.restore();
        syncBuiltinESMExports();
    }
});

test('PATH fallback skips empty and relative entries and resolves only a trusted absolute launcher', async () => {
    const { resolveCodexOnPath } = await import('../dist/utils/codex_bridge.js');
    const trusted = path.join(tempDir, 'absolute-path');
    fs.mkdirSync(trusted);
    const exe = path.join(trusted, process.platform === 'win32' ? 'codex.exe' : 'codex');
    writeFileSync(exe, '', { mode: 0o755 });
    const originalDirectory = process.cwd();
    process.chdir(tempDir);
    try {
        const unsafe = ['', '.', 'absolute-path'].join(path.delimiter);
        assert.equal(resolveCodexOnPath(unsafe), undefined);
        assert.deepEqual(resolveCodexOnPath(unsafe + path.delimiter + trusted), { command: exe, directExe: true });
    } finally {
        process.chdir(originalDirectory);
    }

    if (process.platform === 'win32') {
        const launcherDir = path.join(trusted, 'node_modules', '@openai', 'codex', 'bin');
        fs.mkdirSync(launcherDir, { recursive: true });
        fs.rmSync(exe);
        writeFileSync(path.join(trusted, 'codex.cmd'), '@exit /b 99');
        assert.equal(resolveCodexOnPath(trusted), undefined);
        const launcher = path.join(launcherDir, 'codex.js');
        writeFileSync(launcher, '');
        assert.deepEqual(resolveCodexOnPath(trusted), { command: process.execPath, prefixArgs: [launcher], directExe: false });
    }
});
