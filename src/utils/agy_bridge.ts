import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { ValidationError } from '../errors.js';
import type { AgyMode } from '../types.js';
import { isAbsoluteWindowsPath, isExecutable } from './codex_bridge.js';
import { canonicalPath } from './disk_state.js';
import { sanitizeChildEnv } from './loop_guard.js';

const windows = process.platform === 'win32';
export const AGY_CONVERSATION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
export const AGY_MODEL_ALIASES: Record<string, string> = {
    'neon-xhigh': 'gemini-4-neon-xhigh',
    'neon-high': 'gemini-4-neon-high', neon: 'gemini-4-neon-high',
    'neon-medium': 'gemini-4-neon-medium', 'neon-low': 'gemini-4-neon-low',
    'carbon-high': 'gemini-4-carbon-high', carbon: 'gemini-4-carbon-high',
    'carbon-medium': 'gemini-4-carbon-medium', 'carbon-low': 'gemini-4-carbon-low',
    'helium-xhigh': 'gemini-helium-xhigh',
    'helium-high': 'gemini-helium-high', helium: 'gemini-helium-high',
    'hydrogen-xhigh': 'gemini-4-hydrogen-xhigh',
    'hydrogen-high': 'gemini-4-hydrogen-high', hydrogen: 'gemini-4-hydrogen-high',
    flash: 'gemini-3.8-flash-high',
};

function findExecutable(name: string, searchPath?: string) {
    for (const entry of (searchPath ?? '').split(path.delimiter)) {
        const directory = entry.trim().replace(/^"(.*)"$/, '$1');
        if (!path.isAbsolute(directory) || (windows && !isAbsoluteWindowsPath(directory))) continue;
        const file = path.join(directory, windows ? name + '.exe' : name);
        if (isExecutable(file)) return file;
    }
}

export function resolveAgyOnPath(searchPath?: string) {
    return findExecutable('agy', searchPath);
}

export function resolveAgyExecutable() {
    const override = process.env.AGY_CLI_PATH;
    if (override !== undefined) return isExecutable(override) ? override : undefined;
    const found = resolveAgyOnPath(process.env.PATH);
    if (found) return found;
    const candidates = windows
        ? [process.env.LOCALAPPDATA, path.join(os.homedir(), 'AppData', 'Local')]
            .map((root) => path.join(root || '', 'agy', 'bin', 'agy.exe'))
        : [path.join(os.homedir(), '.local', 'bin', 'agy')];
    return candidates.find((file) => isExecutable(file));
}

export function resolveAgyModelSelection(model?: string, review = false) {
    const selected = model ?? ((review && process.env.AGY_DEFAULT_REVIEW_MODEL)
        || process.env.AGY_DEFAULT_MODEL || (review ? 'gemini-4-neon-xhigh' : undefined));
    if (!selected) return;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(selected)) {
        throw new ValidationError(review ? 'agy_review' : 'agy', 'Invalid Antigravity model');
    }
    return Object.hasOwn(AGY_MODEL_ALIASES, selected) ? AGY_MODEL_ALIASES[selected] : selected;
}

export async function listAgyModels() {
    const aliases = AGY_MODEL_ALIASES;
    try {
        const executable = resolveAgyExecutable();
        if (!executable) return { aliases, error: 'Check AGY_CLI_PATH or PATH' };
        const { stdout } = await promisify(execFile)(executable, ['models'], {
            timeout: 3_000, killSignal: 'SIGKILL', shell: false, windowsHide: true, env: sanitizeChildEnv(process.env),
        });
        return { aliases, models: stdout.trim().split(/\r?\n/).filter(Boolean) };
    }
    catch {
        return { aliases, error: 'Could not list models. Check agy models and sign-in.' };
    }
}

export function requireAgyExecutable() {
    const executable = resolveAgyExecutable();
    if (!executable) throw new Error('Antigravity CLI (agy) was not found. Check AGY_CLI_PATH or PATH.');
    return executable;
}

