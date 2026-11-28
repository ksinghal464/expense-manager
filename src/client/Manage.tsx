import { useState } from 'react';
import { useFreshPage } from './useFreshPage';
import { api } from './api';
import { useStore, type ManageTab } from './store';
import {
  money,
  fmtDateTime,
  toInput,
  parseJson,
  categoryRoots,
  categoryChildren,
  avatarLetter,
} from './lib';
import { Empty, Err, Segmented, FieldsModal, ConfirmDialog } from './ui';
import { ImportExport } from './ImportExport';
import { TxRow } from './TxRow';
import { AuditBody } from './auditFormat';
import { IconPlus } from './icons';
import { ruleLabel } from './smsImport';
import type {
  Account,
  Category,
  PaymentMethod,
  Payee,
  Tag,
  AuditEntry,
  CategoryKind,
  TxView,
  SmsMapping,
} from '../shared/types';

type Tab = ManageTab;

const TABS: [Tab, string][] = [
  ['accounts', 'Accounts'],
  ['categories', 'Categories'],
  ['methods', 'Methods'],
  ['payees', 'Payees'],
  ['tags', 'Tags'],
  ['mappings', 'Bank SMS'],
  ['data', 'Data'],
  ['trash', 'Trash'],
  ['audit', 'Audit'],
];

