const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');

if (path.basename(process.argv[1] || '') === 'job_runner.js') {
    const spawn = childProcess.spawn;
    childProcess.spawn = (_executable, args, options) => spawn(
        process.execPath,
        [path.join(__dirname, 'fake-codex.mjs'), ...args],
        { ...options, shell: false },
    );
    if (process.env.FAKE_CODEX_CRASH_ON_PUBLISH) {
        const rename = fs.renameSync;
        fs.renameSync = (source, destination) => {
            const phase = process.env.FAKE_CODEX_CRASH_ON_PUBLISH;
            const done = phase === 'job' && path.basename(destination) === 'state.json'
                && JSON.parse(fs.readFileSync(source, 'utf8')).status === 'done';
            const session = phase === 'session' && path.dirname(destination) === process.env.CODEX_MCP_SESSIONS_DIR;
            if (done || session) process.exit(79);
            return rename(source, destination);
        };
    }
    syncBuiltinESMExports();
}
