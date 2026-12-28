import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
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

function readPosixField(pid: number, field: 'pgid' | 'lstart', utc = false) {
    const options: ExecFileSyncOptionsWithStringEncoding = {
        env: { LC_ALL: 'C', TZ: utc ? 'UTC' : process.env.TZ }, encoding: 'utf8',
        timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, shell: false,
    };
    try {
        return execFileSync('/bin/ps', ['-o', field + '=', '-p', String(pid)], options).trim();
    }
    catch (error) {
        // Some macOS sandboxes cannot launch setuid ps. Query this PID only,
        // using the timestamp format of BSD ps -o lstart.
        if (process.platform !== 'darwin' || errorCode(error) !== 'EPERM') throw error;
        const query = field === 'pgid' ? 'import os; print(os.getpgid(pid))' : `
import ctypes, time
# PROC_PIDTBSDINFO: proc_bsdinfo ends with uint64 start seconds and microseconds.
info = (ctypes.c_uint64 * 17)()
size = ctypes.sizeof(info)
if ctypes.CDLL(None).proc_pidinfo(pid, 3, ctypes.c_uint64(0), info, size) == size and info[-2]:
    print(${utc ? 'time.asctime(time.gmtime(info[-2]))' : 'time.ctime(info[-2])'})`;
        return execFileSync('/usr/bin/python3', ['-IBS', '-c', `pid = ${pid}\n${query}`], options).trim();
    }
}

function linuxProcessFields(pid: number) {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
}

export function readProcessGroupId(pid: number) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    try {
        const group = Number(process.platform === 'linux' ? linuxProcessFields(pid)[2] : readPosixField(pid, 'pgid'));
        if (Number.isSafeInteger(group) && group > 0) return group;
    }
    catch {
        return undefined;
    }
}

export function readProcessStartTime(pid: number | null, utc = false): string | null | undefined {
    if (!isPidAlive(pid)) return null;
    try {
        if (process.platform === 'win32') {
            const query = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToFileTimeUtc() }`;
            const started = execFileSync(windowsPowershell, ['-NoProfile', '-NonInteractive', '-Command', query], {
                encoding: 'utf8', windowsHide: true, timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'],
            }).trim();
            return /^\d+$/.test(started) ? started : isPidAlive(pid) ? undefined : null;
        }
        if (process.platform === 'linux') return linuxProcessFields(pid)[19];
        const started = readPosixField(pid, 'lstart', utc);
        if (!started) return isPidAlive(pid) ? undefined : null;
        return utc ? 'utc:' + started : started;
    }
    catch {
        return isPidAlive(pid) ? undefined : null;
    }
}

export function getCurrentProcessStartTime() {
    currentStartTime ||= readProcessStartTime(process.pid);
    return currentStartTime;
}

export function readProcessStartTimeUtc(pid: number | null) {
    return process.platform === 'darwin' ? readProcessStartTime(pid, true) : undefined;
}

type ProcessIdentity = 'dead' | 'match' | 'mismatch' | 'unverifiable';

function compareStart(actual: string | null | undefined, expected: string): ProcessIdentity {
    if (actual === null) return 'dead';
    if (actual === undefined) return 'unverifiable';
    return actual === expected ? 'match' : 'mismatch';
}

// v1 stores BSD lstart without a timezone. Only a whole quarter-hour offset
// within the range of civil timezones can explain a different local reading.
const legacyStart = /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d\d:\d\d:\d\d \d{4}$/;

export function checkProcessIdentity(pid: number | null, expectedStartTime?: string | null,
    expectedStartUtc?: string | null, spawnWindow?: SpawnWindow): ProcessIdentity {
    if (!isPidAlive(pid)) return 'dead';
    if (process.platform === 'darwin') {
        if (expectedStartUtc?.startsWith('utc:')) return compareStart(readProcessStartTimeUtc(pid), expectedStartUtc);
        const local = readProcessStartTime(pid);
        const utc = readProcessStartTimeUtc(pid);
        if (local === null || utc === null) return 'dead';
        if (!expectedStartTime) return 'unverifiable';
        if (local === expectedStartTime || utc === expectedStartTime) return 'match';
        if (local === undefined || utc === undefined) return 'unverifiable';
        if (legacyStart.test(expectedStartTime)) {
            const offset = (Date.parse(expectedStartTime + ' UTC') - Date.parse(utc.slice(4) + ' UTC')) / 1000;
            if (Math.abs(offset) <= 50_400 && offset % 900 === 0) return 'unverifiable';
        }
        return 'mismatch';
    }
    if (expectedStartTime) return compareStart(readProcessStartTime(pid), String(expectedStartTime));
    if (process.platform !== 'win32' || !spawnWindow) return 'unverifiable';
    const actual = readProcessStartTime(pid);
    if (actual === null) return 'dead';
    if (actual === undefined) return 'unverifiable';
    const startedAt = Number((BigInt(actual) - windowsEpochTicks) / 10_000n);
    return startedAt >= spawnWindow[0] - legacySpawnToleranceMs && startedAt <= spawnWindow[1] + legacySpawnToleranceMs
        ? 'match' : 'mismatch';
}

export function isProcessAlive(pid: number | null, expectedStartTime?: string | null, spawnWindow?: SpawnWindow,
    expectedStartUtc?: string | null) {
    const identity = checkProcessIdentity(pid, expectedStartTime, expectedStartUtc, spawnWindow);
    return identity === 'match' || identity === 'unverifiable';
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

export function existingRealpath(target: string) {
    try {
        return fs.realpathSync.native(target);
    }
    catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(errorCode(error))) throw error;
    }
}

// Storage may not exist yet. Resolve aliases without creating directories during validation.
export function canonicalPath(target: string) {
    const absolute = path.resolve(target);
    let ancestor = absolute;
    for (;;) {
        const real = existingRealpath(ancestor);
        if (real) return path.join(real, path.relative(ancestor, absolute));
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw new Error('Cannot resolve storage path: ' + absolute);
        ancestor = parent;
    }
}

export function samePhysicalDirectory(a: string, b: string) {
    const left = existingRealpath(a);
    const right = existingRealpath(b);
    if (!left || !right) return canonicalPath(a) === canonicalPath(b);
    const first = fs.statSync(left, { bigint: true });
    const second = fs.statSync(right, { bigint: true });
    return first.dev === second.dev && first.ino === second.ino;
}

export function withDiskLocks<T>(roots: string[], operation: () => T): T {
    const paths = new Map<string, string>();
    for (const root of roots) {
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        const real = fs.realpathSync.native(root);
        let key = real;
        if (process.platform === 'win32') {
            // Case-sensitive NTFS can have distinct directories with the same folded path.
            const { dev, ino } = fs.statSync(real, { bigint: true });
            key = real.toLowerCase() + '\0' + dev + ':' + ino;
        }
        paths.set(key, real);
    }
    const ordered = [...paths.keys()].sort().map((key) => paths.get(key)!);
    const acquire = (i: number): T => i === ordered.length ? operation()
        : withDiskLock(ordered[i], () => acquire(i + 1));
    return acquire(0);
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