export function Manage() {
  const { route, setManageTab: setTab } = useStore();
  const tab = route.tab;
  return (
    <main>
      <div className="manage-tabs">
        {TABS.map(([id, label]) => (
          <button key={id} className={tab === id ? 'selected' : ''} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'accounts' && <AccountsTab />}
      {tab === 'categories' && <CategoriesTab />}
      {tab === 'methods' && <MethodsTab />}
      {tab === 'payees' && <PayeesTab />}
      {tab === 'tags' && <TagsTab />}
      {tab === 'mappings' && <MappingsTab />}
      {tab === 'data' && <DataTab />}
      {tab === 'trash' && <TrashTab />}
      {tab === 'audit' && <AuditTab />}
    </main>
  );
}

function SectionHead({
  title,
  sub,
  onAdd,
  addLabel,
}: {
  title: string;
  sub: string;
  onAdd: () => void;
  addLabel: string;
}) {
  return (
    <div className="managerhead">
      <div>
        <h2>{title}</h2>
        <p>{sub}</p>
      </div>
      <button className="primary" onClick={onAdd}>
        <IconPlus size={16} /> {addLabel}
      </button>
    </div>
  );
}

function DelBtn({ onDel, name, kind }: { onDel: () => Promise<void>; name: string; kind: string }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <button type="button" className="outline" onClick={() => setConfirming(true)}>
        Delete
      </button>
      {confirming && (
        <ConfirmDialog
          title={`Delete this ${kind}?`}
          message={`"${name}" will be hidden from pickers everywhere. Existing transactions keep their history and this can be restored later.`}
          onConfirm={onDel}
          close={() => setConfirming(false)}
        />
      )}
    </>
  );
}

// ---------------- Accounts ----------------
function AccountsTab() {
  const { accounts, refresh, toast } = useStore();
  const [editing, setEditing] = useState<Account | null>(null);
  const [creating, setCreating] = useState(false);

  return (
    <section className="card manager">
      <SectionHead
        title="Accounts"
        sub="Balances and account-specific payment methods."
        onAdd={() => setCreating(true)}
        addLabel="Add account"
      />
      {accounts.map((a) => (
        <div className="manage-row" key={a.id}>
          <div className="roundicon">▣</div>
          <div>
            <strong>{a.name}</strong>
            <span>Balance {money(a.balance_minor ?? a.opening_balance_minor)}</span>
          </div>
          <button className="outline" onClick={() => setEditing(a)}>
            Edit
          </button>
          <DelBtn
            name={a.name}
            kind="account"
            onDel={async () => {
              await api.deleteAccount(a.id);
              refresh();
              toast('Account deleted');
            }}
          />
        </div>
      ))}
      {!accounts.length && <Empty text="No accounts yet." />}
      {(creating || editing) && (
        <FieldsModal
          title={editing ? 'Edit account' : 'Add account'}
          close={() => {
            setCreating(false);
            setEditing(null);
          }}
          fields={[
            { key: 'name', label: 'Account name', required: true },
            {
              key: 'openingBalance',
              label: 'Opening balance',
              type: 'number',
              defaultValue: editing ? toInput(editing.opening_balance_minor) : '0',
            },
            { key: 'currency', label: 'Currency', defaultValue: editing?.currency || 'INR' },
          ]}
          initial={
            editing
              ? {
                  name: editing.name,
                  openingBalance: toInput(editing.opening_balance_minor),
                  currency: editing.currency,
                }
              : undefined
          }
          onSave={async (v) => {
            await api.saveAccount(editing?.id || null, {
              name: v.name,
              openingBalance: parseFloat(v.openingBalance) || 0,
              currency: v.currency || 'INR',
            });
            refresh();
            toast(editing ? 'Account updated' : 'Account added');
          }}
        />
      )}
    </section>
  );
}

// ---------------- Categories ----------------
function CategoriesTab() {
  const { categories, refresh, toast } = useStore();
  const [kind, setKind] = useState<'all' | 'expense' | 'income'>('all');
  const [editing, setEditing] = useState<Category | null>(null);
  const [creating, setCreating] = useState(false);
  // Which root groups have been explicitly expanded — absence from this set
  // means collapsed, so the category list starts fully collapsed (easier to
  // scan a long list) rather than needing to be closed group by group.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const shown = categories.filter((c) => kind === 'all' || c.kind === kind || c.kind === 'both');
  const roots = categoryRoots(shown);
  const topOptions = categoryRoots(categories).map((c) => ({ value: c.id, label: c.name }));

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <section className="card manager">
      <SectionHead
        title="Categories"
        sub="Build a clear hierarchy for expenses and income."
        onAdd={() => setCreating(true)}
        addLabel="Add category"
      />
      <Segmented
        value={kind}
        onChange={setKind}
        options={[
          ['all', 'All'],
          ['expense', 'Expenses'],
          ['income', 'Income'],
        ]}
      />
      <div className="catlist">
        {roots.map((r) => {
          const children = categoryChildren(shown, r.id);
          const isCollapsed = !expanded.has(r.id);
          const kindLabel =
            r.kind === 'both' ? 'Expense + Income' : r.kind === 'income' ? 'Income' : 'Expense';
          return (
            <div className="catgroup" key={r.id}>
              <div className="catrow root">
                <div className="catdot">{avatarLetter(r.name)}</div>
                <div className="catinfo" onClick={() => children.length && toggle(r.id)}>
                  <strong>{r.name}</strong>
                  <span>
                    {kindLabel} · {children.length} subcategor{children.length === 1 ? 'y' : 'ies'}
                  </span>
                </div>
                <div className="catactions">
                  <button className="outline" onClick={() => setEditing(r)}>
                    Edit
                  </button>
                  <DelBtn
                    name={r.name}
                    kind="category"
                    onDel={async () => {
                      await api.deleteCategory(r.id);
                      refresh();
                      toast('Category deleted');
                    }}
                  />
                </div>
              </div>
              {!isCollapsed &&
                children.map((c) => (
                  <div className="catrow child" key={c.id}>
                    <div className="branch">↳</div>
                    <div className="catdot small">{avatarLetter(c.name)}</div>
                    <div className="catinfo">
                      <strong>{c.name}</strong>
                      <span>
                        {c.kind === 'both'
                          ? 'Expense + Income'
                          : c.kind === 'income'
                            ? 'Income'
                            : 'Expense'}
                      </span>
                    </div>
                    <div className="catactions">
                      <button className="outline" onClick={() => setEditing(c)}>
                        Edit
                      </button>
                      <DelBtn
                        name={c.name}
                        kind="category"
                        onDel={async () => {
                          await api.deleteCategory(c.id);
                          refresh();
                          toast('Category deleted');
                        }}
                      />
                    </div>
                  </div>
                ))}
            </div>
          );
        })}
      </div>
      {!shown.length && <Empty text="No categories in this view." />}

      {(creating || editing) && (
        <FieldsModal
          title={editing ? 'Edit category' : 'Add category'}
          close={() => {
            setCreating(false);
            setEditing(null);
          }}
          fields={[
            { key: 'name', label: 'Name', required: true },
            {
              key: 'kind',
              label: 'Type',
              type: 'select',
              options: [
                { value: 'expense', label: 'Expense' },
                { value: 'income', label: 'Income' },
                { value: 'both', label: 'Expense + Income' },
              ],
              defaultValue: 'expense',
            },
            {
              key: 'parentId',
              label: 'Parent category',
              type: 'select',
              options: (v: Record<string, string>) => {
                const wantKind = v.kind || 'expense';
                return [
                  { value: '', label: 'No parent — top level' },
                  ...topOptions.filter((o) => {
                    if (o.value === editing?.id) return false;
                    const cat = categories.find((c) => c.id === o.value);
                    return cat && (cat.kind === 'both' || cat.kind === wantKind);
                  }),
                ];
              },
              defaultValue: '',
            },
          ]}
          initial={
            editing
              ? { name: editing.name, kind: editing.kind, parentId: editing.parent_id || '' }
              : undefined
          }
          onSave={async (v) => {
            await api.saveCategory(editing?.id || null, {
              name: v.name,
              kind: v.kind as CategoryKind,
              parentId: v.parentId || null,
            });
            refresh();
            toast(editing ? 'Category updated' : 'Category added');
          }}
        />
      )}
    </section>
  );
}

