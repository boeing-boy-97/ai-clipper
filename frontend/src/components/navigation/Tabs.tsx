import "./Tabs.css";

export function Tabs<T extends string>({
  tabs, value, onChange, ariaLabel,
}: {
  tabs: { id: T; label: string; count?: number }[];
  value: T; onChange: (id: T) => void; ariaLabel: string;
}) {
  return (
    <div className="tabs" role="tablist" aria-label={ariaLabel}>
      {tabs.map((t) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={value === t.id}
          className={`tabs__tab ${value === t.id ? "tabs__tab--active" : ""}`}
          onClick={() => onChange(t.id)}
          type="button"
        >
          {t.label}
          {typeof t.count === "number" && <span className="tabs__count">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}
