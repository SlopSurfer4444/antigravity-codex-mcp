import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { errorCode } from '../errors.js';

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
let currentStartTime: string | null | undefined;

export type SpawnWindow = [after: number, before: number];
type LiveLockOwner = { name: string; until: number };

export const windowsPowershell = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const windowsEpochTicks = 116_444_736_000_000_000n;
export const legacySpawnToleranceMs = 250;

export function sleepSync(ms: number) {
    Atomics.wait(sleepBuffer, 0, 0, ms);
}

export function isPidAlive(pid: number | null): pid is number {
    if (pid === null || !Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
    }
    catch (error) {
        return errorCode(error) === 'EPERM';
    }
    if (process.platform === 'linux') {
        // An unreaped process still responds to signal 0.
        try {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
            return stat[stat.lastIndexOf(')') + 2] !== 'Z';
        }
        catch (error) {
            if (errorCode(error) === 'ENOENT') return false;
        }
    }
    return true;
}

export function readProcessStartTime(pid: number | null): string | null | undefined {
    if (!isPidAlive(pid)) return null;
    try {
        if (process.platform === 'win32') {
            const query = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToFileTimeUtc() }`;
            const started = execFileSync(windowsPowershell, ['-NoProfile', '-NonInteractive', '-Command', query], {
                encoding: 'utf8', windowsHide: true, timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'],
            }).trim();
            return /^\d+$/.test(started) ? started : isPidAlive(pid) ? undefined : null;
        }
        if (process.platform === 'linux') {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
            return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
        }
        const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
            env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        return started || undefined;
    }
    catch {
        return isPidAlive(pid) ? undefined : null;
    }
}

export function getCurrentProcessStartTime() {
    currentStartTime ||= readProcessStartTime(process.pid);
    return currentStartTime;
}

export function isProcessAlive(pid: number | null, expectedStartTime?: string | null, spawnWindow?: SpawnWindow) {
    const legacyWindow = process.platform === 'win32' ? spawnWindow : undefined;
    if (expectedStartTime == null && !legacyWindow) return isPidAlive(pid);
    const actual = readProcessStartTime(pid);
    if (actual === null) return false;
    if (actual === undefined) return true;
    if (expectedStartTime != null) return actual === String(expectedStartTime);
    if (!legacyWindow) return true;
    const startedAt = Number((BigInt(actual) - windowsEpochTicks) / 10_000n);
    return startedAt >= legacyWindow[0] - legacySpawnToleranceMs && startedAt <= legacyWindow[1] + legacySpawnToleranceMs;
}

// Internal records are written by this package. The caller supplies the disk format.
export function readJson<T>(file: string): T | undefined {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT') return undefined;
        throw error;
    }
}

export function writeJson(file: string, value: object) {
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
        for (let attempt = 0; ; attempt++) {
            try {
                fs.renameSync(temporary, file);
                return;
            }
            catch (error) {
                const retryable = ['EACCES', 'EBUSY', 'EPERM'].includes(errorCode(error));
                if (process.platform !== 'win32' || !retryable || attempt >= 7) throw error;
                sleepSync(Math.min(10 * 2 ** attempt, 100));
            }
        }
    }
    finally {
        fs.rmSync(temporary, { force: true });
    }
}

export function withDiskLock<T>(root: string, operation: () => T): T {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const lock = path.join(root, '.lock');
    const owner = `${process.pid}-${randomUUID()}`;
    const candidate = path.join(root, `.lock-${owner}`);
    fs.mkdirSync(candidate, { mode: 0o700 });
    try {
        fs.writeFileSync(path.join(candidate, owner), getCurrentProcessStartTime() ?? '', { mode: 0o600 });
        const deadline = Date.now() + 10_000;
        let lastLiveOwner: LiveLockOwner | undefined;
        // Publish the directory and its owner together. A nonempty lock directory
        // cannot be replaced by rename on any of the supported platforms.
        for (;;) {
            try {
                fs.renameSync(candidate, lock);
                break;
            }
            catch (error) {
                if (!['EACCES', 'EBUSY', 'EEXIST', 'ENOENT', 'ENOTEMPTY', 'EPERM'].includes(errorCode(error))) throw error;
                lastLiveOwner = removeAbandonedLock(lock, lastLiveOwner);
                if (Date.now() >= deadline) throw new Error(`Timed out acquiring job store lock: ${lock}`, { cause: error });
                sleepSync(15);
            }
        }
        try {
            return operation();
        }
        finally {
            releaseLock(lock, owner);
        }
    }
    finally {
        fs.rmSync(candidate, { recursive: true, force: true });
    }
}

function releaseLock(lock: string, owner: string) {
    fs.rmSync(path.join(lock, owner), { force: true });
    try {
        fs.rmdirSync(lock, { maxRetries: 3, retryDelay: 10 });
    }
    catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(error))) throw error;
    }
}

function removeAbandonedLock(lock: string, lastLiveOwner: LiveLockOwner | undefined): LiveLockOwner | undefined {
    let owner;
    try {
        [owner] = fs.readdirSync(lock);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT') return;
        throw error;
    }
    if (owner) {
        const pid = Number(owner.split('-')[0]);
        if (lastLiveOwner?.name === owner && lastLiveOwner.until > Date.now() && isPidAlive(pid)) return lastLiveOwner;
        let startTime;
        try {
            startTime = fs.readFileSync(path.join(lock, owner), 'utf8').trim() || undefined;
        }
        catch (error) {
            if (errorCode(error) === 'ENOENT') return;
            throw error;
        }
        if (isProcessAlive(pid, startTime)) return { name: owner, until: Date.now() + 500 };
    }
    // Remove only the observed owner. A competing process may have acquired
    // the lock again, in which case rmdir will find its directory nonempty.
    releaseLock(lock, owner ?? '.empty');
}
