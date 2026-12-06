import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Image as ImageIcon,
  Pencil,
  Plus,
  Quote,
  X,
  ZoomIn,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ipc } from "../../shared/ipc";
import {
  formatSourceAttribution,
  formatSourceName,
  getFlagBadgeLabel,
  getPrimaryQuestionTitle,
  MAX_USER_TOPIC_TAGS,
  normalizeTagInput,
  type TagSaveUndoInfo,
  type TagStat,
} from "./helpers";
import { MarkdownNoteEditor } from "./MarkdownNoteEditor";
import { useAutosavedText } from "./useAutosavedText";

interface QuestionDetailContentProps {
  recordKey: number;
  rawInput: string;
  userNote?: string | null;
  restoredQuestion?: string | null;
  topicTags: string[];
  availableTags?: TagStat[];
  contextText?: string | null;
  imagePath?: string | null;
  sourceApp: string;
  sourceTitle: string;
  sourceAnchor?: string | null;
  metaPrefix?: ReactNode;
  onOpenAnchor: (anchor: string) => void;
  onSaveBeaconText: (id: number, text: string) => Promise<void>;
  onSaveUserNote?: (note: string) => Promise<void>;
  onSaveTags?: (tags: string[], undoInfo?: TagSaveUndoInfo) => Promise<void>;
  activeTags?: string[];
  onClickTag?: (tag: string) => void;
  readOnly?: boolean;
}

const CONTEXT_COLLAPSE_THRESHOLD = 110;
const RECENT_IMAGE_LIMIT = 3;
const MAX_CACHED_IMAGE_LENGTH = 512 * 1024;
const recentImages = new Map<string, string>();

function rememberImage(key: string, url: string) {
  if (url.length > MAX_CACHED_IMAGE_LENGTH) return;
  recentImages.delete(key);
  recentImages.set(key, url);
  if (recentImages.size > RECENT_IMAGE_LIMIT) {
    const oldest = recentImages.keys().next().value;
    if (oldest !== undefined) recentImages.delete(oldest);
  }
}

const prepareBeaconText = (text: string) => text.trim() || null;

function BeaconTextEditor({
  title,
  onSave,
}: {
  title: string;
  onSave: (text: string) => Promise<void>;
}) {
  const [focused, setFocused] = useState(false);
  const { draft, saveState, updateDraft, flush, beginComposition, endComposition } =
    useAutosavedText(title, onSave, prepareBeaconText);

  return (
    <div>
      <textarea
        aria-label="记录正文"
        rows={3}
        spellCheck={false}
        value={draft}
        placeholder="写下记录正文…"
        className="block max-h-[55vh] min-h-[1.45em] w-full resize-none rounded-sm border-0 bg-transparent p-0 text-[21px] font-semibold leading-[1.45] tracking-[-0.015em] text-[var(--text-primary)] outline-none [field-sizing:content] focus:bg-[var(--bg-subtle-soft)]"
        onChange={(event) => updateDraft(event.currentTarget.value)}
        onCompositionStart={beginComposition}
        onCompositionEnd={(event) => endComposition(event.currentTarget.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          flush();
        }}
      />
      {focused && saveState !== "idle" && (
        <div className="qb-note-status" role="status">
          {saveState === "saving" ? "正在保存正文…" : "正文已自动保存"}
        </div>
      )}
      {!draft.trim() && (
        <div className="qb-note-status" role="status">正文不能为空</div>
      )}
    </div>
  );
}

/**
 * 统一的思考详情阅读视图（待批阅 & 全部记录共用）
 * - 首屏 0% AI 剧透：原始想法 -> 状态与标签 -> 轻纸现场贴条 -> 安静留白手写批注区
 * - AI 线索收敛为停靠在底部操作栏上方的独立抽屉（AiClueDrawer），展开时不遮挡上方批注滚动区
 */
