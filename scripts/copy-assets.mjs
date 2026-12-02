import { copyFile, mkdir } from 'node:fs/promises';

const source = new URL('../src/utils/stop-process-tree.ps1', import.meta.url);
const target = new URL('../dist/utils/stop-process-tree.ps1', import.meta.url);

await mkdir(new URL('.', target), { recursive: true });
await copyFile(source, target);
