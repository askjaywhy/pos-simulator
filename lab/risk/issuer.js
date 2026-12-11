// Issuer sync (C1): push card blocks and releases from the risk service to the authorization
// host (the POS simulator), so a blocked card is declined 59 at authorization instead of only
// being flagged afterwards by BLOCKED_CARD_ACTIVITY.
//
// The risk service only sees masked cards (last 4), so it names the card by a transaction the
// card made; the simulator resolves that to its PAN token. Best-effort, after the risk DB commit:
// the outcome is recorded on the block (issuer_sync), and BLOCKED_CARD_ACTIVITY stays as the
// detective control if a sync fails (eventual consistency between two systems of record).

const DEFAULT_TIMEOUT_MS = Number(process.env.ISSUER_TIMEOUT_MS || 3000);

function makeIssuer({ baseUrl = process.env.POS_API || null, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  async function post(path, body) {
    const res = await fetchImpl(baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }
  const failed = (r) => `failed: HTTP ${r.status}${r.data && r.data.error ? ` ${r.data.error}` : ''}`;

  // -> { issuer_sync, issuer_block_id }
  async function block({ transactionId, reason, source }) {
    if (!baseUrl) return { issuer_sync: 'skipped: POS_API not configured', issuer_block_id: null };
    if (!transactionId) return { issuer_sync: 'skipped: no transaction seen for this card', issuer_block_id: null };
    try {
      const r = await post('/cards/blocks', { transaction_id: transactionId, reason, source });
      if (r.status === 201) return { issuer_sync: 'synced', issuer_block_id: r.data.block_id };
      // Already blocked at the issuer (e.g. a release that never reached it): adopt that block
      if (r.status === 409 && r.data.block_id) return { issuer_sync: 'synced (already blocked at issuer)', issuer_block_id: r.data.block_id };
      return { issuer_sync: failed(r), issuer_block_id: null };
    } catch (err) {
      return { issuer_sync: `failed: ${err.message}`, issuer_block_id: null };
    }
  }

  // -> issuer_release text
  async function release(issuerBlockId, by) {
    if (!issuerBlockId) return 'skipped: block was never synced';
    if (!baseUrl) return 'skipped: POS_API not configured';
    try {
      const r = await post(`/cards/blocks/${encodeURIComponent(issuerBlockId)}/release`, { released_by: by });
      if (r.status === 200) return 'released';
      if (r.status === 409) return 'released (already released at issuer)';
      if (r.status === 404) return 'skipped: issuer no longer has the block (simulator restarted or reset)';
      return failed(r);
    } catch (err) {
      return `failed: ${err.message}`;
    }
  }

  return { block, release };
}

module.exports = { makeIssuer };
