// Clearing file for a closed batch: POSSIM-CLR v1, fixed width, 120 characters per record.
//
//   H  header        file id, merchant, terminal, batch no, created (UTC)
//   D  detail        one per settled item (SALE debit / REFUND credit)
//   T  trailer       one per currency: counts and debit / credit / net totals
//   F  file trailer  record count (all records, H and F included) and hash total (sum of
//                    every detail amount, minor units)
//
// PCI simplification: a real clearing record carries the full PAN. The simulator never stores
// it, so DE2 here is the truncated 6/4 PAN from the stored 0100.

const RECORD_LENGTH = 120;

const pad = (v, n) => String(v === null || v === undefined ? '' : v).padEnd(n, ' ').slice(0, n);
const num = (v, n) => String(v).padStart(n, '0').slice(-n);

// YYYYMMDDhhmmss in UTC
function utcStamp(iso) {
  return new Date(iso).toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

function record(parts) {
  const line = parts.join('');
  if (line.length > RECORD_LENGTH) throw new Error(`clearing record too long (${line.length})`);
  return line.padEnd(RECORD_LENGTH, ' ');
}

// batch: { id, merchant_id, terminal_id, batch_no, closed_at }
// items: [{ item_type, transaction_id, pan, card_brand, currency, amount_minor, auth_code, rrn, item_time }]
// totals: [{ currency, sale_count, sale_minor, refund_count, refund_minor, net_minor }]
function buildClearingFile(batch, items, totals) {
  const fileId = `CLR${utcStamp(batch.closed_at)}${num(batch.batch_no, 4)}`;
  const lines = [];
  lines.push(record([
    'H', pad('POSSIM-CLR', 10), pad('01', 2), pad(fileId, 21), pad(batch.merchant_id, 15),
    pad(batch.terminal_id, 8), num(batch.batch_no, 6), utcStamp(batch.closed_at)
  ]));
  for (const it of items) {
    lines.push(record([
      'D', pad(it.item_type === 'refund' ? 'REFUND' : 'SALE', 6), pad(it.transaction_id, 36),
      pad(it.pan, 19), pad(it.card_brand, 10), pad(it.currency, 3), num(it.amount_minor, 12),
      it.item_type === 'refund' ? 'C' : 'D', pad(it.auth_code ? String(it.auth_code).slice(-6) : '', 6),
      pad(it.rrn, 12), utcStamp(it.item_time)
    ]));
  }
  for (const t of totals) {
    lines.push(record([
      'T', pad(t.currency, 3), num(t.sale_count, 8), num(t.sale_minor, 16), num(t.refund_count, 8),
      num(t.refund_minor, 16), t.net_minor >= 0 ? 'C' : 'D', num(Math.abs(t.net_minor), 16)
    ]));
  }
  const hashTotal = items.reduce((sum, it) => sum + it.amount_minor, 0);
  lines.push(record(['F', num(lines.length + 1, 8), num(items.length, 8), num(hashTotal, 18)]));
  return { file_id: fileId, content: lines.join('\n') + '\n', record_count: lines.length, hash_total_minor: hashTotal };
}

// Parse a POSSIM-CLR v1 file back into records (used by tests and the lab's verify).
function parseClearingFile(content) {
  const lines = content.split('\n').filter((l) => l.length > 0);
  const out = { header: null, details: [], trailers: [], file_trailer: null, bad_lengths: [] };
  lines.forEach((l, i) => {
    if (l.length !== RECORD_LENGTH) out.bad_lengths.push(i + 1);
    const type = l[0];
    if (type === 'H') {
      out.header = { format: l.slice(1, 11).trim(), version: l.slice(11, 13), file_id: l.slice(13, 34).trim(),
        merchant_id: l.slice(34, 49).trim(), terminal_id: l.slice(49, 57).trim(), batch_no: Number(l.slice(57, 63)), created: l.slice(63, 77) };
    } else if (type === 'D') {
      out.details.push({ item_type: l.slice(1, 7).trim(), transaction_id: l.slice(7, 43).trim(), pan: l.slice(43, 62).trim(),
        card_brand: l.slice(62, 72).trim(), currency: l.slice(72, 75), amount_minor: Number(l.slice(75, 87)), sign: l[87],
        auth_code: l.slice(88, 94).trim(), rrn: l.slice(94, 106).trim(), time: l.slice(106, 120) });
    } else if (type === 'T') {
      out.trailers.push({ currency: l.slice(1, 4), sale_count: Number(l.slice(4, 12)), sale_minor: Number(l.slice(12, 28)),
        refund_count: Number(l.slice(28, 36)), refund_minor: Number(l.slice(36, 52)),
        net_minor: (l[52] === 'D' ? -1 : 1) * Number(l.slice(53, 69)) });
    } else if (type === 'F') {
      out.file_trailer = { record_count: Number(l.slice(1, 9)), detail_count: Number(l.slice(9, 17)), hash_total_minor: Number(l.slice(17, 35)) };
    }
  });
  out.record_count = lines.length;
  return out;
}

module.exports = { buildClearingFile, parseClearingFile, RECORD_LENGTH };
