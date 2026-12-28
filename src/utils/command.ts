import { resolveCodexExecutable } from './codex_bridge.js';

export function prepareCodexCommand(args: string[]) {
    const target = resolveCodexExecutable();
    if (!target) throw new Error('Codex CLI was not found. Check CODEX_CLI_PATH or PATH.');
    return { executable: target.command, args: [...(target.prefixArgs ?? []), ...args], shell: false as const };
}
