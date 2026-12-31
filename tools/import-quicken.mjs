#!/usr/bin/env node
/**
 * Fold a Quicken MCP pull into the Simplifi export.
 *
 *   npm run finance:quicken -- finance-private/quicken/transactions-since-2026-09-20.json
 *   npm run finance:quicken -- <file> --dry-run     # report only, write nothing
 *
 * The Quicken connector's `transactions_since` tool returns the same rows the
 * Simplifi CSV export does, as JSON. Rather than teach the ledger a second
 * dialect, this turns the new rows into export rows and adds them to
 * `transactions.csv`, so everything downstream — payee cleanup, category fixes,
 * ids, dedupe — runs exactly as it does for a hand-downloaded export. Follow it
 * with `npm run finance:import`.
 *
 * Three things the connector does that the export does not, each handled here:
 *
 *  - It returns *unaccepted scheduled transactions*: reminders Simplifi expected
 *    to see and never matched to anything at the bank — a paycheque at an amount
 *    that changed, bills for a house since sold. They are not money.
 *    `get_transaction_details` refuses them with `unsupported_transaction`, and
 *    that refusal is the only reliable way to tell — so the pull records it per
 *    id in `scheduled-check.json`.
 *  - A reminder that *did* match keeps the reminder's name even when Simplifi
 *    matched it to something unrelated of the same amount: a standing savings
 *    transfer that is really a payment to a person. Where the bank's own
 *    description shares no word with the label, the bank's description wins.
 *  - Categories arrive as a leaf name ("Gas & Electric"), where the export has
 *    the full path ("Utilities:Gas & Electric"). `categories.json` maps them.
 *
 * It does not carry the export's Exclusion column for ordinary category rows.
 * Transfers are excluded as before; everything else comes in as not excluded,
 * and anything that should not count is handled by a rule in `config.json` →
 * `categoryFixes`, where it can be read.
 */

import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import path from 'node:path';

import { parseCsv, parseDate } from './finance/parse.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'finance-private');
const QDIR = path.join(SRC, 'quicken');
const config = JSON.parse(readFileSync(path.join(SRC, 'config.json'), 'utf8'));
const CSV = path.join(SRC, config.sources.simplifi);

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const file = argv.find((a) => !a.startsWith('-'));
if (!file || !existsSync(file)) {
  console.error('\n  Pass the JSON saved from a Quicken transactions_since pull.\n');
  process.exit(1);
}

const readJson = (p, fallback) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback);
const pulled = JSON.parse(readFileSync(file, 'utf8'));
const categories = readJson(path.join(QDIR, 'categories.json'), {});
const scheduled = readJson(path.join(QDIR, 'scheduled-check.json'), {});

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const exportDate = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
};
const cents = (n) => Math.round(Number(n) * 100);
const dayNumber = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const words = (s) => new Set((s ?? '').toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/)
  .filter((w) => w.length > 2));

/** Simplifi's own ids for the two pseudo-categories a transfer can carry. */
const ADJUSTMENT_NAMES = { 0: 'Balance Adjustment', 2: 'Transfer', 3: 'Credit Card Payment' };

function toExportRow(t) {
  let payee = t.payee;
  let category;
  let excluded = false;
  let relabelled = null;

  if (t.coaType === 'ACCOUNT') {
    category = t.coaName; excluded = true;
  } else if (t.coaType === 'BALANCE_ADJUSTMENT') {
    category = ADJUSTMENT_NAMES[t.coaId] ?? 'Transfer'; excluded = true;
  } else if (t.coaType === 'UNCATEGORIZED') {
    category = 'Uncategorized';
  } else {
    category = categories[t.coaId] ?? t.coaName;
  }

  // A matched reminder whose bank description names something else entirely.
  const check = scheduled[t.id];
  if (check?.status === 'matched' && check.bankPayee) {
    const label = words(t.payee);
    const bank = words(check.bankPayee);
    if (![...label].some((w) => bank.has(w))) {
      relabelled = { from: t.payee, to: check.bankPayee, category };
      payee = check.bankPayee;
      category = 'Uncategorized';
    }
  }

  return {
    date: t.date, account: t.accountName, payee, category, excluded,
    amount: Number(t.amount), relabelled, id: t.id,
  };
}

// ── What the export already holds ───────────────────────────────────────────

