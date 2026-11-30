import { createElement, type ReactNode } from "react";

export interface NoteLine {
  text: string;
  start: number;
  fence?: string;
  code?: boolean;
}

const fencePattern = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/;
const inlinePattern = /\\[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]|(`+)(.+?)\1|!?\[([^\]\n]+)\]\(([^\s()]+)\)|(\*\*\*|___|\*\*|__|~~|\*|_)(?=\S)(.*?\S)\5/gu;

export function getNoteLines(value: string): NoteLine[] {
  let start = 0;
  let fence: string | undefined;
  return value.split("\n").map((text) => {
    const line: NoteLine = { text, start };
    start += text.length + 1;
    const match = fencePattern.exec(text);
    if (fence) {
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) {
        fence = undefined;
        line.fence = "";
      } else {
        line.code = true;
      }
    } else if (match) {
      fence = match[1];
      line.fence = match[2].trim().split(/\s/, 1)[0];
    }
    return line;
  });
}

function renderInline(text: string, onOpenLink: (url: string) => void): ReactNode[] {
  const result: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(inlinePattern)) {
    const [syntax, delimiter, code, title, url, emphasis, content] = match;
    const start = match.index;
    if (emphasis?.startsWith("_") && /[\p{L}\p{N}]/u.test(text.slice(start - 1, start))) {
      continue;
    }
    result.push(text.slice(end, start));
    end = start + syntax.length;
    if (delimiter) {
      result.push(<code key={start}>{code}</code>);
    } else if (title && /^https?:\/\//i.test(url) && !syntax.startsWith("!")) {
      result.push(
        <button
          key={start}
          type="button"
          className="qb-note-link"
          title={url}
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onOpenLink(url);
          }}
        >
          {title}
        </button>,
      );
    } else if (emphasis) {
      const children = renderInline(content, onOpenLink);
      if (emphasis === "~~") result.push(<del key={start}>{children}</del>);
      else if (emphasis.length === 1) result.push(<em key={start}>{children}</em>);
      else if (emphasis.length === 2) result.push(<strong key={start}>{children}</strong>);
      else result.push(<strong key={start}><em>{children}</em></strong>);
    } else {
      result.push(syntax.startsWith("\\") ? syntax.slice(1) : syntax);
    }
  }
  result.push(text.slice(end));
  return result;
}

export function NoteMarkdownPreview({
  line, keepEditorFocus, onEdit, onOpenLink,
}: {
  line: NoteLine;
  keepEditorFocus: boolean;
  onEdit: () => void;
  onOpenLink: (url: string) => void;
}) {
  const { text, fence, code } = line;
  const heading = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(text);
  const quote = /^ {0,3}>[ \t]?(.*)$/.exec(text);
  const list = /^(\s*)([-+*]|\d+[.)])[ \t]+(.*)$/.exec(text);
  const rule = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(text);
  const inline = (value: string) => renderInline(value, onOpenLink);

  let content: ReactNode;
  let style = "";
  if (fence !== undefined) {
    style = " qb-note-code qb-note-fence";
    content = fence;
  } else if (code) {
    style = " qb-note-code";
    content = text;
  } else if (heading) {
    content = createElement(`h${heading[1].length}`, {}, inline(heading[2].replace(/\s+#+\s*$/, "")));
  } else if (rule) {
    content = <hr />;
  } else if (quote) {
    content = <blockquote>{inline(quote[1])}</blockquote>;
  } else if (list) {
    const [, indentation, marker, item] = list;
    const task = /^\[([ xX])\][ \t]+(.*)$/.exec(item);
    const indent = Math.min(indentation.replace(/\t/g, "    ").length, 16) * 0.5;
    content = (
      <div className="qb-note-list-item" style={{ paddingInlineStart: `${indent}em` }}>
        {task ? (
          <span className="qb-note-task" role="checkbox" aria-checked={task[1] !== " "} aria-label="任务">
            {task[1] === " " ? "□" : "☑"}
          </span>
        ) : (
          <span aria-hidden="true">{marker.length === 1 ? "•" : marker}</span>
        )}
        <span>{inline(task ? task[2] : item)}</span>
      </div>
    );
  } else {
    content = inline(text);
  }

  return (
    <div
      className={`qb-note-preview-line${style}`}
      onMouseDown={(event) => {
        // Avoid a blur relayout between pressing and clicking another line.
        if (keepEditorFocus && event.button === 0) event.preventDefault();
      }}
      onClick={() => {
        if (window.getSelection()?.isCollapsed !== false) onEdit();
      }}
    >
      {content}
    </div>
  );
}
