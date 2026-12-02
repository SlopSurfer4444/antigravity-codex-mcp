import { resolveCodexExecutable } from './codex_bridge.js';

export function prepareCodexCommand(args: string[]) {
    const target = resolveCodexExecutable();
    if (!target) throw new Error('Codex CLI was not found in AppX or in an absolute PATH directory');
    return { executable: target.command, args: [...(target.prefixArgs ?? []), ...args], shell: false as const };
}
