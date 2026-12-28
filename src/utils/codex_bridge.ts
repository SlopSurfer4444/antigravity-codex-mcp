import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorCode, ValidationError } from '../errors.js';
import type { ServiceTier } from '../types.js';
import { windowsPowershell } from './disk_state.js';

const BUILTIN_FAMILY_FALLBACKS = {
    astra: 'gpt-6.2-astra',
    sol: 'gpt-6.2-sol',
    terra: 'gpt-6.1-terra',
    luna: 'gpt-6-luna',
};
type ModelFamily = keyof typeof BUILTIN_FAMILY_FALLBACKS;
type ServiceTierField = typeof SERVICE_TIER_ALIASES[number];
type ServiceTierOptions = Partial<Record<ServiceTierField, string>>;
type TierSelection = { tier: ServiceTier; fromEnv?: boolean };

interface CachedModel {
    slug: string;
    visibility: string;
    priority: number;
    contextWindow: number | null;
    defaultEffort: string | null;
    supportedEfforts: string[];
    inputModalities: unknown[];
    service_tiers?: (Record<string, unknown> & { id: string })[];
    additional_speed_tiers?: string[];
}

interface ModelsCache {
    loaded: boolean;
    path: string;
    fetchedAt: string | null;
    models: CachedModel[];
}

