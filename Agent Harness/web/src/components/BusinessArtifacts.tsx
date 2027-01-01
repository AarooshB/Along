import { useEffect, useRef, useState } from "react";
import { api, type ArtifactRef } from "../api";

export function BusinessArtifacts({ userId, revision, sessionId }: { userId: string; revision: string; sessionId: string }) {
  const [artifacts, setArtifacts] = useState<ArtifactRef[]>([]);
  const [file, setFile] = useState<File>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const chooser = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    api.artifacts(userId).then((rows) => {
      if (active) setArtifacts(rows);
    }).catch((failure: unknown) => {
      if (active) setError(String(failure));
    });
    return () => { active = false; };
  }, [userId, revision]);

  async function upload() {
    if (!file || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { name, metadata, suggestion } = await api.uploadArtifact(userId, file, sessionId);
      const notes = [metadata.indexedChunks ? `${name} is searchable.` : `${name} had no searchable text.`];
      if (metadata.ocrPages?.length) notes.push("Read with OCR. Check important names and numbers against the original.");
      if (metadata.unreadPages?.length) notes.push(`Couldn't read all text on pages ${metadata.unreadPages.join(", ")}.`);
      if (metadata.truncated) notes.push("Only part of the file was indexed.");
      if (metadata.indexedChunks) notes.push('Ask about “this file” or say “propose tasks from this file”.');
      setNotice(notes.join(" ") + (suggestion ? "\n\n" + suggestion : ""));
      setFile(undefined);
      if (chooser.current) chooser.current.value = "";
      setArtifacts(await api.artifacts(userId));
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function download(artifact: ArtifactRef) {
    setError("");
    try {
      const blob = await api.downloadArtifact(userId, artifact.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = artifact.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (failure) {
      setError(String(failure));
    }
  }

  return (
    <>
      <form className="row wrap" onSubmit={(event) => { event.preventDefault(); void upload(); }}>
        <input ref={chooser} type="file" aria-label="Choose a business file" accept=".pdf,.docx,.pptx,.png,.jpg,.jpeg,.txt,.md,.markdown,.csv,.xlsx,.json"
          onChange={(event) => { setFile(event.target.files?.[0]); setNotice(""); setError(""); }} disabled={busy} />
        <button type="submit" disabled={!file || busy}>{busy ? "Uploading…" : "Upload"}</button>
      </form>
      <div className="small">PDF, Word, PowerPoint, PNG, JPEG, text, Markdown, CSV, Excel or JSON · Up to 5 MiB</div>
      {notice && <p className="small" role="status" style={{ whiteSpace: "pre-wrap" }}>{notice}</p>}
      {error && <div className="error-box" role="alert">{error}</div>}
      {artifacts.length === 0 && !error && <div className="empty small">No business files yet.</div>}
      {artifacts.length > 0 && <ul className="small">
        {artifacts.map((artifact) => <li key={artifact.id}>
          <button className="link" title={`Download ${artifact.name}`} onClick={() => void download(artifact)}>{artifact.name}</button>
        </li>)}
      </ul>}
    </>
  );
}
