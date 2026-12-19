/**
 * One ceiling per in-memory read: protects repopeek-mcp from out-of-memory (INC-OOM 2026-11-10), so one oversized
 * file is refused instead of a restart dropping every caller's in-flight work. The value is BellTeam message-assets
 * MAX_IMAGE_BYTES (100 MiB, Owner-ruled image ceiling; Trony ruling 2026-12-19 "Image path guards").
 */
export const MEMORY_READ_MAX_BYTES = 100 * 1024 * 1024;
