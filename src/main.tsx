import { createRoot } from 'react-dom/client';
import './client/tokens.css';
import './client/base.css';
import './client/extra.css';
import App from './client/App';
import { reloadOnNewVersion } from './client/appUpdate';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

// After a deploy, an app page left open still asks for the old, now-deleted
// build files when it lazy-loads a part (e.g. the screenshot reader). Reload
// once to pick up the new version; the flag stops a reload loop.
const RELOAD_KEY = 'em-reloaded-for-update';
window.addEventListener('vite:preloadError', (e) => {
  try {
    if (sessionStorage.getItem(RELOAD_KEY)) return;
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  } catch {
    return;
  }
  e.preventDefault();
  window.location.reload();
});
window.setTimeout(() => {
  try {
    sessionStorage.removeItem(RELOAD_KEY);
  } catch {
    // storage disabled
  }
}, 30_000);

createRoot(root).render(<App />);

// Installable app + offline shell (public/sw.js). Production only, so the Vite
// dev server never serves cached files.
if (import.meta.env.PROD) reloadOnNewVersion();
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
