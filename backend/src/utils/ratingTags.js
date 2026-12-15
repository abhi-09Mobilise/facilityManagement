// Feedback quick-tags: free-form but de-duplicated.
//
// Users can pick an existing tag or type a new one. To keep the dashboard's
// "Most mentioned" count meaningful, tags are:
//   • normalised  - trimmed, inner whitespace collapsed, max TAG_MAX_LEN chars
//   • keyed       - compared case-insensitively ("food not good" == "Food Not Good")
//   • canonical   - when a tenant already uses a tag with the same key, the
//                   stored spelling is the one already in use, so one tag
//                   never appears twice with different casing
//
// Suggestions come from the tenant's own ratings (facility_ratings.tags),
// topped up with STARTER_TAGS so a brand-new tenant still sees sensible
// choices. No extra table: the ratings themselves are the tag master.

const { query } = require('../db/pool');

const TAG_MAX_LEN = 30;
const TAGS_PER_RATING = 10;
// Recent ratings scanned to build the tenant's tag list (plenty for counts).
const SCAN_LIMIT = 5000;

// Shown to everyone until a tenant's own tags take over (count 0 = starter).
const STARTER_TAGS = [
  'Quiet', 'Clean & ready', 'Great Wi-Fi', 'Spacious', 'Comfortable', 'Natural light',
  'Wi-Fi drops', 'AC too cold', 'Noisy', 'Cleanliness', 'Booking overlap', 'Easy QR check-in',
  // Pantry orders placed during a booking are rated through the same form.
  'Good food', 'Food not good',
];

function normalizeTag(raw) {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, TAG_MAX_LEN).trim();
}

function keyOf(tag) {
  return normalizeTag(tag).toLowerCase();
}

function parseTagsJson(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); return Array.isArray(p) ? p : []; } catch { return []; }
  }
  return [];
}

/**
 * The tenant's tags with usage counts, most used first. Starter tags that the
 * tenant has not used yet are appended with count 0.
 * @returns {Promise<Map<string, {tag: string, count: number}>>} keyed by keyOf(tag)
 */
async function loadTenantTags(tenantId) {
  const byKey = new Map(); // key -> { spellings: Map(spelling -> n), count }
  if (tenantId) {
    const rows = await query(
      'SELECT tags FROM `facility_ratings` WHERE tenant_id = ? AND tags IS NOT NULL ' +
      ' ORDER BY created_at DESC LIMIT ' + SCAN_LIMIT,
      [tenantId]
    );
    for (const row of rows) {
      for (const raw of parseTagsJson(row.tags)) {
        const tag = normalizeTag(raw);
        if (!tag) continue;
        const key = tag.toLowerCase();
        let e = byKey.get(key);
        if (!e) { e = { spellings: new Map(), count: 0 }; byKey.set(key, e); }
        e.spellings.set(tag, (e.spellings.get(tag) || 0) + 1);
        e.count++;
      }
    }
  }
  const out = new Map();
  for (const [key, e] of byKey) {
    // Canonical spelling = the one used most often.
    let best = ''; let bestN = 0;
    for (const [sp, n] of e.spellings) if (n > bestN) { best = sp; bestN = n; }
    out.set(key, { tag: best, count: e.count });
  }
  for (const t of STARTER_TAGS) {
    const key = t.toLowerCase();
    if (!out.has(key)) out.set(key, { tag: t, count: 0 });
  }
  return out;
}

/**
 * Tag suggestions for an input box. Empty q -> the tenant's top tags (the
 * "quick chips"). Otherwise case-insensitive match, prefix matches first,
 * then by usage.
 */
async function suggest(tenantId, q, limit) {
  const all = [...(await loadTenantTags(tenantId)).values()];
  const needle = keyOf(q || '');
  const max = Math.min(Math.max(Number(limit) || 12, 1), 50);
  const rank = (x) => {
    if (!needle) return 0;
    const k = x.tag.toLowerCase();
    if (k === needle) return 0;
    if (k.startsWith(needle)) return 1;
    if (k.includes(needle)) return 2;
    return 3;
  };
  return all
    .map((x) => ({ ...x, r: rank(x) }))
    .filter((x) => x.r < 3)
    .sort((a, b) => a.r - b.r || b.count - a.count || a.tag.localeCompare(b.tag))
    .slice(0, max)
    .map((x) => ({ tag: x.tag, count: x.count }));
}

/**
 * Clean a submitted tag list: normalise, drop empties, de-duplicate by key,
 * cap at TAGS_PER_RATING, and align each tag to the tenant's existing
 * spelling when one exists. Returns [] when nothing usable remains.
 */
async function sanitizeTags(rawTags, tenantId) {
  if (!Array.isArray(rawTags) || rawTags.length === 0) return [];
  const existing = await loadTenantTags(tenantId);
  const seen = new Set();
  const out = [];
  for (const raw of rawTags) {
    const tag = normalizeTag(raw);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const known = existing.get(key);
    out.push(known ? known.tag : tag);
    if (out.length >= TAGS_PER_RATING) break;
  }
  return out;
}

function tagsToJson(tags) {
  return Array.isArray(tags) && tags.length > 0 ? JSON.stringify(tags) : null;
}

module.exports = {
  STARTER_TAGS, TAG_MAX_LEN, TAGS_PER_RATING,
  normalizeTag, keyOf, parseTagsJson, loadTenantTags, suggest, sanitizeTags, tagsToJson,
};
