/**
 * Read a bounded batch of a Shopify bulk JSONL export. Offsets are byte
 * offsets at complete line boundaries, never decoded character offsets.
 */
export interface BulkJsonlBatch {
  records: Record<string, unknown>[];
  nextOffset: number;
  complete: boolean;
}

export async function readBulkJsonlBatch(
  response: Response,
  offset: number,
  expectedSize: number,
  maxRecords = 100,
): Promise<BulkJsonlBatch> {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(expectedSize) || offset < 0 || offset > expectedSize || maxRecords < 1 || !Number.isSafeInteger(maxRecords)) {
    throw new Error('Invalid bulk export checkpoint');
  }
  if (offset === expectedSize) return { records: [], nextOffset: offset, complete: true };
  if (!response.ok || !response.body) throw new Error('Shopify bulk export is unavailable');
  const encoding = response.headers.get('content-encoding');
  if (encoding && encoding.toLowerCase() !== 'identity') throw new Error('Compressed bulk export cannot be resumed safely');
  let skip = offset;
  if (response.status === 206) {
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    if (!range || Number(range[1]) !== offset || Number(range[3]) !== expectedSize || Number(range[2]) < offset || Number(range[2]) >= expectedSize) {
      throw new Error('Invalid Shopify bulk export range');
    }
    skip = 0;
  } else if (response.status !== 200) throw new Error('Unexpected Shopify bulk export response');

  const reader = response.body.getReader();
  const records: Record<string, unknown>[] = [];
  let buffer = Buffer.alloc(0);
  let nextOffset = offset;
  let complete = false;
  const decode = (bytes: Buffer) => {
    if (bytes.length > 1_048_576) throw new Error('Shopify bulk export record is too large');
    let value: unknown;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { throw new Error('Invalid Shopify bulk export record'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !/^gid:\/\/shopify\/Customer\/\d+$/.test(String((value as { id?: unknown }).id ?? ''))) {
      throw new Error('Unexpected Shopify bulk export record');
    }
    records.push(value as Record<string, unknown>);
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        if (skip) throw new Error('Shopify bulk export ended before checkpoint');
        if (buffer.length) { decode(buffer); nextOffset += buffer.length; buffer = Buffer.alloc(0); }
        if (nextOffset !== expectedSize) throw new Error('Shopify bulk export ended prematurely');
        complete = true;
        break;
      }
      let chunk = Buffer.from(value);
      if (skip) {
        const consumed = Math.min(skip, chunk.length);
        skip -= consumed;
        chunk = chunk.subarray(consumed);
      }
      if (!chunk.length) continue;
      buffer = Buffer.concat([buffer, chunk]);
      let newline: number;
      while ((newline = buffer.indexOf(10)) >= 0) {
        const line = buffer.subarray(0, newline);
        if (line.length) decode(line);
        nextOffset += newline + 1;
        buffer = buffer.subarray(newline + 1);
        if (records.length >= maxRecords) {
          complete = nextOffset === expectedSize;
          return { records, nextOffset, complete };
        }
      }
      if (buffer.length > 1_048_576) throw new Error('Shopify bulk export record is too large');
    }
    return { records, nextOffset, complete };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
