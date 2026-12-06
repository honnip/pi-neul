import { html } from 'htm/preact';
import { Fragment, type ComponentChildren } from 'preact';

export type InlineToken =
  | { readonly type: 'text' | 'code'; readonly text: string }
  | { readonly type: 'bold' | 'italic' | 'strikethrough'; readonly children: readonly InlineToken[] }
  | { readonly type: 'link'; readonly url: string; readonly children: readonly InlineToken[] };

export type MarkdownBlock =
  | { readonly type: 'code'; readonly lang: string; readonly text: string }
  | { readonly type: 'heading'; readonly level: 1 | 2 | 3 | 4; readonly children: readonly InlineToken[] }
  | { readonly type: 'paragraph'; readonly children: readonly InlineToken[] }
  | { readonly type: 'blockquote'; readonly blocks: readonly MarkdownBlock[] }
  | { readonly type: 'list'; readonly ordered: boolean; readonly start: number; readonly items: readonly InlineToken[][] }
  | { readonly type: 'hr' };

export function isSafeUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return false;

  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed)) {
    try {
      const { protocol } = new URL(trimmed, 'https://example.invalid');
      return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:';
    } catch {
      return false;
    }
  }

  return /^(?:\.\.?\/|\/(?![\/\\])|#)/.test(trimmed);
}

const emphasis = [
  { marker: '**', type: 'bold' },
  { marker: '~~', type: 'strikethrough' },
  { marker: '*', type: 'italic' },
  { marker: '_', type: 'italic' },
] as const;

function closingParentheses(text: string): Map<number, number> {
  const stack: number[] = [];
  const pairs = new Map<number, number>();
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') stack.push(i);
    if (text[i] === ')') {
      const start = stack.pop();
      if (start !== undefined) pairs.set(start, i);
    }
  }
  return pairs;
}

