import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

export const MAX_RESULT_BYTES = 10 * 1024 * 1024;
export const MAX_ERROR_BYTES = 256 * 1024;
const MAX_JSON_LINE_BYTES = 12 * 1024 * 1024;

function callbackVariants(uri?: string) {
    if (!uri) return [];
    const escape = (value: string) => JSON.stringify(value).slice(1, -1);
    return [...new Set([uri, escape(uri), escape(escape(uri))])].sort((a, b) => b.length - a.length);
}

export function redactCallback(text: string, uri?: string) {
    for (const value of callbackVariants(uri)) text = text.replaceAll(value, '[redacted callback URI]');
    return text;
}

export function redactCallbackStream(uri: string | undefined, write: (chunk: Buffer | string) => void) {
    const variants = callbackVariants(uri);
    if (!variants.length) return { push: write, end() {} };
    const decoder = new StringDecoder('utf8');
    let remaining = '';
    function consume(chunk: string, final: boolean) {
        const text = remaining + chunk;
        let boundary = text.length;
        if (!final) {
            for (const value of variants) {
                const start = Math.max(0, text.length - value.length + 1);
                for (let index = text.indexOf(value[0], start); index >= 0 && index < boundary; index = text.indexOf(value[0], index + 1)) {
                    if (value.startsWith(text.slice(index))) {
                        boundary = index;
                        break;
                    }
                }
            }
        }
        if (/[\uDC00-\uDFFF]/.test(text[boundary] ?? '')) boundary--;
        let offset = 0;
        let safe = '';
        while (offset < boundary) {
            let next = boundary;
            let length = 0;
            for (const value of variants) {
                const index = text.indexOf(value, offset);
                if (index >= 0 && index < next) {
                    next = index;
                    length = value.length;
                }
            }
            safe += text.slice(offset, next);
            if (length) safe += '[redacted callback URI]';
            offset = next + length;
        }
        remaining = text.slice(offset);
        if (safe) write(safe);
    }
    return {
        push(chunk: Buffer) { consume(decoder.write(chunk), false); },
        end() { consume(decoder.end(), true); },
    };
}

export function readLogPrefix(file: string, limit: number) {
    const fd = fs.openSync(file, 'r');
    try {
        const size = fs.fstatSync(fd).size;
        const bytes = Buffer.allocUnsafe(Math.min(size, limit));
        const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
        return { text: new StringDecoder('utf8').write(bytes.subarray(0, count)), truncated: size > count };
    }
    finally {
        fs.closeSync(fd);
    }
}

// A single malformed or oversized JSONL event must not grow the parser buffer.
export async function* readJsonLines(file: string): AsyncGenerator<string | null> {
    let parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of fs.createReadStream(file) as AsyncIterable<Buffer>) {
        let from = 0;
        while (from < chunk.length) {
            const newline = chunk.indexOf(10, from);
            const to = newline === -1 ? chunk.length : newline;
            size += to - from;
            if (size <= MAX_JSON_LINE_BYTES) parts.push(chunk.subarray(from, to));
            else parts.length = 0;
            if (newline === -1) break;
            yield size > MAX_JSON_LINE_BYTES ? null : Buffer.concat(parts, size).toString('utf8');
            parts = [];
            size = 0;
            from = newline + 1;
        }
    }
    if (size) yield size > MAX_JSON_LINE_BYTES ? null : Buffer.concat(parts, size).toString('utf8');
}

function jsonBytes(text: string) {
    return Buffer.byteLength(JSON.stringify(text)) - 2;
}

export function limitLogText(text: string, limit: number, file: string, truncated = false) {
    if (!truncated && jsonBytes(text) <= limit) return text;
    const marker = `\n[Output truncated. Full log: ${file}]`;
    const budget = limit - jsonBytes(marker);
    if (jsonBytes(text) <= budget) return text + marker;
    let end = 0;
    let used = 0;
    while (used < budget && end < text.length) {
        let next = Math.min(end + 4096, text.length);
        if (/[\uDC00-\uDFFF]/.test(text[next] ?? '')) next--;
        const size = jsonBytes(text.slice(end, next));
        if (used + size > budget) break;
        used += size;
        end = next;
    }
    // At most one 4 KiB segment remains, preserving full Unicode characters.
    for (const char of text.slice(end, end + 4098)) {
        used += jsonBytes(char);
        if (used > budget) break;
        end += char.length;
    }
    return text.slice(0, end) + marker;
}

export const MAX_AGY_RESULT_BYTES = 3 * 1024 * 1024;
export const MCP_MAX_TRANSPORT_BYTES = 9_500_000;

export function jobResult<T extends Record<string, unknown>>(payload: T) {
    const { result, structuredOutput, ...metadata } = payload;
    return {
        content: [{ type: 'text' as const, text: JSON.stringify(payload), _meta: metadata }],
        structuredContent: payload,
    };
}

export function rpcEnvelopeBytes(result: unknown, id: number | string) {
    return Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id, result })) + 1;
}

export function mcpEnvelopeBytes(payload: Record<string, unknown>, id: number | string = Number.MAX_SAFE_INTEGER) {
    return rpcEnvelopeBytes(jobResult(payload), id);
}