// ---------------- Payment methods ----------------
function MethodsTab() {
  const { accounts, methods, refresh, toast, openActivity } = useStore();
  const [editing, setEditing] = useState<PaymentMethod | null>(null);
  const [creating, setCreating] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const accountOptions = accounts.map((a) => ({ value: a.id, label: a.name }));
  const closed = methods.filter((m) => !m.is_active);
  const setActive = async (m: PaymentMethod, active: boolean) => {
    await api.savePaymentMethod(m.id, { name: m.name, accountId: m.account_id, isActive: active });
    refresh();
    toast(active ? `${m.name} reopened` : `${m.name} closed — its history is kept`);
  };

  return (
    <section className="card manager">
      <SectionHead
        title="Payment methods"
        sub="Grouped by account. Close a card you no longer use to hide it; its transactions stay."
        onAdd={() => setCreating(true)}
        addLabel="Add payment method"
      />
      {accounts.map((a) => {
        const ms = methods.filter((m) => m.account_id === a.id && m.is_active);
        return (
          <div className="methodgroup" key={a.id}>
            <div className="grouptitle">
              <strong>{a.name}</strong>
              <span>{ms.length}</span>
            </div>
            {ms.map((m) => (
              <div className="manage-row compact" key={m.id}>
                <div className="roundicon">◌</div>
                <div>
                  <strong>{m.name}</strong>
                  <span>Payment method</span>
                </div>
                <button className="outline" onClick={() => setEditing(m)}>
                  Edit
                </button>
                <button
                  className="outline"
                  title="Hide from pickers and Activity; history and balances are kept"
                  onClick={() => setActive(m, false)}
                >
                  Close
                </button>
                <DelBtn
                  name={m.name}
                  kind="payment method"
                  onDel={async () => {
                    await api.deletePaymentMethod(m.id);
                    refresh();
                    toast('Method deleted');
                  }}
                />
              </div>
            ))}
            {!ms.length && <div className="groupempty">No methods for this account.</div>}
          </div>
        );
      })}
      {closed.length > 0 && (
        <div className="methodgroup">
          <button
            type="button"
            className="grouptitle closedtoggle"
            aria-expanded={showClosed}
            onClick={() => setShowClosed((v) => !v)}
          >
            <strong>{showClosed ? '▾' : '▸'} Closed cards</strong>
            <span>{closed.length}</span>
          </button>
          {showClosed &&
            closed.map((m) => (
              <div className="manage-row compact closedrow" key={m.id}>
                <div className="roundicon">◌</div>
                <div>
                  <strong>{m.name}</strong>
                  <span>
                    Closed · {accounts.find((a) => a.id === m.account_id)?.name || 'No account'}
                  </span>
                </div>
                <button
                  className="outline"
                  onClick={() => openActivity({ methodId: m.id, label: m.name })}
                >
                  View
                </button>
                <button className="outline" onClick={() => setActive(m, true)}>
                  Reopen
                </button>
              </div>
            ))}
        </div>
      )}
      {!accounts.length && <Empty text="Create an account before adding payment methods." />}

      {(creating || editing) && (
        <FieldsModal
          title={editing ? 'Edit payment method' : 'Add payment method'}
          close={() => {
            setCreating(false);
            setEditing(null);
          }}
          fields={[
            { key: 'name', label: 'Payment method', required: true },
            {
              key: 'accountId',
              label: 'Account',
              type: 'select',
              options: accountOptions,
              required: true,
              defaultValue: editing?.account_id || '',
            },
          ]}
          initial={editing ? { name: editing.name, accountId: editing.account_id } : undefined}
          onSave={async (v) => {
            await api.savePaymentMethod(editing?.id || null, {
              name: v.name,
              accountId: v.accountId,
            });
            refresh();
            toast(editing ? 'Method updated' : 'Method added');
          }}
        />
      )}
    </section>
  );
}

