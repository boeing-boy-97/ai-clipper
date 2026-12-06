import type { ReactNode } from "react";
import "./Card.css";

export function Card({
  children, title, description, actions, padded = true, className = "",
}: {
  children?: ReactNode; title?: ReactNode; description?: ReactNode;
  actions?: ReactNode; padded?: boolean; className?: string;
}) {
  const hasHead = title || description || actions;
  return (
    <section className={`card ${className}`}>
      {hasHead && (
        <header className="card__head">
          <div className="card__head-text">
            {title && <h2 className="card__title">{title}</h2>}
            {description && <p className="card__desc">{description}</p>}
          </div>
          {actions && <div className="card__actions">{actions}</div>}
        </header>
      )}
      <div className={padded ? "card__body" : "card__body card__body--flush"}>{children}</div>
    </section>
  );
}
