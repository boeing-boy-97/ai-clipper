import type { ReactNode } from "react";
import "./DataTable.css";

export type Column<T> = {
  key: string;
  header: string;
  width?: string;
  align?: "left" | "right";
  render: (row: T) => ReactNode;
};

export function DataTable<T extends { id: string }>({
  columns, rows, emptyMessage = "Nothing to show yet.", rowKey, onRowClick,
}: {
  columns: Column<T>[]; rows: T[]; emptyMessage?: string;
  rowKey?: (row: T) => string; onRowClick?: (row: T) => void;
}) {
  if (!rows.length) return <div className="table-empty">{emptyMessage}</div>;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} style={{ width: c.width, textAlign: c.align ?? "left" }}>{c.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={rowKey ? rowKey(row) : row.id}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
              className={onRowClick ? "table__row--clickable" : undefined}
            >
              {columns.map((c) => (
                <td key={c.key} style={{ textAlign: c.align ?? "left" }}>{c.render(row)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