// ---------------- Payees ----------------
function PayeesTab() {
  const { payees, refresh, toast } = useStore();
  const [editing, setEditing] = useState<Payee | null>(null);
  const [creating, setCreating] = useState(false);

  return (
    <section className="card manager">
      <SectionHead
        title="Payees"
        sub="People and places you transact with."
        onAdd={() => setCreating(true)}
        addLabel="Add payee"
      />
      {payees.map((p) => (
        <div className="manage-row" key={p.id}>
          <div className="roundicon">◍</div>
          <div>
            <strong>{p.name}</strong>
            <span>{p.address || 'Payee'}</span>
          </div>
          <button className="outline" onClick={() => setEditing(p)}>
            Edit
          </button>
          <DelBtn
            name={p.name}
            kind="payee"
            onDel={async () => {
              await api.deletePayee(p.id);
              refresh();
              toast('Payee deleted');
            }}
          />
        </div>
      ))}
      {!payees.length && <Empty text="No payees yet." />}

      {(creating || editing) && (
        <FieldsModal
          title={editing ? 'Edit payee' : 'Add payee'}
          close={() => {
            setCreating(false);
            setEditing(null);
          }}
          fields={[
            { key: 'name', label: 'Name', required: true },
            { key: 'address', label: 'Address', defaultValue: '' },
          ]}
          initial={editing ? { name: editing.name, address: editing.address } : undefined}
          onSave={async (v) => {
            await api.savePayee(editing?.id || null, { name: v.name, address: v.address });
            refresh();
            toast(editing ? 'Payee updated' : 'Payee added');
          }}
        />
      )}
    </section>
  );
}

// ---------------- Tags ----------------
function TagsTab() {
  const { tags, refresh, toast } = useStore();
  const [editing, setEditing] = useState<Tag | null>(null);
  const [creating, setCreating] = useState(false);

  return (
    <section className="card manager">
      <SectionHead
        title="Tags"
        sub="Flexible labels to slice your transactions."
        onAdd={() => setCreating(true)}
        addLabel="Add tag"
      />
      {tags.map((t) => (
        <div className="manage-row" key={t.id}>
          <div className="roundicon">#</div>
          <div>
            <strong>{t.name}</strong>
            <span>Tag</span>
          </div>
          <button className="outline" onClick={() => setEditing(t)}>
            Edit
          </button>
          <DelBtn
            name={t.name}
            kind="tag"
            onDel={async () => {
              await api.deleteTag(t.id);
              refresh();
              toast('Tag deleted');
            }}
          />
        </div>
      ))}
      {!tags.length && <Empty text="No tags yet." />}

      {(creating || editing) && (
        <FieldsModal
          title={editing ? 'Edit tag' : 'Add tag'}
          close={() => {
            setCreating(false);
            setEditing(null);
          }}
          fields={[{ key: 'name', label: 'Tag name', required: true }]}
          initial={editing ? { name: editing.name } : undefined}
          onSave={async (v) => {
            await api.saveTag(editing?.id || null, { name: v.name });
            refresh();
            toast(editing ? 'Tag updated' : 'Tag added');
          }}
        />
      )}
    </section>
  );
}

