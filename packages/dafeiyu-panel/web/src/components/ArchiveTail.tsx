/** 归档只读面板：左侧文件列表，右侧尾部原文。聊天记录与 B 站日报共用。 */
import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "../api";
import { fmtBytes, fmtFileName, fmtTime } from "../lib/format";
import type { ArchiveFile, ArchiveListResponse, ArchiveTailResponse } from "../types";
import { Btn, Empty, LogLines } from "./ui";

export function ArchiveTail({ kind, lines = 200 }: { kind: string; lines?: number }) {
  const [label, setLabel] = useState("");
  const [files, setFiles] = useState<ArchiveFile[]>([]);
  const [selected, setSelected] = useState("");
  const [tail, setTail] = useState<ArchiveTailResponse | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const loadList = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const data = await api<ArchiveListResponse>("GET", "/api/archive/list", { query: { kind } });
      const entry = data.kinds[0];
      setLabel(entry?.label ?? "");
      setFiles(entry?.files ?? []);
      setSelected((prev) => (prev && entry?.files.some((f) => f.name === prev) ? prev : entry?.files[0]?.name ?? ""));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }, [kind]);

  const loadTail = useCallback(
    async (name: string) => {
      setBusy(true);
      setError("");
      try {
        const data = await api<ArchiveTailResponse>("GET", "/api/archive/tail", {
          query: { kind, file: name, lines },
        });
        setTail(data);
      } catch (err) {
        setTail(null);
        setError(errorText(err));
      } finally {
        setBusy(false);
      }
    },
    [kind, lines],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (selected) void loadTail(selected);
  }, [selected, loadTail]);

  return (
    <div className="archive">
      <div className="archive-side">
        <div className="archive-side-head">
          <span className="muted small">{label || kind}</span>
          <Btn className="btn-sm" onClick={() => void loadList()} disabled={busy}>
            刷新
          </Btn>
        </div>
        {files.length === 0 ? (
          <Empty>还没有归档文件</Empty>
        ) : (
          <div className="file-list">
            {files.map((file) => (
              <button
                key={file.name}
                type="button"
                className={`file-item${file.name === selected ? " file-item-active" : ""}`}
                onClick={() => setSelected(file.name)}
              >
                <span>{fmtFileName(file.name)}</span>
                <span className="muted small">
                  {fmtBytes(file.size)} · {fmtTime(file.mtime)}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="archive-main">
        {error && <p className="error-text">{error}</p>}
        {tail && (
          <div className="log-meta">
            {tail.file} · {fmtBytes(tail.size)} · 更新于 {fmtTime(tail.mtime)}
            {tail.truncated ? " · 仅显示尾部" : ""}
            {busy ? " · 读取中…" : ""}
          </div>
        )}
        <LogLines lines={tail?.lines ?? []} empty={busy ? "读取中…" : "选一个文件看内容"} />
      </div>
    </div>
  );
}