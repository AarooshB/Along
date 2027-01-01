import type { SheetAppendPreview } from "../../../server/src/harness/types";
import { WorkspaceIcon } from "./WorkspaceIcon";

export function SheetApprovalPreview({ preview, exactText }: { preview: SheetAppendPreview; exactText: string }) {
  const { destination, source, headers, rows } = preview;
  return (
    <div className="approval-summary sheet-approval">
      <dl className="sheet-approval-meta">
        <div>
          <dt><WorkspaceIcon name="file" size={15} /> {source.kind === "file" ? "Source document" : "Source email"}</dt>
          <dd>{source.name}</dd>
        </div>
        <div>
          <dt><WorkspaceIcon name="work" size={15} /> Destination workbook</dt>
          <dd>{destination.name}</dd>
          <dd className="sheet-approval-revision">Tab {destination.tab} <span aria-hidden="true">·</span> Revision {destination.revision}</dd>
        </div>
      </dl>
      <div className="sheet-approval-table" role="region" aria-label="Spreadsheet rows to append" tabIndex={0}>
        <table>
          <caption className="visually-hidden">Rows to append</caption>
          <thead><tr>
            <th scope="col">Row</th>
            {headers.map((header, index) => <th key={index} scope="col">{header}</th>)}
          </tr></thead>
          <tbody>{rows.map((row) => (
            <tr key={row.number}>
              <th scope="row">{row.number}</th>
              {row.cells.map((value, index) => (
                <td key={index} className={typeof value === "number" ? "numeric" : undefined}>
                  {value === null ? <span className="sheet-approval-empty">Blank</span> :
                    value === "" ? <span className="sheet-approval-empty">Empty text</span> : String(value)}
                </td>
              ))}
            </tr>
          ))}</tbody>
        </table>
      </div>
      <details className="sheet-approval-details">
        <summary>Source details and exact preview</summary>
        <p>{source.details}</p>
        <pre>{exactText}</pre>
      </details>
    </div>
  );
}
