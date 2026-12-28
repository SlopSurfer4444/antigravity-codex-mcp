import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const argv = process.argv.slice(2);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const resume = argv.indexOf('resume');
const sessionId = resume === -1 ? process.env.FAKE_CODEX_SESSION_ID || randomUUID() : argv[resume + 1];

console.error('fake: stdin received\nfake: waiting for release');
const treeMode = process.env.FAKE_CODEX_TREE;
if (treeMode === '1' || treeMode === 'hold-stdout') {
    const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
        stdio: treeMode === 'hold-stdout' ? ['ignore', 'inherit', 'ignore'] : 'ignore',
        windowsHide: true,
    });
    if (treeMode === 'hold-stdout') descendant.unref();
    console.error(`descendantPid=${descendant.pid}`);
}

for (let checks = 0; process.env.FAKE_CODEX_GATE && !existsSync(process.env.FAKE_CODEX_GATE); checks++) {
    if (checks >= 1_000) throw new Error('test release gate timed out');
    await sleep(20);
}

const callback = process.env.CODEX_MCP_CALLBACK_URI;
const answer = JSON.stringify({
    prompt, argv, cwd: process.cwd(), depth: process.env.BRIDGE_DEPTH, observedCallback: callback,
    callbackHash: callback === undefined ? undefined : createHash('sha256').update(callback).digest('hex'),
});

async function writeBulk(stream, text, count) {
    for (let index = 0; index < count; index++) {
        if (!stream.write(text)) await once(stream, 'drain');
    }
}

const outputMode = process.env.FAKE_CODEX_OUTPUT_MODE;
const block = outputMode && 'x'.repeat(1024 * 1024);
if (outputMode === 'plain' || outputMode === 'failed') {
    await writeBulk(process.stdout, block, 12);
    await writeBulk(process.stderr, block, 1);
}
if (argv.includes('--json')) {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: sessionId }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Interim commentary' } }));
    if (outputMode === 'json' || outputMode === 'escaped') {
        process.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"');
        await writeBulk(process.stdout, outputMode === 'escaped' ? '\\n'.repeat(512 * 1024) : block, outputMode === 'escaped' ? 11 : 16);
        console.log('"}}');
    }
    else console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: answer } }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
}
else {
    console.log(answer);
    console.error(`session id: ${sessionId}`);
}
if (process.env.FAKE_CODEX_EXIT_CODE) {
    console.error('fake: Codex failure');
    process.exitCode = Number(process.env.FAKE_CODEX_EXIT_CODE);
}