export function prepareAgyCommand(options: {
    mode: AgyMode; model?: string; effort?: string; agent?: string; timeoutSeconds?: number; agyConversationId?: string;
}, executable = requireAgyExecutable()) {
    const { mode, model, effort, agent, timeoutSeconds, agyConversationId } = options;
    if (agyConversationId !== undefined && !AGY_CONVERSATION_ID.test(agyConversationId)) {
        throw new ValidationError('agy', 'Invalid saved agyConversationId. Use resetSession: true.');
    }
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--no-server', '--sandbox'];
    if (mode !== 'default') args.push('--mode', mode);
    if (mode !== 'plan') args.push('--disable-slash-commands');
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (agent) args.push('--agent', agent);
    if (timeoutSeconds) args.push('--print-timeout', timeoutSeconds + 's');
    if (agyConversationId) args.push('--conversation', agyConversationId);
    return { executable, args, shell: false as const };
}

export function buildAgyStdinMessage(prompt: string) {
    return JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
}

export function normalizeAgyPermissionPath(directory: string) {
    if (!windows) return directory;
    return directory.replaceAll('\\', '/').replace(/^[a-z]:/i, '');
}

export function buildAgySettings(mode: AgyMode, review: boolean, storage: string[]) {
    const deny = new Set(['mcp(*)']);
    for (const root of storage) {
        for (const directory of [path.resolve(root), canonicalPath(root)]) {
            deny.add(`read_file(${normalizeAgyPermissionPath(directory)})`);
        }
    }
    if (mode === 'plan') {
        for (const rule of ['write_file(*)', 'command(*)', 'execute_url(*)']) deny.add(rule);
        if (review) deny.add('read_url(*)');
    }
    return {
        agentMode: mode === 'default' ? '' : mode,
        toolPermission: mode === 'auto' ? 'proceed-in-sandbox' : 'request-review',
        artifactReviewPolicy: 'always-proceed', enableTerminalSandbox: true, allowNonWorkspaceAccess: false,
        sharedServer: 'off', notifications: false, showTips: false, showFeedbackSurvey: false,
        permissions: { deny: [...deny] },
    };
}

function inside(root: string, directory: string) {
    const relative = path.relative(root, directory);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

export function agyWorkspace(directory: string, storage: string[], tool: string) {
    const cwd = canonicalPath(directory);
    for (const root of storage) {
        if (inside(canonicalPath(root), cwd)) {
            throw new ValidationError(tool, 'workingDirectory must be outside bridge jobs and sessions storage');
        }
    }
    return cwd;
}

const gitLimit = 256 * 1024;
const truncation = '\n[Git diff truncated at 256 KiB; inspect full files directly in the workspace]';

function runGit(executable: string, cwd: string, env: NodeJS.ProcessEnv, args: string[], limit: number) {
    return new Promise<{ output: string; code: number | null; truncated: boolean }>((resolve, reject) => {
        const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('Git command timed out after 15s'));
        }, 15_000);
        const chunks: Buffer[] = [];
        let remaining = limit;
        let truncated = false;
        let error = '';
        child.stderr.on('data', (chunk) => { if (error.length < 2048) error += chunk.toString().slice(0, 2048); });
        child.stdout.on('data', (chunk: Buffer) => {
            if (truncated) return;
            chunks.push(chunk.subarray(0, remaining));
            remaining -= chunk.length;
            if (remaining < 0) {
                truncated = true;
                child.kill('SIGKILL');
            }
        });
        child.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.once('close', (code) => {
            clearTimeout(timer);
            if (!truncated && code !== 0 && code !== 1) return reject(new Error(error.trim() || 'Git command failed'));
            // Invalid bytes can expand to three-byte replacement characters on decoding.
            const decoder = new StringDecoder();
            let output = decoder.write(Buffer.concat(chunks)) + (truncated ? '' : decoder.end());
            if (Buffer.byteLength(output) > limit) {
                output = new StringDecoder().write(Buffer.from(output).subarray(0, limit));
                truncated = true;
            }
            resolve({ output, code, truncated });
        });
    });
}

