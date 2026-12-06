import { Check, Pencil, Plus, Trash2, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { DragEvent } from "react";
import type { BeaconRecordItem, DrawerGroupItem } from "../../shared/types";
import {
  formatCompactDate,
  formatListSourceName,
  getPrimaryQuestionTitle,
  isUnreadDraftRecord,
} from "./helpers";

export type DrawerBucket = "draft" | "unfiled" | number;
type SortableBucket = Exclude<DrawerBucket, "draft">;

export type DrawerDragPayload =
  | { kind: "card"; beaconId: number; sourceBucket: DrawerBucket }
  | { kind: "drawer-bucket"; bucket: SortableBucket };

export type DrawerDropTarget =
  | { kind: "draft" }
  | { kind: "unfiled" }
  | { kind: "group"; groupId: number }
  | { kind: "new-group" }
  | { kind: "trash" };

interface BucketReorderSession {
  buckets: SortableBucket[];
  sourceIndex: number;
  sourceHeight: number;
  sourcePitch: number;
  grabOffset: number;
  slotTops: number[];
}

interface BucketReorderPreview {
  session: BucketReorderSession;
  targetIndex: number;
  phase: "dragging" | "settling";
}

interface DrawerGroupRailProps {
  groups: DrawerGroupItem[];
  orderedDrawerBuckets: SortableBucket[];
  draftRecords: BeaconRecordItem[];
  unfiledRecords: BeaconRecordItem[];
  recordsByGroupId: Map<number, BeaconRecordItem[]>;
  unreadDraftCount: number;
  activeBucket: DrawerBucket;
  inTrash: boolean;
  searchMode: boolean;
  searchFocusBucket: DrawerBucket | null;
  searchDraftHitCount: number;
  searchUnfiledHitCount: number;
  searchHitCountByGroup: Map<number, number>;
  trashedCount: number;
  editingGroupId: number | null;
  settlingBucket: DrawerBucket | null;
  dragPayload: DrawerDragPayload | null;
  dropTarget: DrawerDropTarget | null;
  onSelectDraft: () => void;
  onSelectUnfiled: () => void;
  onSelectGroup: (groupId: number) => void;
  onOpenTrash: () => void;
  onCreateGroup: (beaconIds?: number[]) => Promise<void>;
  onStartEditGroup: (groupId: number | null) => void;
  onRenameGroup: (groupId: number, name: string) => Promise<void>;
  onDeleteGroup: (groupId: number) => Promise<void>;
  onDropCardToDraft: (beaconId: number) => Promise<void>;
  onDropCardToUnfiled: (beaconId: number) => Promise<void>;
  onDropCardToGroup: (beaconId: number, groupId: number) => Promise<void>;
  onDropCardToTrash: (beaconId: number) => Promise<void>;
  onReorderBuckets: (
    sourceBucket: SortableBucket,
    targetBucket: SortableBucket,
    position: "before" | "after",
  ) => Promise<void>;
  onDragDrawerBucketStart: (bucket: SortableBucket) => void;
  onDragEnd: () => void;
  onSetDropTarget: (target: DrawerDropTarget | null) => void;
}

function InlineGroupRenameInput({
  initialName,
  onCommit,
  onCancel,
}: {
  initialName: string;
  onCommit: (nextName: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initialName);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const doneRef = useRef(false);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  const submit = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCommit(draft);
  };

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1" onClick={(e) => e.stopPropagation()}>
      <input
        ref={inputRef}
        type="text"
        aria-label="分组名称"
        maxLength={32}
        value={draft}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onBlur={submit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            doneRef.current = true;
            onCancel();
          }
        }}
        className="min-w-0 flex-1 rounded-[5px] border px-1.5 py-0.5 text-[12.5px] font-semibold outline-none select-text"
        style={{
          backgroundColor: "var(--bg-elevated)",
          borderColor: "var(--s-ac)",
          color: "var(--text-primary)",
        }}
      />
      <button
        type="button"
        aria-label="保存分组名"
        onMouseDown={(e) => e.preventDefault()}
        onClick={submit}
        className="qb-transition inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] border-0"
        style={{
          backgroundColor: "var(--s-ac)",
          color: "var(--drawer-badge-fg)",
        }}
      >
        <Check size={11} />
      </button>
    </div>
  );
}

