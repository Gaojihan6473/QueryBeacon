import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const AUTOSAVE_DELAY_MS = 650;
const unchanged = (value: string) => value;

export function useAutosavedText(
  value: string,
  onSave: (value: string) => Promise<void>,
  prepare: (value: string) => string | null = unchanged,
) {
  const [draft, setDraft] = useState(value);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const draftRef = useRef(value);
  const requestedRef = useRef<string | null>(value);
  const editedRef = useRef(false);
  const composingRef = useRef(false);
  const timerRef = useRef<number>();
  const saveRef = useRef({ onSave, prepare });

  useLayoutEffect(() => {
    saveRef.current = { onSave, prepare };
  }, [onSave, prepare]);

  useEffect(() => {
    if (!editedRef.current) {
      draftRef.current = value;
      requestedRef.current = value;
      setDraft(value);
    }
  }, [value]);

  const persist = useCallback((showStatus = true) => {
    window.clearTimeout(timerRef.current);
    if (composingRef.current) return;
    const next = saveRef.current.prepare(draftRef.current);
    if (next === null || next === requestedRef.current) return;
    requestedRef.current = next;
    if (showStatus) setSaveState("saving");
    void saveRef.current.onSave(next).then(
      () => {
        if (showStatus && saveRef.current.prepare(draftRef.current) === next) setSaveState("saved");
      },
      () => {
        if (requestedRef.current === next) requestedRef.current = null;
        if (showStatus && saveRef.current.prepare(draftRef.current) === next) setSaveState("idle");
      },
    );
  }, []);

  useLayoutEffect(() => () => persist(false), [persist]);

  const updateDraft = (next: string) => {
    if (next !== draftRef.current) {
      editedRef.current = true;
      draftRef.current = next;
      setDraft(next);
      setSaveState("idle");
    }
    window.clearTimeout(timerRef.current);
    if (!composingRef.current) timerRef.current = window.setTimeout(persist, AUTOSAVE_DELAY_MS);
  };

  return {
    draft,
    saveState,
    updateDraft,
    flush: () => persist(),
    beginComposition: () => {
      composingRef.current = true;
      window.clearTimeout(timerRef.current);
    },
    endComposition: (next: string) => {
      composingRef.current = false;
      updateDraft(next);
    },
  };
}