export async function collectGitReviewContext(cwd: string, storage: string[], selector: { base?: string; commit?: string }) {
    try {
        const git = findExecutable('git', process.env.PATH);
        if (!git) throw new Error('Git was not found on an absolute PATH entry');
        const env = sanitizeChildEnv(process.env);
        for (const key of Object.keys(env)) if (/^git_/i.test(key)) delete env[key];
        Object.assign(env, {
            GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
            GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C',
        });
        const prefix = [
            '--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=',
            '-c', 'diff.external=', '-c', 'core.autocrlf=false', '-c', 'submodule.recurse=false',
            '-c', 'status.submoduleSummary=false', '-c', 'diff.ignoreSubmodules=dirty',
            '-c', 'diff.submodule=short',
            '-c', 'log.showSignature=false', '-c', 'format.pretty=medium',
        ];
        const query = async (args: string[], optional = false) => {
            const { code, output, truncated } = await runGit(git, cwd, env, [...prefix, ...args], gitLimit);
            if (truncated || (code !== 0 && !optional)) throw new Error('Cannot verify Git ' + args[0]);
            return output.replace(/\r?\n$/, '');
        };
        const top = fs.realpathSync.native(await query(['rev-parse', '--show-toplevel']));
        const filters = await query(['config', '--includes', '--name-only', '--get-regexp',
            '^filter\\..*\\.(clean|smudge|process|required)$'], true);
        const drivers = new Set<string>();
        for (const key of filters.split(/\r?\n/).filter(Boolean)) {
            const match = /^(filter\.[^=\x00-\x1f]*)\.(clean|smudge|process|required)$/.exec(key);
            if (!match) throw new Error('Invalid Git filter key');
            drivers.add(match[1]);
        }
        for (const driver of drivers) {
            for (const option of ['clean=', 'smudge=', 'process=', 'required=false']) {
                prefix.push('-c', driver + '.' + option);
            }
        }
        // Explicit CLI precedence also defeats submodule.<name>.ignore=none.
        const paths = ['--ignore-submodules=dirty', '--', '.'];
        for (const root of storage.map(canonicalPath)) {
            if (inside(top, root)) paths.push(':(top,exclude,literal)' + path.relative(top, root).split(path.sep).join('/'));
        }
        async function oid(ref: string, optional = false) {
            const value = await query(['rev-parse', '--verify', '--quiet', ref + '^{commit}'], true);
            if (optional && !value) return '';
            if (!/^[0-9a-f]{40,64}$/.test(value)) throw new Error('Invalid Git commit: ' + ref);
            return value;
        }
        const flags = ['--no-ext-diff', '--no-textconv', '--no-color'];
        const commands: string[][] = [];
        if (selector.commit) {
            commands.push(['show', '--stat', '--patch', ...flags, await oid(selector.commit)]);
        }
        else if (selector.base) {
            await oid('HEAD');
            commands.push(['diff', ...flags, await oid(selector.base) + '...HEAD']);
        }
        else {
            commands.push(['status', '--short', '--untracked-files=all']);
            if (await oid('HEAD', true)) commands.push(['diff', ...flags, 'HEAD']);
            else commands.push(['diff', ...flags, '--cached'], ['diff', ...flags]);
        }
        let context = '';
        for (const command of commands) {
            const result = await runGit(git, cwd, env, [...prefix, ...command, ...paths], gitLimit - Buffer.byteLength(context));
            context += result.output;
            if (result.truncated) return context + truncation;
            if (result.code !== 0) throw new Error('Git ' + command[0] + ' failed');
        }
        return context;
    }
    catch (error) {
        throw new ValidationError('agy_review', error instanceof Error ? error.message : String(error));
    }
}
