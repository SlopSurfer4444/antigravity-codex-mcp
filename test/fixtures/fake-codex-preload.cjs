const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');

if (path.basename(process.argv[1] || '') === 'job_runner.js') {
    const spawn = childProcess.spawn;
    childProcess.spawn = (executable, args, options) => {
        const fixture = /^agy(?:\.exe)?$/i.test(path.basename(executable)) ? 'fake-agy.mjs' : 'fake-codex.mjs';
        const child = spawn(process.execPath, [path.join(__dirname, fixture), ...args], { ...options, shell: false });
        if (process.env.FAKE_AGY_MODE === 'reset-stdin') {
            child.once('exit', () => child.stdin.emit('error', Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' })));
        }
        return child;
    };
    if (process.env.FAKE_CODEX_CRASH_ON_PUBLISH) {
        const rename = fs.renameSync;
        fs.renameSync = (source, destination) => {
            const phase = process.env.FAKE_CODEX_CRASH_ON_PUBLISH;
            if (phase === 'detect-marker' && path.basename(destination) === 'state.json'
                && fs.existsSync(path.join(path.dirname(destination), 'session.pending'))) {
                fs.writeFileSync(path.join(path.dirname(destination), 'marker-written'), '');
            }
            const done = phase === 'job' && path.basename(destination) === 'state.json'
                && JSON.parse(fs.readFileSync(source, 'utf8')).status === 'done';
            const sessions = process.env.CODEX_MCP_SESSIONS_DIR;
            const session = phase === 'session' && destination.endsWith('.json')
                && [sessions, path.join(sessions, 'agy')].includes(path.dirname(destination));
            if (done || session) process.exit(79);
            return rename(source, destination);
        };
    }
    syncBuiltinESMExports();
}