const text = readFileSync(CSV, 'utf8');
const existing = parseCsv(text);
const header = existing[0].map((h) => h.trim());
const col = Object.fromEntries(header.map((h, i) => [h, i]));
const have = [];
let boundary = '0000-00-00';
for (const r of existing.slice(1)) {
  if (!r[col.Date]) continue;
  const date = parseDate(r[col.Date]);
  if (date > boundary) boundary = date;
  have.push({
    date, account: r[col.Account].trim(),
    cents: cents((r[col.Amount] ?? '0').replace(/[$,\s]/g, '')), used: false,
  });
}
const byKey = new Map();
for (const h of have) {
  const k = `${h.account}|${h.cents}`;
  if (!byKey.has(k)) byKey.set(k, []);
  byKey.get(k).push(h);
}

// A charge the old export caught while still pending is dated a day or two
// earlier than the posted row the connector returns now. Only near the end of
// the old export is that a duplicate; further on, the same amount on a nearby
// day is simply a second purchase.
const SLACK_DAYS = 4;
const fuzzyUntil = dayNumber(boundary) + SLACK_DAYS + 2;

const dropped = [];
const known = [];
const shifted = [];
const fresh = [];
const relabelled = [];

const rows = pulled
  .filter((t) => {
    if (scheduled[t.id]?.status === 'unaccepted') { dropped.push(t); return false; }
    return true;
  })
  .map(toExportRow)
  .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

// Exact matches first, so a shifted row can never claim a slot that an exact
// one is entitled to.
const pending = [];
for (const r of rows) {
  const slot = (byKey.get(`${r.account}|${cents(r.amount)}`) ?? [])
    .find((h) => !h.used && h.date === r.date);
  if (slot) { slot.used = true; known.push(r); } else pending.push(r);
}
for (const r of pending) {
  const day = dayNumber(r.date);
  const slot = day <= fuzzyUntil
    ? (byKey.get(`${r.account}|${cents(r.amount)}`) ?? [])
      .filter((h) => !h.used && Math.abs(dayNumber(h.date) - day) <= SLACK_DAYS)
      .sort((a, b) => Math.abs(dayNumber(a.date) - day) - Math.abs(dayNumber(b.date) - day))[0]
    : null;
  if (slot) { slot.used = true; shifted.push({ ...r, exportDate: slot.date }); continue; }
  fresh.push(r);
  if (r.relabelled) relabelled.push(r);
}

// ── Report ──────────────────────────────────────────────────────────────────

const money = (n) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const span = fresh.length ? `${fresh[0].date} → ${fresh[fresh.length - 1].date}` : 'none';

console.log(`\n  Export ends ${boundary}; pull holds ${pulled.length.toLocaleString()} rows\n`);
console.log(`     already in the export      ${known.length}`);
console.log(`     same charge, posted later  ${shifted.length}`);
console.log(`     unaccepted reminders       ${dropped.length}   (not money — left out)`);
console.log(`     new                        ${fresh.length}   (${span})`);

if (dropped.length) {
  console.log('\n  Reminders Simplifi never matched to the bank, left out:\n');
  for (const t of dropped) {
    console.log(`     ${t.date}  ${money(t.amount).padStart(11)}  ${t.payee.slice(0, 40).padEnd(40)}  ${t.accountName}`);
  }
}
if (relabelled.length) {
  console.log('\n  Reminders matched to something else — the bank description is used:\n');
  for (const r of relabelled) {
    console.log(`     ${r.date}  ${money(r.amount).padStart(11)}  "${r.relabelled.from}"  →  "${r.relabelled.to}"`);
  }
}

if (DRY) {
  console.log('\n  DRY RUN — nothing written.\n');
  process.exit(0);
}
if (!fresh.length) {
  console.log('\n  Nothing new. Export untouched.\n');
  process.exit(0);
}

// ── Write ───────────────────────────────────────────────────────────────────

const q = (s) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
const line = (r) => [
  `"${exportDate(r.date)}"`, q(r.account), 'no', q(r.payee), q(r.category),
  r.excluded ? 'yes' : 'no', ` ${r.amount.toFixed(2)}`,
].join(',');

// The export is newest-first; keep it that way so it still reads like one.
const added = [...fresh].reverse().map(line);
const nl = text.indexOf('\n');
const out = `${text.slice(0, nl + 1)}${added.join('\n')}\n${text.slice(nl + 1)}`;

const keep = `${CSV}.before-${fresh[fresh.length - 1].date}`;
if (!existsSync(keep)) copyFileSync(CSV, keep);
writeFileSync(CSV, out);

console.log(`\n  ${path.basename(CSV)} now runs to ${fresh[fresh.length - 1].date}  (+${fresh.length} rows)`);
console.log(`  Previous copy kept as ${path.basename(keep)}`);
console.log('\n  Next: npm run finance:import\n');
