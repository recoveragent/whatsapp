import { describe, expect, it } from 'vitest';
import { readBulkJsonlBatch } from './bulk-customer-jsonl';

const rows = [
  { id: 'gid://shopify/Customer/1', firstName: 'Zoë' },
  { id: 'gid://shopify/Customer/2', firstName: '明' },
  { id: 'gid://shopify/Customer/3', firstName: 'A' },
];
const file = Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
function response(bytes: Uint8Array, status = 200, headers: Record<string, string> = {}) {
  return new Response(Uint8Array.from(bytes).buffer, { status, headers });
}
describe('Shopify bulk JSONL checkpoints', () => {
  it('resumes at byte boundaries with multibyte names and range responses', async () => {
    const first = await readBulkJsonlBatch(response(file), 0, file.length, 2);
    expect(first.records).toEqual(rows.slice(0, 2));
    expect(first.complete).toBe(false);
    const rest = await readBulkJsonlBatch(response(file.subarray(first.nextOffset), 206, { 'content-range': `bytes ${first.nextOffset}-${file.length - 1}/${file.length}` }), first.nextOffset, file.length, 2);
    expect(rest.records).toEqual(rows.slice(2));
    expect(rest.complete).toBe(true);
    expect(rest.nextOffset).toBe(file.length);
  });
  it('safely falls back when a server ignores Range', async () => {
    const first = await readBulkJsonlBatch(response(file), 0, file.length, 1);
    const next = await readBulkJsonlBatch(response(file), first.nextOffset, file.length, 5);
    expect(next.records).toEqual(rows.slice(1));
    expect(next.complete).toBe(true);
  });
  it('rejects truncated exports and incorrect ranges', async () => {
    await expect(readBulkJsonlBatch(response(file.subarray(0, 5)), 0, file.length)).rejects.toThrow();
    await expect(readBulkJsonlBatch(response(file, 206, { 'content-range': `bytes 0-${file.length - 1}/${file.length}` }), 1, file.length)).rejects.toThrow('range');
  });
  it('rejects non-customer and malformed records', async () => {
    for (const payload of ['{}\n', '{bad}\n']) {
      const bytes = Buffer.from(payload);
      await expect(readBulkJsonlBatch(response(bytes), 0, bytes.length)).rejects.toThrow();
    }
  });
});