interface CodexTarget {
    command: string;
    prefixArgs?: string[];
    directExe: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isModelFamily(value: string): value is ModelFamily {
    return Object.hasOwn(BUILTIN_FAMILY_FALLBACKS, value);
}

const FAMILY_SLUG_RE = /^gpt-(\d+(?:\.\d+)*)-([a-z][a-z0-9_-]*)$/i;
export const EFFORT_SYNTAX_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
export const DEFAULT_SERVICE_TIER_ENV = 'CODEX_DEFAULT_SERVICE_TIER';
const SERVICE_TIER_ALIASES = ['serviceTier', 'service_tier', 'speed'] as const;
const SERVICE_TIER_VALUES = 'default, standard, fast, priority, ultrafast';
const APPX_RETRY_INTERVAL_MS = 60_000;
let registeredCodexExe: string | undefined;
let nextAppxLookup = 0;

function normalizeServiceTier(value: string): ServiceTier | undefined {
    switch (value.trim().toLowerCase()) {
        case 'default':
        case 'standard':
            return null;
        case 'fast':
        case 'priority':
            return 'priority';
        case 'ultrafast':
            return 'ultrafast';
        default:
            return undefined;
    }
}

export function getDefaultServiceTier() {
    const configured = process.env[DEFAULT_SERVICE_TIER_ENV]?.trim() || null;
    const tier = configured === null ? null : normalizeServiceTier(configured);
    return {
        configured,
        effective: tier ?? null,
        ...(tier === undefined && {
            error: `Invalid ${DEFAULT_SERVICE_TIER_ENV} ${JSON.stringify(configured)}. Expected ${SERVICE_TIER_VALUES}.`,
        }),
    };
}

export function resolveServiceTier(toolName: string, args: ServiceTierOptions, sessionTier?: ServiceTier): TierSelection {
    let tier: ServiceTier = null;
    let source: ServiceTierField | undefined;
    for (const field of SERVICE_TIER_ALIASES) {
        const configured = args[field];
        if (configured === undefined) continue;
        const value = normalizeServiceTier(configured);
        if (value === undefined) {
            throw new ValidationError(toolName, `Invalid ${field} ${JSON.stringify(args[field])}. Expected ${SERVICE_TIER_VALUES}.`);
        }
        if (source && tier !== value) {
            throw new ValidationError(toolName, `Conflicting ${source} and ${field} values. Use one service tier.`);
        }
        tier = value;
        source = field;
    }
    if (source) return { tier };
    if (sessionTier !== undefined) return { tier: sessionTier };

    const defaultTier = getDefaultServiceTier();
    if (defaultTier.error) throw new ValidationError(toolName, defaultTier.error);
    return { tier: defaultTier.effective, fromEnv: true };
}

export function assertServiceTierSupported(
    toolName: string, { tier, fromEnv }: TierSelection, model: string | undefined, cache: ModelsCache, incompatibilityHint = '',
) {
    if (tier === null) return;

    const cachedModel = cache.models.find((entry) => entry.slug === model);
    const tierIds = cachedModel?.service_tiers?.map((entry) => entry.id) ?? cachedModel?.additional_speed_tiers;
    if (tierIds) {
        const tiers = new Set(tierIds.map(normalizeServiceTier).filter((value) => value != null));
        if (!tiers.has(tier)) {
            const supported = [...tiers].map((id) => id === 'priority' ? 'fast (priority)' : id);
            const hint = fromEnv ? ` Tier comes from ${DEFAULT_SERVICE_TIER_ENV}. Pass serviceTier: "default" to disable it for this call.` : incompatibilityHint;
            throw new ValidationError(toolName, `Model "${model}" does not support serviceTier "${tier}". Supported tiers: ${['default/standard', ...supported].join(', ')}.${hint}`);
        }
    }
}

export function getServiceTierArgs(tier: ServiceTier) {
    return tier === null ? [] : ['-c', `service_tier=${tier}`];
}

export function getCodexHomeDir() {
    const envHome = (process.env.CODEX_HOME || '').trim();
    return envHome ? path.resolve(envHome) : path.join(os.homedir(), '.codex');
}

export function resolveCodexExecutable(): CodexTarget | undefined {
    const override = process.env.CODEX_CLI_PATH;
    if (override !== undefined) return isExecutable(override) ? { command: override, directExe: true } : undefined;
    if (process.platform === 'win32') {
        const winApps = 'C:\\Program Files\\WindowsApps';
        try {
            const dirs = fs.readdirSync(winApps)
                .filter((name) => name.startsWith('OpenAI.Codex_'))
                .map((name) => {
                    const exePath = path.join(winApps, name, 'app', 'resources', 'codex.exe');
                    try {
                        const st = fs.statSync(exePath);
                        return st.isFile() ? { exePath, mtimeMs: st.mtimeMs } : null;
                    }
                    catch {
                        return null;
                    }
                })
                .filter((entry) => entry !== null)
                .sort((a, b) => b.mtimeMs - a.mtimeMs);
            if (dirs.length > 0) {
                return { command: dirs[0].exePath, directExe: true };
            }
        }
        catch {
            // Windows can deny listing WindowsApps even for a registered app.
        }
        if (registeredCodexExe && fs.existsSync(registeredCodexExe)) {
            return { command: registeredCodexExe, directExe: true };
        }
        if (Date.now() >= nextAppxLookup) {
            try {
                const installLocation = execFileSync(windowsPowershell, [
                    '-NoProfile', '-NonInteractive', '-Command',
                    'Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation',
                ], { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
                const exePath = isAbsoluteWindowsPath(installLocation) && path.join(installLocation, 'app', 'resources', 'codex.exe');
                if (exePath && fs.statSync(exePath).isFile()) {
                    registeredCodexExe = exePath;
                    return { command: registeredCodexExe, directExe: true };
                }
            }
            catch {
                // Fall through to PATH lookup.
            }
            registeredCodexExe = undefined;
            nextAppxLookup = Date.now() + APPX_RETRY_INTERVAL_MS;
        }
    }
    const target = resolveCodexOnPath(process.env.PATH);
    if (target || process.platform !== 'darwin') return target;
    const command = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
    if (isExecutable(command)) return { command, directExe: true };
}

export function isAbsoluteWindowsPath(directory: string) {
    return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(directory);
}

export function resolveCodexOnPath(searchPath?: string): CodexTarget | undefined {
    const windows = process.platform === 'win32';
    const executable = windows ? 'codex.exe' : 'codex';
    for (const entry of (searchPath ?? '').split(path.delimiter)) {
        const directory = entry.trim().replace(/^"(.*)"$/, '$1');
        if (!path.isAbsolute(directory) || (windows && !isAbsoluteWindowsPath(directory))) continue;
        const candidate = path.join(directory, executable);
        if (isExecutable(candidate, windows)) return { command: candidate, directExe: true };
        if (!windows) continue;

        // npm's launcher is JavaScript. Invoke it directly with Node, even
        // when npm also installs a .cmd shim in this PATH directory.
        const modules = path.basename(directory).toLowerCase() === '.bin'
            ? path.dirname(directory)
            : path.join(directory, 'node_modules');
        const launcher = path.join(modules, '@openai', 'codex', 'bin', 'codex.js');
        if (isExecutable(launcher, true)) return { command: process.execPath, prefixArgs: [launcher], directExe: false };
    }
}

export function isWindowsShim(file: string) {
    return /\.(cmd|bat|ps1)$/i.test(file);
}

export function isExecutable(file: string, windows = process.platform === 'win32') {
    if (!path.isAbsolute(file) || (windows && !isAbsoluteWindowsPath(file)) || isWindowsShim(file)) return false;
    try {
        if (!fs.statSync(file).isFile() || isWindowsShim(fs.realpathSync.native(file))) return false;
        if (!windows) fs.accessSync(file, fs.constants.X_OK);
        return true;
    }
    catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(errorCode(error))) return false;
        throw error;
    }
}

function parseVersionTuple(verStr: string) {
    return verStr.split('.').map((n) => Number.parseInt(n, 10) || 0);
}

function compareVersionDesc(a: number[], b: number[]) {
    const maxLen = Math.max(a.length, b.length);
    for (let i = 0; i < maxLen; i++) {
        const av = a[i] || 0;
        const bv = b[i] || 0;
        if (av !== bv) {
            return bv - av;
        }
    }
    return 0;
}

export function loadCodexModelsCache(): ModelsCache {
    const cachePath = path.join(getCodexHomeDir(), 'models_cache.json');
    try {
        const st = fs.statSync(cachePath);
        if (!st.isFile() || st.size > 8 * 1024 * 1024) {
            return { loaded: false, path: cachePath, fetchedAt: null, models: [] };
        }
        const raw: unknown = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
        const entries: unknown[] = isRecord(raw) && Array.isArray(raw.models) ? raw.models : [];
        const models: CachedModel[] = entries
            .filter((m): m is Record<string, unknown> & { slug: string } =>
                isRecord(m) && typeof m.slug === 'string' && !!m.slug.trim())
            .map((m) => ({
                slug: m.slug.trim(),
                visibility: String(m.visibility || ''),
                priority: typeof m.priority === 'number' ? m.priority : 999,
                contextWindow: typeof m.context_window === 'number' ? m.context_window : null,
                defaultEffort: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : null,
                supportedEfforts: Array.isArray(m.supported_reasoning_levels)
                    ? m.supported_reasoning_levels
                        .map((x: unknown) => (isRecord(x) && typeof x.effort === 'string' ? x.effort.trim().toLowerCase() : ''))
                        .filter(Boolean)
                    : [],
                inputModalities: Array.isArray(m.input_modalities) ? m.input_modalities : [],
                service_tiers: Array.isArray(m.service_tiers)
                    ? m.service_tiers.filter((tier: unknown): tier is Record<string, unknown> & { id: string } =>
                        isRecord(tier) && typeof tier.id === 'string')
                    : undefined,
                additional_speed_tiers: Array.isArray(m.additional_speed_tiers)
                    ? m.additional_speed_tiers.filter((tier: unknown): tier is string => typeof tier === 'string')
                    : undefined,
            }));
        return {
            loaded: true,
            path: cachePath,
            fetchedAt: isRecord(raw) && typeof raw.fetched_at === 'string' ? raw.fetched_at : null,
            models,
        };
    }
    catch {
        return { loaded: false, path: cachePath, fetchedAt: null, models: [] };
    }
}

export function resolveLatestFamilySlug(family: string, cache = loadCodexModelsCache()) {
    const fam = String(family || '').trim().toLowerCase();
    if (!fam) {
        return null;
    }
    const candidates = cache.models
        .filter((m) => m.visibility === 'list')
        .map((m) => {
            const match = FAMILY_SLUG_RE.exec(m.slug);
            if (!match || match[2].toLowerCase() !== fam) {
                return null;
            }
            return { ...m, version: parseVersionTuple(match[1]) };
        })
        .filter((candidate) => candidate !== null)
        .sort((a, b) => {
            const vc = compareVersionDesc(a.version, b.version);
            if (vc !== 0) return vc;
            if (a.priority !== b.priority) return a.priority - b.priority;
            return b.slug.localeCompare(a.slug);
        });
    if (candidates.length > 0) {
        return candidates[0].slug;
    }
    return isModelFamily(fam) ? BUILTIN_FAMILY_FALLBACKS[fam] : null;
}

export function resolveEffectiveAliases(cache = loadCodexModelsCache()) {
    const aliases = { ...BUILTIN_FAMILY_FALLBACKS };
    for (const family of Object.keys(aliases)) {
        if (isModelFamily(family)) aliases[family] = resolveLatestFamilySlug(family, cache) ?? aliases[family];
    }
    return aliases;
}

export function resolveModelSelection(requestedModel: string | undefined, fallbackFamily: ModelFamily = 'sol', cache = loadCodexModelsCache()) {
    const raw = (requestedModel || '').trim();
    if (!raw) {
        const envDefault = (process.env.CODEX_DEFAULT_MODEL || '').trim();
        if (envDefault && fallbackFamily === 'sol') {
            const lowerEnv = envDefault.toLowerCase();
            return isModelFamily(lowerEnv)
                ? resolveLatestFamilySlug(lowerEnv, cache) ?? BUILTIN_FAMILY_FALLBACKS[lowerEnv]
                : envDefault;
        }
        return resolveLatestFamilySlug(fallbackFamily, cache) ?? BUILTIN_FAMILY_FALLBACKS[fallbackFamily];
    }
    const lower = raw.toLowerCase();
    if (isModelFamily(lower)) {
        return resolveLatestFamilySlug(lower, cache) ?? BUILTIN_FAMILY_FALLBACKS[lower];
    }
    return raw;
}

export function normalizeEffort(
    args: { reasoningEffort?: string; reasoning_effort?: string },
    defaultEffort?: string,
    toolName = 'codex',
) {
    if (args?.reasoningEffort !== undefined && args?.reasoning_effort !== undefined
        && args.reasoningEffort.toLowerCase() !== args.reasoning_effort.toLowerCase()) {
        throw new ValidationError(toolName, 'Conflicting reasoningEffort and reasoning_effort values. Use one reasoning effort.');
    }
    const raw = args?.reasoningEffort ?? args?.reasoning_effort ?? defaultEffort;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return undefined;
    }
    const cleaned = String(raw).trim().toLowerCase();
    if (!EFFORT_SYNTAX_RE.test(cleaned)) {
        throw new Error(`Invalid reasoningEffort "${raw}". Expected alphanumeric effort name like low, medium, high, xhigh, max, ultra.`);
    }
    return cleaned;
}

export function getDisableHostMcpArgs() {
    const args = ['-c', 'mcp_servers={}'];
    const cfgPath = path.join(getCodexHomeDir(), 'config.toml');
    try {
        const text = fs.readFileSync(cfgPath, 'utf-8');
        const seen = new Set();
        const re = /^\s*\[\s*mcp_servers\.([A-Za-z0-9_-]+|"[^"]+"|'[^']+')\s*\]/gm;
        let match;
        while ((match = re.exec(text)) !== null) {
            const key = match[1].trim();
            if (key && !seen.has(key)) {
                seen.add(key);
                args.push('-c', `mcp_servers.${key}.enabled=false`);
            }
        }
    }
    catch {
        // config.toml missing or unreadable — mcp_servers={} still applied
    }
    return args;
}
