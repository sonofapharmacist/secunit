/**
 * DiffChunker for NightlyCodeReview (ISC-1..6, ISC-19, ISC-31, ISC-36). Moved out of
 * NightlyCodeReview.ts on 2026-10-09 so it can be tested: that file runs main() on import.
 */

const CODE_EXTENSIONS = [
  ".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".rs", ".rb", ".java", ".c", ".cpp", ".h",
  ".hpp", ".sh", ".bash", ".sql", ".swift", ".kt",
]

/** Reorders per-file diff chunks so code files come before docs/config/data before truncation.
 * `git diff` output is alphabetical by path — on a real repo that means docs (DOCUMENTATION/,
 * MEMORY/) sort before code (PAI/TOOLS/, hooks/) and eat the entire truncation budget, so the
 * local pass reviews nothing but prose. Found live 2026-07-06: a 906KB diff's first 40K chars
 * were 11 markdown files, while the session's actual 369-line .ts changes sat un-reviewed past
 * the cutoff. Splitting on "diff --git" markers and partitioning by extension fixes this
 * regardless of alphabetical path order or diff size. Returns the ordered per-file chunks;
 * chunkDiff() packs these into size-bounded groups without ever splitting a file's diff. */
export function prioritizedFileChunks(diffText: string): string[] {
  if (!diffText) return []
  const chunks = diffText.split(/(?=^diff --git )/m).filter((c) => c.length > 0)
  const isCode = (chunk: string) => {
    const headerLine = chunk.split("\n", 1)[0]
    return CODE_EXTENSIONS.some((ext) => headerLine.includes(`${ext} `) || headerLine.endsWith(ext))
  }
  const code = chunks.filter(isCode)
  const rest = chunks.filter((c) => !isCode(c))
  return [...code, ...rest]
}

export interface DiffChunk {
  text: string
  files: string[]
}

export interface ChunkResult {
  chunks: DiffChunk[]
  /** Dropped by the chunk-count ceiling (lowest priority by construction). */
  skippedFiles: string[]
  /** Single-file diffs over maxFileChars, as "path (N chars)". Never sent to any model. */
  oversizedFiles: string[]
}

/** Extracts the file path from a `diff --git a/<path> b/<path>` header line. Falls back to the
 * raw header line if the pattern doesn't match (renames/binary diffs still get a usable label
 * even if it's not a clean path) so file-attribution logic downstream never gets an empty string. */
export function extractFilePath(chunk: string): string {
  const headerLine = chunk.split("\n", 1)[0]
  const match = headerLine.match(/^diff --git a\/(.+?) b\/.+$/)
  return match ? match[1] : headerLine
}

/** ISC-1 through ISC-6, ISC-19, ISC-31, ISC-36: splits a diff into size-bounded chunks that
 * never cross a file boundary (reuses prioritizedFileChunks' existing split-on-"diff --git"
 * logic — no per-hunk splitting, per the RedTeam-tested rejection of that alternative).
 * Packs multiple small files into one chunk while they fit under maxChunkChars (ISC-3); a
 * single file already over maxChunkChars becomes its own oversized chunk rather than being
 * split mid-file (ISC-4). Priority ordering (code before docs) is applied to the WHOLE diff
 * BEFORE chunking (ISC-6), so once the maxChunks ceiling is hit, the excluded files are
 * whatever sorted last — lowest-priority by construction, not by accident. Excluded files are
 * returned in skippedFiles (ISC-5, ISC-19) rather than silently dropped.
 *
 * A single file over maxFileChars goes to oversizedFiles instead (2026-10-09). Diffs that big
 * were generated data every time: a 3.6-4.2MB plugin directory cache and ~600KB scraped JSON.
 * Each one failed the pre-filter twice (local 400 on context, then cloud exit 1), and the
 * reviewer would have truncated it anyway. A size rule covers the next generated file too,
 * where a path exclude list only covers the ones already seen. */
export function chunkDiff(diffText: string, maxChunkChars: number, maxChunks: number, maxFileChars: number): ChunkResult {
  const fileChunks = prioritizedFileChunks(diffText)
  const chunks: DiffChunk[] = []
  const skippedFiles: string[] = []
  const oversizedFiles: string[] = []

  let current: DiffChunk | null = null
  for (const fileChunk of fileChunks) {
    const filePath = extractFilePath(fileChunk)

    if (fileChunk.length > maxFileChars) {
      oversizedFiles.push(`${filePath} (${fileChunk.length} chars)`)
      continue
    }

    if (chunks.length >= maxChunks && current === null) {
      skippedFiles.push(filePath)
      continue
    }

    if (current === null) {
      current = { text: fileChunk, files: [filePath] }
      continue
    }

    if (current.text.length + fileChunk.length <= maxChunkChars) {
      current.text += fileChunk
      current.files.push(filePath)
      continue
    }

    chunks.push(current)
    if (chunks.length >= maxChunks) {
      current = null
      skippedFiles.push(filePath)
      continue
    }
    current = { text: fileChunk, files: [filePath] }
  }
  if (current !== null) chunks.push(current)

  return { chunks, skippedFiles, oversizedFiles }
}
