import { Env } from './http';
import { auditStmt, id, now, INSERT_TX_RECURRING_IDEMPOTENT } from './db';
import { IST_OFFSET_MS } from '../shared/period';

type Row = Record<string, any>;

/**
 * Advance a due date by the rule's frequency * interval, on the IST calendar.
 * A day the target month doesn't have becomes its last day (31 Jan -> 28 Feb).
 * `lastDueIso`, the occurrence before this one, restores the original day after
 * such a short month (28 Feb -> 31 Mar), as the rule itself only keeps the next date.
 */
export function advanceDue(
  iso: string,
  frequency: string,
  interval: number,
  lastDueIso?: string | null
): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) throw new Error('Invalid due date');
  const d = new Date(t + IST_OFFSET_MS); // UTC getters now read IST wall-clock
  if (frequency === 'daily') d.setUTCDate(d.getUTCDate() + interval);
  else if (frequency === 'weekly') d.setUTCDate(d.getUTCDate() + 7 * interval);
  else if (frequency === 'monthly' || frequency === 'yearly') {
    const daysIn = (year: number, month: number) =>
      new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    let day = d.getUTCDate();
    const last = lastDueIso ? new Date(lastDueIso).getTime() : NaN;
    if (!Number.isNaN(last) && day === daysIn(d.getUTCFullYear(), d.getUTCMonth()))
      day = Math.max(day, new Date(last + IST_OFFSET_MS).getUTCDate());
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + (frequency === 'monthly' ? interval : 12 * interval));
    d.setUTCDate(Math.min(day, daysIn(d.getUTCFullYear(), d.getUTCMonth())));
  }
  return new Date(d.getTime() - IST_OFFSET_MS).toISOString();
}

interface Generated {
  created: number;
  skipped: number;
  deactivated: number;
}

/** Occurrences one rule may catch up on in a single run; the next run continues. */
const MAX_CATCH_UP = 100;

/**
 * Generate every due occurrence of every active rule (including ones missed
 * while the daily run was down) and advance next_due_at past "now". Each rule
 * is one batch, and an occurrence that already exists is ignored by the unique
 * index, so a repeated or concurrent run can't create duplicates.
 */
export async function runRecurring(env: Env): Promise<Generated> {
  const asOf = now();
  const due = await env.DB.prepare(
    `SELECT r.*, (SELECT COUNT(*) FROM transactions t
        WHERE t.recurring_rule_id=r.id AND t.deleted_at IS NULL) AS generated_count
     FROM recurring_rules r
     WHERE r.is_active=1 AND r.deleted_at IS NULL AND r.next_due_at <= ? ORDER BY r.next_due_at`
  )
    .bind(asOf)
    .all<Row>();

  const res: Generated = { created: 0, skipped: 0, deactivated: 0 };
  let failure: unknown;
  for (const { generated_count, ...rule } of due.results) {
    try {
      const left = rule.no_of_payments ? rule.no_of_payments - generated_count : Infinity;
      if (left <= 0) {
        await env.DB.batch([
          env.DB.prepare(`UPDATE recurring_rules SET is_active=0, updated_at=? WHERE id=?`).bind(
            asOf,
            rule.id
          ),
          auditStmt(env, 'recurring_rule', rule.id, 'update', rule, { ...rule, is_active: 0 }),
        ]);
        res.deactivated++;
        continue;
      }

      const inserts: D1PreparedStatement[] = [];
      const audits: D1PreparedStatement[] = [];
      let next: string = rule.next_due_at;
      let last: string | null = rule.last_generated_at;
      while (next <= asOf && inserts.length < Math.min(left, MAX_CATCH_UP)) {
        const occurrence = occurrenceStmts(env, rule, next, asOf);
        inserts.push(occurrence.insert);
        audits.push(occurrence.audit);
        const following = advanceDue(next, rule.frequency, rule.interval_value, last);
        last = next;
        next = following;
      }
      const out = await env.DB.batch([
        ...inserts,
        ...audits,
        // Leave the rule alone if it was edited or skipped since it was read.
        env.DB.prepare(
          `UPDATE recurring_rules SET next_due_at=?, last_generated_at=?, updated_at=?
         WHERE id=? AND next_due_at=?`
        ).bind(next, last, asOf, rule.id, rule.next_due_at),
      ]);
      for (const r of out.slice(0, inserts.length)) r.meta.changes ? res.created++ : res.skipped++;
    } catch (e) {
      // One bad rule doesn't hold back the others; it is due again on the next run.
      console.error('recurring: rule failed', rule.id, e);
      failure ??= e;
    }
  }
  if (failure) throw failure;
  return res;
}

/** Create one occurrence of a rule, plus its audit entry (written only if the row was created). */
export function occurrenceStmts(
  env: Env,
  rule: Row,
  dueAt: string,
  at: string
): { txId: string; insert: D1PreparedStatement; audit: D1PreparedStatement } {
  const txId = id();
  const created: Row = {
    id: txId,
    account_id: rule.account_id,
    payment_method_id: rule.payment_method_id,
    category_id: rule.category_id,
    payee_id: rule.payee_id,
    transaction_type: rule.transaction_type,
    amount_minor: rule.amount_minor,
    occurred_at: dueAt,
    description: rule.description || rule.name,
    note: rule.note || '',
    status: 'cleared',
    refunds_transaction_id: null,
    parent_transaction_id: null,
    recurring_rule_id: rule.id,
    is_split_parent: 0,
    created_at: at,
    updated_at: at,
  };
  return {
    txId,
    // Same column order as INSERT_TX.
    insert: env.DB.prepare(INSERT_TX_RECURRING_IDEMPOTENT).bind(...Object.values(created)),
    audit: env.DB.prepare(
      `INSERT INTO audit_log (id, occurred_at, entity_type, entity_id, action, before_json, after_json, metadata_json)
       SELECT ?,?,'transaction',?,'create',NULL,?,? WHERE EXISTS (SELECT 1 FROM transactions WHERE id=?)`
    ).bind(id(), at, txId, JSON.stringify(created), JSON.stringify({ recurring: true }), txId),
  };
}
