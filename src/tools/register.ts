/**
 * MCP registration of the read-only tools. Every result, errors included, is type:"text" content only, except a
 * successful read_image (text + image blocks).
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { GitError, ToolError } from '../repo/git.js';
import {
  compareCommits, getCommitChecks, grep, listFiles, listOpenPulls, listRepos, readFile, readFiles, readImage, resolveRef,
  type ImageResult, type ToolContext,
} from './tools.js';

const text = (blocks: string[], isError = false): CallToolResult => ({
  content: blocks.map((t) => ({ type: 'text' as const, text: t })),
  ...(isError ? { isError: true } : {}),
});

async function run(fn: () => Promise<string | { blocks: string[]; isError: boolean } | ImageResult>): Promise<CallToolResult> {
  try {
    const out = await fn();
    if (typeof out === 'string') return text([out]);
    if ('blocks' in out) return text(out.blocks, out.isError);
    return { content: out.content, ...(out.isError ? { isError: true } : {}) };
  } catch (err) {
    if (err instanceof ToolError) return text([err.message], true);
    if (err instanceof GitError) return text([`Error: ${err.message}`], true);
    console.error('[repopeek] tool failed:', err);
    return text(['Error: internal error.'], true);
  }
}

const repo = z.string().min(1, 'repo is required (owner/name, see list_repos)').describe('Repository as owner/name (see list_repos)');
const ref = z.string().optional().describe('Branch, tag or commit; default HEAD (the default branch)');
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const readFileSpec = z.union([
  z.string().min(1, 'file path must not be empty'),
  z.object({
    path: z.string().min(1, 'path is required (file path inside the repo)').describe('File path inside the repo'),
    start_line: z.number().int().min(1).optional().describe('First line (1-based); default 1'),
    end_line: z.number().int().min(1).optional().describe('Last line (inclusive); default end of file'),
  }),
]);

export function registerTools(server: McpServer, ctx: ToolContext): void {
  const caps = ctx.cfg.caps;
  server.registerTool(
    'list_repos',
    { description: 'List the repositories this server may read, with their default branch.', annotations: readOnly },
    () => run(() => listRepos(ctx))
  );
  server.registerTool(
    'list_files',
    {
      description: `List files and directories (recursive) at a path and ref, with optional wildcard glob filtering. Directories end with "/". Vendor/build dirs and secret files are left out. Up to ${caps.listMaxEntries} entries, shallowest first.`,
      inputSchema: {
        repo,
        path: z.string().optional().describe('Directory inside the repo; default the root'),
        glob: z.string().optional().describe('Optional wildcard pattern such as *.ts or *seat* applied before the entry cap'),
        ref,
        max_depth: z.number().int().min(1).optional().describe('Levels below path to include; default unlimited'),
      },
      annotations: readOnly,
    },
    (args) => run(() => listFiles(ctx, args))
  );
  server.registerTool(
    'read_file',
    {
      description: 'Read one file with line numbers (bounded only by the 100 MiB in-memory ceiling). Optional start_line / end_line select a line range. Binary files are reported, not shown.',
      inputSchema: {
        repo,
        path: z.string().min(1, 'path is required (file path inside the repo)').describe('File path inside the repo'),
        ref,
        start_line: z.number().int().min(1).optional().describe('First line (1-based); default 1'),
        end_line: z.number().int().min(1).optional().describe('Last line (inclusive); default end of file'),
      },
      annotations: readOnly,
    },
    (args) => run(() => readFile(ctx, args))
  );
  server.registerTool(
    'read_files',
    {
      description: 'Read several files with line numbers, one text block per file (each entry may be a path string or {path, start_line?, end_line?}), bounded by the 100 MiB in-memory ceiling. Optional max_total_chars limits total characters returned.',
      inputSchema: {
        repo,
        paths: z.array(readFileSpec).min(1, 'paths must contain at least one file path').describe('File paths or {path, start_line?, end_line?} entries inside the repo'),
        ref,
        max_total_chars: z.number().int().min(1).optional().describe('Optional total character cap'),
      },
      annotations: readOnly,
    },
    (args) => run(() => readFiles(ctx, args))
  );
  server.registerTool(
    'grep',
    {
      description: `Search file contents. Fixed string by default; regex=true for extended regex. Optional context (0-20) includes surrounding lines with indentation preserved. Up to ${caps.grepMaxResults} hits by default (max_results up to ${caps.grepMaxResultsLimit}).`,
      inputSchema: {
        repo,
        query: z.string().min(1, 'query is required (text to search for)').describe('Text to search for'),
        path: z.string().optional().describe('Directory or file to search in; default the whole repo'),
        glob: z.string().optional().describe('File name pattern such as *.ts ("*" also matches "/")'),
        ref,
        max_results: z.number().int().min(1).optional().describe('Hit cap'),
        regex: z.boolean().optional().describe('Treat query as an extended regular expression'),
        context: z.number().int().min(0).max(20).optional().describe('Lines of surrounding context (0-20) with indentation preserved'),
      },
      annotations: readOnly,
    },
    (args) => run(() => grep(ctx, args))
  );
  server.registerTool(
    'resolve_ref',
    {
      description: 'Resolve a branch, tag, or commit reference to its exact 40-character commit SHA and committer timestamp (fetches fresh upstream state by default).',
      inputSchema: {
        repo,
        ref,
        fresh: z.boolean().optional().describe('Refresh from upstream before resolving (default true)'),
      },
      annotations: readOnly,
    },
    (args) => run(() => resolveRef(ctx, args))
  );
  server.registerTool(
    'compare_commits',
    {
      description: 'Compare two commits, branches, or tags and return the changed file list with additions/deletions plus the unified diff (secret files excluded; bounded by the 100 MiB in-memory ceiling).',
      inputSchema: {
        repo,
        base: z.string().min(1, 'base ref or commit SHA is required').describe('Base branch, tag, or commit SHA'),
        head: z.string().min(1, 'head ref or commit SHA is required').describe('Head branch, tag, or commit SHA'),
        path: z.string().optional().describe('Optional file or directory prefix to limit the comparison'),
        max_chars: z.number().int().min(1).optional().describe('Optional maximum unified diff characters to return'),
      },
      annotations: readOnly,
    },
    (args) => run(() => compareCommits(ctx, args))
  );
  server.registerTool(
    'list_open_pulls',
    {
      description: 'List the open pull requests of a GitHub-backed repository with number, title, head and base branch, head commit SHA, author and last update.',
      inputSchema: { repo },
      annotations: readOnly,
    },
    (args) => run(() => listOpenPulls(ctx, args))
  );
  server.registerTool(
    'get_commit_checks',
    {
      description: 'Report the CI state of one exact commit: every GitHub check run and commit status, with an overall verdict (green, failing, pending or none).',
      inputSchema: {
        repo,
        sha: z.string().min(1, 'sha is required (full 40-character commit SHA)').describe('Full 40-character commit SHA (resolve_ref returns one)'),
      },
      annotations: readOnly,
    },
    (args) => run(() => getCommitChecks(ctx, args))
  );
  server.registerTool(
    'read_image',
    {
      description: 'Read one or more PNG, JPEG, WebP or SVG files as images with their natural width x height and byte size (SVG is rendered to PNG). Pass either path or paths.',
      inputSchema: {
        repo,
        path: z.string().optional().describe('Single image file path inside the repo (mutually exclusive with paths)'),
        paths: z.array(z.string()).optional().describe('Batch of image file paths inside the repo (mutually exclusive with path)'),
        ref,
      },
      annotations: readOnly,
    },
    (args) => run(() => readImage(ctx, args))
  );
}
