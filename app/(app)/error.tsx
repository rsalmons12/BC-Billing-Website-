"use client";

// Shows the real error text on the page (instead of the generic "Application
// error") so a broken page can be diagnosed without opening the dev console.
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div style={{ padding: 24, maxWidth: 820, margin: "0 auto", fontFamily: "ui-monospace, Menlo, monospace" }}>
      <h2 style={{ fontFamily: "system-ui, sans-serif", marginBottom: 8 }}>
        This page hit an error
      </h2>
      <p style={{ fontFamily: "system-ui, sans-serif", color: "#666", marginTop: 0 }}>
        Copy the text below and send it to support — it says exactly what broke.
      </p>
      <div
        style={{
          background: "#fff3f3",
          border: "1px solid #e4b4b4",
          borderRadius: 10,
          padding: 14,
          marginTop: 12,
          color: "#8a1f1f",
          fontSize: 13,
          wordBreak: "break-word",
        }}
      >
        <div style={{ fontWeight: 700 }}>{error?.message || "Unknown error"}</div>
        {error?.digest && <div style={{ marginTop: 6, opacity: 0.8 }}>digest: {error.digest}</div>}
      </div>
      {error?.stack && (
        <pre
          style={{
            whiteSpace: "pre-wrap",
            fontSize: 11,
            background: "#f5f5f7",
            border: "1px solid #ddd",
            borderRadius: 10,
            padding: 12,
            marginTop: 12,
            maxHeight: 280,
            overflow: "auto",
          }}
        >
          {error.stack}
        </pre>
      )}
      <button
        onClick={() => reset()}
        style={{
          marginTop: 14,
          padding: "8px 14px",
          borderRadius: 8,
          border: "1px solid #ccc",
          background: "#fff",
          cursor: "pointer",
          fontFamily: "system-ui, sans-serif",
          fontWeight: 600,
        }}
      >
        Try again
      </button>
    </div>
  );
}