// ---------------- Bank SMS rules ----------------
function MappingsTab() {
  const { smsMappings, accounts, methods, refresh, toast } = useStore();
  const [editing, setEditing] = useState<SmsMapping | null>(null);
  const [creating, setCreating] = useState(false);
  const accName = (id: string) => accounts.find((a) => a.id === id)?.name;
  const targetLabel = (m: SmsMapping) => {
    if (m.payment_method_id) {
      const pm = methods.find((x) => x.id === m.payment_method_id);
      return pm ? `${pm.name} · ${accName(pm.account_id) || 'No account'}` : null;
    }
    const a = m.account_id ? accName(m.account_id) : undefined;
    return a ? `${a} (account only)` : null;
  };
  const targetOptions = [
    ...methods
      .filter((m) => m.is_active && accName(m.account_id))
      .map((m) => ({ value: `m:${m.id}`, label: `${m.name} · ${accName(m.account_id)}` })),
    ...accounts.map((a) => ({ value: `a:${a.id}`, label: `${a.name} (account only)` })),
  ];

  return (
    <section className="card manager">
      <SectionHead
        title="Bank SMS rules"
        sub="Where screenshot imports go: a message with this bank text and card number goes to this payment method or account."
        onAdd={() => setCreating(true)}
        addLabel="Add rule"
      />
      {smsMappings.map((m) => {
        const target = targetLabel(m);
        return (
          <div className="manage-row" key={m.id}>
            <div className="roundicon">✉</div>
            <div>
              <strong>{ruleLabel(m)}</strong>
              <span>
                {target ? `→ ${target}` : '→ deleted method or account (rule is ignored)'}
              </span>
            </div>
            <button className="outline" onClick={() => setEditing(m)}>
              Edit
            </button>
            <DelBtn
              name={ruleLabel(m)}
              kind="rule"
              onDel={async () => {
                await api.deleteSmsMapping(m.id);
                refresh();
                toast('Rule deleted');
              }}
            />
          </div>
        );
      })}
      {!smsMappings.length && (
        <Empty text="No rules yet. Add one here, or tick “Remember” when importing a screenshot." />
      )}

      {(creating || editing) && (
        <FieldsModal
          title={editing ? 'Edit rule' : 'Add rule'}
          close={() => {
            setCreating(false);
            setEditing(null);
          }}
          fields={[
            { key: 'matchText', label: 'Bank text in the message', placeholder: 'e.g. YES BANK' },
            { key: 'last4', label: 'Card / account last digits', placeholder: 'e.g. 7846' },
            {
              key: 'target',
              label: 'Goes to',
              type: 'select',
              options: targetOptions,
              required: true,
            },
          ]}
          initial={
            editing
              ? {
                  matchText: editing.match_text,
                  last4: editing.last4,
                  target: editing.payment_method_id
                    ? `m:${editing.payment_method_id}`
                    : `a:${editing.account_id}`,
                }
              : undefined
          }
          onSave={async (v) => {
            const [kind, targetId] = [v.target.slice(0, 1), v.target.slice(2)];
            await api.saveSmsMapping(editing?.id || null, {
              matchText: v.matchText,
              last4: v.last4,
              methodId: kind === 'm' ? targetId : null,
              accountId: kind === 'a' ? targetId : null,
            });
            refresh();
            toast(editing ? 'Rule updated' : 'Rule added');
          }}
        />
      )}
    </section>
  );
}

// ---------------- Data ----------------
function DataTab() {
  return (
    <section className="card manager">
      <div className="managerhead">
        <div>
          <h2>Data</h2>
          <p>Export, import and back up your records.</p>
        </div>
      </div>
      <ImportExport />
    </section>
  );
}

// ---------------- Trash ----------------
function TrashTab() {
  const { open, categories, refresh, toast, transactions } = useStore();
  const page = useFreshPage(api.trash, trashCursor, transactions);
  const items = page.rows;
  const [confirming, setConfirming] = useState(false);

  return (
    <section className="card manager">
      <div className="managerhead">
        <div>
          <h2>Trash</h2>
          <p>Deleted transactions. Restore or delete forever.</p>
        </div>
        {items.length ? (
          <button className="danger" onClick={() => setConfirming(true)}>
            Empty trash
          </button>
        ) : null}
      </div>
      {confirming && (
        <ConfirmDialog
          title="Empty trash?"
          message="Permanently delete all transactions in Trash, including those on other pages? This cannot be undone."
          confirmLabel="Empty trash"
          busyLabel="Emptying…"
          onConfirm={async () => {
            await api.purgeTrash();
            page.reload();
            refresh();
            toast('Trash emptied');
          }}
          close={() => setConfirming(false)}
        />
      )}
      <PageStatus page={page} />
      {items.map((t) => (
        <TxRow
          key={t.id}
          t={t}
          categories={categories}
          onClick={() => open({ kind: 'detail', id: t.id, fromTrash: true })}
        />
      ))}
      {!page.loading && !page.error && !items.length && <Empty text="Trash is empty." />}
      <PageNavigation page={page} />
    </section>
  );
}

