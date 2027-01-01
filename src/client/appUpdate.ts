// Picks up a new deploy when the app is reopened. On a phone, reopening usually
// resumes the page that was already loaded, which never asks for the new files.

/** The main build file named by an app page; its name changes with every build that matters. */
export function buildOf(html: string): string | null {
  return html.match(/<script[^>]*\ssrc="(\/assets\/[^"]+\.js)"/)?.[1] ?? null;
}

/** True when a reload would lose nothing: no form open, nothing being typed, no import running. */
function idle(): boolean {
  return (
    !document.querySelector('.overlay, .modal') &&
    !document.activeElement?.matches('input, textarea, select') &&
    !location.pathname.startsWith('/manage')
  );
}

export function reloadOnNewVersion() {
  const current = buildOf(document.documentElement.outerHTML);
  if (!current) return;
  let checking = false;
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || checking) return;
    checking = true;
    try {
      const res = await fetch('/', { cache: 'no-store' });
      const html = res.ok ? await res.text() : '';
      const latest = buildOf(html);
      if (!latest || latest === current) return;
      // Have the new files on the device first, so the reload can't stop at a blank page.
      const files = [...new Set(html.match(/\/assets\/[^"'\s)]+/g))];
      const got = await Promise.all(
        files.map((f) => fetch(f).then((r) => (r.ok ? r.blob() : null)))
      );
      // Not idle: the next time the app is reopened tries again.
      if (got.every(Boolean) && document.visibilityState === 'visible' && idle()) location.reload();
    } catch {
      // offline
    } finally {
      checking = false;
    }
  });
}
