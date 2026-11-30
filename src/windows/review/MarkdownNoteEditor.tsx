import { Check, Code2, Eye } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getNoteLines, NoteMarkdownPreview, type NoteLine } from "./NoteMarkdownPreview";

const placeholder = "写下你的想法、反驳或延伸（支持 Markdown，存笔记时自动带上）…";

function lineAt(lines: NoteLine[], offset: number) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].start <= offset) return i;
  }
  return -1;
}

export function MarkdownNoteEditor({
  value, onSave, onOpenLink,
}: {
  value: string;
  onSave: (value: string) => Promise<void>;
  onOpenLink: (url: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const [sourceMode, setSourceMode] = useState(false);
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const draftRef = useRef(value);
  const requestedRef = useRef<string | null>(value);
  const editedRef = useRef(false);
  const timerRef = useRef<number>();
  const saveRef = useRef(onSave);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => getNoteLines(draft), [draft]);
  const firstLine = sourceMode ? 0 : lineAt(lines, selection?.start ?? -1);
  const lastLine = sourceMode ? lines.length - 1 : lineAt(lines, selection?.end ?? -1);
  const showSource = firstLine !== -1;

  useLayoutEffect(() => {
    saveRef.current = onSave;
  }, [onSave]);

  useEffect(() => {
    if (!editedRef.current) {
      draftRef.current = value;
      requestedRef.current = value;
      setDraft(value);
    }
  }, [value]);

  const persist = useCallback((showStatus = true) => {
    window.clearTimeout(timerRef.current);
    const next = draftRef.current;
    if (next === requestedRef.current) return;
    requestedRef.current = next;
    if (showStatus) setSaveState("saving");
    void saveRef.current(next).then(
      () => {
        if (showStatus && draftRef.current === next) setSaveState("saved");
      },
      () => {
        if (requestedRef.current === next) requestedRef.current = null;
        if (showStatus && draftRef.current === next) setSaveState("idle");
      },
    );
  }, []);

  useEffect(() => () => persist(false), [persist]);

  const readSelection = (editor: HTMLTextAreaElement) => {
    setSelection({ start: editor.selectionStart, end: editor.selectionEnd });
  };

  const editAt = (offset: number) => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(offset, offset);
    readSelection(editor);
  };

  // Keep the complete document in one native textarea for IME, undo and selection.
  // Only the selected source rows are exposed in the preview layout.
  useLayoutEffect(() => {
    const mirror = mirrorRef.current;
    const viewport = viewportRef.current;
    const editor = editorRef.current;
    if (!mirror || !viewport || !editor || !showSource) return;
    const measure = () => {
      const first = mirror.children[firstLine] as HTMLElement;
      const last = mirror.children[lastLine] as HTMLElement;
      const origin = mirror.getBoundingClientRect().top;
      const top = first.getBoundingClientRect().top - origin;
      editor.style.top = `-${top}px`;
      editor.style.height = `${Math.ceil(mirror.getBoundingClientRect().height)}px`;
      viewport.style.height = `${Math.max(draft ? 0 : 52, last.getBoundingClientRect().bottom - origin - top)}px`;
    };
    measure();
    if (selection && !sourceMode && selection.start === selection.end) {
      viewport.scrollIntoView({ block: "nearest" });
    }
    const observer = new ResizeObserver(measure);
    observer.observe(mirror);
    return () => observer.disconnect();
  }, [draft, firstLine, lastLine, selection, showSource, sourceMode]);

  const renderPreview = (line: (typeof lines)[number]) => (
    <NoteMarkdownPreview
      key={line.start}
      line={line}
      keepEditorFocus={selection !== null}
      onEdit={() => editAt(line.start + line.text.length)}
      onOpenLink={onOpenLink}
    />
  );

  return (
    <div className="qb-note mt-5">
      <button
        type="button"
        className="qb-note-mode"
        title={sourceMode ? "切换到 Markdown 实时预览" : "查看完整 Markdown 源码"}
        aria-label={sourceMode ? "切换到 Markdown 实时预览" : "查看完整 Markdown 源码"}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={() => {
          if (sourceMode) {
            setSourceMode(false);
            setSelection(null);
          } else {
            setSourceMode(true);
            editAt(editorRef.current?.selectionEnd ?? draft.length);
          }
        }}
      >
        {sourceMode ? <Eye size={15} /> : <Code2 size={15} />}
      </button>
      <div className="qb-note-body">
        {showSource ? lines.slice(0, firstLine).map(renderPreview) : null}
        {!showSource && (
          draft
            ? lines.map(renderPreview)
            : <div className="qb-note-placeholder" onClick={() => editAt(0)}>{placeholder}</div>
        )}
        <div ref={viewportRef} className="qb-note-viewport" style={showSource ? undefined : { height: 0 }}>
          <textarea
            ref={editorRef}
            aria-label="Markdown 批注"
            rows={1}
            value={draft}
            placeholder={placeholder}
            className="qb-note-source"
            onFocus={(event) => readSelection(event.currentTarget)}
            onSelect={(event) => readSelection(event.currentTarget)}
            onChange={(event) => {
              const next = event.currentTarget.value;
              editedRef.current = true;
              draftRef.current = next;
              setDraft(next);
              readSelection(event.currentTarget);
              setSaveState("idle");
              window.clearTimeout(timerRef.current);
              timerRef.current = window.setTimeout(persist, 650);
            }}
            onBlur={() => {
              setSelection(null);
              persist();
            }}
          />
        </div>
        {showSource ? lines.slice(lastLine + 1).map(renderPreview) : null}
        {showSource && (
          <div className="qb-note-measure" aria-hidden="true">
            <div ref={mirrorRef} className="qb-note-mirror">
              {lines.map((line) => <div key={line.start}>{line.text || "\u200b"}</div>)}
            </div>
          </div>
        )}
      </div>
      {saveState !== "idle" && (
        <div className={`qb-note-status${saveState === "saved" ? " is-saved" : ""}`} role="status">
          {saveState === "saved" && <Check size={11} />}
          {saveState === "saving" ? "正在保存批注…" : "批注已自动保存"}
        </div>
      )}
    </div>
  );
}
