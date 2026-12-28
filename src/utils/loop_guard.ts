import { ValidationError } from '../errors.js';

export function checkBridgeDepth(tool: string, requested?: number) {
    const current = process.env.BRIDGE_DEPTH || '0';
    const max = process.env.BRIDGE_MAX_DEPTH || '1';
    if (!/^\d+$/.test(current)) throw new ValidationError(tool, 'Invalid BRIDGE_DEPTH');
    if (!/^\d+$/.test(max) || Number(max) < 1 || Number(max) > 4) {
        throw new ValidationError(tool, 'BRIDGE_MAX_DEPTH must be an integer from 1 to 4');
    }
    const next = requested === undefined ? Number(current) + 1 : requested;
    if (!Number.isSafeInteger(next) || next <= Number(current) || next > Number(max)) {
        throw new ValidationError(tool, 'BRIDGE_DEPTH limit reached or invalid job bridgeDepth (BRIDGE_MAX_DEPTH=' + max + ')');
    }
    return next;
}

export function sanitizeChildEnv(env: NodeJS.ProcessEnv) {
    return Object.fromEntries(Object.entries(env).filter(([key]) =>
        !/^(CODEX_MCP_CALLBACK_URI|CODEX_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY)$/i.test(key)));
}

export function setEnvKeyCaseInsensitive(env: NodeJS.ProcessEnv, key: string, value: string) {
    for (const name of Object.keys(env)) {
        if (name.toUpperCase() === key.toUpperCase()) delete env[name];
    }
    env[key] = value;
}
