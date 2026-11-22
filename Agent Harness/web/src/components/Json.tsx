export function Json({ label, value, open = false }: { label: string; value: unknown; open?: boolean }) {
  const text = JSON.stringify(value, null, 2) ?? "undefined";
  return (
    <details className="json" open={open}>
      <summary>
        {label} <span className="muted small">({text.length.toLocaleString()} chars)</span>
        <button
          className="link small"
          onClick={(e) => {
            e.preventDefault();
            navigator.clipboard?.writeText(text);
          }}
        >
          copy
        </button>
      </summary>
      <pre>{text}</pre>
    </details>
  );
}
