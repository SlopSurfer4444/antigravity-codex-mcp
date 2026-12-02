export class ToolExecutionError extends Error {
    constructor(readonly toolName: string, message: string, cause?: unknown) {
        const causeMsg = cause instanceof Error ? cause.message : '';
        const detail = causeMsg && causeMsg !== message ? ` (${causeMsg})` : '';
        super(`Failed to execute tool "${toolName}": ${message}${detail}`, { cause });
        this.name = 'ToolExecutionError';
    }
}
export class ValidationError extends Error {
    constructor(readonly toolName: string, message: string) {
        super(`Validation failed for tool "${toolName}": ${message}`);
        this.name = 'ValidationError';
    }
}
export function handleError(error: unknown, context: string) {
    if (error instanceof Error) {
        return `Error in ${context}: ${error.message}`;
    }
    return `Error in ${context}: ${String(error)}`;
}

export function errorCode(error: unknown): string {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code;
    return '';
}
