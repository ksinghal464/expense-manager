import { useEffect, useState } from 'react';
import { api, ImportSummary, type DriveStatus, type Restored } from './api';
import { useStore } from './store';
import { Err } from './ui';
import { fmtDateTime } from './lib';
import { fileStamp } from '../shared/period';

function download(name: string, text: string, type: string) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const restoredText = (r: Restored) =>
  `Restored ${r.restored} records${r.repaired ? `, ${r.repaired} repaired (links to deleted items)` : ''}`;

export function ImportExport({ onDone }: { onDone?: () => void }) {
  const { refresh, applyChanges, toast } = useStore();
  /** Bring the backup notice on Home up to date. */
  const recheckBackup = () => applyChanges({ masterChanged: true });
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [mode, setMode] = useState<'append' | 'replace'>('append');
  const [drive, setDrive] = useState<DriveStatus | null>(null);
  const [driveLoading, setDriveLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);

  const loadDrive = () =>
    api
      .driveStatus()
      .then(setDrive)
      .catch(() => setDrive(null))
      .finally(() => setDriveLoading(false));
  useEffect(() => {
    loadDrive();
    // Reflect the redirect back from Google (see /api/drive/callback) in the URL.
    // This only fires for the same-tab fallback path (popup blocked, or the
    // connect link opened directly) — the normal popup flow is handled by
    // the postMessage listener below instead, without ever touching the URL.
    const params = new URLSearchParams(window.location.search);
    if (params.get('drive') === 'connected') toast('Google Drive connected');
    if (params.get('drive') === 'error') setErr('Google Drive connection was cancelled or failed.');
    if (params.has('drive')) {
      params.delete('drive');
      const qs = params.toString();
      window.history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : ''));
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Popup-based OAuth: /api/drive/callback posts a message back to this
  // window (see driveCallbackHtml in worker/drive.ts) instead of navigating
  // the main tab away and back, so connecting feels like the native app's
  // "sign in with Google" popup rather than a full page reload.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      const data = e.data as { source?: string; status?: string; message?: string } | null;
      if (!data || data.source !== 'expense-manager-drive-oauth') return;
      setConnecting(false);
      if (data.status === 'connected') {
        loadDrive();
        toast('Google Drive connected');
      } else {
        setErr(data.message || 'Google Drive connection was cancelled or failed.');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const connectDrive = async () => {
    setErr('');
    setConnecting(true);
    const w = 480;
    const h = 680;
    const left = window.screenX + Math.max(0, (window.outerWidth - w) / 2);
    const top = window.screenY + Math.max(0, (window.outerHeight - h) / 2);
    // Open the popup synchronously inside the click so blockers allow it,
    // then point it at Google once the logged-in session has issued the link.
    const popup = window.open('', 'gdrive_oauth', `width=${w},height=${h},left=${left},top=${top}`);
    let authUrl: string;
    try {
      authUrl = (await api.driveConnect()).url;
    } catch (e) {
      popup?.close();
      setConnecting(false);
      setErr(e instanceof Error ? e.message : 'Unable to start Google Drive connection');
      return;
    }
    if (!popup || popup.closed) {
      // Popup blocked (or closed already): fall back to a same-tab redirect.
      window.location.href = authUrl;
      return;
    }
    popup.location.href = authUrl;
    // If the user closes the popup without finishing, don't leave the
    // button stuck showing "Connecting…" forever.
    const poll = window.setInterval(() => {
      if (popup.closed) {
        window.clearInterval(poll);
        setConnecting(false);
      }
    }, 500);
  };

  const save = async (action: () => Promise<void>) => {
    setErr('');
    try {
      await action();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Download failed');
    }
  };

  const doImport = async (text: string) => {
    setBusy('Importing…');
    setErr('');
    setSummary(null);
    try {
      const s = await api.importCsv(text, mode);
      setSummary(s);
      await refresh();
      toast('Import complete');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Import failed');
    } finally {
      setBusy('');
    }
  };

  const onCsvFile = (f: File | null) => {
    if (!f) return;
    if (
      mode === 'replace' &&
      !window.confirm(`Replace all current data with "${f.name}"? This cannot be undone.`)
    )
      return;
    const r = new FileReader();
    r.onload = () => {
      const text = String(r.result || '');
      void doImport(text);
    };
    r.readAsText(f);
  };

  const onBackupFile = async (f: File | null) => {
    if (!f) return;
    if (!window.confirm(`Restore "${f.name}"? This replaces all current data.`)) return;
    setBusy('Restoring…');
    setErr('');
    try {
      const text = await f.text();
      const backup = JSON.parse(text);
      const res = await api.restoreBackup(backup);
      await refresh();
      setSummary(null);
      toast(restoredText(res));
      onDone?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Restore failed');
    } finally {
      setBusy('');
    }
  };

  const doDriveBackup = async () => {
    setBusy('Backing up to Drive…');
    setErr('');
    try {
      await api.driveBackup();
      await loadDrive();
      recheckBackup();
      toast('Backed up to Google Drive');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Drive backup failed');
    } finally {
      setBusy('');
    }
  };

  const doDriveRestore = async () => {
    if (!window.confirm('Restore from your Google Drive backup? This replaces all current data.'))
      return;
    setBusy('Restoring from Drive…');
    setErr('');
    try {
      const res = await api.driveRestore();
      await refresh();
      toast(`${restoredText(res)} from Drive`);
      onDone?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Drive restore failed');
    } finally {
      setBusy('');
    }
  };

  const doDriveDisconnect = async () => {
    setBusy('Disconnecting…');
    try {
      await api.driveDisconnect();
      await loadDrive();
      recheckBackup();
      toast('Google Drive disconnected');
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Unable to disconnect');
    } finally {
      setBusy('');
    }
  };

  const toggleAutoBackup = async (enabled: boolean) => {
    try {
      await api.driveSetAutoBackup(enabled);
      await loadDrive();
      recheckBackup();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Unable to update auto-backup');
    }
  };

  return (
    <div>
      {err && <Err msg={err} />}
      {summary && (
        <div className="summary">
          Imported {summary.inserted} transactions · {summary.accounts} accounts ·{' '}
          {summary.categories} categories · {summary.payees} payees · {summary.methods} methods
        </div>
      )}

      <section className="io">
        <h3>Export</h3>
        <div className="iorow">
          <button
            className="outline"
            onClick={() =>
              save(async () =>
                download(`expenses-${fileStamp()}.csv`, await api.exportCsv(), 'text/csv')
              )
            }
          >
            Download CSV
          </button>
          <button
            className="outline"
            onClick={() =>
              save(async () =>
                download(
                  `expense-manager-backup-${fileStamp()}.json`,
                  JSON.stringify(await api.exportJson(), null, 2),
                  'application/json'
                )
              )
            }
          >
            Full backup (JSON)
          </button>
        </div>
      </section>

      <section className="io">
        <h3>Import</h3>
        <div className="iohint">
          Legacy CSV or the CSV this app exports. A CSV doesn't keep transfer, refund or split
          links; use the full backup to move everything.
        </div>
        <div className="segmented">
          <button className={mode === 'append' ? 'selected' : ''} onClick={() => setMode('append')}>
            Append
          </button>
          <button
            className={mode === 'replace' ? 'selected' : ''}
            onClick={() => setMode('replace')}
          >
            Replace all
          </button>
        </div>
        <div className="iorow">
          <input
            type="file"
            accept=".csv,text/csv"
            disabled={!!busy}
            onChange={(e) => {
              const f = e.target.files?.[0] || null;
              e.target.value = ''; // so the same file can be picked again
              onCsvFile(f);
            }}
          />
        </div>
        {mode === 'replace' && (
          <div className="warn">"Replace all" permanently deletes existing data first.</div>
        )}
      </section>

      <section className="io">
        <h3>Restore backup</h3>
        <div className="iohint">Replaces everything with the contents of a full JSON backup.</div>
        <div className="iorow">
          <input
            type="file"
            accept="application/json,.json"
            disabled={!!busy}
            onChange={(e) => {
              const f = e.target.files?.[0] || null;
              e.target.value = '';
              void onBackupFile(f);
            }}
          />
        </div>
      </section>

      <section className="io">
        <h3>Google Drive</h3>
        {driveLoading ? (
          <div className="iohint">Checking Google Drive status…</div>
        ) : !drive?.configured ? (
          <div className="iohint">
            Google Drive backup isn't set up on this deployment yet. Add GOOGLE_OAUTH_CLIENT_ID /
            GOOGLE_OAUTH_CLIENT_SECRET as Worker secrets to enable it.
          </div>
        ) : !drive.connected ? (
          <>
            {(drive.disconnectedAt || drive.lastBackupAt) && (
              <div className="warn">
                {drive.disconnectReason === 'expired' && drive.disconnectedAt
                  ? `Disconnected automatically on ${fmtDateTime(drive.disconnectedAt)} — Google rejected the saved sign-in.`
                  : drive.disconnectReason === 'manual' && drive.disconnectedAt
                    ? `Disconnected on ${fmtDateTime(drive.disconnectedAt)}.`
                    : 'Google Drive is disconnected.'}{' '}
                Last backup: {drive.lastBackupAt ? fmtDateTime(drive.lastBackupAt) : 'never'}.
                {drive.autoBackup && ' Automatic daily backups are paused until you reconnect.'}
                {drive.lastBackupError && ` Last attempt failed: ${drive.lastBackupError}`}
              </div>
            )}
            <div className="iohint">
              Connect your own Google account. Backups are stored in a file only this app can see,
              in your Drive — Drive is never the live database.
            </div>
            {!drive.allowedEmailConfigured && (
              <div className="warn">
                Set DRIVE_ALLOWED_EMAIL (your Google account email) in the Cloudflare Worker
                settings before connecting. Only that account will be accepted.
              </div>
            )}
            <div className="iorow">
              <button
                className="outline"
                onClick={connectDrive}
                disabled={connecting || !drive.allowedEmailConfigured}
              >
                {connecting ? 'Connecting…' : 'Connect Google Drive'}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="iohint">
              Last backup:{' '}
              {drive.lastBackupAt ? fmtDateTime(drive.lastBackupAt) : 'never — run Backup now.'}
            </div>
            {drive.lastBackupError && (
              <div className="iohint" style={{ color: 'var(--danger, #c0392b)' }}>
                Last attempt failed: {drive.lastBackupError}
              </div>
            )}
            <div className="iorow">
              <button className="outline" onClick={doDriveBackup} disabled={!!busy}>
                Backup now
              </button>
              <button className="outline" onClick={doDriveRestore} disabled={!!busy}>
                Restore from Drive
              </button>
              <button className="outline" onClick={doDriveDisconnect} disabled={!!busy}>
                Disconnect
              </button>
            </div>
            <label className="confirmrow" style={{ marginTop: 10 }}>
              <input
                type="checkbox"
                checked={drive.autoBackup}
                onChange={(e) => toggleAutoBackup(e.target.checked)}
              />
              <span>Automatic daily backup</span>
            </label>
          </>
        )}
      </section>

      {onDone && (
        <div className="iorow close">
          <button className="primary" onClick={onDone} disabled={!!busy}>
            {busy || 'Done'}
          </button>
        </div>
      )}
    </div>
  );
}