export function QuestionDetailContent({
  recordKey,
  rawInput,
  userNote,
  restoredQuestion,
  topicTags,
  availableTags = [],
  contextText,
  imagePath,
  sourceApp,
  sourceTitle,
  sourceAnchor,
  metaPrefix,
  onOpenAnchor,
  onSaveBeaconText,
  onSaveUserNote,
  onSaveTags,
  activeTags = [],
  onClickTag,
  readOnly = false,
}: QuestionDetailContentProps) {
  const [showFullContext, setShowFullContext] = useState(false);
  const imageKey = imagePath ? `${recordKey}:${imagePath}` : null;
  const [loadedImage, setLoadedImage] = useState<{ key: string; url: string | null } | null>(null);
  const imageResult = loadedImage?.key === imageKey ? loadedImage : null;
  const imageDataUrl = imageKey ? imageResult?.url ?? recentImages.get(imageKey) : undefined;
  const imageUnavailable = imageResult?.url === null && !imageDataUrl;
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [editingTags, setEditingTags] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [tagHighlightIdx, setTagHighlightIdx] = useState(-1);
  const [savingTags, setSavingTags] = useState(false);
  const tagSavePending = useRef(false);
  const tagEditorId = useId();
  const tagRowRef = useRef<HTMLDivElement | null>(null);
  const tagEditorRef = useRef<HTMLDivElement | null>(null);
  const tagTriggerRef = useRef<HTMLButtonElement | null>(null);
  const tagInputRef = useRef<HTMLInputElement | null>(null);
  const hasTagCapacity = topicTags.length < MAX_USER_TOPIC_TAGS;

  const toggleTagEditor = (open: boolean) => {
    setEditingTags(open);
    setTagDraft("");
    setTagHighlightIdx(-1);
    if (!open) tagTriggerRef.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const row = tagRowRef.current;
    const editor = tagEditorRef.current;
    if (!editingTags || !row || !editor) return;

    const placeEditor = () => {
      const bounds = row.getBoundingClientRect();
      const gutter = 8;
      const gap = 6;
      const width = Math.min(310, bounds.width, window.innerWidth - 2 * gutter);
      const below = window.innerHeight - bounds.bottom - gap - gutter;
      const above = bounds.top - gap - gutter;
      editor.style.width = `${width}px`;
      const openAbove = below < editor.scrollHeight + 2 && above > below;
      editor.style.left = `${Math.max(gutter, Math.min(bounds.left, window.innerWidth - width - gutter))}px`;
      editor.style.top = openAbove ? "auto" : `${bounds.bottom + gap}px`;
      editor.style.bottom = openAbove ? `${window.innerHeight - bounds.top + gap}px` : "auto";
      editor.style.maxHeight = `${Math.max(0, openAbove ? above : below)}px`;
    };
    placeEditor();

    const sizeObserver = new ResizeObserver(placeEditor);
    sizeObserver.observe(row);
    sizeObserver.observe(editor);
    const viewportObserver = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) setEditingTags(false);
    });
    viewportObserver.observe(row);
    window.addEventListener("resize", placeEditor);
    window.addEventListener("scroll", placeEditor, { capture: true, passive: true });
    return () => {
      sizeObserver.disconnect();
      viewportObserver.disconnect();
      window.removeEventListener("resize", placeEditor);
      window.removeEventListener("scroll", placeEditor, true);
    };
  }, [editingTags]);

  useLayoutEffect(() => {
    if (editingTags) {
      (tagInputRef.current ?? tagEditorRef.current?.querySelector("button"))?.focus({ preventScroll: true });
    }
  }, [editingTags, hasTagCapacity]);

  useEffect(() => {
    if (!editingTags) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !tagEditorRef.current?.contains(event.target) &&
        !tagTriggerRef.current?.contains(event.target)
      ) {
        setEditingTags(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [editingTags]);

  const activeTagSet = useMemo(
    () => new Set(activeTags.map((t) => t.trim().toLowerCase()).filter(Boolean)),
    [activeTags],
  );

  const normalizedDraft = normalizeTagInput(tagDraft);
  const query = normalizedDraft.toLowerCase();
  const currentTags = new Set(topicTags.map((tag) => tag.trim().toLowerCase()));
  const matchingTags = editingTags && hasTagCapacity && (!tagDraft.trim() || query)
    ? availableTags.filter(({ tag }) => !currentTags.has(tag.toLowerCase()) && tag.toLowerCase().includes(query))
    : [];
  const exactTag = query ? matchingTags.find(({ tag }) => tag.toLowerCase() === query) : undefined;
  const visibleMatches = exactTag
    ? [exactTag, ...matchingTags.filter((match) => match !== exactTag).slice(0, 2)]
    : matchingTags.slice(0, 3);
  const tagSuggestions = visibleMatches.map(({ tag }) => ({ tag, create: false }));
  if (hasTagCapacity && query && !currentTags.has(query) && !exactTag) {
    tagSuggestions.push({ tag: normalizedDraft, create: true });
  }
  const highlightedTag = tagSuggestions[tagHighlightIdx];

  const saveTags = async (tags: string[], undoInfo?: TagSaveUndoInfo) => {
    if (!onSaveTags || tagSavePending.current) return false;
    tagSavePending.current = true;
    setSavingTags(true);
    try {
      await onSaveTags(tags, undoInfo);
      return true;
    } catch {
      // The shared save handler reports the failure through the window toast.
      return false;
    } finally {
      tagSavePending.current = false;
      setSavingTags(false);
    }
  };

  const commitAddTag = async (tag: string) => {
    if (!tag || !hasTagCapacity || currentTags.has(tag.toLowerCase())) return;
    setTagHighlightIdx(-1);
    if (await saveTags([...topicTags, tag])) {
      setTagDraft((draft) => draft === tagDraft ? "" : draft);
    }
  };

  const handleRemoveTag = (tag: string) => {
    if (tagSavePending.current) return;
    setTagHighlightIdx(-1);
    // Move focus before the active remove button disappears from the DOM.
    (tagInputRef.current ?? tagEditorRef.current?.querySelector("button"))?.focus({ preventScroll: true });
    void saveTags(topicTags.filter((value) => value !== tag), { removedTag: tag, previousTags: topicTags });
  };

  useEffect(() => {
    setLightboxOpen(false);
    if (!imageKey) return;
    const cached = recentImages.get(imageKey);
    if (cached) {
      rememberImage(imageKey, cached);
      setLoadedImage({ key: imageKey, url: cached });
      return;
    }
    let active = true;
    void ipc
      .getBeaconImageDataUrl(recordKey)
      .then(async (url) => {
        if (!active || !url) return null;
        const preview = new Image();
        preview.src = url;
        await preview.decode();
        return url;
      })
      .then((url) => {
        if (!active) return;
        if (url) rememberImage(imageKey, url);
        setLoadedImage({ key: imageKey, url });
      })
      .catch(() => {
        if (active) setLoadedImage({ key: imageKey, url: null });
      });
    return () => {
      active = false;
    };
  }, [imageKey, recordKey]);

  useEffect(() => {
    if (!lightboxOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setLightboxOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [lightboxOpen]);

  const hasImage = Boolean(imagePath);
  const primaryTitle = getPrimaryQuestionTitle(rawInput, restoredQuestion, contextText, hasImage);
  const flagBadge = getFlagBadgeLabel(rawInput, contextText, hasImage);
  const sourceName = formatSourceName(sourceTitle, sourceApp);
  const sourceAttribution = formatSourceAttribution(sourceTitle, sourceApp);
  const trimmedContext = contextText?.trim() ?? "";
  const isLongContext =
    trimmedContext.length > CONTEXT_COLLAPSE_THRESHOLD || trimmedContext.includes("\n");
  const hasContextContent = trimmedContext.length > 0 || hasImage;
  const isImageOnlyContext = trimmedContext.length === 0 && hasImage;
  const hasTextAndImageContext = trimmedContext.length > 0 && hasImage;
  const hasAttribution = !sourceAttribution.isPureThought || Boolean(sourceAnchor);
  const contextSourcePrefix = isImageOnlyContext
    ? "画面源自"
    : hasTextAndImageContext
      ? "现场源自"
      : trimmedContext
        ? "摘录自"
        : "源自";
  const contextFallbackLabel = isImageOnlyContext
    ? "屏幕现场画面"
    : hasTextAndImageContext
      ? "捕获现场上下文"
      : "划词摘录上下文";

  const renderSourceAttribution = (prefix: string) => {
    const labelText = (
      <>
        <span className="shrink-0 opacity-75">{prefix}</span>
        <span className="qb-source-link-title truncate">{sourceAttribution.primary}</span>
        {sourceAttribution.secondary && (
          <span className="shrink-0 opacity-65">· {sourceAttribution.secondary}</span>
        )}
      </>
    );

    if (sourceAnchor) {
      return (
        <button
          type="button"
          onClick={() => onOpenAnchor(sourceAnchor)}
          title={`打开来源：${sourceAttribution.full}`}
          className="qb-source-link inline-flex min-w-0 cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-left text-[11.5px]"
        >
          {labelText}
          <ExternalLink size={10.5} className="shrink-0" />
        </button>
      );
    }

    return (
      <span
        title={sourceAttribution.full}
        className="inline-flex min-w-0 items-center gap-1 text-[11.5px]"
        style={{ color: "var(--text-muted)" }}
      >
        {labelText}
      </span>
    );
  };

  const hasLeadingMeta = Boolean(metaPrefix || flagBadge);
  const hasTagControls = topicTags.length > 0 || (!readOnly && Boolean(onSaveTags));

  const renderLeadingMeta = () => (
    <>
      {metaPrefix}
      {flagBadge && (
        <span
          className="shrink-0 rounded-[6px] px-2 py-[2px] text-[10.5px] font-medium"
          style={{
            backgroundColor: "var(--bg-subtle)",
            color: "var(--text-secondary)",
          }}
        >
          {flagBadge}
        </span>
      )}
    </>
  );

  return (
    <div className="flex flex-1 flex-col select-text">
      {/* 正文、标签和捕获上下文 */}
      <div className="flex flex-col">
        {/* L1：绝对主视觉 —— 用户自己的原始想法 */}
        {readOnly ? (
          <div className="text-[21px] font-semibold leading-[1.45] tracking-[-0.015em] whitespace-pre-wrap text-[var(--text-primary)] opacity-80">
            {primaryTitle}
          </div>
        ) : (
          <BeaconTextEditor
            title={primaryTitle}
            onSave={(text) => onSaveBeaconText(recordKey, text)}
          />
        )}

        {(hasLeadingMeta || hasTagControls) && (
          <div
            ref={tagRowRef}
            className={`mt-2.5 flex flex-wrap items-center gap-x-1 gap-y-1.5 ${hasLeadingMeta ? "" : "-ml-[7px]"}`}
          >
            {renderLeadingMeta()}

            {hasLeadingMeta && hasTagControls && (
              <span
                aria-hidden="true"
                className="mx-1.5 inline-block h-[11px] w-[1px] shrink-0 bg-[var(--border-hairline)]"
              />
            )}

            {topicTags.map((tag) => {
              const isActive = activeTagSet.has(tag.trim().toLowerCase());
              return onClickTag && !readOnly ? (
                <button
                  key={tag}
                  type="button"
                  data-topic-tag={tag}
                  data-active={isActive ? "true" : "false"}
                  aria-pressed={isActive}
                  title={isActive ? `取消按「${tag}」筛选` : `在抽屉中按「${tag}」筛选`}
                  onClick={() => onClickTag(tag)}
                  className="qb-read-tag"
                >
                  <span className="qb-read-tag-hash" aria-hidden="true">#</span>
                  <span>{tag}</span>
                </button>
              ) : (
                <span key={tag} className="px-[7px] py-[2px] text-[11.5px] text-[var(--text-muted)]">
                  #{tag}
                </span>
              );
            })}

            {!readOnly && onSaveTags && (
              <button
                ref={tagTriggerRef}
                type="button"
                aria-label={topicTags.length > 0 ? "编辑标签" : "添加标签"}
                aria-haspopup="dialog"
                aria-expanded={editingTags}
                aria-controls={editingTags ? tagEditorId : undefined}
                onClick={() => toggleTagEditor(!editingTags)}
                onKeyDown={(event) => {
                  if (editingTags && event.key === "Escape") {
                    event.stopPropagation();
                    toggleTagEditor(false);
                  }
                }}
                className="qb-tag-edit-trigger"
              >
                {topicTags.length > 0 ? (
                  <><Pencil size={10.5} /><span>编辑</span></>
                ) : (
                  <><Plus size={11} /><span>添加标签</span></>
                )}
              </button>
            )}
          </div>
        )}

        {editingTags && createPortal(
          <div
            ref={tagEditorRef}
            id={tagEditorId}
            role="dialog"
            aria-labelledby={`${tagEditorId}-heading`}
            data-tag-editor="true"
            className="qb-tag-popover fixed z-40 grid gap-2.5 overflow-y-auto overscroll-contain rounded-[10px] p-3 select-text"
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Escape") {
                event.preventDefault();
                toggleTagEditor(false);
              }
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <h2 id={`${tagEditorId}-heading`} className="text-[12px] font-semibold">编辑标签</h2>
              <button
                type="button"
                aria-label="关闭标签编辑"
                className="qb-tag-icon-action"
                onClick={() => toggleTagEditor(false)}
              >
                <X size={13} />
              </button>
            </div>

            {topicTags.length > 0 && (
              <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0" aria-label="当前标签">
                {topicTags.map((tag) => (
                  <li
                    key={tag}
                    data-editing-tag={tag}
                    className="inline-flex max-w-full min-w-0 items-center gap-0.5 rounded-[5px] bg-[var(--bg-subtle)] py-px pr-0.5 pl-1.5 text-[11.5px]"
                  >
                    <span className="min-w-0 wrap-anywhere">
                      <span aria-hidden="true" className="text-[var(--accent-beacon)]">#</span>{tag}
                    </span>
                    <button
                      type="button"
                      aria-label={`移除标签 ${tag}`}
                      className="qb-tag-icon-action"
                      aria-disabled={savingTags}
                      onClick={() => handleRemoveTag(tag)}
                    >
                      <X size={11} />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {hasTagCapacity ? (
              <label className="qb-tag-search-field">
                <span aria-hidden="true" className="text-[var(--accent-beacon)]">#</span>
                <input
                  ref={tagInputRef}
                  type="text"
                  role="combobox"
                  aria-label="搜索或新建标签"
                  aria-autocomplete="list"
                  aria-expanded={tagSuggestions.length > 0}
                  aria-controls={tagSuggestions.length > 0 ? `${tagEditorId}-options` : undefined}
                  aria-activedescendant={highlightedTag ? `${tagEditorId}-option-${tagHighlightIdx}` : undefined}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="搜索或新建标签"
                  value={tagDraft}
                  onChange={(event) => {
                    setTagDraft(event.currentTarget.value);
                    setTagHighlightIdx(-1);
                  }}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && tagSuggestions.length) {
                      event.preventDefault();
                      const count = tagSuggestions.length;
                      const step = event.key === "ArrowDown" ? 1 : -1;
                      setTagHighlightIdx((previous) =>
                        previous < 0 ? (step === 1 ? 0 : count - 1) : (previous + step + count) % count,
                      );
                    } else if (event.key === "Enter" || event.key === ",") {
                      event.preventDefault();
                      if (!tagDraft.trim() && !highlightedTag) {
                        if (event.key === "Enter") toggleTagEditor(false);
                        return;
                      }
                      void commitAddTag(highlightedTag?.tag ?? exactTag?.tag ?? normalizedDraft);
                    }
                  }}
                  className="w-full min-w-0 border-0 bg-transparent text-[12px] outline-none placeholder:text-[var(--text-muted)]"
                />
              </label>
            ) : (
              <p className="text-[11.5px] text-[var(--text-muted)]">已达 {MAX_USER_TOPIC_TAGS} 个标签上限</p>
            )}

            {tagSuggestions.length > 0 && (
              <div>
                {visibleMatches.length > 0 && (
                  <p className="mb-1 px-1 text-[10.5px] text-[var(--text-muted)]">
                    {query ? "复用已有标签" : "常用标签"}
                  </p>
                )}
                <div id={`${tagEditorId}-options`} role="listbox" aria-label="标签候选">
                  {tagSuggestions.map(({ tag, create }, index) => (
                    <button
                      key={tag}
                      id={`${tagEditorId}-option-${index}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={index === tagHighlightIdx}
                      aria-disabled={savingTags}
                      data-tag-suggestion={create ? undefined : tag}
                      className="qb-tag-suggestion"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => void commitAddTag(tag)}
                    >
                      {create ? <Plus size={11} /> : <span aria-hidden="true">#</span>}
                      <span className="min-w-0 wrap-anywhere">{create ? `新建「${tag}」` : tag}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}

        {(hasContextContent || hasAttribution) && (
          <div className="qb-context-clip mt-4 py-3 pr-3.5 pl-3.5">
            <span className="qb-context-spine" aria-hidden="true" />
            <div className="flex items-start justify-between gap-4">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-[4px] shrink-0"
                  style={{ color: "var(--clip-icon)" }}
                >
                  {isImageOnlyContext ? <ImageIcon size={12.5} /> : <Quote size={12} />}
                </span>

                <div className="min-w-0 flex-1">
                  {trimmedContext.length > 0 ? (
                    <div
                      onClick={
                        !showFullContext && isLongContext
                          ? () => {
                              if (window.getSelection()?.toString()) return;
                              setShowFullContext(true);
                            }
                          : undefined
                      }
                      className={`text-[12.8px] leading-[1.72] whitespace-pre-wrap ${
                        !showFullContext && isLongContext ? "qb-context-fade cursor-pointer" : ""
                      }`}
                      style={{ color: "var(--text-quote)" }}
                    >
                      {trimmedContext}
                    </div>
                  ) : isImageOnlyContext && (
                    <div
                      className="text-[12.5px] leading-[1.68]"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {imageUnavailable ? "现场截图无法读取。" : "已捕获当时的屏幕现场画面，点击右侧缩略图可原图查看。"}
                    </div>
                  )}

                  <div
                    className={`flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11.5px] ${hasContextContent ? "mt-2" : ""}`}
                    style={{ color: "var(--text-muted)" }}
                  >
                    <div className="flex min-w-0 flex-1 items-center">
                      {hasAttribution ? (
                        renderSourceAttribution(contextSourcePrefix)
                      ) : (
                        <span className="opacity-75">{contextFallbackLabel}</span>
                      )}
                    </div>
                    {isLongContext && (
                      <button
                        type="button"
                        onClick={() => setShowFullContext((v) => !v)}
                        className="qb-transition inline-flex shrink-0 cursor-pointer items-center gap-0.5 border-0 bg-transparent p-0 text-[11px] font-medium hover:opacity-85"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <span>
                          {showFullContext
                            ? "收起"
                            : `展开全文 · ${trimmedContext.length} 字`}
                        </span>
                        {showFullContext ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {hasImage && (
                <button
                  type="button"
                  aria-label="放大查看现场截图"
                  aria-busy={!imageDataUrl && !imageUnavailable}
                  title={imageUnavailable ? "现场截图无法读取" : "点击放大查看现场截图"}
                  disabled={!imageDataUrl}
                  onClick={() => setLightboxOpen(true)}
                  className="qb-context-thumb relative h-[64px] w-[108px] shrink-0 cursor-pointer overflow-hidden rounded-[8px] border p-0.5 disabled:cursor-default"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-hairline)",
                  }}
                >
                  {imageDataUrl && (
                    <img
                      src={imageDataUrl}
                      alt="现场截图缩略图"
                      className="h-full w-full rounded-[6px] object-cover"
                    />
                  )}
                  <span
                    aria-hidden="true"
                    className="qb-context-thumb-lens pointer-events-none absolute inset-0.5 flex items-center justify-center rounded-[6px] text-white"
                    style={{ backgroundColor: "rgba(24, 24, 27, 0.42)" }}
                  >
                    <ZoomIn size={15} />
                  </span>
                </button>
              )}
            </div>
          </div>
        )}

        {lightboxOpen && imageDataUrl && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="现场截图原图预览"
            onClick={() => setLightboxOpen(false)}
            className="fixed inset-0 z-50 flex items-center justify-center p-6"
            style={{ backgroundColor: "rgba(18, 17, 15, 0.74)" }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="flex max-h-[86vh] max-w-[88vw] flex-col gap-2.5 rounded-[14px] border p-3 shadow-2xl"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-float)",
              }}
            >
              <div className="flex items-center justify-between gap-4 text-[12px]">
                <span className="truncate font-medium" style={{ color: "var(--text-secondary)" }}>
                  现场截图 · {sourceName}
                </span>
                <button
                  type="button"
                  aria-label="关闭截图预览"
                  onClick={() => setLightboxOpen(false)}
                  className="qb-transition inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent hover:opacity-80"
                  style={{ color: "var(--text-muted)" }}
                >
                  <X size={14} />
                </button>
              </div>
              <img
                src={imageDataUrl}
                alt="现场截图原图"
                className="max-h-[76vh] max-w-[84vw] rounded-[8px] object-contain"
              />
            </div>
          </div>
        )}

        {/* L3：个人想法 / 批注（大块安静白纸手写区，始终排在 AI 之前） */}
        {readOnly ? (
          userNote?.trim() ? (
            <div
              className="mt-5 text-[14px] leading-[1.7] whitespace-pre-wrap opacity-80"
              style={{ color: "var(--text-primary)" }}
            >
              {userNote}
            </div>
          ) : null
        ) : (
          onSaveUserNote && (
            <MarkdownNoteEditor
              value={userNote ?? ""}
              onSave={onSaveUserNote}
              onOpenLink={onOpenAnchor}
            />
          )
        )}
      </div>
    </div>
  );
}
