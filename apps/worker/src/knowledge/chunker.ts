import { createHash, randomUUID } from 'node:crypto';

export type KnowledgeSourceType =
  | 'runbook'
  | 'code'
  | 'architecture'
  | 'incident_report';

export interface KnowledgeChunk {
  id: string;
  project_id: string;
  source_id: string;
  revision_id: string;
  service_slug: string | null;
  source_type: KnowledgeSourceType;
  path: string;
  line_start: number | null;
  line_end: number | null;
  symbol: string | null;
  heading: string | null;
  text_hash: string;
  text: string;
}

export interface ChunkDocumentInput {
  projectId: string;
  sourceId: string;
  revisionId: string;
  sourceType: KnowledgeSourceType;
  path: string;
  content: string;
  serviceSlug?: string | null;
  maxChunkChars?: number;
}

const DEFAULT_MAX_CHUNK_CHARS = 2000;
const SCHEMA_MAX_TEXT_CHARS = 16384;

export function computeTextHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function splitBoundedLines(
  lines: string[],
  startLine: number,
  maxChars: number,
): Array<{ text: string; lineStart: number; lineEnd: number }> {
  const effectiveMax = Math.min(Math.max(maxChars, 128), SCHEMA_MAX_TEXT_CHARS);
  const results: Array<{ text: string; lineStart: number; lineEnd: number }> =
    [];

  let buf: string[] = [];
  let bufChars = 0;
  let chunkStart = startLine;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineLen = line.length + (buf.length > 0 ? 1 : 0);

    if (buf.length > 0 && bufChars + lineLen > effectiveMax) {
      const text = buf.join('\n').trim();
      if (text.length > 0) {
        results.push({
          text,
          lineStart: chunkStart,
          lineEnd: startLine + i - 1,
        });
      }
      buf = [line];
      bufChars = line.length;
      chunkStart = startLine + i;
    } else {
      buf.push(line);
      bufChars += lineLen;
    }
  }

  if (buf.length > 0) {
    const text = buf.join('\n').trim();
    if (text.length > 0) {
      results.push({
        text: text.slice(0, SCHEMA_MAX_TEXT_CHARS),
        lineStart: chunkStart,
        lineEnd: startLine + lines.length - 1,
      });
    }
  }

  return results;
}

/**
 * Heading-aware Markdown chunker preserving exact 1-based line ranges and headings.
 */
export function chunkMarkdown(input: ChunkDocumentInput): KnowledgeChunk[] {
  const lines = input.content.replace(/\r\n/g, '\n').split('\n');
  const maxChars = input.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const headingRe = /^(#{1,6})\s+(.+?)\s*$/;

  interface Section {
    heading: string | null;
    lines: string[];
    startLine: number;
  }

  const sections: Section[] = [];
  let current: Section = { heading: null, lines: [], startLine: 1 };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const match = headingRe.exec(line);
    if (match) {
      if (current.lines.some((l) => l.trim().length > 0)) {
        sections.push(current);
      }
      current = {
        heading: match[2]!.trim(),
        lines: [line],
        startLine: idx + 1,
      };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.some((l) => l.trim().length > 0)) {
    sections.push(current);
  }

  const chunks: KnowledgeChunk[] = [];
  for (const section of sections) {
    const bounded = splitBoundedLines(
      section.lines,
      section.startLine,
      maxChars,
    );
    for (const part of bounded) {
      chunks.push({
        id: randomUUID(),
        project_id: input.projectId,
        source_id: input.sourceId,
        revision_id: input.revisionId,
        service_slug: input.serviceSlug ?? null,
        source_type: input.sourceType,
        path: input.path,
        line_start: part.lineStart,
        line_end: part.lineEnd,
        symbol: null,
        heading: section.heading,
        text_hash: computeTextHash(part.text),
        text: part.text,
      });
    }
  }

  return chunks;
}

const CODE_SYMBOL_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
  /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
  /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
  /^\s*(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?\(/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
  /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)/i,
];

function extractCodeSymbol(line: string): string | null {
  for (const re of CODE_SYMBOL_PATTERNS) {
    const match = re.exec(line);
    if (match?.[1]) return match[1];
  }
  return null;
}

/**
 * Symbol/block-aware code chunker preserving exact 1-based line ranges and symbol names.
 */
export function chunkCode(input: ChunkDocumentInput): KnowledgeChunk[] {
  const lines = input.content.replace(/\r\n/g, '\n').split('\n');
  const maxChars = input.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;

  interface Block {
    symbol: string | null;
    lines: string[];
    startLine: number;
  }

  const blocks: Block[] = [];
  let current: Block = { symbol: null, lines: [], startLine: 1 };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const sym = extractCodeSymbol(line);
    if (sym) {
      if (current.lines.some((l) => l.trim().length > 0)) {
        blocks.push(current);
      }
      current = {
        symbol: sym,
        lines: [line],
        startLine: idx + 1,
      };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.some((l) => l.trim().length > 0)) {
    blocks.push(current);
  }

  const chunks: KnowledgeChunk[] = [];
  for (const block of blocks) {
    const bounded = splitBoundedLines(block.lines, block.startLine, maxChars);
    for (const part of bounded) {
      chunks.push({
        id: randomUUID(),
        project_id: input.projectId,
        source_id: input.sourceId,
        revision_id: input.revisionId,
        service_slug: input.serviceSlug ?? null,
        source_type: input.sourceType,
        path: input.path,
        line_start: part.lineStart,
        line_end: part.lineEnd,
        symbol: block.symbol,
        heading: null,
        text_hash: computeTextHash(part.text),
        text: part.text,
      });
    }
  }

  return chunks;
}

export function chunkDocument(input: ChunkDocumentInput): KnowledgeChunk[] {
  const lowerPath = input.path.toLowerCase();
  if (
    lowerPath.endsWith('.md') ||
    lowerPath.endsWith('.mdx') ||
    (input.sourceType !== 'code' && !lowerPath.match(/\.(ts|tsx|js|jsx|py|sql|go|rs)$/))
  ) {
    return chunkMarkdown(input);
  }
  return chunkCode(input);
}
