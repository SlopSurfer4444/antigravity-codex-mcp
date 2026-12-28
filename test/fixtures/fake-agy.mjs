import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const args = process.argv.slice(2);
const mode = process.env.FAKE_AGY_MODE;
const leaked = Object.keys(process.env).filter((key) => process.env[key]?.startsWith('fixture-credential:'));
if (args[0] === 'models') {
    console.log(leaked.length ? 'leak' : 'gemini-4-neon-xhigh');
    process.exit(0);
}
if (mode === 'early-exit' || mode === 'reset-stdin') {
    console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'authentication required' } }));
    process.exit(9);
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdin = Buffer.concat(chunks).toString('utf8');
const id = args.indexOf('--conversation');
const conversation_id = mode === 'no-id' ? undefined : mode === 'bad-id' ? '--bogus' : id < 0 ? randomUUID() : args[id + 1];
const emit = (event) => console.log(JSON.stringify(event));
emit({ event: 'init', conversation_id, init: { cwd: process.cwd() } });
emit({ event: 'step_update', step_update: { conversation_id: mode === 'conflict' ? 'another-id' : conversation_id } });

if (process.env.FAKE_AGY_TREE) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', windowsHide: true });
    console.error('descendantPid=' + child.pid);
}
for (let n = 0; process.env.FAKE_AGY_GATE && !existsSync(process.env.FAKE_AGY_GATE); n++) {
    if (n >= 1000) throw new Error('release timed out');
    await sleep(20);
}

const usage = { input_tokens: 2, output_tokens: 3, thinking_tokens: 1, cache_read_tokens: 0, total_tokens: 5, secret: 123 };
const result = {
    status: ['ERROR', 'WAITING', 'CANCELED', 'INTERRUPTED'].includes(mode) ? mode : 'SUCCESS',
    response: JSON.stringify({ stdin, args, leaked, depth: process.env.BRIDGE_DEPTH, max: process.env.BRIDGE_MAX_DEPTH }),
    conversation_id, usage,
};
if (result.status !== 'SUCCESS') result.error = 'backend refused turn';
if (args.includes('--json-schema')) result.structured_output = { verdict: 'accepted' };
if (mode === 'invalid') result.response = 42;
if (mode === 'oversize-then-success') emit({ event: 'result', result: { ...result, response: 'x'.repeat(13 * 1024 * 1024) } });
if (mode === 'oversize') result.response = 'x'.repeat(13 * 1024 * 1024);
if (mode === 'quotes') {
    result.response = '"'.repeat(2 * 1024 * 1024);
    result.structured_output = { text: '"'.repeat(500_000) };
}
if (mode === 'big-schema') result.structured_output = 'y'.repeat(2 * 1024 * 1024);
if (mode === 'object-error') emit({ event: 'error', error: { code: 403, message: 'access denied' } });
else if (mode !== 'missing') emit({ event: 'result', result });
if (mode === 'trailing') emit({ event: 'step_update', step_update: { conversation_id, state: 'ACTIVE' } });
if (mode === 'duplicate') emit({ event: 'result', result });
if (mode === 'contradiction') emit({ event: 'result', result: { ...result, status: 'ERROR' } });
if (mode === 'nonzero') process.exitCode = 7;
if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
