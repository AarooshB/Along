import { useEffect, useState } from "react";
import { api, type ArtifactRef } from "../api";

export function BusinessArtifacts({ userId, revision }: { userId: string; revision: string }) {
  const [artifacts, setArtifacts] = useState<ArtifactRef[]>([]);
  const [file, setFile] = useState<File>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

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
    try {
      await api.uploadArtifact(userId, file);
      setArtifacts(await api.artifacts(userId));
      setFile(undefined);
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
        <input type="file" aria-label="Choose a business file" accept=".pdf,.docx,.txt,.md,.markdown,.csv,.xlsx,.json"
          onChange={(event) => setFile(event.target.files?.[0])} disabled={busy} />
        <button type="submit" disabled={!file || busy}>{busy ? "Uploading…" : "Upload"}</button>
      </form>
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
