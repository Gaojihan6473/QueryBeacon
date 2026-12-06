import { Search, X } from "lucide-react";
import { useRef, type ReactNode } from "react";

interface SidebarSearchBoxProps {
  query: string;
  selectedTags: string[];
  placeholder: string;
  activePlaceholder: string;
  ariaLabel: string;
  flashing?: boolean;
  rightSlot?: ReactNode;
  onQueryChange: (nextQuery: string) => void;
  onToggleTag: (tag: string) => void;
  onRemoveLastTag: () => void;
  onClearAll: () => void;
}

/**
 * 草稿与抽屉共用的左侧栏顶头搜索框原语：
 * - 内嵌淡琥珀 `[ #tag × ]` 芯片，支持 `Backspace` 移除
 * - 右侧可选挂入 `+` 新草稿按钮（草稿页专用），保证两页顶栏高度与视觉分界线严格对齐
 */
export function SidebarSearchBox({
  query,
  selectedTags,
  placeholder,
  activePlaceholder,
  ariaLabel,
  flashing = false,
  rightSlot,
  onQueryChange,
  onToggleTag,
  onRemoveLastTag,
  onClearAll,
}: SidebarSearchBoxProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  return (
    <div
      className="shrink-0 p-2.5"
      style={{ borderBottom: "1px solid var(--border-hairline)" }}
    >
      <div className="flex items-start gap-1.5">
        <div
          className={`qb-search-box flex min-h-[30px] min-w-0 flex-1 flex-wrap items-center gap-1.5 rounded-[8px] px-2.5 py-1 ${
            flashing ? "qb-search-flash" : ""
          }`}
        >
          <Search size={13} className="shrink-0" style={{ color: "var(--text-muted)" }} />

          {selectedTags.map((tag) => (
            <span
              key={tag}
              data-selected-tag={tag}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-[5px] px-1.5 py-[1px] text-[11px] font-medium"
              style={{
                backgroundColor: "var(--status-ready-bg)",
                color: "var(--status-ready-fg)",
                border: "1px solid var(--status-ready-border)",
              }}
            >
              <span style={{ color: "var(--accent-beacon)" }}>#</span>
              <span>{tag}</span>
              <button
                type="button"
                aria-label={`取消标签筛选 ${tag}`}
                title={`取消 #${tag}`}
                onClick={() => onToggleTag(tag)}
                className="ml-0.5 inline-flex h-3.5 w-3.5 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 hover:opacity-75"
                style={{ color: "inherit" }}
              >
                <X size={9.5} />
              </button>
            </span>
          ))}

          <input
            ref={inputRef}
            type="text"
            aria-label={ariaLabel}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Backspace" && query === "" && selectedTags.length > 0) {
                e.preventDefault();
                onRemoveLastTag();
              }
            }}
            placeholder={selectedTags.length > 0 ? activePlaceholder : placeholder}
            className="min-w-[60px] flex-1 border-0 bg-transparent text-[12px] outline-none select-text"
            style={{ color: "var(--text-primary)" }}
          />

          {(query.length > 0 || selectedTags.length > 0) && (
            <button
              type="button"
              aria-label="清空搜索"
              title="清空搜索与标签筛选"
              onClick={() => {
                onClearAll();
                inputRef.current?.focus();
              }}
              className="qb-transition inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent hover:bg-[var(--bg-subtle)]"
              style={{ color: "var(--text-muted)" }}
            >
              <X size={11} />
            </button>
          )}
        </div>

        {rightSlot}
      </div>
    </div>
  );
}