// ---------------- Audit ----------------
function AuditTab() {
  const { accounts, categories, methods, payees, open, transactions } = useStore();
  const page = useFreshPage(api.audit, auditCursor, transactions);
  const [expanded, setExpanded] = useState<string | null>(null);

  return (
    <section className="card manager">
      <div className="managerhead">
        <div>
          <h2>Audit log</h2>
          <p>Every change to your data, newest first.</p>
        </div>
      </div>
      <PageStatus page={page} />
      {page.rows.map((a) => {
        const isTx = a.entity_type === 'transaction';
        const snap = isTx ? parseJson(a.after_json) || parseJson(a.before_json) : null;
        return (
          <div className="globalaudit" key={a.id}>
            <div className="auditbadge">
              {a.action === 'create'
                ? '＋'
                : a.action === 'update'
                  ? '↻'
                  : a.action === 'restore'
                    ? '↺'
                    : '−'}
            </div>
            <div className="auditcontent">
              <div className="auditheadline">
                <strong>
                  {a.action.charAt(0).toUpperCase() + a.action.slice(1)}{' '}
                  {a.entity_type.replace(/_/g, ' ')}
                </strong>
                <small>{fmtDateTime(a.occurred_at)}</small>
              </div>
              {isTx && snap && (
                <button
                  type="button"
                  className="auditref"
                  onClick={() => open({ kind: 'detail', id: a.entity_id })}
                >
                  <span>
                    {(snap.description as string) ||
                      (snap.transaction_type as string) ||
                      'Transaction'}
                    {snap.amount_minor != null ? ` · ${money(Number(snap.amount_minor))}` : ''}
                    {snap.occurred_at ? ` · ${fmtDateTime(String(snap.occurred_at))}` : ''}
                  </span>
                  <b>View →</b>
                </button>
              )}
              <button
                className="link"
                aria-expanded={expanded === a.id}
                onClick={() => setExpanded(expanded === a.id ? null : a.id)}
              >
                {expanded === a.id ? 'Hide details' : 'Show details'}
              </button>
              {expanded === a.id && (
                <AuditBody
                  action={a.action}
                  before={a.before_json}
                  after={a.after_json}
                  lookups={{ accounts, categories, methods, payees }}
                />
              )}
            </div>
          </div>
        );
      })}
      {!page.loading && !page.error && !page.rows.length && <Empty text="No audit events yet." />}
      <PageNavigation page={page} />
    </section>
  );
}

function trashCursor(row: TxView) {
  return { before: row.occurred_at, beforeCreated: row.created_at, beforeId: row.id };
}

function auditCursor(row: AuditEntry) {
  return { before: row.occurred_at, beforeId: row.id };
}

type PageState = {
  loading: boolean;
  error: string;
  page: number;
  hasNext: boolean;
  retry: () => void;
  previous: () => void;
  next: () => void;
};

function PageStatus({ page }: { page: PageState }) {
  if (page.loading)
    return (
      <div className="loading" role="status">
        Loading…
      </div>
    );
  if (!page.error) return null;
  return (
    <div>
      <Err msg={page.error} />
      <button className="outline" onClick={page.retry}>
        Retry
      </button>
    </div>
  );
}

function PageNavigation({ page }: { page: PageState }) {
  if (page.page === 1 && !page.hasNext) return null;
  return (
    <div className="list-pagination" role="navigation" aria-label="List pages">
      <button
        className="outline"
        disabled={page.loading || page.page === 1}
        onClick={page.previous}
      >
        Previous
      </button>
      <span>Page {page.page}</span>
      <button className="outline" disabled={page.loading || !page.hasNext} onClick={page.next}>
        Next
      </button>
    </div>
  );
}