export function DrawerGroupRail({
  groups,
  orderedDrawerBuckets,
  draftRecords,
  unfiledRecords,
  recordsByGroupId,
  unreadDraftCount,
  activeBucket,
  inTrash,
  searchMode,
  searchFocusBucket,
  searchDraftHitCount,
  searchUnfiledHitCount,
  searchHitCountByGroup,
  trashedCount,
  editingGroupId,
  settlingBucket,
  dragPayload,
  dropTarget,
  onSelectDraft,
  onSelectUnfiled,
  onSelectGroup,
  onOpenTrash,
  onCreateGroup,
  onStartEditGroup,
  onRenameGroup,
  onDeleteGroup,
  onDropCardToDraft,
  onDropCardToUnfiled,
  onDropCardToGroup,
  onDropCardToTrash,
  onReorderBuckets,
  onDragDrawerBucketStart,
  onDragEnd,
  onSetDropTarget,
}: DrawerGroupRailProps) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [reorderPreview, setReorderPreview] = useState<BucketReorderPreview | null>(null);
  const [reorderReleasePoint, setReorderReleasePoint] = useState<{ x: number; y: number } | null>(null);
  const drawerListRef = useRef<HTMLDivElement | null>(null);
  const reorderSessionRef = useRef<BucketReorderSession | null>(null);

  const commitRename = async (group: DrawerGroupItem, nextName: string) => {
    const trimmed = nextName.trim();
    onStartEditGroup(null);
    if (!trimmed || trimmed === group.name) return;
    await onRenameGroup(group.id, trimmed);
  };

  const isDraggingCard = dragPayload?.kind === "card";
  const isDraggingDrawerBucket = dragPayload?.kind === "drawer-bucket";
  const hasSpecificSelection =
    inTrash || (searchMode ? searchFocusBucket !== null : activeBucket !== "draft");

  const groupById = new Map<number, DrawerGroupItem>();
  for (const g of groups) groupById.set(g.id, g);

  const visibleDrawerBuckets = orderedDrawerBuckets.filter(
    (bucket) => bucket === "unfiled" || groupById.has(bucket),
  );
  const canReorderDrawer = visibleDrawerBuckets.length > 1 && reorderPreview?.phase !== "settling";
  const hasSameBucketOrder = (session: BucketReorderSession) =>
    session.buckets.length === visibleDrawerBuckets.length &&
    session.buckets.every((bucket, index) => bucket === visibleDrawerBuckets[index]);
  const preview = reorderPreview && hasSameBucketOrder(reorderPreview.session) ? reorderPreview : null;

  useLayoutEffect(() => {
    if (reorderPreview?.phase !== "settling") return;
    if (!preview) {
      setReorderPreview(null);
      return;
    }
    const { session, targetIndex } = preview;
    const commit = () => {
      setReorderPreview(null);
      if (targetIndex === session.sourceIndex) return;
      void onReorderBuckets(
        session.buckets[session.sourceIndex],
        session.buckets[targetIndex],
        targetIndex < session.sourceIndex ? "before" : "after",
      );
    };

    // Leave the same row offsets and transitions in place until the preview reaches the new layout.
    const list = drawerListRef.current;
    const rows = Array.from(list?.querySelectorAll("[data-drawer-bucket-slot]") ?? []);
    const transitions = rows.flatMap((row) => row.getAnimations().filter(
      (animation) => animation instanceof CSSTransition && animation.transitionProperty === "top",
    ));
    if (transitions.length === 0) {
      commit();
      return;
    }
    let canceled = false;
    void Promise.allSettled(transitions.map((transition) => transition.finished)).then(() => {
      if (!canceled) commit();
    });
    return () => { canceled = true; };
  }, [onReorderBuckets, preview, reorderPreview]);

  const startBucketReorder = (event: DragEvent<HTMLDivElement>, bucket: SortableBucket) => {
    const list = drawerListRef.current;
    const sourceIndex = visibleDrawerBuckets.indexOf(bucket);
    if (!list || !canReorderDrawer || sourceIndex < 0) {
      event.preventDefault();
      return;
    }
    const rows = Array.from(list.querySelectorAll("[data-drawer-bucket-slot]"));
    const heights = rows.map((row) => row.getBoundingClientRect().height);
    const gap = Number.parseFloat(getComputedStyle(list).rowGap) || 0;
    const sourceRect = event.currentTarget.getBoundingClientRect();
    const sourceHeight = sourceRect.height;
    const slotTops = [0];
    heights.forEach((height, index) => {
      if (index !== sourceIndex) slotTops.push(slotTops[slotTops.length - 1] + height + gap);
    });
    reorderSessionRef.current = {
      buckets: visibleDrawerBuckets,
      sourceIndex,
      sourceHeight,
      sourcePitch: heights[sourceIndex] + gap,
      grabOffset: Math.max(0, Math.min(sourceHeight, event.clientY - sourceRect.top)),
      slotTops,
    };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", `drawer:${bucket}`);
    onDragDrawerBucketStart(bucket);
  };

  const getBucketTargetIndex = (
    event: DragEvent<HTMLDivElement>,
    session: BucketReorderSession,
  ) => {
    // Use the resting layout so an animating row cannot change its own hit area.
    const projectedTop = event.clientY - event.currentTarget.getBoundingClientRect().top - session.grabOffset;
    const lastIndex = session.slotTops.length - 1;
    const nextIndex = session.slotTops.findIndex((top, index) =>
      index < lastIndex && projectedTop < (top + session.slotTops[index + 1]) / 2,
    );
    return nextIndex < 0 ? lastIndex : nextIndex;
  };

  const endBucketReorder = (event: DragEvent<HTMLDivElement>, targetIndex?: number) => {
    const session = reorderSessionRef.current;
    if (!session) return;
    reorderSessionRef.current = null;
    setReorderReleasePoint({ x: event.clientX, y: event.clientY });
    setReorderPreview((previous) => {
      const destination = targetIndex ?? session.sourceIndex;
      if (!hasSameBucketOrder(session) || (!previous && destination === session.sourceIndex)) return null;
      return { session, targetIndex: destination, phase: "settling" };
    });
    onDragEnd();
  };

  // 上方前场「草稿」状态
  const isDraftSelected =
    !inTrash && (searchMode ? searchFocusBucket === "draft" : activeBucket === "draft");
  const canDropToDraft = isDraggingCard && dragPayload.sourceBucket !== "draft";
  const isDraftDrop = dropTarget?.kind === "draft" && canDropToDraft;
  const isDraftSearchMiss = !inTrash && searchMode && searchDraftHitCount === 0;
  const isDraftSettling = settlingBucket === "draft";

  const latestDraft = draftRecords[0] ?? null;
  const secondDraft = draftRecords[1] ?? null;
  const latestDraftTitle = latestDraft
    ? getPrimaryQuestionTitle(
        latestDraft.rawInput,
        latestDraft.restoredQuestion,
        latestDraft.contextText,
        Boolean(latestDraft.imagePath),
      )
    : null;
  const latestDraftSource = latestDraft
    ? formatListSourceName(latestDraft.sourceTitle, latestDraft.sourceApp)
    : null;
  const latestDraftUnread = latestDraft ? isUnreadDraftRecord(latestDraft) : false;
  const secondDraftTitle = secondDraft
    ? getPrimaryQuestionTitle(
        secondDraft.rawInput,
        secondDraft.restoredQuestion,
        secondDraft.contextText,
        Boolean(secondDraft.imagePath),
      )
    : null;

  const draftStackClasses = [
    "qb-drawer-stack",
    "is-draft-loose",
    isDraftSelected ? "is-selected" : "",
    isDraftDrop ? "is-drop" : "",
    isDraftSearchMiss ? "search-miss" : "",
    isDraftSettling ? "just-settled" : "",
  ]
    .filter(Boolean)
    .join(" ");

  // 下方后场抽屉「未分组」状态（100% 复用原 M0 中性素纸叠）
  const isUnfiledSelected =
    !inTrash && (searchMode ? searchFocusBucket === "unfiled" : activeBucket === "unfiled");
  const canDropToUnfiled = isDraggingCard && dragPayload.sourceBucket !== "unfiled";
  const isUnfiledDrop = dropTarget?.kind === "unfiled" && canDropToUnfiled;
  const isUnfiledSearchMiss = !inTrash && searchMode && searchUnfiledHitCount === 0;
  const isUnfiledSettling = settlingBucket === "unfiled";

  const latestUnfiled = unfiledRecords[0] ?? null;
  const unfiledPreview = latestUnfiled
    ? getPrimaryQuestionTitle(
        latestUnfiled.rawInput,
        latestUnfiled.restoredQuestion,
        latestUnfiled.contextText,
        Boolean(latestUnfiled.imagePath),
      )
    : null;

  const isNewGroupDrop = dropTarget?.kind === "new-group" && isDraggingCard;
  const isTrashDropOver = dropTarget?.kind === "trash" && isDraggingCard;
  const isTrashDragArmed = isDraggingCard && !isTrashDropOver;

  const trashFooterClasses = [
    "qb-drawer-trash-footer",
    isTrashDropOver
      ? "is-drop-over"
      : isTrashDragArmed
        ? "is-drag-armed"
        : inTrash
          ? "is-selected"
          : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <aside
      data-drawer-rail="true"
      className="qb-drawer-rail flex shrink-0 flex-col overflow-hidden"
    >
      {/* 统一单滚动容器：前场草稿 + 渐隐细金线 + 后场抽屉共享同一滚动条槽位，确保左右 0px 严丝合缝对齐 */}
      <div
        className="qb-drawer-rail-list qb-scroll flex-1 overflow-y-auto px-4 pt-3.5 pb-5"
        data-has-selection={hasSpecificSelection ? "true" : "false"}
        data-card-dragging={isDraggingCard ? "true" : undefined}
        data-bucket-hover-suppressed={isDraggingDrawerBucket || preview || reorderReleasePoint ? "true" : undefined}
        onPointerMove={(event) => {
          if (
            !isDraggingDrawerBucket && !preview && reorderReleasePoint &&
            (event.clientX !== reorderReleasePoint.x || event.clientY !== reorderReleasePoint.y)
          ) {
            setReorderReleasePoint(null);
          }
        }}
      >
        <div className="flex flex-col">
          {/* ============ 上半区：前场「草稿」（A2：眉标身份 + 卡内直出鲜活内容） ============ */}
          <div className="pb-4">
            <div className="mr-[6px] mb-2.5 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                {(isDraftSelected || unreadDraftCount > 0) && (
                  <span
                    aria-hidden="true"
                    className="h-[6px] w-[6px] shrink-0 rounded-full"
                    style={{
                      backgroundColor: "var(--accent-beacon)",
                      opacity: isDraftSelected || unreadDraftCount > 0 ? 1 : 0.45,
                    }}
                  />
                )}
                <span
                  className="text-[12px] font-semibold tracking-[0.01em]"
                  style={{ color: "var(--text-primary)" }}
                >
                  草稿
                </span>
                <span
                  data-drawer-draft-badge="true"
                  className="qb-mono text-[11px] font-medium"
                  style={
                    isDraftDrop
                      ? {
                          backgroundColor: "var(--drawer-draft-ac)",
                          color: "var(--drawer-badge-fg)",
                          borderRadius: "999px",
                          padding: "0.5px 6px",
                        }
                      : searchMode && searchDraftHitCount > 0
                        ? {
                            backgroundColor: isDraftSelected
                              ? "var(--drawer-draft-ac)"
                              : "var(--accent-beacon-bg)",
                            color: isDraftSelected
                              ? "var(--drawer-badge-fg)"
                              : "var(--drawer-draft-ac)",
                            borderRadius: "999px",
                            padding: "0.5px 6px",
                          }
                        : { color: "var(--text-muted)" }
                  }
                >
                  {isDraftDrop
                    ? "+1"
                    : searchMode
                      ? searchDraftHitCount > 0
                        ? `命中 ${searchDraftHitCount}`
                        : "0"
                      : draftRecords.length}
                </span>
              </div>

              {unreadDraftCount > 0 && !searchMode && !isDraftDrop && (
                <span
                  data-drawer-unread-badge="true"
                  className="shrink-0 text-[11px] font-medium"
                  style={{ color: "var(--accent-beacon)" }}
                >
                  {unreadDraftCount} 新
                </span>
              )}
            </div>

            <div
              role="button"
              tabIndex={0}
              data-drawer-draft="true"
              data-palette="draft"
              data-selected={isDraftSelected ? "true" : undefined}
              onClick={onSelectDraft}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectDraft();
                }
              }}
              onDragOver={(e) => {
                if (!canDropToDraft) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (dropTarget?.kind !== "draft") {
                  onSetDropTarget({ kind: "draft" });
                }
              }}
              onDragLeave={(e) => {
                if (
                  dropTarget?.kind === "draft" &&
                  !e.currentTarget.contains(e.relatedTarget as Node | null)
                ) {
                  onSetDropTarget(null);
                }
              }}
              onDrop={(e) => {
                if (!canDropToDraft) return;
                e.preventDefault();
                const beaconId = dragPayload.beaconId;
                onSetDropTarget(null);
                onDragEnd();
                void onDropCardToDraft(beaconId);
              }}
              className={draftStackClasses}
            >
              {draftRecords.length >= 3 && (
                <div
                  aria-hidden="true"
                  className="qb-drawer-stack-layer qb-drawer-stack-b2"
                />
              )}
              {draftRecords.length >= 2 && (
                <div
                  aria-hidden="true"
                  className="qb-drawer-stack-layer qb-drawer-stack-b1"
                />
              )}

              <div className="qb-drawer-stack-top">
                {latestDraft && latestDraftTitle ? (
                  <>
                    <div
                      className="mb-1.5 flex items-center justify-between gap-2 text-[10.5px]"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <span
                        className="qb-mono shrink-0"
                        style={
                          latestDraftUnread
                            ? { color: "var(--drawer-unread-time)", fontWeight: 500 }
                            : undefined
                        }
                      >
                        {formatCompactDate(latestDraft.createdAt)}
                      </span>
                      {latestDraftSource && (
                        <span className="min-w-0 truncate">{latestDraftSource}</span>
                      )}
                    </div>

                    <div
                      className="line-clamp-2 text-[12.5px] font-medium leading-[1.46]"
                      style={{ color: "var(--text-primary)" }}
                    >
                      {latestDraftTitle}
                    </div>

                    {secondDraftTitle && (
                      <div
                        className="mt-2 truncate pt-1.5 text-[11px] leading-[1.4]"
                        style={{
                          borderTop: "1px solid var(--border-hairline-soft)",
                          color: "var(--text-muted)",
                        }}
                      >
                        {secondDraftTitle}
                      </div>
                    )}
                  </>
                ) : (
                  <div
                    className="py-1 text-[12px] leading-[1.5]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    暂无草稿
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* ============ 一条渐隐暖金分界线（左右与上下纸叠顶层严格齐平） ============ */}
          <div
            aria-hidden="true"
            data-drawer-gold-divider="true"
            className="qb-drawer-gold-divider shrink-0"
          />

          {/* ============ 下半区：后场「抽屉」（未分组与自定义彩色厚纸叠统一排序） ============ */}
          <div className="flex flex-col gap-3.5 pt-3.5">
            <div className="mr-[6px] flex items-center justify-between gap-2">
              <div
                className="min-w-0 truncate text-[12px] font-semibold tracking-[0.01em]"
                style={{ color: "var(--text-secondary)" }}
              >
                {!inTrash && searchMode ? "抽屉 · 命中分布" : "抽屉"}
              </div>
              <button
                type="button"
                data-drawer-create-group="true"
                aria-label="新建分组"
                title="新建分组"
                onClick={() => void onCreateGroup()}
                onDragOver={(e) => {
                  if (!isDraggingCard) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dropTarget?.kind !== "new-group") {
                    onSetDropTarget({ kind: "new-group" });
                  }
                }}
                onDragLeave={(e) => {
                  if (
                    dropTarget?.kind === "new-group" &&
                    !e.currentTarget.contains(e.relatedTarget as Node | null)
                  ) {
                    onSetDropTarget(null);
                  }
                }}
                onDrop={(e) => {
                  if (!isDraggingCard) return;
                  e.preventDefault();
                  const beaconId = dragPayload.beaconId;
                  onSetDropTarget(null);
                  onDragEnd();
                  void onCreateGroup([beaconId]);
                }}
                className={
                  isNewGroupDrop
                    ? "qb-transition inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] px-2 text-[11px] font-medium"
                    : "qb-icon-btn h-6 w-6 shrink-0 text-[var(--text-muted)]"
                }
                style={
                  isNewGroupDrop
                    ? {
                        backgroundColor: "var(--status-ready-bg)",
                        color: "var(--status-ready-fg)",
                        boxShadow: "inset 0 0 0 1px var(--accent-beacon)",
                      }
                    : undefined
                }
              >
                <Plus size={isNewGroupDrop ? 12 : 14} strokeWidth={1.85} />
                {isNewGroupDrop && <span>新建分组</span>}
              </button>
            </div>

            <div
              ref={drawerListRef}
              data-drawer-group-list="true"
              data-reordering={preview?.phase}
              className="qb-drawer-group-list"
              onDragOver={(event) => {
                const session = reorderSessionRef.current;
                if (!session || !hasSameBucketOrder(session)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                const targetIndex = getBucketTargetIndex(event, session);
                setReorderPreview((previous) =>
                  previous?.session === session && previous.targetIndex === targetIndex
                    ? previous
                    : { session, targetIndex, phase: "dragging" },
                );
              }}
              onDrop={(event) => {
                const session = reorderSessionRef.current;
                if (!session) return;
                event.preventDefault();
                endBucketReorder(event, getBucketTargetIndex(event, session));
              }}
            >
              {visibleDrawerBuckets.map((bucket, itemIndex) => {
                let offset = 0;
                const isSource = preview?.session.sourceIndex === itemIndex;
                if (preview) {
                  const { sourceIndex, sourcePitch, slotTops } = preview.session;
                  if (isSource) {
                    offset = slotTops[preview.targetIndex] - slotTops[sourceIndex];
                  } else if (sourceIndex < itemIndex && itemIndex <= preview.targetIndex) {
                    offset = -sourcePitch;
                  } else if (preview.targetIndex <= itemIndex && itemIndex < sourceIndex) {
                    offset = sourcePitch;
                  }
                }
                const reorderPosition = offset ? { top: offset } : undefined;
                const placeholder = isSource && preview && (
                  <div
                    aria-hidden="true"
                    data-drawer-reorder-placeholder="true"
                    className="qb-drawer-reorder-placeholder"
                    style={{ height: preview.session.sourceHeight }}
                  />
                );

                if (bucket === "unfiled") {
                  const unfiledStackClasses = [
                    "qb-drawer-stack",
                    isUnfiledSelected ? "is-selected" : "",
                    isUnfiledDrop ? "is-drop" : "",
                    isUnfiledSearchMiss ? "search-miss" : "",
                    isUnfiledSettling ? "just-settled" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");

                  return (
                    <div
                      key="unfiled"
                      data-drawer-bucket-slot="unfiled"
                      data-reorder-source={isSource ? "true" : undefined}
                      style={reorderPosition}
                      onDragOver={(e) => {
                        if (!canDropToUnfiled) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                        if (dropTarget?.kind !== "unfiled") {
                          onSetDropTarget({ kind: "unfiled" });
                        }
                      }}
                      onDragLeave={(e) => {
                        if (
                          dropTarget?.kind === "unfiled" &&
                          !e.currentTarget.contains(e.relatedTarget as Node | null)
                        ) {
                          onSetDropTarget(null);
                        }
                      }}
                      onDrop={(e) => {
                        if (!canDropToUnfiled) return;
                        e.preventDefault();
                        onDragEnd();
                        void onDropCardToUnfiled(dragPayload.beaconId);
                      }}
                      className="qb-drawer-bucket-slot"
                    >
                      {placeholder}
                      <div
                        role="button"
                        tabIndex={0}
                        data-drawer-ungrouped="true"
                        data-drawer-unfiled="true"
                        data-drawer-bucket-item="unfiled"
                        data-palette="neutral"
                        data-selected={isUnfiledSelected ? "true" : undefined}
                        draggable={canReorderDrawer}
                        title={canReorderDrawer ? "未分组（支持拖拽调整顺序）" : "未分组"}
                        onClick={onSelectUnfiled}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onSelectUnfiled();
                          }
                        }}
                        onDragStart={(event) => startBucketReorder(event, "unfiled")}
                        onDragEnd={endBucketReorder}
                        className={unfiledStackClasses}
                      >
                        {unfiledRecords.length >= 3 && (
                          <div
                            aria-hidden="true"
                            className="qb-drawer-stack-layer qb-drawer-stack-b2"
                          />
                        )}
                        {unfiledRecords.length >= 2 && (
                          <div
                            aria-hidden="true"
                            className="qb-drawer-stack-layer qb-drawer-stack-b1"
                          />
                        )}

                        <div className="qb-drawer-stack-top">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-center gap-1.5">
                              {isUnfiledSelected && (
                                <span
                                  aria-hidden="true"
                                  className="h-[6px] w-[6px] shrink-0 rounded-full"
                                  style={{ backgroundColor: "var(--s-ac)" }}
                                />
                              )}
                              <span
                                className="truncate text-[13px] font-semibold leading-[1.35]"
                                style={{ color: "var(--text-primary)" }}
                              >
                                未分组
                              </span>
                            </div>

                            <span
                              data-drawer-ungrouped-badge="true"
                              className="qb-mono inline-flex min-w-[20px] shrink-0 items-center justify-center rounded-full px-1.5 py-[1px] text-[11px] font-semibold"
                              style={
                                isUnfiledDrop
                                  ? {
                                      backgroundColor: "var(--s-ac)",
                                      color: "var(--drawer-badge-fg)",
                                    }
                                  : searchMode && searchUnfiledHitCount > 0
                                    ? {
                                        backgroundColor: isUnfiledSelected
                                          ? "var(--s-ac)"
                                          : "color-mix(in srgb, var(--s-ac) 16%, transparent)",
                                        color: isUnfiledSelected
                                          ? "var(--drawer-badge-fg)"
                                          : "var(--s-ac)",
                                      }
                                    : isUnfiledSelected
                                      ? {
                                          backgroundColor: "var(--s-ac)",
                                          color: "var(--drawer-badge-fg)",
                                        }
                                      : {
                                          color: "var(--s-ac)",
                                          opacity: 0.88,
                                        }
                              }
                            >
                              {isUnfiledDrop
                                ? "+1"
                                : searchMode
                                  ? searchUnfiledHitCount > 0
                                    ? `命中 ${searchUnfiledHitCount}`
                                    : "0"
                                  : unfiledRecords.length}
                            </span>
                          </div>

                          <div
                            className="mt-1.5 line-clamp-2 min-h-[1.45em] text-[12px] leading-[1.5]"
                            style={{
                              color: unfiledPreview
                                ? "var(--text-secondary)"
                                : "var(--text-muted)",
                            }}
                          >
                            {unfiledPreview ?? "暂未分组与 14 天沉降的记录"}
                          </div>
                        </div>
                      </div>

                    </div>
                  );
                }

                const group = groupById.get(bucket);
                if (!group) return null;

                const items = recordsByGroupId.get(group.id) ?? [];
                const latest = items[0];
                const hitCount = searchHitCountByGroup.get(group.id) ?? 0;
                const isSelected =
                  !inTrash &&
                  (searchMode
                    ? searchFocusBucket === group.id
                    : activeBucket === group.id);
                const isEditing = editingGroupId === group.id;
                const isConfirmDelete = confirmDeleteId === group.id;
                const canDropCardHere =
                  isDraggingCard && dragPayload.sourceBucket !== group.id;
                const isDropTarget =
                  dropTarget?.kind === "group" &&
                  dropTarget.groupId === group.id &&
                  canDropCardHere;
                const isSearchMiss = !inTrash && searchMode && hitCount === 0;
                const isSettling = settlingBucket === group.id;

                const previewText = latest
                  ? getPrimaryQuestionTitle(
                      latest.rawInput,
                      latest.restoredQuestion,
                      latest.contextText,
                      Boolean(latest.imagePath),
                    )
                  : null;

                const stackClasses = [
                  "qb-drawer-stack",
                  isSelected ? "is-selected" : "",
                  isDropTarget ? "is-drop" : "",
                  isSearchMiss ? "search-miss" : "",
                  isSettling ? "just-settled" : "",
                ]
                  .filter(Boolean)
                  .join(" ");

                return (
                  <div
                    key={group.id}
                    data-drawer-group-slot={group.id}
                    data-drawer-bucket-slot={String(group.id)}
                    data-reorder-source={isSource ? "true" : undefined}
                    style={reorderPosition}
                    onDragOver={(e) => {
                      if (!canDropCardHere) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      if (dropTarget?.kind !== "group" || dropTarget.groupId !== group.id) {
                        onSetDropTarget({ kind: "group", groupId: group.id });
                      }
                    }}
                    onDragLeave={(e) => {
                      if (
                        dropTarget?.kind === "group" && dropTarget.groupId === group.id &&
                        !e.currentTarget.contains(e.relatedTarget as Node | null)
                      ) {
                        onSetDropTarget(null);
                      }
                    }}
                    onDrop={(e) => {
                      if (!canDropCardHere) return;
                      e.preventDefault();
                      onDragEnd();
                      void onDropCardToGroup(dragPayload.beaconId, group.id);
                    }}
                    className="qb-drawer-bucket-slot"
                  >
                    {placeholder}
                    <div
                      role="button"
                      tabIndex={0}
                      data-drawer-group-id={group.id}
                      data-drawer-group-name={group.name}
                      data-drawer-bucket-item={String(group.id)}
                      data-palette={group.palette}
                      data-selected={isSelected ? "true" : undefined}
                      draggable={canReorderDrawer && !isEditing && !isConfirmDelete}
                      onClick={() => {
                        if (isEditing || isConfirmDelete) return;
                        onSelectGroup(group.id);
                      }}
                      onKeyDown={(e) => {
                        if (isEditing || isConfirmDelete) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectGroup(group.id);
                        }
                      }}
                      onDragStart={(e) => {
                        if (isEditing || isConfirmDelete) {
                          e.preventDefault();
                          return;
                        }
                        startBucketReorder(e, group.id);
                      }}
                      onDragEnd={endBucketReorder}
                      className={stackClasses}
                    >
                      {items.length >= 3 && (
                        <div
                          aria-hidden="true"
                          className="qb-drawer-stack-layer qb-drawer-stack-b2"
                        />
                      )}
                      {items.length >= 2 && (
                        <div
                          aria-hidden="true"
                          className="qb-drawer-stack-layer qb-drawer-stack-b1"
                        />
                      )}

                      <div className="qb-drawer-stack-top">
                        <div className="flex min-h-5 items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            {isSelected && (
                              <span
                                aria-hidden="true"
                                className="h-[6px] w-[6px] shrink-0 rounded-full"
                                style={{ backgroundColor: "var(--s-ac)" }}
                              />
                            )}
                            {isEditing ? (
                              <InlineGroupRenameInput
                                key={group.id}
                                initialName={group.name}
                                onCommit={(nextName) => void commitRename(group, nextName)}
                                onCancel={() => onStartEditGroup(null)}
                              />
                            ) : (
                              <span
                                onDoubleClick={(e) => {
                                  e.stopPropagation();
                                  onStartEditGroup(group.id);
                                }}
                                title={`${group.name}（双击重命名，拖动调整顺序）`}
                                className="truncate text-[13px] font-semibold leading-[1.35]"
                                style={{ color: "var(--text-primary)" }}
                              >
                                {group.name}
                              </span>
                            )}
                          </div>

                          {!isEditing && (isConfirmDelete ? (
                            <div
                              className="flex shrink-0 items-center gap-1"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                aria-label={`确认删除分组 ${group.name}`}
                                onClick={() => {
                                  setConfirmDeleteId(null);
                                  void onDeleteGroup(group.id);
                                }}
                                className="qb-transition cursor-pointer rounded-[5px] border-0 px-1.5 py-0.5 text-[10.5px] font-medium"
                                style={{
                                  backgroundColor: "var(--accent-challenge)",
                                  color: "#ffffff",
                                }}
                              >
                                删组
                              </button>
                              <button
                                type="button"
                                aria-label="取消删除分组"
                                onClick={() => setConfirmDeleteId(null)}
                                className="qb-transition inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent hover:bg-[var(--bg-hover)]"
                                style={{ color: "var(--text-muted)" }}
                              >
                                <X size={11} />
                              </button>
                            </div>
                          ) : (
                            <div className="flex shrink-0 items-center gap-1">
                              {!isDropTarget && (
                                <div
                                  className="qb-drawer-stack-actions flex items-center gap-0.5"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <button
                                    type="button"
                                    aria-label={`重命名分组 ${group.name}`}
                                    title="重命名分组"
                                    onClick={() => onStartEditGroup(group.id)}
                                    className="qb-transition inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent hover:bg-[var(--bg-hover)]"
                                    style={{ color: "var(--text-muted)" }}
                                  >
                                    <Pencil size={10.5} />
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`删除分组 ${group.name}`}
                                    title="删除分组（记录退回未分组）"
                                    onClick={() => setConfirmDeleteId(group.id)}
                                    className="qb-transition inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent hover:bg-[var(--status-failed-bg)]"
                                    style={{ color: "var(--text-muted)" }}
                                  >
                                    <Trash2 size={10.5} />
                                  </button>
                                </div>
                              )}

                              <span
                                data-drawer-group-badge={group.id}
                                className="qb-mono inline-flex min-w-[20px] items-center justify-center rounded-full px-1.5 py-[1px] text-[11px] font-semibold"
                                style={
                                  isDropTarget
                                    ? {
                                        backgroundColor: "var(--s-ac)",
                                        color: "var(--drawer-badge-fg)",
                                      }
                                    : searchMode && hitCount > 0
                                      ? {
                                          backgroundColor: isSelected
                                            ? "var(--s-ac)"
                                            : "color-mix(in srgb, var(--s-ac) 16%, transparent)",
                                          color: isSelected
                                            ? "var(--drawer-badge-fg)"
                                            : "var(--s-ac)",
                                        }
                                      : isSelected
                                        ? {
                                            backgroundColor: "var(--s-ac)",
                                            color: "var(--drawer-badge-fg)",
                                          }
                                        : {
                                            color: "var(--s-ac)",
                                            opacity: 0.88,
                                          }
                                }
                              >
                                {isDropTarget
                                  ? "+1"
                                  : searchMode
                                    ? hitCount > 0
                                      ? `命中 ${hitCount}`
                                      : "0"
                                    : items.length}
                              </span>
                            </div>
                          ))}
                        </div>

                        <div
                          className="mt-1.5 line-clamp-2 min-h-[1.45em] text-[12px] leading-[1.5]"
                          style={{
                            color: previewText
                              ? "var(--text-secondary)"
                              : "var(--text-muted)",
                          }}
                        >
                          {previewText ?? "把左侧记录拖到这里"}
                        </div>
                      </div>
                    </div>

                  </div>
                );
              })}
            </div>

            {groups.length === 0 && (
              <div
                data-drawer-empty-groups-drop="true"
                onDragOver={(e) => {
                  if (!isDraggingCard) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dropTarget?.kind !== "new-group") {
                    onSetDropTarget({ kind: "new-group" });
                  }
                }}
                onDragLeave={(e) => {
                  if (
                    dropTarget?.kind === "new-group" &&
                    !e.currentTarget.contains(e.relatedTarget as Node | null)
                  ) {
                    onSetDropTarget(null);
                  }
                }}
                onDrop={(e) => {
                  if (!isDraggingCard) return;
                  e.preventDefault();
                  const beaconId = dragPayload.beaconId;
                  onSetDropTarget(null);
                  onDragEnd();
                  void onCreateGroup([beaconId]);
                }}
                className="qb-transition mr-[6px] rounded-[9px] px-4 py-6 text-center text-[12px] leading-[1.7]"
                style={{
                  border: `1px dashed ${isNewGroupDrop ? "var(--accent-beacon)" : "var(--border-input)"}`,
                  backgroundColor: isNewGroupDrop ? "var(--status-ready-bg)" : "transparent",
                  color: isNewGroupDrop ? "var(--status-ready-fg)" : "var(--text-muted)",
                }}
              >
                {isNewGroupDrop
                  ? "松手立刻新建分组 ✦"
                  : "还没有分组 · 把左侧任意一条拖到这里，或把两条叠放在一起，立刻建出第一个分组 ✦"}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 底部桌角废纸篓：40px 整栏通铺 · 极细左脊选中 · 拖拽全幅落点 */}
      <button
        type="button"
        data-drawer-trash-btn="true"
        data-selected={inTrash ? "true" : undefined}
        data-drop-active={isTrashDropOver ? "true" : undefined}
        aria-label={trashedCount > 0 ? `废纸篓（${trashedCount}）` : "废纸篓"}
        title={trashedCount > 0 ? `查看废纸篓（${trashedCount} 条，30 天后静默清除）` : "查看废纸篓"}
        onClick={onOpenTrash}
        onDragOver={(e) => {
          if (!isDraggingCard) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (dropTarget?.kind !== "trash") {
            onSetDropTarget({ kind: "trash" });
          }
        }}
        onDragLeave={(e) => {
          if (
            dropTarget?.kind === "trash" &&
            !e.currentTarget.contains(e.relatedTarget as Node | null)
          ) {
            onSetDropTarget(null);
          }
        }}
        onDrop={(e) => {
          if (!isDraggingCard) return;
          e.preventDefault();
          const beaconId = dragPayload.beaconId;
          onSetDropTarget(null);
          onDragEnd();
          void onDropCardToTrash(beaconId);
        }}
        className={trashFooterClasses}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Trash2
            size={13}
            className="shrink-0"
            style={
              inTrash && !isTrashDragArmed && !isTrashDropOver
                ? { color: "var(--text-secondary)" }
                : undefined
            }
          />
          <span className="truncate">
            {isTrashDropOver
              ? "松手扔进废纸篓"
              : isTrashDragArmed
                ? "拖至此扔进废纸篓"
                : "废纸篓"}
          </span>
        </span>
        {isTrashDropOver ? (
          <span
            className="qb-mono inline-flex min-w-[20px] shrink-0 items-center justify-center rounded-full px-1.5 py-[1px] text-[10.5px] font-semibold"
            style={{ backgroundColor: "var(--accent-challenge)", color: "#ffffff" }}
          >
            +1
          </span>
        ) : trashedCount > 0 ? (
          <span
            className="qb-mono shrink-0 text-[11px]"
            style={{
              color:
                inTrash && !isTrashDragArmed
                  ? "var(--text-secondary)"
                  : "var(--text-muted)",
            }}
          >
            {trashedCount}
          </span>
        ) : null}
      </button>
    </aside>
  );
}
