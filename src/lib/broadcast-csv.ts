/** Parse broadcast audience rows and retain their uploaded column values.
 * Duplicate phone numbers keep the first row, using the shared normalized key.
 */

import { dedupeByPhone } from '@/lib/contacts/dedupe';


/** The shape the wizard hands to `createAndSendBroadcast`. */
export interface BroadcastCsvContact {
  phone: string;
  name?: string;
  columns?: Record<string, string>;
}

export type BroadcastCsvError =
  /** No `phone` header — the one column we can't work without. */
  | 'missing_phone_column'
  /** Header was fine, but not one row carried a usable number. */
  | 'no_valid_rows';

export type ParseBroadcastCsvResult =
  | {
      ok: true;
      contacts: BroadcastCsvContact[];
      /** Rows dropped as same-number repeats (or as blank numbers). */
      duplicates: number;
    }
  | { ok: false; error: BroadcastCsvError };

/** Read CSV records, including quoted commas, quotes and line breaks. */
function csvRecords(text: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) {
      row.push(cell); cell = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); records.push(row); row = []; cell = '';
    } else cell += char;
  }
  if (cell || row.length) { row.push(cell); records.push(row); }
  return records;
}

export function parseBroadcastCsv(text: string): ParseBroadcastCsvResult {
  const [header = [], ...records] = csvRecords(text.replace(/^\uFEFF/, ''));
  const headers = header.map((value) => value.trim());
  const phoneIndex = headers.findIndex((value) => value.toLowerCase() === 'phone');
  if (phoneIndex < 0) return { ok: false, error: 'missing_phone_column' };
  const nameIndex = headers.findIndex((value) => value.toLowerCase() === 'name');
  const rows = records.map((values) => {
    const columns = Object.fromEntries(headers.flatMap((header, i) =>
      header ? [[header, (values[i] ?? '').trim()]] : []
    ));
    const phone = (values[phoneIndex] ?? '').trim();
    const name = nameIndex < 0 ? '' : (values[nameIndex] ?? '').trim();
    return { phone, ...(name ? { name } : {}), columns };
  }).filter((row) => row.phone);
  const { unique, duplicates } = dedupeByPhone(rows);
  if (!unique.length) return { ok: false, error: 'no_valid_rows' };
  return { ok: true, contacts: unique, duplicates };
}
