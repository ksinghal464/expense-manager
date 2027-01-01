import { Component, type ReactNode } from 'react';

/** React removes the whole page when a part of it fails; show this instead of a blank screen. */
export class CrashScreen extends Component<{ children: ReactNode }, { message: string | null }> {
  state = { message: null };

  static getDerivedStateFromError(e: unknown) {
    return { message: e instanceof Error ? e.message : String(e) };
  }

  render() {
    if (this.state.message === null) return this.props.children;
    return (
      <div className="crash" role="alert">
        <h2>Something went wrong</h2>
        <p>Your saved entries are safe. Reload to continue.</p>
        <button className="primary" onClick={() => window.location.assign('/')}>
          Reload
        </button>
        <small>{this.state.message}</small>
      </div>
    );
  }
}
