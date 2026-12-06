import React from "react";

type State = { error: Error | null };

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="app-loading" style={{ padding: "2rem", textAlign: "center" }}>
          <div>
            <h2>Something went wrong</h2>
            <p style={{ color: "var(--text-muted)", marginTop: "0.5rem" }}>
              {this.state.error.message}
            </p>
            <button
              type="button"
              className="btn btn--primary btn--md"
              style={{ marginTop: "1rem" }}
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