function parseInline(text: string, depth: number, allowLinks: boolean): InlineToken[] {
  if (depth >= 16) return [{ type: 'text', text }];

  const tokens: InlineToken[] = [];
  const linkOpening = /\[([^\[\]\r\n]*)\]\(/y;
  const htmlTag = /<\/?[a-z][\w:-]*(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/iy;
  let linkEnds: Map<number, number> | undefined;
  let plainStart = 0;
  function push(token: InlineToken, start: number, end: number) {
    if (start > plainStart) tokens.push({ type: 'text', text: text.slice(plainStart, start) });
    tokens.push(token);
    plainStart = end;
  }

  for (let cursor = 0; cursor < text.length;) {
    const char = text[cursor];
    if (char === '<') {
      htmlTag.lastIndex = cursor;
      if (htmlTag.test(text)) {
        cursor = htmlTag.lastIndex;
        continue;
      }
    }

    if (char === '`') {
      const end = text.indexOf('`', cursor + 1);
      if (end > cursor + 1) {
        push({ type: 'code', text: text.slice(cursor + 1, end) }, cursor, end + 1);
        cursor = end + 1;
        continue;
      }
    }

    if (allowLinks && char === '[') {
      linkOpening.lastIndex = cursor;
      const opening = linkOpening.exec(text);
      if (opening) {
        linkEnds ??= closingParentheses(text);
        const close = linkEnds.get(linkOpening.lastIndex - 1);
        if (close !== undefined) {
          const label = opening[1];
          const url = text.slice(linkOpening.lastIndex, close);
          const token: InlineToken = isSafeUrl(url)
            ? { type: 'link', url: url.trim(), children: parseInline(label, depth + 1, false) }
            : { type: 'text', text: `[${label}]` };
          push(token, cursor, close + 1);
          cursor = close + 1;
          continue;
        }
      }
    }

    const format = emphasis.find(({ marker }) => text.startsWith(marker, cursor));
    if (format) {
      const innerStart = cursor + format.marker.length;
      const close = text.indexOf(format.marker, innerStart);
      if (close > innerStart) {
        const end = close + format.marker.length;
        push({
          type: format.type,
          children: parseInline(text.slice(innerStart, close), depth + 1, allowLinks),
        }, cursor, end);
        cursor = end;
        continue;
      }
      cursor = innerStart;
      continue;
    }
    cursor++;
  }

  if (plainStart < text.length) tokens.push({ type: 'text', text: text.slice(plainStart) });
  return tokens;
}

export function parseInlineTokens(text: string): InlineToken[] {
  return parseInline(text, 0, true);
}

const fence = /^ {0,3}(`{3,})([^`]*)$/;
const heading = /^ {0,3}(#{1,4})[ \t]+(.*)$/;
const quote = /^ {0,3}>[ \t]?/;
const rule = /^ {0,3}(?:-{3,}|\*{3,})[ \t]*$/;
const listItem = /^ {0,3}(?:([-*])|(\d{1,9})\.)[ \t]+(.*)$/;

function startsBlock(line: string): boolean {
  return fence.test(line) || heading.test(line) || quote.test(line) || rule.test(line) || listItem.test(line);
}

function parseBlocks(input: string, depth: number): MarkdownBlock[] {
  if (depth >= 16) return [{ type: 'paragraph', children: parseInlineTokens(input) }];

  const lines = [...input.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)].filter(([line]) => line !== '');
  const blocks: MarkdownBlock[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i][1];
    if (!line.trim()) {
      i++;
      continue;
    }

    const opening = fence.exec(line);
    if (opening) {
      const close = new RegExp('^ {0,3}`{' + opening[1].length + ',}[ \\t]*$');
      const code: string[] = [];
      for (i++; i < lines.length && !close.test(lines[i][1]); i++) {
        code.push(lines[i][0]);
      }
      blocks.push({ type: 'code', lang: opening[2].trim(), text: code.join('') });
      if (i < lines.length) i++;
      continue;
    }

    const title = heading.exec(line);
    if (title) {
      const level = title[1].length as 1 | 2 | 3 | 4;
      blocks.push({ type: 'heading', level, children: parseInlineTokens(title[2].trim()) });
      i++;
      continue;
    }

    if (quote.test(line)) {
      const quoted: string[] = [];
      for (; i < lines.length && quote.test(lines[i][1]); i++) {
        quoted.push(lines[i][0].replace(quote, ''));
      }
      blocks.push({ type: 'blockquote', blocks: parseBlocks(quoted.join(''), depth + 1) });
      continue;
    }

    if (rule.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    const item = listItem.exec(line);
    if (item) {
      const ordered = item[2] !== undefined;
      const items: InlineToken[][] = [];
      for (; i < lines.length; i++) {
        const next = listItem.exec(lines[i][1]);
        if (!next || (next[2] !== undefined) !== ordered || rule.test(lines[i][1])) break;
        items.push(parseInlineTokens(next[3]));
      }
      blocks.push({ type: 'list', ordered, start: ordered ? Number(item[2]) : 1, items });
      continue;
    }

    const paragraph = [line.trim()];
    for (i++; i < lines.length && lines[i][1].trim() && !startsBlock(lines[i][1]); i++) {
      paragraph.push(lines[i][1].trim());
    }
    blocks.push({ type: 'paragraph', children: parseInlineTokens(paragraph.join('\n')) });
  }
  return blocks;
}

export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  return parseBlocks(input, 0);
}

function renderInline(tokens: readonly InlineToken[]): ComponentChildren {
  return tokens.map((token) => {
    switch (token.type) {
      case 'text': return token.text;
      case 'code': return html`<code>${token.text}</code>`;
      case 'bold': return html`<strong>${renderInline(token.children)}</strong>`;
      case 'italic': return html`<em>${renderInline(token.children)}</em>`;
      case 'strikethrough': return html`<del>${renderInline(token.children)}</del>`;
      case 'link': {
        const external = /^https?:/i.test(token.url);
        return html`<a href=${token.url} rel=${external ? 'noopener noreferrer' : undefined}
          target=${external ? '_blank' : undefined}>${renderInline(token.children)}</a>`;
      }
    }
  });
}

function renderBlock(block: MarkdownBlock): ComponentChildren {
  switch (block.type) {
    case 'code': return html`<pre class="md-pre"><code data-lang=${block.lang || undefined}>${block.text}</code></pre>`;
    case 'heading': {
      const tag = `h${block.level}`;
      return html`<${tag}>${renderInline(block.children)}<//>`;
    }
    case 'paragraph': return html`<p>${renderInline(block.children)}</p>`;
    case 'blockquote': return html`<blockquote>${block.blocks.map(renderBlock)}</blockquote>`;
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul';
      const start = block.ordered && block.start !== 1 ? block.start : undefined;
      return html`<${tag} start=${start}>${block.items.map((item) => html`<li>${renderInline(item)}</li>`)}<//>`;
    }
    case 'hr': return html`<hr />`;
  }
}

export function MarkdownContent({ content }: { readonly content: string }): ComponentChildren {
  return html`<${Fragment}>${parseMarkdownBlocks(content).map(renderBlock)}<//>`;
}
