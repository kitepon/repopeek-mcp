/**
 * MCP registration of the five read-only tools. Every result, errors included, is type:"text" content only.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { GitError, ToolError } from '../repo/git.js';
import { grep, listFiles, listRepos, readFile, readFiles, type ToolContext } from './tools.js';

const text = (blocks: string[], isError = false): CallToolResult => ({
  content: blocks.map((t) => ({ type: 'text' as const, text: t })),
  ...(isError ? { isError: true } : {}),
});

async function run(fn: () => Promise<string | { blocks: string[]; isError: boolean }>): Promise<CallToolResult> {
  try {
    const out = await fn();
    return typeof out === 'string' ? text([out]) : text(out.blocks, out.isError);
  } catch (err) {
    if (err instanceof ToolError) return text([err.message], true);
    if (err instanceof GitError) return text([`Error: ${err.message}`], true);
    console.error('[repopeek] tool failed:', err);
    return text(['Error: internal error.'], true);
  }
}

const repo = z.string().describe('Repository as owner/name (see list_repos)');
const ref = z.string().optional().describe('Branch, tag or commit; default HEAD (the default branch)');
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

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
      description: `List files and directories (recursive) at a path and ref. Directories end with "/". Vendor/build dirs and secret files are left out. Up to ${caps.listMaxEntries} entries, shallowest first.`,
      inputSchema: {
        repo,
        path: z.string().optional().describe('Directory inside the repo; default the root'),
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
      description: `Read one file with line numbers. Output is capped at ${caps.readMaxChars} chars; when truncated the last line says which start_line to read next. Binary files are reported, not shown.`,
      inputSchema: {
        repo,
        path: z.string().describe('File path inside the repo'),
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
      description: `Read several files with line numbers, one text block per file. Total output capped at ${caps.readFilesMaxChars} chars by default (max_total_chars up to ${caps.readFilesMaxCharsLimit}).`,
      inputSchema: {
        repo,
        paths: z.array(z.string()).min(1).describe('File paths inside the repo'),
        ref,
        max_total_chars: z.number().int().min(1).optional().describe('Total output cap'),
      },
      annotations: readOnly,
    },
    (args) => run(() => readFiles(ctx, args))
  );
  server.registerTool(
    'grep',
    {
      description: `Search file contents (git grep). Fixed string by default; regex=true for extended regex. Returns path:line: text, up to ${caps.grepMaxResults} hits by default (max_results up to ${caps.grepMaxResultsLimit}).`,
      inputSchema: {
        repo,
        query: z.string().min(1).describe('Text to search for'),
        path: z.string().optional().describe('Directory or file to search in; default the whole repo'),
        glob: z.string().optional().describe('File name pattern such as *.ts ("*" also matches "/")'),
        ref,
        max_results: z.number().int().min(1).optional().describe('Hit cap'),
        regex: z.boolean().optional().describe('Treat query as an extended regular expression'),
      },
      annotations: readOnly,
    },
    (args) => run(() => grep(ctx, args))
  );
}
