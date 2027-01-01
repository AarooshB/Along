import { useRef } from "react";
import type { ArtifactRef } from "../api";
import { WorkspaceIcon } from "./WorkspaceIcon";

export const FILE_TYPES = ".pdf,.docx,.pptx,.png,.jpg,.jpeg,.txt,.md,.markdown,.csv,.xlsx,.json";
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

export const fileQuestion = (file: ArtifactRef) => `Summarize the file “${file.name}”.`;

const kindLabel = { document: "Document", spreadsheet: "Spreadsheet", upload: "Upload", chart: "Chart" } as const;

function sizeLabel(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function BusinessUpload({ disabled, busy, onUpload }: {
  disabled: boolean; busy: boolean; onUpload: (file: File) => void;
}) {
  const chooser = useRef<HTMLInputElement>(null);
  return (
    <div className="business-upload">
      <input ref={chooser} type="file" aria-label="Choose a business file" accept={FILE_TYPES} hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) onUpload(file);
        }} />
      <button type="button" className="primary-button" disabled={disabled || busy} onClick={() => chooser.current?.click()}>
        <WorkspaceIcon name="attach" size={18} /> {busy ? "Uploading…" : "Upload file"}
      </button>
      <span>PDF, Word, PowerPoint, images, Excel, CSV, text, Markdown or JSON. Up to 5 MiB.</span>
    </div>
  );
}

export function ArtifactList({ files, onAsk, onDownload, preview = false, disabled }: {
  files: ArtifactRef[];
  onAsk: (question: string) => void;
  onDownload: (artifact: ArtifactRef) => void;
  preview?: boolean;
  disabled: boolean;
}) {
  return (
    <ul className="work-list file-list">
      {files.map((file) => (
        <li key={file.id}>
          <button type="button" className="work-item" onClick={() => onAsk(fileQuestion(file))}
            disabled={disabled} title={`Ask Along about ${file.name}`}>
            <span className="work-item-icon"><WorkspaceIcon name="file" size={18} /></span>
            <span className="work-item-main">
              <strong>{file.name}</strong>
              <span className="work-item-meta">{kindLabel[file.kind]} <span aria-hidden="true">·</span> {sizeLabel(file.size)}</span>
            </span>
          </button>
          {!preview && <button type="button" className="icon-button file-download" onClick={() => onDownload(file)}
            aria-label={`Download ${file.name}`} title={`Download ${file.name}`}>
            <WorkspaceIcon name="download" size={19} />
          </button>}
        </li>
      ))}
    </ul>
  );
}
