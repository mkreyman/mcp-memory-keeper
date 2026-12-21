import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { DatabaseManager } from './utils/database.js';
import { KnowledgeGraphManager } from './utils/knowledge-graph.js';
import { VectorStore } from './utils/vector-store.js';
import { ensureSQLiteFormat } from './utils/timestamps.js';
import { AgentCoordinator, AnalyzerAgent, SynthesizerAgent, AgentTask } from './utils/agents.js';
import { RetentionManager } from './utils/retention.js';
import { FeatureFlagManager } from './utils/feature-flags.js';
import { RepositoryManager } from './repositories/RepositoryManager.js';
import { simpleGit } from 'simple-git';
import { deriveDefaultChannel } from './utils/channels.js';
import {
  estimateTokens as estimateTokensUtil,
  calculateSize as calculateSizeUtil,
  calculateDynamicDefaultLimit,
  checkTokenLimit,
  getTokenConfig,
  TOKEN_WARNING_THRESHOLD,
} from './utils/token-limits.js';
import { handleContextWatch } from './handlers/contextWatchHandlers.js';
import { resolveActiveProfile, ALL_TOOL_NAMES, ALL_TOOL_NAMES_SET } from './utils/tool-profiles.js';

// Initialize database with migrations
const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(os.homedir(), 'mcp-data', 'memory-keeper');
try {
  fs.mkdirSync(dataDir, { recursive: true });
} catch (err) {
  console.error(
    `[memory-keeper] FATAL: Cannot create data directory "${dataDir}": ${(err as NodeJS.ErrnoException).message}\n` +
      `Set DATA_DIR to a writable location or create the directory manually.`
  );
  process.exit(1);
}

// Server-owned directory for session exports/imports. Both context_export
// (writes) and context_import (reads) are confined to this directory so that
// context_import can never be steered at an arbitrary file on disk. Override
// with MEMORY_KEEPER_EXPORT_DIR; defaults to a subdirectory of the data dir.
const exportsDir = process.env.MEMORY_KEEPER_EXPORT_DIR
  ? path.resolve(process.env.MEMORY_KEEPER_EXPORT_DIR)
  : path.join(dataDir, 'exports');
try {
  fs.mkdirSync(exportsDir, { recursive: true });
} catch (err) {
  console.error(
    `[memory-keeper] FATAL: Cannot create exports directory "${exportsDir}": ${(err as NodeJS.ErrnoException).message}\n` +
      `Set MEMORY_KEEPER_EXPORT_DIR to a writable location or create the directory manually.`
  );
  process.exit(1);
}
// Resolve symlinks once so confinement checks compare real paths on both sides.
let exportsDirReal: string;
try {
  exportsDirReal = fs.realpathSync(exportsDir);
} catch (err) {
  console.error(
    `[memory-keeper] FATAL: Cannot resolve exports directory "${exportsDir}": ${(err as NodeJS.ErrnoException).message}\n` +
      `Set MEMORY_KEEPER_EXPORT_DIR to a readable location or create the directory manually.`
  );
  process.exit(1);
}

// Upper bound on the size of a file context_import will read into memory. The
// exports directory is server-owned, but context_export can write arbitrarily
// large session dumps there, so cap the read to avoid memory exhaustion.
const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

// Upper bound on how many context items / file-cache entries a single import
// will process. better-sqlite3 transactions run synchronously and block the
// event loop, so an export crafted with millions of tiny rows (still under the
// byte cap) must not be allowed to stall the server.
const MAX_IMPORT_ITEMS = 100_000;

/**
 * Resolve a caller-supplied import path and confine it to the exports
 * directory. Relative paths are resolved against the exports directory;
 * absolute paths are accepted only if they resolve (after following symlinks)
 * to a location inside the exports directory.
 *
 * Throws an Error whose message is safe to surface to the caller — it never
 * contains any bytes read from the target file.
 */
function resolveConfinedImportPath(filePath: unknown): string {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new Error('filePath is required and must be a non-empty string');
  }

  // Resolve relative paths against the exports directory; leave absolute as-is.
  const candidate = path.resolve(exportsDirReal, filePath);

  // realpathSync follows symlinks and requires the file to exist; an attacker
  // cannot use a symlink inside the exports dir to escape it. statSync on the
  // resolved path then tells us it is a regular file of acceptable size.
  let resolved: string;
  let stats: fs.Stats;
  try {
    resolved = fs.realpathSync(candidate);
    stats = fs.statSync(resolved);
  } catch {
    throw new Error('import file not found in the exports directory');
  }

  // Use the SAME message as the not-found case so a file that exists outside
  // the exports directory is indistinguishable from a missing one (no
  // existence oracle), and never echo the resolved absolute path.
  const withinExports =
    resolved === exportsDirReal || resolved.startsWith(exportsDirReal + path.sep);
  if (!withinExports) {
    throw new Error('import file not found in the exports directory');
  }

  if (!stats.isFile()) {
    throw new Error('import path must be a regular file');
  }

  if (stats.size > MAX_IMPORT_BYTES) {
    throw new Error(`import file exceeds the maximum allowed size (${MAX_IMPORT_BYTES} bytes)`);
  }

  return resolved;
}

// Shapes of the (untrusted) checkpoint rows in a 0.5.0+ import payload. Fields
// are `unknown` because they come straight from JSON.parse and are validated at
// runtime before use.
interface ImportedCheckpoint {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  metadata?: unknown;
  git_status?: unknown;
  git_branch?: unknown;
  created_at?: unknown;
}

interface ImportedCheckpointLink {
  checkpoint_id?: unknown;
  context_item_id?: unknown;
  file_cache_id?: unknown;
  snapshot?: unknown;
  payload_id?: unknown;
}

interface CheckpointRestoreResult {
  checkpointCount: number;
  skippedCheckpoints: number;
  checkpointLinkCount: number;
  droppedCheckpointLinks: number;
  duplicateCheckpointLinks: number;
}

/** Validate an exported snapshot and its content before storing untrusted import data. */
function parseCheckpointSnapshot(
  raw: unknown,
  content: unknown,
  kind: 'item' | 'file'
): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    value[kind === 'item' ? 'value' : 'content'] = content;
    const textFields =
      kind === 'item'
        ? [
            'key',
            'value',
            'category',
            'priority',
            'metadata',
            'channel',
            'created_at',
            'updated_at',
          ]
        : ['file_path', 'content', 'hash', 'last_read', 'updated_at'];
    const required = kind === 'item' ? ['key', 'value'] : ['file_path'];
    for (const field of textFields) {
      if (
        required.includes(field)
          ? typeof value[field] !== 'string'
          : value[field] !== null && value[field] !== undefined && typeof value[field] !== 'string'
      )
        return null;
    }
    if (
      value.size !== null &&
      value.size !== undefined &&
      (!Number.isSafeInteger(value.size) || value.size < 0)
    )
      return null;
    if (kind === 'item' && value.is_private !== 0 && value.is_private !== 1) return null;
    return Object.fromEntries(
      [...textFields, 'size', ...(kind === 'item' ? ['is_private'] : [])].map(field => [
        field,
        value[field] ?? null,
      ])
    );
  } catch {
    return null;
  }
}

/**
 * Restore checkpoints and their checkpoint_items / checkpoint_files join rows
 * from a 0.5.0+ import payload. MUST be called inside the import transaction so
 * its inserts are atomic with the rest of the import.
 *
 * Each checkpoint gets a fresh id. Version 0.6 links carry the captured
 * metadata and reference its content, independent of live rows; version 0.5 links are remapped to the
 * imported live rows (the only available historical state). Malformed records
 * and dangling links are counted and skipped, and so is a second record with the
 * same key / file path in one checkpoint: restoring both would violate the
 * session's UNIQUE constraint and make the checkpoint unrestorable.
 */
function restoreImportedCheckpoints(
  db: Database.Database,
  targetSessionId: string,
  checkpointEntries: unknown[],
  checkpointItemEntries: unknown[],
  checkpointFileEntries: unknown[],
  checkpointPayloadEntries: unknown[],
  itemIdMap: Map<string, string>,
  fileIdMap: Map<string, string>
): CheckpointRestoreResult {
  let checkpointCount = 0;
  let skippedCheckpoints = 0;
  let checkpointLinkCount = 0;
  let droppedCheckpointLinks = 0;
  let duplicateCheckpointLinks = 0;

  const checkpointIdMap = new Map<string, string>();
  const cpStmt = db.prepare(`
    INSERT INTO checkpoints (id, session_id, name, description, metadata, git_status, git_branch, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const entry of checkpointEntries) {
    const cp = entry as ImportedCheckpoint;
    if (
      typeof cp !== 'object' ||
      cp === null ||
      typeof cp.id !== 'string' ||
      typeof cp.name !== 'string'
    ) {
      skippedCheckpoints++;
      continue;
    }
    const newCpId = uuidv4();
    checkpointIdMap.set(cp.id, newCpId);
    cpStmt.run(
      newCpId,
      targetSessionId,
      cp.name,
      typeof cp.description === 'string' ? cp.description : null,
      typeof cp.metadata === 'string' ? cp.metadata : null,
      typeof cp.git_status === 'string' ? cp.git_status : null,
      typeof cp.git_branch === 'string' ? cp.git_branch : null,
      typeof cp.created_at === 'string' ? cp.created_at : new Date().toISOString()
    );
    checkpointCount++;
  }

  const exportedPayloads = new Map<unknown, unknown>();
  for (const entry of checkpointPayloadEntries) {
    if (typeof entry === 'object' && entry !== null) {
      const payload = entry as { id?: unknown; content?: unknown };
      exportedPayloads.set(payload.id, payload.content);
    }
  }
  // Each payload is stored once, however many links use it.
  const findPayloadStmt = db
    .prepare(
      `SELECT MIN(id) FROM checkpoint_payloads
       WHERE length(content) = length(@content)
         AND substr(content, 1, 64) = substr(@content, 1, 64)
         AND content = @content`
    )
    .pluck();
  const payloadStmt = db.prepare('INSERT INTO checkpoint_payloads (content) VALUES (?)');
  const payloadRowIds = new Map<unknown, number | bigint>();

  const restoreLinks = (
    entries: unknown[],
    kind: 'item' | 'file',
    liveIdMap: Map<string, string>
  ): void => {
    // All identifiers are internal constants, never import data.
    const { links, snapshots, source, idField, nameField, bulkField } =
      kind === 'item'
        ? ({
            links: 'checkpoint_items',
            snapshots: 'checkpoint_item_snapshots',
            source: 'context_items',
            idField: 'context_item_id',
            nameField: 'key',
            bulkField: 'value',
          } as const)
        : ({
            links: 'checkpoint_files',
            snapshots: 'checkpoint_file_snapshots',
            source: 'file_cache',
            idField: 'file_cache_id',
            nameField: 'file_path',
            bulkField: 'content',
          } as const);
    // The capture trigger snapshots the live row, unless the link has a snapshot.
    const linkStmt = db.prepare(
      `INSERT INTO ${links} (id, checkpoint_id, ${idField}) VALUES (?, ?, ?)`
    );
    const snapshotStmt = db.prepare(
      `INSERT INTO ${snapshots} (id, checkpoint_id, ${idField}, snapshot, payload_id) VALUES (?, ?, ?, ?, ?)`
    );
    const liveNameStmt = db.prepare(`SELECT ${nameField} FROM ${source} WHERE id = ?`).pluck();

    const restoredNames = new Map<string, Set<string>>();
    for (const entry of entries) {
      const link = entry as ImportedCheckpointLink | null;
      const oldId = typeof link === 'object' && link !== null ? link[idField] : undefined;
      const newCpId =
        typeof link?.checkpoint_id === 'string'
          ? checkpointIdMap.get(link.checkpoint_id)
          : undefined;
      if (!link || typeof oldId !== 'string' || !newCpId) {
        droppedCheckpointLinks++;
        continue;
      }
      const liveId = liveIdMap.get(oldId);
      const snapshot =
        link.snapshot === undefined
          ? undefined
          : parseCheckpointSnapshot(
              link.snapshot,
              exportedPayloads.get(link.payload_id) ?? null,
              kind
            );
      const name = (
        snapshot === undefined ? liveNameStmt.get(liveId ?? null) : snapshot?.[nameField]
      ) as string | undefined;
      // A file without content is exported without a payload; any other
      // reference must resolve.
      const brokenPayload =
        link.payload_id !== undefined &&
        link.payload_id !== null &&
        !exportedPayloads.has(link.payload_id);
      if (name === undefined || brokenPayload) {
        droppedCheckpointLinks++;
        continue;
      }
      const names = restoredNames.get(newCpId) ?? new Set<string>();
      restoredNames.set(newCpId, names);
      if (names.has(name)) {
        duplicateCheckpointLinks++;
        continue;
      }
      names.add(name);
      const linkId = uuidv4();
      if (snapshot) {
        const { [bulkField]: content, ...metadata } = snapshot;
        let payloadRowId = payloadRowIds.get(link.payload_id) ?? null;
        if (payloadRowId === null && content !== null) {
          payloadRowId =
            (findPayloadStmt.get({ content }) as number | null) ??
            payloadStmt.run(content).lastInsertRowid;
          payloadRowIds.set(link.payload_id, payloadRowId);
        }
        snapshotStmt.run(linkId, newCpId, liveId ?? oldId, JSON.stringify(metadata), payloadRowId);
      }
      // Older versions read only the link, so keep it where a live row exists.
      if (liveId) {
        linkStmt.run(linkId, newCpId, liveId);
      }
      checkpointLinkCount++;
    }
  };
  restoreLinks(checkpointItemEntries, 'item', itemIdMap);
  restoreLinks(checkpointFileEntries, 'file', fileIdMap);

  return {
    checkpointCount,
    skippedCheckpoints,
    checkpointLinkCount,
    droppedCheckpointLinks,
    duplicateCheckpointLinks,
  };
}

/**
 * Create a checkpoint of a session's current items (and cached files). Atomic:
 * a partial checkpoint would later restore as if it were complete.
 */
function createCheckpoint(
  db: Database.Database,
  checkpoint: {
    id: string;
    sessionId: string;
    name: string;
    description: string;
    gitStatus: string | null;
    gitBranch: string | null;
    includeFiles: boolean;
  }
): { itemCount: number; fileCount: number } {
  const { id, sessionId, name, description, gitStatus, gitBranch, includeFiles } = checkpoint;
  return db.transaction(() => {
    db.prepare(
      `
      INSERT INTO checkpoints (id, session_id, name, description, git_status, git_branch)
      VALUES (?, ?, ?, ?, ?, ?)
    `
    ).run(id, sessionId, name, description, gitStatus, gitBranch);

    const items = db
      .prepare('SELECT id FROM context_items WHERE session_id = ?')
      .all(sessionId) as { id: string }[];
    const itemStmt = db.prepare(
      'INSERT INTO checkpoint_items (id, checkpoint_id, context_item_id) VALUES (?, ?, ?)'
    );
    for (const item of items) {
      itemStmt.run(uuidv4(), id, item.id);
    }

    const files = includeFiles
      ? (db.prepare('SELECT id FROM file_cache WHERE session_id = ?').all(sessionId) as {
          id: string;
        }[])
      : [];
    const fileStmt = db.prepare(
      'INSERT INTO checkpoint_files (id, checkpoint_id, file_cache_id) VALUES (?, ?, ?)'
    );
    for (const file of files) {
      fileStmt.run(uuidv4(), id, file.id);
    }

    return { itemCount: items.length, fileCount: files.length };
  })();
}

// Warn users whose legacy DB is sitting in CWD
const legacyDb = path.join(process.cwd(), 'context.db');
if (process.cwd() !== dataDir && fs.existsSync(legacyDb)) {
  console.error(
    `[memory-keeper] WARNING: context.db found in current directory but the ` +
      `database now lives in ${dataDir}. ` +
      `To preserve your data, run:\n` +
      `  cp "${legacyDb}" "${path.join(dataDir, 'context.db')}"`
  );
}

const dbManager = new DatabaseManager({ filename: path.join(dataDir, 'context.db') });
const db = dbManager.getDatabase();

// Initialize repository manager
const repositories = new RepositoryManager(dbManager);

// Initialize git - will be created per session as needed
// REMOVED: Global project directory was causing conflicts between sessions

// Initialize knowledge graph manager
const knowledgeGraph = new KnowledgeGraphManager(db);

// Initialize vector store
const vectorStore = new VectorStore(db);

// Initialize multi-agent system
const agentCoordinator = new AgentCoordinator();
const analyzerAgent = new AnalyzerAgent(db, knowledgeGraph, vectorStore);
const synthesizerAgent = new SynthesizerAgent(db, vectorStore);
agentCoordinator.registerAgent(analyzerAgent);
agentCoordinator.registerAgent(synthesizerAgent);

// Initialize retention manager
const _retentionManager = new RetentionManager(dbManager);

// Initialize feature flag manager
const _featureFlagManager = new FeatureFlagManager(dbManager);

// Initialize debug logging flag if it doesn't exist
try {
  if (!_featureFlagManager.getFlagByKey('debug_logging')) {
    _featureFlagManager.createFlag({
      name: 'Debug Logging',
      key: 'debug_logging',
      enabled: Boolean(process.env.MCP_DEBUG_LOGGING),
      description: 'Enable debug logging for development and troubleshooting',
      category: 'debug',
      tags: ['debug', 'logging'],
    });
  }
} catch (_error) {
  // Silently continue if flag creation fails (migrations might not be complete)
}

// Migration manager is no longer needed - watcher migrations are now applied by DatabaseManager

// Tables are now created by DatabaseManager in utils/database.ts

// Resolve active tool profile (TOOL_PROFILE_CONFIG overrides config file path)
const activeProfile = resolveActiveProfile(process.env.TOOL_PROFILE_CONFIG);
const enabledTools = activeProfile.tools;
console.error(
  `[MCP-Memory-Keeper] Tool profile: "${activeProfile.profileName}" (${enabledTools.size}/${ALL_TOOL_NAMES.length} tools, source: ${activeProfile.source})`
);
for (const warning of activeProfile.warnings) {
  console.warn(`[MCP-Memory-Keeper] ${warning}`);
}

// Track current session
let currentSessionId: string | null = null;

// Debug logging utility
function debugLog(message: string, ...args: any[]): void {
  try {
    if (_featureFlagManager.isEnabled('debug_logging') || process.env.MCP_DEBUG_LOGGING) {
      // eslint-disable-next-line no-console
      console.log(`[MCP-Memory-Keeper DEBUG] ${message}`, ...args);
    }
  } catch (_error) {
    // Silently fail if feature flags aren't available yet
  }
}

// Pagination validation utility
interface PaginationParams {
  limit?: any;
  offset?: any;
}

interface ValidatedPagination {
  limit: number;
  offset: number;
  errors: string[];
}

function validatePaginationParams(params: PaginationParams): ValidatedPagination {
  const errors: string[] = [];
  let limit = 25; // default
  let offset = 0; // default

  // Validate limit
  if (params.limit !== undefined && params.limit !== null) {
    const rawLimit = params.limit;
    if (!Number.isInteger(rawLimit) || rawLimit <= 0) {
      errors.push(`Invalid limit: expected positive integer, got ${typeof rawLimit} '${rawLimit}'`);
      debugLog(`Pagination validation: Invalid limit ${rawLimit}, using default ${limit}`);
    } else {
      limit = Math.min(Math.max(1, rawLimit), 100); // clamp between 1-100
      if (limit !== rawLimit) {
        debugLog(`Pagination validation: Clamped limit from ${rawLimit} to ${limit}`);
      }
    }
  }

  // Validate offset
  if (params.offset !== undefined && params.offset !== null) {
    const rawOffset = params.offset;
    if (!Number.isInteger(rawOffset) || rawOffset < 0) {
      errors.push(
        `Invalid offset: expected non-negative integer, got ${typeof rawOffset} '${rawOffset}'`
      );
      debugLog(`Pagination validation: Invalid offset ${rawOffset}, using default ${offset}`);
    } else {
      offset = rawOffset;
    }
  }

  return { limit, offset, errors };
}

// Helper function to get or create default session
function ensureSession(): string {
  if (!currentSessionId) {
    const session = repositories.sessions.getLatest();
    if (session) {
      currentSessionId = session.id;
    } else {
      // Create default session
      const newSession = repositories.sessions.create({
        name: 'Default Session',
        description: 'Auto-created default session',
      });
      currentSessionId = newSession.id;
    }
  }
  return currentSessionId!;
}

// Helper to calculate file hash
function calculateFileHash(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

// Use token limit utilities instead of hardcoded functions
const calculateSize = calculateSizeUtil;
const estimateTokens = estimateTokensUtil;

// Helper to calculate total response size and token estimate
function calculateResponseMetrics(items: any[]): {
  totalSize: number;
  estimatedTokens: number;
  averageSize: number;
} {
  let totalSize = 0;

  for (const item of items) {
    const itemSize = item.size || calculateSize(item.value);
    totalSize += itemSize;
  }

  // Convert to JSON string to get actual response size
  const jsonString = JSON.stringify(items);
  const estimatedTokens = estimateTokens(jsonString);
  const averageSize = items.length > 0 ? Math.round(totalSize / items.length) : 0;

  return { totalSize, estimatedTokens, averageSize };
}

// Note: calculateSafeItemCount is now handled by the token-limits utility module
// which provides dynamic calculation based on actual content

// Helper to parse relative time strings
function parseRelativeTime(relativeTime: string): string | null {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (relativeTime === 'today') {
    return today.toISOString();
  } else if (relativeTime === 'yesterday') {
    return new Date(today.getTime() - 24 * 60 * 60 * 1000).toISOString();
  } else if (relativeTime.match(/^(\d+) hours? ago$/)) {
    const hours = parseInt(relativeTime.match(/^(\d+)/)![1]);
    return new Date(now.getTime() - hours * 60 * 60 * 1000).toISOString();
  } else if (relativeTime.match(/^(\d+) days? ago$/)) {
    const days = parseInt(relativeTime.match(/^(\d+)/)![1]);
    return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  } else if (relativeTime === 'this week') {
    const startOfWeek = new Date(today);
    startOfWeek.setDate(today.getDate() - today.getDay());
    return startOfWeek.toISOString();
  } else if (relativeTime === 'last week') {
    const startOfLastWeek = new Date(today);
    startOfLastWeek.setDate(today.getDate() - today.getDay() - 7);
    return startOfLastWeek.toISOString();
  }

  return null;
}

// Helper to get project directory setup message
function getProjectDirectorySetupMessage(): string {
  return `⚠️ No project directory set for git tracking!

To enable git tracking for your project, use one of these methods:

1. For the current session:
   context_set_project_dir({ projectDir: "/path/to/your/project" })

2. When starting a new session:
   context_session_start({ name: "My Session", projectDir: "/path/to/your/project" })

This allows the MCP server to track git changes in your actual project directory.`;
}

// Helper to get git status for a session
async function getGitStatus(sessionId?: string): Promise<{ status: string; branch: string }> {
  // Get the current session's working directory
  const session = sessionId
    ? repositories.sessions.getById(sessionId)
    : repositories.sessions.getById(currentSessionId || '');

  if (!session || !session.working_directory) {
    return { status: 'No project directory set', branch: 'none' };
  }

  try {
    const git = simpleGit(session.working_directory);
    const status = await git.status();
    const branch = await git.branch();
    return {
      status: JSON.stringify({
        modified: status.modified,
        created: status.created,
        deleted: status.deleted,
        staged: status.staged,
        ahead: status.ahead,
        behind: status.behind,
      }),
      branch: branch.current,
    };
  } catch (_e) {
    return { status: 'No git repository', branch: 'none' };
  }
}

// Helper to create summary
function createSummary(
  items: any[],
  options: { categories?: string[]; maxLength?: number }
): string {
  const { categories, maxLength = 1000 } = options;

  let filteredItems = items;
  if (categories && categories.length > 0) {
    filteredItems = items.filter(item => categories.includes(item.category));
  }

  // Group by category
  const grouped: Record<string, any[]> = filteredItems.reduce(
    (acc, item) => {
      const cat = item.category || 'uncategorized';
      if (!acc[cat]) acc[cat] = [];
      acc[cat].push(item);
      return acc;
    },
    {} as Record<string, any[]>
  );

  // Build summary
  let summary = '# Context Summary\n\n';

  // High priority items first
  const highPriorityItems = filteredItems.filter(item => item.priority === 'high');
  if (highPriorityItems.length > 0) {
    summary += '## High Priority Items\n';
    highPriorityItems.forEach(item => {
      summary += `- **${item.key}**: ${item.value.substring(0, 200)}${item.value.length > 200 ? '...' : ''}\n`;
    });
    summary += '\n';
  }

  // Then by category
  Object.entries(grouped).forEach(([category, categoryItems]) => {
    if (category !== 'uncategorized') {
      summary += `## ${category.charAt(0).toUpperCase() + category.slice(1)}\n`;
      categoryItems.forEach((item: any) => {
        if (item.priority !== 'high') {
          // Already shown above
          summary += `- ${item.key}: ${item.value.substring(0, 100)}${item.value.length > 100 ? '...' : ''}\n`;
        }
      });
      summary += '\n';
    }
  });

  // Truncate if needed
  if (summary.length > maxLength) {
    summary = summary.substring(0, maxLength - 3) + '...';
  }

  return summary;
}

// Read the package version at runtime so the server-reported version can never
// drift from package.json. The compiled entry (dist/index.js) sits one level
// below the package root, so package.json is at ../package.json.
function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
const SERVER_VERSION = readPackageVersion();

// Create MCP server
const server = new Server(
  {
    name: 'memory-keeper',
    version: SERVER_VERSION,
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Main request handler
server.setRequestHandler(CallToolRequestSchema, async request => {
  const toolName = request.params.name;
  const args = request.params.arguments as any;

  // Reject calls to known tools that are disabled by the active profile.
  // Unknown tools fall through to the default switch case for standard error handling.
  if (ALL_TOOL_NAMES_SET.has(toolName) && !enabledTools.has(toolName)) {
    const configPath = path.join(os.homedir(), '.mcp-memory-keeper', 'config.json');
    return {
      content: [
        {
          type: 'text',
          text: `Tool "${toolName}" is not available in the current tool profile "${activeProfile.profileName}". To enable it, use TOOL_PROFILE=full or TOOL_PROFILE=standard, or add it to your profile in ${configPath}.`,
        },
      ],
      isError: true,
    };
  }

  switch (toolName) {
    // Session Management
    case 'context_session_start': {
      const { name, description, continueFrom, projectDir, defaultChannel } = args;

      // Project directory will be saved with the session if provided

      // Get current git branch if available
      let branch = null;
      let gitDetected = false;
      try {
        const checkPath = projectDir || process.cwd();

        // Try to detect if directory has git
        const gitHeadPath = path.join(checkPath, '.git', 'HEAD');
        if (fs.existsSync(gitHeadPath)) {
          // Use simple-git to get proper branch info
          const tempGit = simpleGit(checkPath);
          const branchInfo = await tempGit.branch();
          branch = branchInfo.current;
          gitDetected = true;
        }
      } catch (_e) {
        // Ignore git errors
      }

      // Derive default channel if not provided
      let channel = defaultChannel;
      if (!channel) {
        channel = deriveDefaultChannel(branch || undefined, name || undefined);
      }

      // Create new session using repository
      const session = repositories.sessions.create({
        name: name || `Session ${new Date().toISOString()}`,
        description: description || '',
        branch: branch || undefined,
        working_directory: projectDir || undefined,
        defaultChannel: channel,
      });

      // Copy context from previous session if specified
      if (continueFrom) {
        repositories.contexts.copyBetweenSessions(continueFrom, session.id);
      }

      currentSessionId = session.id;

      let statusMessage = `Started new session: ${session.id}\nName: ${name || 'Unnamed'}\nChannel: ${channel}`;

      if (projectDir) {
        statusMessage += `\nProject directory: ${projectDir}`;
        if (gitDetected) {
          statusMessage += `\nGit branch: ${branch || 'unknown'}`;
        } else {
          statusMessage += `\nGit: No repository found in project directory`;
        }
      } else {
        statusMessage += `\nGit branch: ${branch || 'unknown'}`;

        // Provide helpful guidance about setting project directory
        const cwdHasGit = fs.existsSync(path.join(process.cwd(), '.git'));
        if (cwdHasGit) {
          statusMessage += `\n\n💡 Tip: Your current directory has a git repository. To enable full git tracking, start a session with:\ncontext_session_start({ name: "${name || 'My Session'}", projectDir: "${process.cwd()}" })`;
        } else {
          // Check for git repos in immediate subdirectories
          const subdirs = fs
            .readdirSync(process.cwd(), { withFileTypes: true })
            .filter(dirent => dirent.isDirectory())
            .map(dirent => dirent.name)
            .filter(name => !name.startsWith('.'));

          const gitSubdirs = subdirs.filter(dir => {
            try {
              return fs.existsSync(path.join(process.cwd(), dir, '.git'));
            } catch {
              return false;
            }
          });

          if (gitSubdirs.length > 0) {
            statusMessage += `\n\n💡 Found git repositories in: ${gitSubdirs.join(', ')}`;
            statusMessage += `\nTo enable git tracking, start a session with your project directory:`;
            statusMessage += `\ncontext_session_start({ name: "${name || 'My Session'}", projectDir: "${path.join(process.cwd(), gitSubdirs[0])}" })`;
          } else {
            statusMessage += `\n\n💡 To enable git tracking, start a session with your project directory:`;
            statusMessage += `\ncontext_session_start({ name: "${name || 'My Session'}", projectDir: "/path/to/your/project" })`;
          }
        }
      }

      return {
        content: [
          {
            type: 'text',
            text: statusMessage,
          },
        ],
      };
    }

    case 'context_set_project_dir': {
      const { projectDir } = args;
      const sessionId = ensureSession();

      if (!projectDir) {
        throw new Error('Project directory path is required');
      }

      // Verify the directory exists
      if (!fs.existsSync(projectDir)) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: Directory not found: ${projectDir}`,
            },
          ],
        };
      }

      // Update the current session's working directory
      repositories.sessions.update(sessionId, { working_directory: projectDir });

      // Try to get git info to verify it's a git repo
      let gitInfo = 'No git repository found';
      try {
        const git = simpleGit(projectDir);
        const branchInfo = await git.branch();
        const status = await git.status();
        gitInfo = `Git repository detected\nBranch: ${branchInfo.current}\nStatus: ${status.modified.length} modified, ${status.created.length} new, ${status.deleted.length} deleted`;
      } catch (_e) {
        // Not a git repo, that's okay
      }

      return {
        content: [
          {
            type: 'text',
            text: `Project directory set for session ${sessionId.substring(0, 8)}: ${projectDir}\n\n${gitInfo}`,
          },
        ],
      };
    }

    case 'context_session_list': {
      const { limit = 10 } = args;
      const sessions = db
        .prepare(
          `
        SELECT id, name, description, branch, created_at,
               (SELECT COUNT(*) FROM context_items WHERE session_id = sessions.id) as item_count
        FROM sessions
        ORDER BY created_at DESC
        LIMIT ?
      `
        )
        .all(limit);

      const sessionList = sessions
        .map(
          (s: any) =>
            `• ${s.name} (${s.id.substring(0, 8)})\n  Created: ${s.created_at}\n  Items: ${s.item_count}\n  Branch: ${s.branch || 'unknown'}`
        )
        .join('\n\n');

      return {
        content: [
          {
            type: 'text',
            text: `Recent sessions:\n\n${sessionList}`,
          },
        ],
      };
    }

    // Enhanced Context Storage
    case 'context_save': {
      const {
        key,
        value,
        category,
        priority = 'normal',
        private: isPrivate = false,
        channel,
      } = args;

      try {
        const sessionId = ensureSession();

        // Verify session exists before saving context
        const session = repositories.sessions.getById(sessionId);
        if (!session) {
          // Session was deleted or corrupted, create a new one
          console.warn(`Session ${sessionId} not found, creating new session`);
          const newSession = repositories.sessions.create({
            name: 'Recovery Session',
            description: 'Auto-created after session corruption',
          });
          currentSessionId = newSession.id;
          const _contextItem = repositories.contexts.save(newSession.id, {
            key,
            value,
            category,
            priority: priority as 'high' | 'normal' | 'low',
            isPrivate,
            channel,
          });

          return {
            content: [
              {
                type: 'text',
                text: `Saved: ${key}\nCategory: ${category || 'none'}\nPriority: ${priority}\nSession: ${newSession.id.substring(0, 8)} (recovered)`,
              },
            ],
          };
        }

        const contextItem = repositories.contexts.save(sessionId, {
          key,
          value,
          category,
          priority: priority as 'high' | 'normal' | 'low',
          isPrivate,
          channel,
        });

        // Create embedding for semantic search
        try {
          const content = `${key}: ${value}`;
          const metadata = { key, category, priority };
          await vectorStore.storeDocument(contextItem.id, content, metadata);
        } catch (error) {
          // Log but don't fail the save operation
          console.error('Failed to create embedding:', error);
        }

        return {
          content: [
            {
              type: 'text',
              text: `Saved: ${key}\nCategory: ${category || 'none'}\nPriority: ${priority}\nChannel: ${contextItem.channel || 'general'}\nSession: ${sessionId.substring(0, 8)}`,
            },
          ],
        };
      } catch (error: any) {
        console.error('Context save error:', error);

        // If it's a foreign key constraint error, try recovery
        if (error.message?.includes('FOREIGN KEY constraint failed')) {
          try {
            console.warn('Foreign key constraint failed, attempting recovery...');
            const newSession = repositories.sessions.create({
              name: 'Emergency Recovery Session',
              description: 'Created due to foreign key constraint failure',
            });
            currentSessionId = newSession.id;

            const _contextItem = repositories.contexts.save(newSession.id, {
              key,
              value,
              category,
              priority: priority as 'high' | 'normal' | 'low',
              isPrivate,
              channel,
            });

            return {
              content: [
                {
                  type: 'text',
                  text: `Saved: ${key}\nCategory: ${category || 'none'}\nPriority: ${priority}\nSession: ${newSession.id.substring(0, 8)} (emergency recovery)`,
                },
              ],
            };
          } catch (recoveryError: any) {
            return {
              content: [
                {
                  type: 'text',
                  text: `Failed to save context item: ${recoveryError.message}`,
                },
              ],
            };
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: `Failed to save context item: ${error.message}`,
            },
          ],
        };
      }
    }

    case 'context_get': {
      const {
        key,
        category,
        channel,
        channels,
        sessionId: specificSessionId,
        includeMetadata,
        sort,
        limit: rawLimit,
        offset: rawOffset,
        createdAfter,
        createdBefore,
        keyPattern,
        priorities,
      } = args;
      const targetSessionId = specificSessionId || currentSessionId || ensureSession();

      // Dynamically calculate safe default limit based on actual data
      const defaultLimit = calculateDynamicDefaultLimit(targetSessionId, includeMetadata, db);
      const paginationValidation = validatePaginationParams({
        limit: rawLimit !== undefined ? rawLimit : defaultLimit,
        offset: rawOffset,
      });
      const { limit, offset, errors: paginationErrors } = paginationValidation;

      // Log pagination validation errors for debugging
      if (paginationErrors.length > 0) {
        debugLog('context_get pagination validation errors:', paginationErrors);
      }

      // Always use enhanced query to ensure consistent pagination
      // This prevents token limit issues when querying large datasets
      // Removed the conditional check since we always want to use this path
      {
        const result = repositories.contexts.queryEnhanced({
          sessionId: targetSessionId,
          key,
          category,
          channel,
          channels,
          sort,
          limit,
          offset,
          createdAfter,
          createdBefore,
          keyPattern,
          priorities,
          includeMetadata,
        });

        if (result.items.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: 'No matching context found',
              },
            ],
          };
        }

        // Use dynamic token limit checking
        const tokenConfig = getTokenConfig();
        const { exceedsLimit, estimatedTokens, safeItemCount } = checkTokenLimit(
          result.items,
          includeMetadata,
          tokenConfig
        );

        let actualItems = result.items;
        let wasTruncated = false;
        let truncatedCount = 0;

        if (exceedsLimit) {
          // Truncate to safe item count
          if (safeItemCount < result.items.length) {
            actualItems = result.items.slice(0, safeItemCount);
            wasTruncated = true;
            truncatedCount = result.items.length - safeItemCount;

            debugLog(
              `Token limit enforcement: Truncating from ${result.items.length} to ${safeItemCount} items`
            );
          }
        }

        // Calculate response metrics for the actual items being returned
        const metrics = calculateResponseMetrics(actualItems);

        // Calculate pagination metadata
        // Use the validated limit and offset from paginationValidation
        const effectiveLimit = limit; // Already validated and defaulted
        const effectiveOffset = offset; // Already validated and defaulted
        const currentPage =
          effectiveLimit > 0 ? Math.floor(effectiveOffset / effectiveLimit) + 1 : 1;
        const totalPages = effectiveLimit > 0 ? Math.ceil(result.totalCount / effectiveLimit) : 1;

        // Update pagination to account for truncation
        const hasNextPage = wasTruncated || currentPage < totalPages;
        const hasPreviousPage = currentPage > 1;

        // Calculate next offset accounting for truncation
        const nextOffset = hasNextPage
          ? wasTruncated
            ? effectiveOffset + actualItems.length
            : effectiveOffset + effectiveLimit
          : null;

        // Track whether defaults were applied
        const defaultsApplied = {
          limit: rawLimit === undefined,
          sort: sort === undefined,
        };

        // Enhanced response format
        if (includeMetadata) {
          const itemsWithMetadata = actualItems.map(item => ({
            key: item.key,
            value: item.value,
            category: item.category,
            priority: item.priority,
            channel: item.channel,
            metadata: item.metadata ? JSON.parse(item.metadata) : null,
            size: item.size || calculateSize(item.value),
            created_at: item.created_at,
            updated_at: item.updated_at,
          }));

          const response: any = {
            items: itemsWithMetadata,
            pagination: {
              total: result.totalCount,
              returned: actualItems.length,
              offset: effectiveOffset,
              hasMore: hasNextPage,
              nextOffset: nextOffset,
              // Extended pagination metadata
              totalCount: result.totalCount,
              page: currentPage,
              pageSize: effectiveLimit,
              totalPages: totalPages,
              hasNextPage: hasNextPage,
              hasPreviousPage: hasPreviousPage,
              previousOffset: hasPreviousPage
                ? Math.max(0, effectiveOffset - effectiveLimit)
                : null,
              // Size information
              totalSize: metrics.totalSize,
              averageSize: metrics.averageSize,
              // Defaults applied
              defaultsApplied: defaultsApplied,
              // Truncation information
              truncated: wasTruncated,
              truncatedCount: truncatedCount,
            },
          };

          // Add warning if truncation occurred
          if (wasTruncated) {
            response.pagination.warning = `Response truncated to prevent token overflow (estimated ${estimatedTokens} tokens). ${truncatedCount} items omitted. Use pagination with offset=${nextOffset} to retrieve remaining items.`;
            response.pagination.tokenInfo = {
              estimatedTokens,
              maxAllowed: tokenConfig.mcpMaxTokens,
              safeLimit: Math.floor(tokenConfig.mcpMaxTokens * tokenConfig.safetyBuffer),
            };
          } else if (estimatedTokens > tokenConfig.mcpMaxTokens * TOKEN_WARNING_THRESHOLD) {
            response.pagination.warning =
              'Large result set approaching token limits. Consider using smaller limit or more specific filters.';
          }

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(response, null, 2),
              },
            ],
          };
        }

        // Return enhanced format for all queries to support pagination
        const response: any = {
          items: actualItems,
          pagination: {
            total: result.totalCount,
            returned: actualItems.length,
            offset: effectiveOffset,
            hasMore: hasNextPage,
            nextOffset: nextOffset,
            // Truncation information
            truncated: wasTruncated,
            truncatedCount: truncatedCount,
          },
        };

        // Add warning if truncation occurred
        if (wasTruncated) {
          response.pagination.warning = `Response truncated to prevent token overflow. ${truncatedCount} items omitted. Use pagination with offset=${nextOffset} to retrieve remaining items.`;
        } else if (estimatedTokens > tokenConfig.mcpMaxTokens * TOKEN_WARNING_THRESHOLD) {
          response.pagination.warning =
            'Large result set approaching token limits. Consider using smaller limit or more specific filters.';
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(response, null, 2),
            },
          ],
        };
      }
    }

    // File Caching
    case 'context_cache_file': {
      const { filePath, content } = args;
      const sessionId = ensureSession();
      const hash = calculateFileHash(content);

      const stmt = db.prepare(`
        INSERT OR REPLACE INTO file_cache (id, session_id, file_path, content, hash)
        VALUES (?, ?, ?, ?, ?)
      `);

      stmt.run(uuidv4(), sessionId, filePath, content, hash);

      return {
        content: [
          {
            type: 'text',
            text: `Cached file: ${filePath}\nHash: ${hash.substring(0, 16)}...\nSize: ${content.length} bytes`,
          },
        ],
      };
    }

    case 'context_file_changed': {
      const { filePath, currentContent } = args;
      const sessionId = ensureSession();

      const cached = db
        .prepare('SELECT hash, content FROM file_cache WHERE session_id = ? AND file_path = ?')
        .get(sessionId, filePath) as any;

      if (!cached) {
        return {
          content: [
            {
              type: 'text',
              text: `No cached version found for: ${filePath}`,
            },
          ],
        };
      }

      const currentHash = currentContent ? calculateFileHash(currentContent) : null;
      const hasChanged = currentHash !== cached.hash;

      return {
        content: [
          {
            type: 'text',
            text: `File: ${filePath}\nChanged: ${hasChanged}\nCached hash: ${cached.hash.substring(0, 16)}...\nCurrent hash: ${currentHash ? currentHash.substring(0, 16) + '...' : 'N/A'}`,
          },
        ],
      };
    }

    case 'context_status': {
      const sessionId = currentSessionId || ensureSession();

      const stats = db
        .prepare(
          `
        SELECT 
          (SELECT COUNT(*) FROM context_items WHERE session_id = ?) as item_count,
          (SELECT COUNT(*) FROM file_cache WHERE session_id = ?) as file_count,
          (SELECT created_at FROM sessions WHERE id = ?) as session_created,
          (SELECT name FROM sessions WHERE id = ?) as session_name
      `
        )
        .get(sessionId, sessionId, sessionId, sessionId) as any;

      const recentItems = db
        .prepare(
          `
        SELECT key, category, priority FROM context_items 
        WHERE session_id = ? 
        ORDER BY created_at DESC 
        LIMIT 5
      `
        )
        .all(sessionId);

      const recentList = recentItems
        .map(
          (item: any) => `  • [${item.priority}] ${item.key} (${item.category || 'uncategorized'})`
        )
        .join('\n');

      return {
        content: [
          {
            type: 'text',
            text: `Current Session: ${stats.session_name}
Session ID: ${sessionId.substring(0, 8)}
Created: ${stats.session_created}
Context Items: ${stats.item_count}
Cached Files: ${stats.file_count}

Recent Items:
${recentList || '  None'}`,
          },
        ],
      };
    }

    // Phase 2: Checkpoint System
    case 'context_checkpoint': {
      const { name, description, includeFiles = true, includeGitStatus = true } = args;
      const sessionId = ensureSession();
      const checkpointId = uuidv4();

      // Get git status if requested
      let gitStatus = null;
      let gitBranch = null;
      if (includeGitStatus) {
        const gitInfo = await getGitStatus();
        gitStatus = gitInfo.status;
        gitBranch = gitInfo.branch;
      }

      const { itemCount, fileCount } = createCheckpoint(db, {
        id: checkpointId,
        sessionId,
        name,
        description: description || '',
        gitStatus,
        gitBranch,
        includeFiles,
      });
      let statusText = `Created checkpoint: ${name}
ID: ${checkpointId.substring(0, 8)}
Context items: ${itemCount}
Cached files: ${fileCount}
Git branch: ${gitBranch || 'none'}
Git status: ${gitStatus ? 'captured' : 'not captured'}`;

      // Add helpful message if git status was requested but no project directory is set
      const currentSession = repositories.sessions.getById(sessionId);
      if (includeGitStatus && (!currentSession || !currentSession.working_directory)) {
        statusText += `\n\n💡 Note: Git status was requested but no project directory is set.
To enable git tracking, use context_set_project_dir with your project path.`;
      }

      return {
        content: [
          {
            type: 'text',
            text: statusText,
          },
        ],
      };
    }

    case 'context_restore_checkpoint': {
      const { name, checkpointId, restoreFiles = true } = args;

      // Find checkpoint
      let checkpoint;
      if (checkpointId) {
        checkpoint = db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(checkpointId);
      } else if (name) {
        checkpoint = db
          .prepare('SELECT * FROM checkpoints ORDER BY created_at DESC')
          .all()
          .find((cp: any) => cp.name === name);
      } else {
        // Get latest checkpoint
        checkpoint = db.prepare('SELECT * FROM checkpoints ORDER BY created_at DESC LIMIT 1').get();
      }

      if (!checkpoint) {
        return {
          content: [
            {
              type: 'text',
              text: 'No checkpoint found',
            },
          ],
        };
      }

      const cp = checkpoint as any;

      const newSessionId = uuidv4();
      let contextCount = 0;
      let fileCount = 0;
      db.transaction(() => {
        // Start new session from checkpoint
        db.prepare(
          `
          INSERT INTO sessions (id, name, description, branch, working_directory)
          VALUES (?, ?, ?, ?, ?)
        `
        ).run(
          newSessionId,
          `Restored from: ${cp.name}`,
          `Checkpoint ${cp.id.substring(0, 8)} created at ${cp.created_at}`,
          cp.git_branch,
          null
        );

        // Restore context items
        const contextItems = db
          .prepare(
            `
          SELECT s.snapshot, p.content AS value FROM checkpoint_item_snapshots s
          JOIN checkpoint_payloads p ON p.id = s.payload_id
          WHERE s.checkpoint_id = ?
          ORDER BY s.rowid
        `
          )
          .all(cp.id) as { snapshot: string; value: string }[];

        // sequence_number is set explicitly: with its default of 0, a trigger
        // assigns it through an UPDATE, which also resets updated_at to now.
        const itemStmt = db.prepare(`
          INSERT INTO context_items (id, session_id, key, value, category, priority, size, metadata, is_private, channel, created_at, updated_at, sequence_number)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP), ?)
        `);

        for (const [index, item] of contextItems.entries()) {
          const itemData = { ...JSON.parse(item.snapshot), value: item.value };
          itemStmt.run(
            uuidv4(),
            newSessionId,
            itemData.key,
            itemData.value,
            itemData.category,
            itemData.priority,
            itemData.size ?? calculateSize(itemData.value),
            itemData.metadata,
            itemData.is_private ?? 0,
            itemData.channel ?? 'general',
            itemData.created_at,
            itemData.updated_at,
            index + 1
          );
        }

        // Restore file cache if requested
        if (restoreFiles) {
          const files = db
            .prepare(
              `
            SELECT s.snapshot, p.content FROM checkpoint_file_snapshots s
            LEFT JOIN checkpoint_payloads p ON p.id = s.payload_id
            WHERE s.checkpoint_id = ?
            ORDER BY s.rowid
          `
            )
            .all(cp.id) as { snapshot: string; content: string | null }[];

          const fileStmt = db.prepare(`
            INSERT INTO file_cache (id, session_id, file_path, content, hash, size, last_read, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))
          `);

          for (const { snapshot, content } of files) {
            const file = { ...JSON.parse(snapshot), content };
            fileStmt.run(
              uuidv4(),
              newSessionId,
              file.file_path,
              file.content,
              file.hash,
              file.size ?? (file.content === null ? 0 : calculateSize(file.content)),
              file.last_read,
              file.updated_at
            );
            fileCount++;
          }
        }

        contextCount = contextItems.length;
      })();

      currentSessionId = newSessionId;

      // Get session information for enhanced messaging
      const sessionCount = db.prepare('SELECT COUNT(*) as count FROM sessions').get() as any;
      const originalSession = db
        .prepare('SELECT name FROM sessions WHERE id = ?')
        .get(cp.session_id) as any;

      return {
        content: [
          {
            type: 'text',
            text: `✅ Successfully restored from checkpoint: ${cp.name}

🔄 Data Safety: A new session was created to preserve your current work
📋 New Session: ${newSessionId.substring(0, 8)} ("${`Restored from: ${cp.name}`}")
🔙 Original Session: ${originalSession?.name || 'Unknown'} remains accessible

📊 Restored Data:
- Context items: ${contextCount}
- Files: ${fileCount}
- Git branch: ${cp.git_branch || 'none'}
- Checkpoint created: ${cp.created_at}

💡 Next Steps:
- You are now working in the restored session
- Your previous work is safely preserved in session ${sessionCount.count - 1}
- Use context_session_list to see all sessions
- Switch sessions anytime without losing data

🆘 Need your previous work? Use context_search_all to find items across sessions`,
          },
        ],
      };
    }

    // Phase 2: Summarization
    case 'context_summarize': {
      const { sessionId: specificSessionId, categories, maxLength } = args;
      const targetSessionId = specificSessionId || currentSessionId || ensureSession();

      const items = db
        .prepare(
          `
        SELECT * FROM context_items 
        WHERE session_id = ? 
        ORDER BY priority DESC, created_at DESC
      `
        )
        .all(targetSessionId);

      const summary = createSummary(items, { categories, maxLength });

      return {
        content: [
          {
            type: 'text',
            text: summary,
          },
        ],
      };
    }

    // Phase 3: Smart Compaction Helper
    case 'context_prepare_compaction': {
      const sessionId = ensureSession();

      // Get all high priority items
      const highPriorityItems = db
        .prepare(
          `
        SELECT * FROM context_items 
        WHERE session_id = ? AND priority = 'high'
        ORDER BY created_at DESC
      `
        )
        .all(sessionId);

      // Get recent tasks
      const recentTasks = db
        .prepare(
          `
        SELECT * FROM context_items 
        WHERE session_id = ? AND category = 'task'
        ORDER BY created_at DESC LIMIT 10
      `
        )
        .all(sessionId);

      // Get all decisions
      const decisions = db
        .prepare(
          `
        SELECT * FROM context_items 
        WHERE session_id = ? AND category = 'decision'
        ORDER BY created_at DESC
      `
        )
        .all(sessionId);

      // Get files that changed
      const changedFiles = db
        .prepare(
          `
        SELECT file_path, hash FROM file_cache 
        WHERE session_id = ?
      `
        )
        .all(sessionId);

      // Auto-create checkpoint
      const checkpointId = uuidv4();
      const checkpointName = `auto-compaction-${new Date().toISOString()}`;

      const gitInfo = await getGitStatus();

      createCheckpoint(db, {
        id: checkpointId,
        sessionId,
        name: checkpointName,
        description: 'Automatic checkpoint before compaction',
        gitStatus: gitInfo.status,
        gitBranch: gitInfo.branch,
        includeFiles: false,
      });

      // Generate summary for next session
      const summary = createSummary([...highPriorityItems, ...recentTasks, ...decisions], {
        maxLength: 2000,
      });

      // Determine next steps
      const nextSteps: string[] = [];
      const unfinishedTasks = recentTasks.filter(
        (t: any) =>
          !t.value.toLowerCase().includes('completed') && !t.value.toLowerCase().includes('done')
      );

      unfinishedTasks.forEach((task: any) => {
        nextSteps.push(`Continue: ${task.key}`);
      });

      // Save prepared context
      const preparedContext = {
        checkpoint: checkpointName,
        summary,
        nextSteps,
        criticalItems: highPriorityItems.map((i: any) => ({ key: i.key, value: i.value })),
        decisions: decisions.map((d: any) => ({ key: d.key, value: d.value })),
        filesModified: changedFiles.length,
        gitBranch: gitInfo.branch,
      };

      // Save as special context item
      const preparedValue = JSON.stringify(preparedContext);
      db.prepare(
        `
        INSERT OR REPLACE INTO context_items (id, session_id, key, value, category, priority, size, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      `
      ).run(
        uuidv4(),
        sessionId,
        '_prepared_compaction',
        preparedValue,
        'system',
        'high',
        calculateSize(preparedValue)
      );

      return {
        content: [
          {
            type: 'text',
            text: `Prepared for compaction:

Checkpoint: ${checkpointName}
Critical items saved: ${highPriorityItems.length}
Decisions preserved: ${decisions.length}
Next steps identified: ${nextSteps.length}
Files tracked: ${changedFiles.length}

Summary:
${summary.substring(0, 500)}${summary.length > 500 ? '...' : ''}

Next Steps:
${nextSteps.join('\n')}

To restore after compaction:
mcp_context_restore_checkpoint({ name: "${checkpointName}" })`,
          },
        ],
      };
    }

    // Phase 3: Git Integration
    case 'context_git_commit': {
      const { message, autoSave = true } = args;
      const sessionId = ensureSession();

      // Check if project directory is set for this session
      const session = repositories.sessions.getById(sessionId);
      if (!session || !session.working_directory) {
        return {
          content: [
            {
              type: 'text',
              text: getProjectDirectorySetupMessage(),
            },
          ],
        };
      }

      if (autoSave) {
        // Save current context state
        const timestamp = new Date().toISOString();
        const commitValue = message || 'No commit message';
        db.prepare(
          `
          INSERT OR REPLACE INTO context_items (id, session_id, key, value, category, priority, size, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        `
        ).run(
          uuidv4(),
          sessionId,
          `commit_${timestamp}`,
          commitValue,
          'git',
          'normal',
          calculateSize(commitValue)
        );

        // Create checkpoint
        const checkpointId = uuidv4();
        const checkpointName = `git-commit-${timestamp}`;
        const gitInfo = await getGitStatus();

        createCheckpoint(db, {
          id: checkpointId,
          sessionId,
          name: checkpointName,
          description: `Git commit: ${message || 'No message'}`,
          gitStatus: gitInfo.status,
          gitBranch: gitInfo.branch,
          includeFiles: false,
        });
      }

      // Execute git commit
      try {
        const git = simpleGit(session.working_directory);
        await git.add('.');
        const commitResult = await git.commit(message || 'Commit via Memory Keeper');

        return {
          content: [
            {
              type: 'text',
              text: `Git commit successful!
Commit: ${commitResult.commit}
Context saved: ${autoSave ? 'Yes' : 'No'}
Checkpoint: ${autoSave ? `git-commit-${new Date().toISOString()}` : 'None'}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Git commit failed: ${error.message}`,
            },
          ],
        };
      }
    }

    // Phase 3: Context Search
    case 'context_search': {
      const {
        query,
        searchIn = ['key', 'value'],
        sessionId: specificSessionId,
        category,
        channel,
        channels,
        sort,
        limit,
        offset,
        createdAfter,
        createdBefore,
        keyPattern,
        priorities,
        includeMetadata,
      } = args;
      const targetSessionId = specificSessionId || currentSessionId || ensureSession();

      // Use enhanced search for all cases
      const result = repositories.contexts.searchEnhanced({
        query,
        sessionId: targetSessionId,
        searchIn,
        category,
        channel,
        channels,
        sort,
        limit,
        offset,
        createdAfter,
        createdBefore,
        keyPattern,
        priorities,
        includeMetadata,
      });

      if (result.items.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: `No results found for: "${query}"`,
            },
          ],
        };
      }

      // Enhanced response format with metadata
      if (includeMetadata) {
        const itemsWithMetadata = result.items.map(item => ({
          key: item.key,
          value: item.value,
          category: item.category,
          priority: item.priority,
          channel: item.channel,
          metadata: item.metadata ? JSON.parse(item.metadata) : null,
          size: item.size || calculateSize(item.value),
          created_at: item.created_at,
          updated_at: item.updated_at,
        }));

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  items: itemsWithMetadata,
                  totalCount: result.totalCount,
                  page: offset && limit ? Math.floor(offset / limit) + 1 : 1,
                  pageSize: limit || result.items.length,
                  query,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      // Backward compatible format
      const resultText = result.items
        .map(
          (r: any) =>
            `• [${r.priority}] ${r.key} (${r.category || 'none'})\n  ${r.value.substring(0, 100)}${r.value.length > 100 ? '...' : ''}`
        )
        .join('\n\n');

      return {
        content: [
          {
            type: 'text',
            text: `Found ${result.items.length} results for "${query}":\n\n${resultText}`,
          },
        ],
      };
    }

    // Phase 3: Export/Import
    case 'context_export': {
      const {
        sessionId: specificSessionId,
        format = 'json',
        includeStats = false,
        confirmEmpty = false,
      } = args;
      const targetSessionId = specificSessionId || currentSessionId;

      // Phase 1: Validation
      if (!targetSessionId) {
        throw new Error('No session ID provided and no current session active');
      }

      // Check if session exists
      const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(targetSessionId) as any;
      if (!session) {
        throw new Error(`Session not found: ${targetSessionId}`);
      }

      // Get session data
      const contextItems = db
        .prepare('SELECT * FROM context_items WHERE session_id = ?')
        .all(targetSessionId);
      const fileCache = db
        .prepare('SELECT * FROM file_cache WHERE session_id = ?')
        .all(targetSessionId);
      const checkpoints = db
        .prepare('SELECT * FROM checkpoints WHERE session_id = ?')
        .all(targetSessionId);
      // The join rows that link a checkpoint to the context items / files it
      // captured. Without these, an imported checkpoint would be empty, so they
      // are part of the export payload (format version 0.5.0+).
      const checkpointItems = db
        .prepare(
          `SELECT cpi.* FROM checkpoint_item_snapshots cpi
           JOIN checkpoints cp ON cpi.checkpoint_id = cp.id
           WHERE cp.session_id = ?`
        )
        .all(targetSessionId);
      const checkpointFiles = db
        .prepare(
          `SELECT cpf.* FROM checkpoint_file_snapshots cpf
           JOIN checkpoints cp ON cpf.checkpoint_id = cp.id
           WHERE cp.session_id = ?`
        )
        .all(targetSessionId);

      // The captured contents those links reference, each exported once.
      const checkpointPayloads = db
        .prepare(
          `SELECT id, content FROM checkpoint_payloads WHERE id IN (
             SELECT s.payload_id FROM checkpoint_item_snapshots s
             JOIN checkpoints cp ON s.checkpoint_id = cp.id WHERE cp.session_id = ?
             UNION
             SELECT s.payload_id FROM checkpoint_file_snapshots s
             JOIN checkpoints cp ON s.checkpoint_id = cp.id WHERE cp.session_id = ?
           )`
        )
        .all(targetSessionId, targetSessionId);

      // Check if session is empty
      const isEmpty =
        contextItems.length === 0 && fileCache.length === 0 && checkpoints.length === 0;
      if (isEmpty && !confirmEmpty) {
        return {
          content: [
            {
              type: 'text',
              text: 'Warning: Session appears to be empty. No context items, files, or checkpoints found.\n\nTo export anyway, use confirmEmpty: true',
            },
          ],
          isEmpty: true,
          requiresConfirmation: true,
        };
      }

      const exportData = {
        // 0.6.0 carries immutable snapshot payloads, not just live row links.
        // 0.5.0 exports remain importable through their legacy link maps.
        version: '0.6.0',
        exported: new Date().toISOString(),
        session,
        contextItems,
        fileCache,
        checkpoints,
        checkpointItems,
        checkpointFiles,
        checkpointPayloads,
        metadata: {
          itemCount: contextItems.length,
          fileCount: fileCache.length,
          checkpointCount: checkpoints.length,
          totalSize: JSON.stringify({
            contextItems,
            fileCache,
            checkpoints,
            checkpointItems,
            checkpointFiles,
            checkpointPayloads,
          }).length,
        },
      };

      if (format === 'json') {
        const exportPath = path.join(
          exportsDir,
          `memory-keeper-export-${targetSessionId.substring(0, 8)}.json`
        );

        // Check write permissions
        try {
          fs.writeFileSync(exportPath, JSON.stringify(exportData, null, 2));
        } catch (error: any) {
          if (error.code === 'EACCES') {
            throw new Error(`Permission denied: Cannot write to ${exportPath}`);
          }
          throw error;
        }

        const stats = {
          items: contextItems.length,
          files: fileCache.length,
          checkpoints: checkpoints.length,
          size: fs.statSync(exportPath).size,
        };

        // context_import caps reads at MAX_IMPORT_BYTES; warn if this export is
        // too large to be re-imported, so the round trip never breaks silently.
        const sizeWarning =
          stats.size > MAX_IMPORT_BYTES
            ? `\n⚠️  This export is ${(stats.size / (1024 * 1024)).toFixed(1)} MB and exceeds the ${MAX_IMPORT_BYTES / (1024 * 1024)} MB import limit; context_import will reject it.`
            : '';

        return {
          content: [
            {
              type: 'text',
              text:
                (includeStats
                  ? `✅ Successfully exported session "${session.name}" to: ${exportPath}

📊 Export Statistics:
- Context Items: ${stats.items}
- Cached Files: ${stats.files}
- Checkpoints: ${stats.checkpoints}
- Export Size: ${(stats.size / 1024).toFixed(2)} KB

Session ID: ${targetSessionId}`
                  : `Exported session to: ${exportPath}
Items: ${stats.items}
Files: ${stats.files}`) + sizeWarning,
            },
          ],
          exportPath,
          statistics: stats,
        };
      }

      // Inline format
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(exportData, null, 2),
          },
        ],
        statistics: {
          items: contextItems.length,
          files: fileCache.length,
          checkpoints: checkpoints.length,
        },
      };
    }

    case 'context_import': {
      const { filePath, merge = false } = args;

      // Confine the path to the server-owned exports directory BEFORE touching
      // the filesystem. A failure here is a path/permission problem, never file
      // content, so the message is safe to return verbatim.
      let safePath: string;
      try {
        safePath = resolveConfinedImportPath(filePath);
      } catch (error: any) {
        return {
          content: [{ type: 'text', text: `Import failed: ${error.message}` }],
        };
      }

      // Read and parse separately so a JSON.parse error can never echo file
      // bytes back to the caller (V8 includes the offending input in its
      // SyntaxError message).
      let importData: any;
      try {
        const raw = fs.readFileSync(safePath, 'utf8');
        try {
          importData = JSON.parse(raw);
        } catch {
          return {
            content: [{ type: 'text', text: 'Import failed: file is not valid JSON export data' }],
          };
        }
      } catch {
        return {
          content: [{ type: 'text', text: 'Import failed: could not read import file' }],
        };
      }

      // Validate the import has the expected shape before using it.
      if (
        typeof importData !== 'object' ||
        importData === null ||
        typeof importData.session !== 'object' ||
        importData.session === null ||
        typeof importData.session.name !== 'string' ||
        !Array.isArray(importData.contextItems)
      ) {
        return {
          content: [
            {
              type: 'text',
              text: 'Import failed: file is not a valid memory-keeper export (missing session or contextItems)',
            },
          ],
        };
      }

      // Merge only when there is actually a session to merge into; otherwise
      // fall back to creating a new session (and report that honestly).
      const merged = merge && !!currentSessionId;

      const fileCacheEntries = Array.isArray(importData.fileCache) ? importData.fileCache : [];
      const checkpointEntries = Array.isArray(importData.checkpoints) ? importData.checkpoints : [];
      const checkpointItemEntries = Array.isArray(importData.checkpointItems)
        ? importData.checkpointItems
        : [];
      const checkpointFileEntries = Array.isArray(importData.checkpointFiles)
        ? importData.checkpointFiles
        : [];
      const checkpointPayloadEntries = Array.isArray(importData.checkpointPayloads)
        ? importData.checkpointPayloads
        : [];
      // Presence of the checkpointItems key marks a 0.5.0+ export that carries
      // the join rows needed to restore checkpoints faithfully. Older exports
      // lack it, so their checkpoints are reported as not imported.
      const checkpointFormatSupported = Array.isArray(importData.checkpointItems);

      // Bound the work before opening the (synchronous, event-loop-blocking)
      // transaction so a huge row count cannot stall the server. The cap is
      // per-array on purpose: checkpoint_items legitimately scales as
      // (checkpoints × items), so it routinely exceeds the item count, and an
      // aggregate sum cap would reject valid many-checkpoint sessions. The
      // 50 MB MAX_IMPORT_BYTES cap bounds the total payload independently.
      if (
        importData.contextItems.length > MAX_IMPORT_ITEMS ||
        fileCacheEntries.length > MAX_IMPORT_ITEMS ||
        checkpointEntries.length > MAX_IMPORT_ITEMS ||
        checkpointItemEntries.length > MAX_IMPORT_ITEMS ||
        checkpointFileEntries.length > MAX_IMPORT_ITEMS ||
        checkpointPayloadEntries.length > MAX_IMPORT_ITEMS * 2 // item + file payloads
      ) {
        return {
          content: [
            {
              type: 'text',
              text: `Import failed: file exceeds the maximum allowed entry count (${MAX_IMPORT_ITEMS})`,
            },
          ],
        };
      }

      try {
        // Apply the whole import atomically so a malformed row cannot leave an
        // orphaned session or a partially-populated one behind. We do NOT mutate
        // the module-level currentSessionId inside the transaction: better-sqlite3
        // rolls back the database on error but cannot revert a JS assignment, so a
        // post-assignment failure would leave currentSessionId dangling. Instead we
        // return the new id and publish it only after the transaction commits.
        const runImport = db.transaction(() => {
          let targetSessionId: string;
          const createdNew = !merged;
          if (merged) {
            targetSessionId = currentSessionId as string;
          } else {
            targetSessionId = uuidv4();
            const importedSession = importData.session;
            db.prepare(
              `
              INSERT INTO sessions (id, name, description, branch, working_directory, created_at)
              VALUES (?, ?, ?, ?, ?, ?)
            `
            ).run(
              targetSessionId,
              `Imported: ${importedSession.name}`,
              `Imported from ${safePath} on ${new Date().toISOString()}`,
              typeof importedSession.branch === 'string' ? importedSession.branch : null,
              null,
              new Date().toISOString()
            );
          }

          // Import context items, restoring channel/is_private/metadata so the
          // round trip is faithful. On a key collision we UPDATE the existing row
          // in place (preserving its id) rather than INSERT OR REPLACE: REPLACE
          // would delete the row and ON DELETE CASCADE would silently strip a
          // pre-existing checkpoint's link to it. Preserving the id keeps links.
          const insertItemStmt = db.prepare(`
            INSERT INTO context_items (id, session_id, key, value, category, priority, size, metadata, is_private, channel, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
          `);
          const findItemStmt = db.prepare(
            'SELECT id FROM context_items WHERE session_id = ? AND key = ?'
          );
          const updateItemStmt = db.prepare(`
            UPDATE context_items
            SET value = ?, category = ?, priority = ?, size = ?, metadata = ?, is_private = ?, channel = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `);

          // Map each exported row's id to the new id we generate, so checkpoint
          // join rows can be rewired onto the freshly-imported items/files.
          const itemIdMap = new Map<string, string>();
          const fileIdMap = new Map<string, string>();

          // De-duplicate by the natural key (session_id is implied) BEFORE
          // inserting. context_items has UNIQUE(session_id, key), so two exported
          // items sharing a key would otherwise INSERT OR REPLACE-collapse — the
          // first row (still in itemIdMap) would be deleted, leaving the map
          // pointing at a row that no longer exists and making a later
          // checkpoint_items insert throw an FK error that aborts the whole
          // import. Keeping the last occurrence matches INSERT OR REPLACE
          // semantics; every exported id for that key is mapped to the survivor.
          let skippedItems = 0;
          let validItems = 0;
          const itemsByKey = new Map<string, any>();
          const itemOldIdsByKey = new Map<string, string[]>();
          for (const item of importData.contextItems) {
            // Skip entries that are not well-formed items rather than letting a
            // bad row abort the whole transaction with a SQLite binding error.
            if (
              typeof item !== 'object' ||
              item === null ||
              typeof item.key !== 'string' ||
              typeof item.value !== 'string'
            ) {
              skippedItems++;
              continue;
            }
            validItems++;
            itemsByKey.set(item.key, item);
            const oldIds = itemOldIdsByKey.get(item.key) ?? [];
            if (typeof item.id === 'string') {
              oldIds.push(item.id);
            }
            itemOldIdsByKey.set(item.key, oldIds);
          }
          // Valid rows that collapsed onto an earlier duplicate key.
          const collapsedItems = validItems - itemsByKey.size;

          let itemCount = 0;
          for (const [key, item] of itemsByKey) {
            const value = item.value;
            const category = typeof item.category === 'string' ? item.category : null;
            const priority = typeof item.priority === 'string' ? item.priority : null;
            // Use the stored size only when it is a valid non-negative number;
            // `|| calculateSize(...)` would wrongly recompute a legitimate 0.
            const size =
              typeof item.size === 'number' && item.size >= 0 ? item.size : calculateSize(value);
            const metadata = typeof item.metadata === 'string' ? item.metadata : null;
            const isPrivate = typeof item.is_private === 'number' ? item.is_private : 0;
            const channel = typeof item.channel === 'string' ? item.channel : 'general';

            // In merge mode, reuse the existing row id on a key collision so its
            // existing checkpoint links are preserved (no REPLACE-cascade).
            const existing = merged
              ? (findItemStmt.get(targetSessionId, key) as { id: string } | undefined)
              : undefined;
            let targetItemId: string;
            if (existing) {
              targetItemId = existing.id;
              updateItemStmt.run(
                value,
                category,
                priority,
                size,
                metadata,
                isPrivate,
                channel,
                targetItemId
              );
            } else {
              targetItemId = uuidv4();
              insertItemStmt.run(
                targetItemId,
                targetSessionId,
                key,
                value,
                category,
                priority,
                size,
                metadata,
                isPrivate,
                channel,
                typeof item.created_at === 'string' ? item.created_at : new Date().toISOString()
              );
            }
            for (const oldId of itemOldIdsByKey.get(key) ?? []) {
              itemIdMap.set(oldId, targetItemId);
            }
            itemCount++;
          }

          // Import file cache. content is a nullable column, so null is valid and
          // must NOT be treated as a malformed row (that would drop legit rows).
          // size is restored too so the round trip is faithful. Like context
          // items, file_cache has UNIQUE(session_id, file_path); de-duplicate by
          // file_path and UPDATE-in-place on collision (preserving the id, hence
          // any pre-existing checkpoint_files link) rather than INSERT OR REPLACE.
          const insertFileStmt = db.prepare(`
            INSERT INTO file_cache (id, session_id, file_path, content, hash, size, last_read)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `);
          const findFileStmt = db.prepare(
            'SELECT id FROM file_cache WHERE session_id = ? AND file_path = ?'
          );
          const updateFileStmt = db.prepare(`
            UPDATE file_cache
            SET content = ?, hash = ?, size = ?, last_read = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `);

          let skippedFiles = 0;
          let validFiles = 0;
          const filesByPath = new Map<string, any>();
          const fileOldIdsByPath = new Map<string, string[]>();
          for (const file of fileCacheEntries) {
            if (
              typeof file !== 'object' ||
              file === null ||
              typeof file.file_path !== 'string' ||
              (file.content !== null && typeof file.content !== 'string')
            ) {
              skippedFiles++;
              continue;
            }
            validFiles++;
            filesByPath.set(file.file_path, file);
            const oldIds = fileOldIdsByPath.get(file.file_path) ?? [];
            if (typeof file.id === 'string') {
              oldIds.push(file.id);
            }
            fileOldIdsByPath.set(file.file_path, oldIds);
          }
          const collapsedFiles = validFiles - filesByPath.size;

          let fileCount = 0;
          for (const [filePath, file] of filesByPath) {
            const content = file.content ?? null;
            const hash = typeof file.hash === 'string' ? file.hash : null;
            const size =
              typeof file.size === 'number' && file.size >= 0
                ? file.size
                : typeof content === 'string'
                  ? calculateSize(content)
                  : 0;
            const lastRead = typeof file.last_read === 'string' ? file.last_read : null;

            const existing = merged
              ? (findFileStmt.get(targetSessionId, filePath) as { id: string } | undefined)
              : undefined;
            let targetFileId: string;
            if (existing) {
              targetFileId = existing.id;
              updateFileStmt.run(content, hash, size, lastRead, targetFileId);
            } else {
              targetFileId = uuidv4();
              insertFileStmt.run(
                targetFileId,
                targetSessionId,
                filePath,
                content,
                hash,
                size,
                lastRead
              );
            }
            for (const oldId of fileOldIdsByPath.get(filePath) ?? []) {
              fileIdMap.set(oldId, targetFileId);
            }
            fileCount++;
          }

          // Restore checkpoints + their links (0.5.0+ exports only), within this
          // same transaction. Extracted to a helper to keep the handler readable.
          const cp: CheckpointRestoreResult = checkpointFormatSupported
            ? restoreImportedCheckpoints(
                db,
                targetSessionId,
                checkpointEntries,
                checkpointItemEntries,
                checkpointFileEntries,
                checkpointPayloadEntries,
                itemIdMap,
                fileIdMap
              )
            : {
                checkpointCount: 0,
                skippedCheckpoints: 0,
                checkpointLinkCount: 0,
                droppedCheckpointLinks: 0,
                duplicateCheckpointLinks: 0,
              };

          return {
            targetSessionId,
            createdNew,
            itemCount,
            fileCount,
            skippedItems,
            skippedFiles,
            checkpointCount: cp.checkpointCount,
            skippedCheckpoints: cp.skippedCheckpoints,
            checkpointLinkCount: cp.checkpointLinkCount,
            droppedCheckpointLinks: cp.droppedCheckpointLinks,
            duplicateCheckpointLinks: cp.duplicateCheckpointLinks,
            collapsedItems,
            collapsedFiles,
          };
        });

        const result = runImport();
        // Publish the new current session only after a successful commit.
        if (result.createdNew) {
          currentSessionId = result.targetSessionId;
        }

        const lines = [
          'Import successful!',
          `Session: ${result.targetSessionId.substring(0, 8)}`,
          `Context items: ${result.itemCount}${result.skippedItems ? ` (skipped ${result.skippedItems} malformed)` : ''}${result.collapsedItems ? ` (collapsed ${result.collapsedItems} duplicate-key)` : ''}`,
          `Files: ${result.fileCount}${result.skippedFiles ? ` (skipped ${result.skippedFiles} malformed)` : ''}${result.collapsedFiles ? ` (collapsed ${result.collapsedFiles} duplicate-path)` : ''}`,
          `Mode: ${result.createdNew ? 'New session' : 'Merged'}`,
        ];
        // Report checkpoints: restored for 0.5.0+ exports, or flagged as not
        // imported for legacy exports that lack the join rows.
        if (checkpointFormatSupported) {
          if (result.checkpointCount > 0 || checkpointEntries.length > 0) {
            const skipNote = result.skippedCheckpoints
              ? ` (skipped ${result.skippedCheckpoints} malformed)`
              : '';
            const dropped = [
              result.droppedCheckpointLinks && `${result.droppedCheckpointLinks} dangling`,
              result.duplicateCheckpointLinks && `${result.duplicateCheckpointLinks} duplicate`,
            ].filter(Boolean);
            const dropNote = dropped.length ? ` (dropped ${dropped.join(', ')})` : '';
            lines.push(
              `Checkpoints: ${result.checkpointCount}${skipNote}, links restored: ${result.checkpointLinkCount}${dropNote}`
            );
          }
        } else if (checkpointEntries.length > 0) {
          lines.push(
            `Checkpoints in file: ${checkpointEntries.length} (not imported — this export predates checkpoint support and does not carry the item/file links)`
          );
        }
        // Warn when the caller asked to merge but there was no active session.
        if (merge && !merged) {
          lines.push('Note: merge requested but no active session existed; created a new session.');
        }
        if (result.itemCount === 0 && importData.contextItems.length > 0) {
          lines.push('Warning: no valid context items were found; nothing was imported.');
        }

        return {
          content: [{ type: 'text', text: lines.join('\n') }],
        };
      } catch (error: any) {
        // The error here comes from the DB layer and may echo the values being
        // inserted; keep the caller-facing message generic and log the detail.
        console.error(`[memory-keeper] context_import failed: ${error?.message ?? error}`);
        return {
          content: [
            {
              type: 'text',
              text: 'Import failed: could not write imported data to the database',
            },
          ],
        };
      }
    }

    // Phase 4.1: Knowledge Graph Tools
    case 'context_analyze': {
      const { sessionId, categories } = args;
      const targetSessionId = sessionId || ensureSession();

      try {
        // Get context items to analyze
        let query = 'SELECT * FROM context_items WHERE session_id = ?';
        const params: any[] = [targetSessionId];

        if (categories && categories.length > 0) {
          query += ` AND category IN (${categories.map(() => '?').join(',')})`;
          params.push(...categories);
        }

        const items = db.prepare(query).all(...params) as any[];

        let entitiesCreated = 0;
        let relationsCreated = 0;

        // Analyze each context item
        for (const item of items) {
          const analysis = knowledgeGraph.analyzeContext(targetSessionId, item.value);

          // Create entities
          for (const entityData of analysis.entities) {
            const existing = knowledgeGraph.findEntity(
              targetSessionId,
              entityData.name,
              entityData.type
            );
            if (!existing) {
              knowledgeGraph.createEntity(targetSessionId, entityData.type, entityData.name, {
                confidence: entityData.confidence,
                source: item.key,
              });
              entitiesCreated++;
            }
          }

          // Create relations
          for (const relationData of analysis.relations) {
            const subject = knowledgeGraph.findEntity(targetSessionId, relationData.subject);
            const object = knowledgeGraph.findEntity(targetSessionId, relationData.object);

            if (subject && object) {
              knowledgeGraph.createRelation(
                targetSessionId,
                subject.id,
                relationData.predicate,
                object.id,
                relationData.confidence
              );
              relationsCreated++;
            }
          }
        }

        // Get summary statistics
        const entityStats = db
          .prepare(
            `
          SELECT type, COUNT(*) as count 
          FROM entities 
          WHERE session_id = ? 
          GROUP BY type
        `
          )
          .all(targetSessionId) as any[];

        return {
          content: [
            {
              type: 'text',
              text: `Analysis complete!
Items analyzed: ${items.length}
Entities created: ${entitiesCreated}
Relations created: ${relationsCreated}

Entity breakdown:
${entityStats.map(s => `- ${s.type}: ${s.count}`).join('\n')}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Analysis failed: ${error.message}`,
            },
          ],
        };
      }
    }

    case 'context_find_related': {
      const { key, relationTypes, maxDepth = 2 } = args;
      const sessionId = ensureSession();

      try {
        // First try to find as entity
        let entity = knowledgeGraph.findEntity(sessionId, key);

        // If not found as entity, check if it's a context key
        if (!entity) {
          const contextItem = db
            .prepare('SELECT * FROM context_items WHERE session_id = ? AND key = ?')
            .get(sessionId, key) as any;

          if (contextItem) {
            // Try to extract entities from the context value
            const analysis = knowledgeGraph.analyzeContext(sessionId, contextItem.value);
            if (analysis.entities.length > 0) {
              entity = knowledgeGraph.findEntity(sessionId, analysis.entities[0].name);
            }
          }
        }

        if (!entity) {
          return {
            content: [
              {
                type: 'text',
                text: `No entity found for key: ${key}`,
              },
            ],
          };
        }

        // Get connected entities
        const connectedIds = knowledgeGraph.getConnectedEntities(entity.id, maxDepth);

        // Get details for connected entities
        const entities = Array.from(connectedIds).map(id => {
          const entityData = db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as any;
          const relations = knowledgeGraph.getRelations(id);
          const observations = knowledgeGraph.getObservations(id);

          return {
            ...entityData,
            attributes: entityData.attributes ? JSON.parse(entityData.attributes) : {},
            relations: relations.length,
            observations: observations.length,
          };
        });

        // Filter by relation types if specified
        let relevantRelations = knowledgeGraph.getRelations(entity.id);
        if (relationTypes && relationTypes.length > 0) {
          relevantRelations = relevantRelations.filter(r => relationTypes.includes(r.predicate));
        }

        return {
          content: [
            {
              type: 'text',
              text: `Related entities for "${key}":

Found ${entities.length} connected entities (max depth: ${maxDepth})

Main entity:
- Type: ${entity.type}
- Name: ${entity.name}
- Direct relations: ${relevantRelations.length}

Connected entities:
${entities
  .slice(0, 20)
  .map(e => `- ${e.type}: ${e.name} (${e.relations} relations, ${e.observations} observations)`)
  .join('\n')}
${entities.length > 20 ? `\n... and ${entities.length - 20} more` : ''}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Find related failed: ${error.message}`,
            },
          ],
        };
      }
    }

    case 'context_visualize': {
      const { type = 'graph', entityTypes, sessionId } = args;
      const targetSessionId = sessionId || ensureSession();

      try {
        if (type === 'graph') {
          const graphData = knowledgeGraph.getGraphData(targetSessionId, entityTypes);

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(graphData, null, 2),
              },
            ],
          };
        } else if (type === 'timeline') {
          // Get time-based data
          const timeline = db
            .prepare(
              `
            SELECT 
              strftime('%Y-%m-%d %H:00', created_at) as hour,
              COUNT(*) as events,
              GROUP_CONCAT(DISTINCT category) as categories
            FROM context_items
            WHERE session_id = ?
            GROUP BY hour
            ORDER BY hour DESC
            LIMIT 24
          `
            )
            .all(targetSessionId) as any[];

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    type: 'timeline',
                    data: timeline,
                  },
                  null,
                  2
                ),
              },
            ],
          };
        } else if (type === 'heatmap') {
          // Get category/priority heatmap data
          const heatmap = db
            .prepare(
              `
            SELECT 
              category,
              priority,
              COUNT(*) as count
            FROM context_items
            WHERE session_id = ?
            GROUP BY category, priority
          `
            )
            .all(targetSessionId) as any[];

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    type: 'heatmap',
                    data: heatmap,
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        return {
          content: [
            {
              type: 'text',
              text: `Unknown visualization type: ${type}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Visualization failed: ${error.message}`,
            },
          ],
        };
      }
    }

    // Phase 4.2: Semantic Search
    case 'context_semantic_search': {
      const { query, topK = 10, minSimilarity = 0.3, sessionId } = args;
      const targetSessionId = sessionId || ensureSession();

      try {
        // Ensure embeddings are up to date for the session
        const _embeddingCount = await vectorStore.updateSessionEmbeddings(targetSessionId);

        // Perform semantic search
        const results = await vectorStore.searchInSession(
          targetSessionId,
          query,
          topK,
          minSimilarity
        );

        if (results.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: `No results found for query: "${query}"`,
              },
            ],
          };
        }

        // Format results
        let response = `Found ${results.length} results for: "${query}"\n\n`;

        results.forEach((result, index) => {
          const similarity = (result.similarity * 100).toFixed(1);
          response += `${index + 1}. [${similarity}% match]\n`;

          // Extract key and value from content
          const colonIndex = result.content.indexOf(':');
          if (colonIndex > -1) {
            const key = result.content.substring(0, colonIndex);
            const value = result.content.substring(colonIndex + 1).trim();
            response += `   Key: ${key}\n`;
            response += `   Value: ${value.substring(0, 200)}${value.length > 200 ? '...' : ''}\n`;
          } else {
            response += `   ${result.content.substring(0, 200)}${result.content.length > 200 ? '...' : ''}\n`;
          }

          if (result.metadata) {
            if (result.metadata.category) {
              response += `   Category: ${result.metadata.category}`;
            }
            if (result.metadata.priority) {
              response += `, Priority: ${result.metadata.priority}`;
            }
            response += '\n';
          }
          response += '\n';
        });

        return {
          content: [
            {
              type: 'text',
              text: response,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Semantic search failed: ${error.message}`,
            },
          ],
        };
      }
    }

    // Phase 4.3: Multi-Agent System
    case 'context_delegate': {
      const { taskType, input, sessionId, chain = false } = args;
      const targetSessionId = sessionId || ensureSession();

      try {
        // Create agent task
        const task: AgentTask = {
          id: uuidv4(),
          type: taskType,
          input: {
            ...input,
            sessionId: targetSessionId,
          },
        };

        // Process with agents
        let results;
        if (chain && Array.isArray(input)) {
          // Process as a chain of tasks
          const tasks = input.map((inp, index) => ({
            id: uuidv4(),
            type: Array.isArray(taskType) ? taskType[index] : taskType,
            input: { ...inp, sessionId: targetSessionId },
          }));
          results = await agentCoordinator.processChain(tasks);
        } else {
          // Single task delegation
          results = await agentCoordinator.delegate(task);
        }

        // Format response
        let response = `Agent Processing Results:\n\n`;

        for (const result of results) {
          response += `## ${result.agentType.toUpperCase()} Agent\n`;
          response += `Confidence: ${(result.confidence * 100).toFixed(0)}%\n`;
          response += `Processing Time: ${result.processingTime}ms\n`;

          if (result.reasoning) {
            response += `Reasoning: ${result.reasoning}\n`;
          }

          response += `\nOutput:\n`;
          response += JSON.stringify(result.output, null, 2);
          response += '\n\n---\n\n';
        }

        // Get best result if multiple agents processed
        if (results.length > 1) {
          const best = agentCoordinator.getBestResult(task.id);
          if (best) {
            response += `\n## Best Result (${best.agentType}, ${(best.confidence * 100).toFixed(0)}% confidence):\n`;
            response += JSON.stringify(best.output, null, 2);
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: response,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Agent delegation failed: ${error.message}`,
            },
          ],
        };
      }
    }

    // Phase 4.4: Session Branching
    case 'context_branch_session': {
      const { branchName, copyDepth = 'shallow' } = args;
      const sourceSessionId = ensureSession();

      try {
        // Get source session info
        const sourceSession = db
          .prepare('SELECT * FROM sessions WHERE id = ?')
          .get(sourceSessionId) as any;
        if (!sourceSession) {
          throw new Error('Source session not found');
        }

        // Create new branch session
        const branchId = uuidv4();
        db.prepare(
          `
          INSERT INTO sessions (id, name, description, branch, working_directory, parent_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `
        ).run(
          branchId,
          branchName,
          `Branch of ${sourceSession.name} created at ${new Date().toISOString()}`,
          sourceSession.branch,
          null,
          sourceSessionId
        );

        if (copyDepth === 'deep') {
          // Copy all context items
          const items = db
            .prepare('SELECT * FROM context_items WHERE session_id = ?')
            .all(sourceSessionId) as any[];
          const stmt = db.prepare(
            'INSERT INTO context_items (id, session_id, key, value, category, priority, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          );

          for (const item of items) {
            stmt.run(
              uuidv4(),
              branchId,
              item.key,
              item.value,
              item.category,
              item.priority,
              item.created_at
            );
          }

          // Copy file cache
          const files = db
            .prepare('SELECT * FROM file_cache WHERE session_id = ?')
            .all(sourceSessionId) as any[];
          const fileStmt = db.prepare(
            'INSERT INTO file_cache (id, session_id, file_path, content, hash, last_read) VALUES (?, ?, ?, ?, ?, ?)'
          );

          for (const file of files) {
            fileStmt.run(
              uuidv4(),
              branchId,
              file.file_path,
              file.content,
              file.hash,
              file.last_read
            );
          }
        } else {
          // Shallow copy - only copy high priority items
          const items = db
            .prepare('SELECT * FROM context_items WHERE session_id = ? AND priority = ?')
            .all(sourceSessionId, 'high') as any[];
          const stmt = db.prepare(
            'INSERT INTO context_items (id, session_id, key, value, category, priority, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          );

          for (const item of items) {
            stmt.run(
              uuidv4(),
              branchId,
              item.key,
              item.value,
              item.category,
              item.priority,
              item.created_at
            );
          }
        }

        // Switch to the new branch
        currentSessionId = branchId;

        return {
          content: [
            {
              type: 'text',
              text: `Created branch session: ${branchName}
ID: ${branchId}
Parent: ${sourceSession.name} (${sourceSessionId.substring(0, 8)})
Copy depth: ${copyDepth}
Items copied: ${copyDepth === 'deep' ? 'All' : 'High priority only'}

Now working in branch: ${branchName}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Branch creation failed: ${error.message}`,
            },
          ],
        };
      }
    }

    // Phase 4.4: Session Merging
    case 'context_merge_sessions': {
      const { sourceSessionId, conflictResolution = 'keep_current' } = args;
      const targetSessionId = ensureSession();

      try {
        // Get both sessions
        const sourceSession = db
          .prepare('SELECT * FROM sessions WHERE id = ?')
          .get(sourceSessionId) as any;
        const targetSession = db
          .prepare('SELECT * FROM sessions WHERE id = ?')
          .get(targetSessionId) as any;

        if (!sourceSession) {
          throw new Error('Source session not found');
        }

        // Get items from source session
        const sourceItems = db
          .prepare('SELECT * FROM context_items WHERE session_id = ?')
          .all(sourceSessionId) as any[];

        let merged = 0;
        let skipped = 0;

        for (const item of sourceItems) {
          // Check if item exists in target
          const existing = db
            .prepare('SELECT * FROM context_items WHERE session_id = ? AND key = ?')
            .get(targetSessionId, item.key) as any;

          if (existing) {
            // Handle conflict
            if (
              conflictResolution === 'keep_source' ||
              (conflictResolution === 'keep_newest' &&
                new Date(item.created_at) > new Date(existing.created_at))
            ) {
              db.prepare(
                'UPDATE context_items SET value = ?, category = ?, priority = ? WHERE session_id = ? AND key = ?'
              ).run(item.value, item.category, item.priority, targetSessionId, item.key);
              merged++;
            } else {
              skipped++;
            }
          } else {
            // No conflict, insert item
            db.prepare(
              'INSERT INTO context_items (id, session_id, key, value, category, priority, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
            ).run(
              uuidv4(),
              targetSessionId,
              item.key,
              item.value,
              item.category,
              item.priority,
              item.created_at
            );
            merged++;
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: `Merge completed!
Source: ${sourceSession.name} (${sourceSessionId.substring(0, 8)})
Target: ${targetSession.name} (${targetSessionId.substring(0, 8)})
Items merged: ${merged}
Items skipped: ${skipped}
Conflict resolution: ${conflictResolution}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Session merge failed: ${error.message}`,
            },
          ],
        };
      }
    }

    // Phase 4.4: Journal Entry
    case 'context_journal_entry': {
      const { entry, tags = [], mood } = args;
      const sessionId = ensureSession();

      try {
        const id = uuidv4();
        db.prepare(
          `
          INSERT INTO journal_entries (id, session_id, entry, tags, mood)
          VALUES (?, ?, ?, ?, ?)
        `
        ).run(id, sessionId, entry, JSON.stringify(tags), mood);

        return {
          content: [
            {
              type: 'text',
              text: `Journal entry added!
Time: ${new Date().toISOString()}
Mood: ${mood || 'not specified'}
Tags: ${tags.join(', ') || 'none'}
Entry saved with ID: ${id.substring(0, 8)}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Journal entry failed: ${error.message}`,
            },
          ],
        };
      }
    }

    // Phase 4.4: Timeline
    case 'context_timeline': {
      const {
        startDate,
        endDate,
        groupBy = 'day',
        sessionId,
        categories,
        relativeTime,
        itemsPerPeriod,
        includeItems,
        minItemsPerPeriod,
        showEmpty,
      } = args;
      const targetSessionId = sessionId || ensureSession();

      try {
        // Use the enhanced timeline method
        const timeline = repositories.contexts.getTimelineData({
          sessionId: targetSessionId,
          startDate,
          endDate,
          categories,
          relativeTime,
          itemsPerPeriod,
          includeItems,
          groupBy,
          minItemsPerPeriod,
          showEmpty,
        });

        // Get journal entries for the same period
        let journalQuery = 'SELECT * FROM journal_entries WHERE session_id = ?';
        const journalParams: any[] = [targetSessionId];

        // Calculate effective dates based on relativeTime if needed
        let effectiveStartDate = startDate;
        let effectiveEndDate = endDate;

        if (relativeTime) {
          const now = new Date();
          const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

          if (relativeTime === 'today') {
            effectiveStartDate = today.toISOString();
            effectiveEndDate = new Date(today.getTime() + 24 * 60 * 60 * 1000).toISOString();
          } else if (relativeTime === 'yesterday') {
            const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
            effectiveStartDate = yesterday.toISOString();
            effectiveEndDate = today.toISOString();
          } else if (relativeTime.match(/^(\d+) hours? ago$/)) {
            const hours = parseInt(relativeTime.match(/^(\d+)/)![1]);
            effectiveStartDate = new Date(now.getTime() - hours * 60 * 60 * 1000).toISOString();
          } else if (relativeTime.match(/^(\d+) days? ago$/)) {
            const days = parseInt(relativeTime.match(/^(\d+)/)![1]);
            effectiveStartDate = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
          } else if (relativeTime === 'this week') {
            const startOfWeek = new Date(today);
            startOfWeek.setDate(today.getDate() - today.getDay());
            effectiveStartDate = startOfWeek.toISOString();
          } else if (relativeTime === 'last week') {
            const startOfLastWeek = new Date(today);
            startOfLastWeek.setDate(today.getDate() - today.getDay() - 7);
            const endOfLastWeek = new Date(startOfLastWeek);
            endOfLastWeek.setDate(startOfLastWeek.getDate() + 7);
            effectiveStartDate = startOfLastWeek.toISOString();
            effectiveEndDate = endOfLastWeek.toISOString();
          }
        }

        if (effectiveStartDate) {
          journalQuery += ' AND created_at >= ?';
          journalParams.push(effectiveStartDate);
        }
        if (effectiveEndDate) {
          journalQuery += ' AND created_at <= ?';
          journalParams.push(effectiveEndDate);
        }

        const journals = db
          .prepare(journalQuery + ' ORDER BY created_at')
          .all(...journalParams) as any[];

        // Format enhanced timeline response
        const timelineData = {
          session_id: targetSessionId,
          period: {
            start: effectiveStartDate || startDate || 'beginning',
            end: effectiveEndDate || endDate || 'now',
            relative: relativeTime || null,
          },
          groupBy,
          filters: {
            categories: categories || null,
          },
          timeline: timeline.map(period => {
            const result: any = {
              period: period.period,
              count: period.count,
            };

            if (includeItems && period.items) {
              result.items = period.items.map((item: any) => ({
                key: item.key,
                value: item.value,
                category: item.category,
                priority: item.priority,
                created_at: item.created_at,
              }));

              if (period.hasMore) {
                result.hasMore = true;
                result.totalCount = period.totalCount;
              }
            }

            return result;
          }),
          journal_entries: journals.map((journal: any) => ({
            entry: journal.entry,
            tags: JSON.parse(journal.tags || '[]'),
            mood: journal.mood,
            created_at: journal.created_at,
          })),
        };

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(timelineData, null, 2),
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Timeline generation failed: ${error.message}`,
            },
          ],
        };
      }
    }

    // Phase 4.4: Progressive Compression
    case 'context_compress': {
      const { olderThan, preserveCategories = [], targetSize: _targetSize, sessionId } = args;
      const targetSessionId = sessionId || ensureSession();

      try {
        // Build query for items to compress
        let query = 'SELECT * FROM context_items WHERE session_id = ?';
        const params: any[] = [targetSessionId];

        if (olderThan) {
          query += ' AND created_at < ?';
          params.push(olderThan);
        }

        if (preserveCategories.length > 0) {
          query += ` AND category NOT IN (${preserveCategories.map(() => '?').join(',')})`;
          params.push(...preserveCategories);
        }

        const itemsToCompress = db.prepare(query).all(...params) as any[];

        if (itemsToCompress.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: 'No items found to compress with given criteria.',
              },
            ],
          };
        }

        // Group items by category for compression
        const categoryGroups: Record<string, any[]> = {};
        for (const item of itemsToCompress) {
          const category = item.category || 'uncategorized';
          if (!categoryGroups[category]) {
            categoryGroups[category] = [];
          }
          categoryGroups[category].push(item);
        }

        // Compress each category group
        const compressed: any[] = [];
        for (const [category, items] of Object.entries(categoryGroups)) {
          const summary = {
            category,
            count: items.length,
            priorities: { high: 0, normal: 0, low: 0 },
            keys: items.map((i: any) => i.key),
            samples: items
              .slice(0, 3)
              .map((i: any) => ({ key: i.key, value: i.value.substring(0, 100) })),
          };

          for (const item of items) {
            const priority = (item.priority || 'normal') as 'high' | 'normal' | 'low';
            summary.priorities[priority]++;
          }

          compressed.push(summary);
        }

        // Calculate compression
        const originalSize = JSON.stringify(itemsToCompress).length;
        const compressedData = JSON.stringify(compressed);
        const compressedSize = compressedData.length;
        const compressionRatio = 1 - compressedSize / originalSize;

        // Store compressed data
        const compressedId = uuidv4();
        const dateRange = itemsToCompress.reduce(
          (acc, item) => {
            const date = new Date(item.created_at);
            if (!acc.start || date < acc.start) acc.start = date;
            if (!acc.end || date > acc.end) acc.end = date;
            return acc;
          },
          { start: null as Date | null, end: null as Date | null }
        );

        db.prepare(
          `
          INSERT INTO compressed_context (id, session_id, original_count, compressed_data, compression_ratio, date_range_start, date_range_end)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          compressedId,
          targetSessionId,
          itemsToCompress.length,
          compressedData,
          compressionRatio,
          dateRange.start?.toISOString(),
          dateRange.end?.toISOString()
        );

        // Delete original items
        const deleteStmt = db.prepare('DELETE FROM context_items WHERE id = ?');
        for (const item of itemsToCompress) {
          deleteStmt.run(item.id);
        }

        return {
          content: [
            {
              type: 'text',
              text: `Compression completed!
Items compressed: ${itemsToCompress.length}
Original size: ${(originalSize / 1024).toFixed(2)} KB
Compressed size: ${(compressedSize / 1024).toFixed(2)} KB
Compression ratio: ${(compressionRatio * 100).toFixed(1)}%
Date range: ${dateRange.start?.toISOString().substring(0, 10)} to ${dateRange.end?.toISOString().substring(0, 10)}

Categories compressed:
${Object.entries(categoryGroups)
  .map(([cat, items]) => `- ${cat}: ${items.length} items`)
  .join('\n')}

Compressed data ID: ${compressedId.substring(0, 8)}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Compression failed: ${error.message}`,
            },
          ],
        };
      }
    }

    // Phase 4.4: Cross-Tool Integration
    case 'context_integrate_tool': {
      const { toolName, eventType, data } = args;
      const sessionId = ensureSession();

      try {
        const id = uuidv4();
        db.prepare(
          `
          INSERT INTO tool_events (id, session_id, tool_name, event_type, data)
          VALUES (?, ?, ?, ?, ?)
        `
        ).run(id, sessionId, toolName, eventType, JSON.stringify(data));

        // Optionally create a context item for important events
        if (data.important || eventType === 'error' || eventType === 'milestone') {
          db.prepare(
            `
            INSERT INTO context_items (id, session_id, key, value, category, priority)
            VALUES (?, ?, ?, ?, ?, ?)
          `
          ).run(
            uuidv4(),
            sessionId,
            `${toolName}_${eventType}_${Date.now()}`,
            `Tool event: ${toolName} - ${eventType}: ${JSON.stringify(data)}`,
            'tool_event',
            data.important ? 'high' : 'normal'
          );
        }

        return {
          content: [
            {
              type: 'text',
              text: `Tool event recorded!
Tool: ${toolName}
Event: ${eventType}
Data recorded: ${JSON.stringify(data).length} bytes
Event ID: ${id.substring(0, 8)}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Tool integration failed: ${error.message}`,
            },
          ],
        };
      }
    }

    // Cross-Session Collaboration Tools
    // REMOVED: Sharing is now automatic (public by default)
    /*
    case 'context_share': {
      const { key, targetSessions, makePublic = false } = args;
      const sessionId = ensureSession();
      
      try {
        // Get the item to share
        const item = repositories.contexts.getByKey(sessionId, key);
        if (!item) {
          return {
            content: [{
              type: 'text',
              text: `Item not found: ${key}`,
            }],
          };
        }
        
        // Share with specific sessions or make public
        const targetSessionIds = makePublic ? [] : (targetSessions || []);
        repositories.contexts.shareByKey(sessionId, key, targetSessionIds);
        
        return {
          content: [{
            type: 'text',
            text: `Shared "${key}" ${makePublic ? 'publicly' : `with ${targetSessionIds.length} session(s)`}`,
          }],
        };
      } catch (error: any) {
        return {
          content: [{
            type: 'text',
            text: `Failed to share context: ${error.message}`,
          }],
        };
      }
    }
    */

    // REMOVED: All accessible items are retrieved via context_get
    /*
    case 'context_get_shared': {
      const { includeAll = false } = args;
      const sessionId = ensureSession();
      
      try {
        const items = includeAll 
          ? repositories.contexts.getAllSharedItems()
          : repositories.contexts.getSharedItems(sessionId);
        
        if (items.length === 0) {
          return {
            content: [{
              type: 'text',
              text: 'No shared context items found',
            }],
          };
        }
        
        const itemsList = items.map((item: any) => {
          const sharedWith = item.shared_with_sessions 
            ? JSON.parse(item.shared_with_sessions).length 
            : 'all';
          return `• [${item.priority}] ${item.key} (from session: ${item.session_id.substring(0, 8)}, shared with: ${sharedWith})\n  ${item.value.substring(0, 100)}${item.value.length > 100 ? '...' : ''}`;
        }).join('\n\n');
        
        return {
          content: [{
            type: 'text',
            text: `Found ${items.length} shared items:\n\n${itemsList}`,
          }],
        };
      } catch (error: any) {
        return {
          content: [{
            type: 'text',
            text: `Failed to get shared context: ${error.message}`,
          }],
        };
      }
    }
    */

    case 'context_search_all': {
      const {
        query,
        sessions,
        includeShared = true,
        limit: rawLimit = 25,
        offset: rawOffset = 0,
        sort = 'created_desc',
        category,
        channel,
        channels,
        priorities,
        createdAfter,
        createdBefore,
        keyPattern,
        searchIn = ['key', 'value'],
        includeMetadata = false,
      } = args;

      // Enhanced pagination validation with proper error handling
      const paginationValidation = validatePaginationParams({ limit: rawLimit, offset: rawOffset });
      const { limit, offset, errors: paginationErrors } = paginationValidation;
      const currentSession = currentSessionId || ensureSession();

      // Log pagination validation errors for debugging
      if (paginationErrors.length > 0) {
        debugLog('Pagination validation errors:', paginationErrors);
      }

      try {
        // Use enhanced search across sessions with pagination
        const result = repositories.contexts.searchAcrossSessionsEnhanced({
          query,
          currentSessionId: currentSession,
          sessions,
          includeShared,
          searchIn,
          limit,
          offset,
          sort,
          category,
          channel,
          channels,
          priorities,
          createdAfter,
          createdBefore,
          keyPattern,
          includeMetadata,
        });

        // PAGINATION VALIDATION: Ensure pagination is working as expected
        if (result.items.length > limit && limit < result.totalCount) {
          debugLog(
            `Pagination warning: Expected max ${limit} items, got ${result.items.length}. This may indicate a pagination implementation issue.`
          );
        }

        if (result.items.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: `No results found for: "${query}"${result.totalCount > 0 ? ` (showing page ${result.pagination.currentPage} of ${result.pagination.totalPages})` : ''}`,
              },
            ],
          };
        }

        const resultsList = result.items
          .map(
            (item: any) =>
              `• [${item.session_id.substring(0, 8)}] ${item.key}: ${item.value.substring(0, 100)}${item.value.length > 100 ? '...' : ''}`
          )
          .join('\n');

        // Build pagination info
        const paginationInfo =
          result.pagination.totalPages > 1
            ? `\n\nPagination: Page ${result.pagination.currentPage} of ${result.pagination.totalPages} (${result.pagination.totalItems} total items)${
                result.pagination.hasNextPage
                  ? `\nNext page: offset=${result.pagination.nextOffset}, limit=${result.pagination.itemsPerPage}`
                  : ''
              }${
                result.pagination.hasPreviousPage
                  ? `\nPrevious page: offset=${result.pagination.previousOffset}, limit=${result.pagination.itemsPerPage}`
                  : ''
              }`
            : '';

        return {
          content: [
            {
              type: 'text',
              text: `Found ${result.items.length} results on this page (${result.totalCount} total across sessions):\n\n${resultsList}${paginationInfo}`,
            },
          ],
        };
      } catch (error: any) {
        // Enhanced error handling to distinguish pagination errors from search errors
        let errorMessage = 'Search failed';

        if (paginationErrors.length > 0) {
          errorMessage = `Search failed due to pagination validation errors: ${paginationErrors.join(', ')}. ${error.message}`;
        } else if (
          error.message.includes('pagination') ||
          error.message.includes('limit') ||
          error.message.includes('offset')
        ) {
          errorMessage = `Search failed due to pagination parameter issue: ${error.message}`;
        } else {
          errorMessage = `Search failed: ${error.message}`;
        }

        debugLog('Search error:', { error: error.message, paginationErrors, limit, offset });

        return {
          content: [
            {
              type: 'text',
              text: errorMessage,
            },
          ],
        };
      }
    }

    // Context Diff - Track changes since a specific point in time
    case 'context_diff': {
      const {
        since,
        sessionId: specificSessionId,
        category,
        channel,
        channels,
        includeValues = true,
        limit,
        offset,
      } = args;
      const targetSessionId = specificSessionId || currentSessionId || ensureSession();

      try {
        // Parse the 'since' parameter
        let sinceTimestamp: string | null = null;
        let checkpointId: string | null = null;

        if (since) {
          // Check if it's a checkpoint name or ID
          const checkpointByName = db
            .prepare('SELECT * FROM checkpoints WHERE name = ? ORDER BY created_at DESC LIMIT 1')
            .get(since) as any;

          const checkpointById = !checkpointByName
            ? (db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(since) as any)
            : null;

          const checkpoint = checkpointByName || checkpointById;

          if (checkpoint) {
            checkpointId = checkpoint.id;
            sinceTimestamp = checkpoint.created_at;
          } else {
            // Try to parse as relative time
            const parsedTime = parseRelativeTime(since);
            if (parsedTime) {
              sinceTimestamp = parsedTime;
            } else {
              // Assume it's an ISO timestamp
              sinceTimestamp = since;
            }
          }
        } else {
          // Default to 1 hour ago if no 'since' provided
          sinceTimestamp = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        }

        // Convert ISO timestamp to SQLite format for repository compatibility
        const sqliteTimestamp = ensureSQLiteFormat(sinceTimestamp!);

        // Use repository method to get diff data
        const diffData = repositories.contexts.getDiff({
          sessionId: targetSessionId,
          sinceTimestamp: sqliteTimestamp,
          category,
          channel,
          channels,
          limit,
          offset,
          includeValues,
        });

        // Handle deleted items if we have a checkpoint
        let deletedKeys: string[] = [];
        if (checkpointId) {
          deletedKeys = repositories.contexts.getDeletedKeysFromCheckpoint(
            targetSessionId,
            checkpointId
          );
        }

        // Format response
        const toDate = new Date().toISOString();
        const response: any = {
          added: includeValues
            ? diffData.added
            : diffData.added.map(i => ({ key: i.key, category: i.category })),
          modified: includeValues
            ? diffData.modified
            : diffData.modified.map(i => ({ key: i.key, category: i.category })),
          deleted: deletedKeys,
          summary: `${diffData.added.length} added, ${diffData.modified.length} modified, ${deletedKeys.length} deleted`,
          period: {
            from: sinceTimestamp,
            to: toDate,
          },
        };

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(response, null, 2),
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Failed to get context diff: ${error.message}`,
            },
          ],
        };
      }
    }

    // Channel Management
    case 'context_list_channels': {
      const { sessionId, sessionIds, sort, includeEmpty } = args;

      try {
        const channels = repositories.contexts.listChannels({
          sessionId: sessionId || currentSessionId,
          sessionIds,
          sort,
          includeEmpty,
        });

        if (channels.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: 'No channels found.',
              },
            ],
          };
        }

        // Format the response
        const channelList = channels
          .map(
            (ch: any) =>
              `• ${ch.channel}: ${ch.total_count} items (${ch.public_count} public, ${ch.private_count} private)\n  Last activity: ${new Date(ch.last_activity).toLocaleString()}\n  Categories: ${ch.categories.join(', ') || 'none'}\n  Sessions: ${ch.session_count}`
          )
          .join('\n\n');

        return {
          content: [
            {
              type: 'text',
              text: `Found ${channels.length} channels:\n\n${channelList}`,
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Failed to list channels: ${error.message}`,
            },
          ],
        };
      }
    }

    case 'context_channel_stats': {
      const { channel, sessionId, includeTimeSeries, includeInsights } = args;

      try {
        const stats = repositories.contexts.getChannelStats({
          channel,
          sessionId: sessionId || currentSessionId,
          includeTimeSeries,
          includeInsights,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(stats, null, 2),
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Failed to get channel stats: ${error.message}`,
            },
          ],
        };
      }
    }

    // Context Watch functionality
    case 'context_watch': {
      return await handleContextWatch(args, repositories, ensureSession());
    }

    // Context Reassign Channel
    case 'context_reassign_channel': {
      const {
        keys,
        keyPattern,
        fromChannel,
        toChannel,
        sessionId,
        category,
        priorities,
        dryRun = false,
      } = args;

      try {
        // Validate input
        if (!toChannel || !toChannel.trim()) {
          throw new Error('Target channel name cannot be empty');
        }

        if (!keys && !keyPattern && !fromChannel) {
          throw new Error('Must provide either keys array, keyPattern, or fromChannel');
        }

        if (fromChannel && fromChannel === toChannel) {
          throw new Error('Source and destination channels cannot be the same');
        }

        const targetSessionId = sessionId || ensureSession();

        // Call repository method
        const result = await repositories.contexts.reassignChannel({
          keys,
          keyPattern,
          fromChannel,
          toChannel,
          sessionId: targetSessionId,
          category,
          priorities,
          dryRun,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error: any) {
        return {
          content: [
            {
              type: 'text',
              text: `Failed to reassign channel: ${error.message}`,
            },
          ],
        };
      }
    }

    // Batch Operations
    case 'context_batch_save': {
      const { items, updateExisting = true } = args;
      const sessionId = ensureSession();

      // Validate items
      if (!items || !Array.isArray(items) || items.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: 'No items provided for batch save',
            },
          ],
        };
      }

      // Enforce batch size limit
      const maxBatchSize = 100;
      if (items.length > maxBatchSize) {
        return {
          content: [
            {
              type: 'text',
              text: `Batch size ${items.length} exceeds maximum allowed size of ${maxBatchSize}`,
            },
          ],
        };
      }

      // Validate items
      const validationErrors: any[] = [];
      items.forEach((item, index) => {
        try {
          // Validate item
          if (!item.key || !item.key.trim()) {
            throw new Error('Key is required and cannot be empty');
          }
          if (!item.value) {
            throw new Error('Value is required');
          }

          // Validate category
          if (item.category) {
            const validCategories = ['task', 'decision', 'progress', 'note', 'error', 'warning'];
            if (!validCategories.includes(item.category)) {
              throw new Error(`Invalid category: ${item.category}`);
            }
          }

          // Validate priority
          if (item.priority) {
            const validPriorities = ['high', 'normal', 'low'];
            if (!validPriorities.includes(item.priority)) {
              throw new Error(`Invalid priority: ${item.priority}`);
            }
          }
        } catch (error: any) {
          validationErrors.push({
            index,
            key: item.key || 'undefined',
            error: error.message,
          });
        }
      });

      // If all items have validation errors, return early
      if (validationErrors.length === items.length) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  operation: 'batch_save',
                  totalItems: items.length,
                  succeeded: 0,
                  failed: validationErrors.length,
                  totalSize: 0,
                  results: [],
                  errors: validationErrors,
                  timestamp: new Date().toISOString(),
                },
                null,
                2
              ),
            },
          ],
        };
      }

      let results: any[] = [];
      let errors: any[] = [];
      let totalSize = 0;

      // Begin transaction
      db.prepare('BEGIN TRANSACTION').run();

      try {
        // Use repository method
        const batchResult = repositories.contexts.batchSave(sessionId, items, { updateExisting });
        totalSize = batchResult.totalSize;

        // Merge validation errors with operation results
        const allResults = batchResult.results.filter(r => r.success);
        const allErrors = [
          ...validationErrors,
          ...batchResult.results
            .filter(r => !r.success)
            .map(r => ({
              index: r.index,
              key: r.key,
              error: r.error,
            })),
        ];

        // Commit transaction
        db.prepare('COMMIT').run();

        // Create embeddings for successful saves (async, don't wait)
        allResults.forEach(async result => {
          if (result.success && result.action === 'created') {
            try {
              const item = items[result.index];
              const content = `${item.key}: ${item.value}`;
              const metadata = { key: item.key, category: item.category, priority: item.priority };
              await vectorStore.storeDocument(result.id!, content, metadata);
            } catch (error) {
              // Log but don't fail
              console.error('Failed to create embedding:', error);
            }
          }
        });

        results = allResults;
        errors = allErrors;
      } catch (error) {
        // Rollback transaction
        db.prepare('ROLLBACK').run();
        return {
          content: [
            {
              type: 'text',
              text: `Batch save failed: ${(error as Error).message}`,
            },
          ],
        };
      }

      // Prepare response
      const response = {
        operation: 'batch_save',
        totalItems: items.length,
        succeeded: results.length,
        failed: errors.length,
        totalSize: totalSize,
        averageSize: results.length > 0 ? Math.round(totalSize / results.length) : 0,
        results: results,
        errors: errors,
        timestamp: new Date().toISOString(),
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2),
          },
        ],
      };
    }

    case 'context_batch_delete': {
      const { keys, keyPattern, sessionId: specificSessionId, dryRun = false } = args;
      const targetSessionId = specificSessionId || currentSessionId || ensureSession();

      // Validate input
      if (!keys && !keyPattern) {
        return {
          content: [
            {
              type: 'text',
              text: 'Either keys array or keyPattern must be provided',
            },
          ],
        };
      }

      if (keys && (!Array.isArray(keys) || keys.length === 0)) {
        return {
          content: [
            {
              type: 'text',
              text: 'Keys must be a non-empty array',
            },
          ],
        };
      }

      let results: any[] = [];
      let totalDeleted = 0;

      try {
        if (dryRun) {
          // Dry run - just show what would be deleted
          const itemsToDelete = repositories.contexts.getDryRunItems(targetSessionId, {
            keys,
            keyPattern,
          });

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    operation: 'batch_delete',
                    dryRun: true,
                    keys: keys,
                    pattern: keyPattern,
                    itemsToDelete: itemsToDelete,
                    totalItems: itemsToDelete.length,
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        // Actual deletion
        db.prepare('BEGIN TRANSACTION').run();

        const deleteResult = repositories.contexts.batchDelete(targetSessionId, {
          keys,
          keyPattern,
        });
        results = deleteResult.results || [];
        totalDeleted = deleteResult.totalDeleted;

        db.prepare('COMMIT').run();
      } catch (error) {
        db.prepare('ROLLBACK').run();
        return {
          content: [
            {
              type: 'text',
              text: `Batch delete failed: ${(error as Error).message}`,
            },
          ],
        };
      }

      // Prepare response
      const response = keys
        ? {
            operation: 'batch_delete',
            keys: keys,
            totalRequested: keys.length,
            totalDeleted: totalDeleted,
            notFound: results.filter(r => !r.deleted).map(r => r.key),
            results: results,
          }
        : {
            operation: 'batch_delete',
            pattern: keyPattern,
            totalDeleted: totalDeleted,
          };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2),
          },
        ],
      };
    }

    case 'context_batch_update': {
      const { updates, sessionId: specificSessionId } = args;
      const targetSessionId = specificSessionId || currentSessionId || ensureSession();

      // Validate input
      if (!updates || !Array.isArray(updates) || updates.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: 'Updates array must be provided and non-empty',
            },
          ],
        };
      }

      // Validate updates
      const validationErrors: any[] = [];
      updates.forEach((update, index) => {
        try {
          // Validate update
          if (!update.key || !update.key.trim()) {
            throw new Error('Key is required and cannot be empty');
          }

          // Check if any updates are provided
          const hasUpdates =
            update.value !== undefined ||
            update.category !== undefined ||
            update.priority !== undefined ||
            update.channel !== undefined;

          if (!hasUpdates) {
            throw new Error('No updates provided');
          }

          // Validate fields if provided
          if (update.category !== undefined) {
            const validCategories = ['task', 'decision', 'progress', 'note', 'error', 'warning'];
            if (!validCategories.includes(update.category)) {
              throw new Error(`Invalid category: ${update.category}`);
            }
          }

          if (update.priority !== undefined) {
            const validPriorities = ['high', 'normal', 'low'];
            if (!validPriorities.includes(update.priority)) {
              throw new Error(`Invalid priority: ${update.priority}`);
            }
          }

          if (update.value !== undefined && update.value === '') {
            throw new Error('Value cannot be empty');
          }
        } catch (error: any) {
          validationErrors.push({
            index,
            key: update.key || 'undefined',
            error: error.message,
          });
        }
      });

      // If all updates have validation errors, return early
      if (validationErrors.length === updates.length) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  operation: 'batch_update',
                  totalItems: updates.length,
                  succeeded: 0,
                  failed: validationErrors.length,
                  results: [],
                  errors: validationErrors,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      let results: any[] = [];
      let errors: any[] = [];

      // Begin transaction
      db.prepare('BEGIN TRANSACTION').run();

      try {
        // Use repository method
        const updateResult = repositories.contexts.batchUpdate(targetSessionId, updates);

        // Merge validation errors with operation results
        results = updateResult.results.filter(r => r.updated);
        errors = [
          ...validationErrors,
          ...updateResult.results
            .filter(r => !r.updated)
            .map(r => ({
              index: r.index,
              key: r.key,
              error: r.error,
            })),
        ];

        // Commit transaction
        db.prepare('COMMIT').run();
      } catch (error) {
        // Rollback transaction
        db.prepare('ROLLBACK').run();
        return {
          content: [
            {
              type: 'text',
              text: `Batch update failed: ${(error as Error).message}`,
            },
          ],
        };
      }

      // Prepare response
      const response = {
        operation: 'batch_update',
        totalItems: updates.length,
        succeeded: results.length,
        failed: errors.length,
        results: results,
        errors: errors,
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2),
          },
        ],
      };
    }

    // Context Relationships
    case 'context_link': {
      const { sourceKey, targetKey, relationship, metadata } = args;
      const sessionId = currentSessionId || ensureSession();

      // Validate inputs
      if (!sourceKey || !sourceKey.trim()) {
        return {
          content: [
            {
              type: 'text',
              text: 'Error: sourceKey cannot be empty',
            },
          ],
        };
      }

      if (!targetKey || !targetKey.trim()) {
        return {
          content: [
            {
              type: 'text',
              text: 'Error: targetKey cannot be empty',
            },
          ],
        };
      }

      if (!relationship || !relationship.trim()) {
        return {
          content: [
            {
              type: 'text',
              text: 'Error: relationship cannot be empty',
            },
          ],
        };
      }

      // Create relationship
      const result = repositories.contexts.createRelationship({
        sessionId,
        sourceKey,
        targetKey,
        relationship,
        metadata,
      });

      if (!result.created) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${result.error}`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                operation: 'context_link',
                relationshipId: result.id,
                sourceKey,
                targetKey,
                relationship,
                metadata,
                created: true,
                timestamp: new Date().toISOString(),
              },
              null,
              2
            ),
          },
        ],
      };
    }

    case 'context_get_related': {
      const { key, relationship, depth = 1, direction = 'both' } = args;
      const sessionId = currentSessionId || ensureSession();

      if (!key || !key.trim()) {
        return {
          content: [
            {
              type: 'text',
              text: 'Error: key cannot be empty',
            },
          ],
        };
      }

      // Get related items
      const result = repositories.contexts.getRelatedItems({
        sessionId,
        key,
        relationship,
        depth,
        direction,
      });

      const totalRelated = result.outgoing.length + result.incoming.length;

      // Prepare response
      let response: any = {
        operation: 'context_get_related',
        key,
        related: {
          outgoing: result.outgoing,
          incoming: result.incoming,
        },
        totalRelated,
      };

      // Add graph data if depth > 1
      if (depth > 1 && result.graph) {
        response.visualization = {
          format: 'graph',
          nodes: result.graph.nodes,
          edges: result.graph.edges,
        };
        response.summary = {
          totalNodes: result.graph.nodes.length,
          totalEdges: result.graph.edges.length,
          relationshipTypes: [...new Set(result.graph.edges.map((e: any) => e.type))],
        };
      }

      // Add message if no relationships found
      if (totalRelated === 0) {
        response.message = 'No relationships found for this item';
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2),
          },
        ],
      };
    }

    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
});

// List available tools (filtered by active tool profile)
server.setRequestHandler(ListToolsRequestSchema, async () => {
  const allTools = [
    // Session Management
    {
      name: 'context_session_start',
      description: 'Start a new context session with optional project directory for git tracking',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          description: { type: 'string', description: 'Session description' },
          continueFrom: { type: 'string', description: 'Session ID to continue from' },
          projectDir: {
            type: 'string',
            description: 'Project directory path for git tracking (e.g., "/path/to/your/project")',
          },
          defaultChannel: {
            type: 'string',
            description:
              'Default channel for context items (auto-derived from git branch if not provided)',
          },
        },
      },
    },
    {
      name: 'context_session_list',
      description: 'List recent sessions',
      inputSchema: {
        type: 'object',
        properties: {
          limit: {
            type: 'number',
            description: 'Maximum number of sessions to return',
            default: 10,
          },
        },
      },
    },
    {
      name: 'context_set_project_dir',
      description: 'Set the project directory for git tracking in the current session',
      inputSchema: {
        type: 'object',
        properties: {
          projectDir: {
            type: 'string',
            description: 'Project directory path for git tracking (e.g., "/path/to/your/project")',
          },
        },
        required: ['projectDir'],
      },
    },
    // Enhanced Context Storage
    {
      name: 'context_save',
      description: 'Save a context item with optional category, priority, and privacy setting',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Unique key for the context item' },
          value: { type: 'string', description: 'Context value to save' },
          category: {
            type: 'string',
            description: 'Category (e.g., task, decision, progress)',
            enum: ['task', 'decision', 'progress', 'note', 'error', 'warning'],
          },
          priority: {
            type: 'string',
            description: 'Priority level',
            enum: ['high', 'normal', 'low'],
            default: 'normal',
          },
          private: {
            type: 'boolean',
            description:
              'If true, item is only accessible from the current session. Default: false (accessible from all sessions)',
            default: false,
          },
          channel: {
            type: 'string',
            description: 'Channel to organize this item (uses session default if not provided)',
          },
        },
        required: ['key', 'value'],
      },
    },
    {
      name: 'context_get',
      description:
        'Retrieve saved context by key, category, or session with enhanced filtering. Returns all accessible items (public items + own private items)',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Specific key to retrieve' },
          category: { type: 'string', description: 'Filter by category' },
          sessionId: { type: 'string', description: 'Specific session ID (defaults to current)' },
          channel: { type: 'string', description: 'Filter by single channel' },
          channels: {
            type: 'array',
            items: { type: 'string' },
            description: 'Filter by multiple channels',
          },
          includeMetadata: {
            type: 'boolean',
            description: 'Include timestamps and size info',
          },
          sort: {
            type: 'string',
            enum: ['created_desc', 'created_asc', 'updated_desc', 'key_asc', 'key_desc'],
            description: 'Sort order for results',
          },
          limit: {
            type: 'number',
            description:
              'Maximum items to return. Must be a positive integer. Invalid values will cause validation error. (default: auto-derived)',
          },
          offset: {
            type: 'number',
            description:
              'Pagination offset. Must be a non-negative integer. Invalid values will cause validation error. (default: 0)',
          },
          createdAfter: {
            type: 'string',
            description: 'ISO date - items created after this time',
          },
          createdBefore: {
            type: 'string',
            description: 'ISO date - items created before this time',
          },
          keyPattern: {
            type: 'string',
            description: 'Regex pattern for key matching',
          },
          priorities: {
            type: 'array',
            items: { type: 'string', enum: ['high', 'normal', 'low'] },
            description: 'Filter by priority levels',
          },
        },
      },
    },
    // File Caching
    {
      name: 'context_cache_file',
      description: 'Cache file content with hash for change detection',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Path to the file' },
          content: { type: 'string', description: 'File content to cache' },
        },
        required: ['filePath', 'content'],
      },
    },
    {
      name: 'context_file_changed',
      description: 'Check if a file has changed since it was cached',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Path to the file' },
          currentContent: { type: 'string', description: 'Current file content to compare' },
        },
        required: ['filePath'],
      },
    },
    // Status
    {
      name: 'context_status',
      description: 'Get current context status and statistics',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    // Phase 2: Checkpoint System
    {
      name: 'context_checkpoint',
      description: 'Create a named checkpoint of current context',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Checkpoint name' },
          description: { type: 'string', description: 'Checkpoint description' },
          includeFiles: {
            type: 'boolean',
            description: 'Include cached files in checkpoint',
            default: true,
          },
          includeGitStatus: {
            type: 'boolean',
            description: 'Capture current git status',
            default: true,
          },
        },
        required: ['name'],
      },
    },
    {
      name: 'context_restore_checkpoint',
      description: 'Restore context from a checkpoint',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Checkpoint name to restore' },
          checkpointId: { type: 'string', description: 'Specific checkpoint ID' },
          restoreFiles: {
            type: 'boolean',
            description: 'Restore cached files',
            default: true,
          },
        },
      },
    },
    // Phase 2: Summarization
    {
      name: 'context_summarize',
      description: 'Get AI-friendly summary of session context',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Session to summarize (defaults to current)',
          },
          categories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Filter by specific categories',
          },
          maxLength: {
            type: 'number',
            description: 'Maximum summary length',
            default: 1000,
          },
        },
      },
    },
    // Phase 3: Smart Compaction
    {
      name: 'context_prepare_compaction',
      description: 'Automatically save critical context before compaction',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    // Phase 3: Git Integration
    {
      name: 'context_git_commit',
      description: 'Create git commit with automatic context save',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Commit message' },
          autoSave: {
            type: 'boolean',
            description: 'Automatically save context state',
            default: true,
          },
        },
        required: ['message'],
      },
    },
    // Phase 3: Search
    {
      name: 'context_search',
      description: 'Search through saved context items with advanced filtering',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          searchIn: {
            type: 'array',
            items: { type: 'string', enum: ['key', 'value'] },
            description: 'Fields to search in',
            default: ['key', 'value'],
          },
          sessionId: { type: 'string', description: 'Session to search (defaults to current)' },
          category: { type: 'string', description: 'Filter by category' },
          channel: { type: 'string', description: 'Filter by single channel' },
          channels: {
            type: 'array',
            items: { type: 'string' },
            description: 'Filter by multiple channels',
          },
          createdAfter: {
            type: 'string',
            description: 'ISO date - items created after this time',
          },
          createdBefore: {
            type: 'string',
            description: 'ISO date - items created before this time',
          },
          relativeTime: {
            type: 'string',
            description: 'Natural language time (e.g., "2 hours ago", "yesterday")',
          },
          keyPattern: {
            type: 'string',
            description: 'Pattern for key matching (uses GLOB syntax)',
          },
          priorities: {
            type: 'array',
            items: { type: 'string', enum: ['high', 'normal', 'low'] },
            description: 'Filter by priority levels',
          },
          sort: {
            type: 'string',
            enum: ['created_desc', 'created_asc', 'updated_desc', 'key_asc', 'key_desc'],
            description: 'Sort order for results',
          },
          limit: {
            type: 'number',
            description:
              'Maximum items to return. Must be a positive integer. Invalid values will cause validation error. (default: auto-derived)',
          },
          offset: {
            type: 'number',
            description:
              'Pagination offset. Must be a non-negative integer. Invalid values will cause validation error. (default: 0)',
          },
          includeMetadata: {
            type: 'boolean',
            description: 'Include timestamps and size info',
          },
        },
        required: ['query'],
      },
    },
    // Cross-Session Collaboration
    // REMOVED: Sharing is now automatic (public by default)
    /*
      {
        name: 'context_share',
        description: 'Share a context item with other sessions for cross-session collaboration',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Key of the item to share' },
            targetSessions: { 
              type: 'array',
              items: { type: 'string' },
              description: 'Session IDs to share with (empty for public sharing)'
            },
            makePublic: { 
              type: 'boolean', 
              description: 'Share with all sessions',
              default: false 
            },
          },
          required: ['key'],
        },
      },
      */
    // REMOVED: All accessible items are retrieved via context_get
    /*
      {
        name: 'context_get_shared',
        description: 'Get shared context items from other sessions',
        inputSchema: {
          type: 'object',
          properties: {
            includeAll: { 
              type: 'boolean', 
              description: 'Include all shared items from all sessions',
              default: false 
            },
          },
        },
      },
      */
    {
      name: 'context_search_all',
      description: 'Search across multiple or all sessions with pagination support',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          sessions: {
            type: 'array',
            items: { type: 'string' },
            description: 'Session IDs to search (empty for all sessions)',
          },
          includeShared: {
            type: 'boolean',
            description: 'Include shared items in search',
            default: true,
          },
          limit: {
            type: 'number',
            description:
              'Maximum number of items to return. Must be a positive integer between 1-100. Non-integer values will be rejected with validation error. (default: 25)',
            minimum: 1,
            maximum: 100,
            default: 25,
          },
          offset: {
            type: 'number',
            description:
              'Number of items to skip for pagination. Must be a non-negative integer (0 or higher). Non-integer values will be rejected with validation error. (default: 0)',
            minimum: 0,
            default: 0,
          },
          sort: {
            type: 'string',
            description: 'Sort order for results',
            enum: ['created_desc', 'created_asc', 'updated_desc', 'key_asc', 'key_desc'],
            default: 'created_desc',
          },
          category: {
            type: 'string',
            description: 'Filter by category',
            enum: ['task', 'decision', 'progress', 'note', 'error', 'warning'],
          },
          channel: {
            type: 'string',
            description: 'Filter by single channel',
          },
          channels: {
            type: 'array',
            items: { type: 'string' },
            description: 'Filter by multiple channels',
          },
          priorities: {
            type: 'array',
            items: { type: 'string', enum: ['high', 'normal', 'low'] },
            description: 'Filter by priority levels',
          },
          createdAfter: {
            type: 'string',
            description: 'Filter items created after this date (ISO format or relative time)',
          },
          createdBefore: {
            type: 'string',
            description: 'Filter items created before this date (ISO format or relative time)',
          },
          keyPattern: {
            type: 'string',
            description: 'Pattern to match keys (supports wildcards: *, ?)',
          },
          searchIn: {
            type: 'array',
            items: { type: 'string', enum: ['key', 'value'] },
            description: 'Fields to search in',
            default: ['key', 'value'],
          },
          includeMetadata: {
            type: 'boolean',
            description: 'Include timestamps and size info',
            default: false,
          },
        },
        required: ['query'],
      },
    },
    // Phase 3: Export/Import
    {
      name: 'context_export',
      description:
        'Export session data (context items, cached files, and checkpoints with their ' +
        'links) for backup or sharing. JSON exports are written to the ' +
        "server's exports directory (<DATA_DIR>/exports, overridable via MEMORY_KEEPER_EXPORT_DIR); " +
        'the response includes the full path, which can be passed back to context_import.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Session to export (defaults to current)' },
          format: {
            type: 'string',
            enum: ['json', 'inline'],
            description: 'Export format',
            default: 'json',
          },
        },
      },
    },
    {
      name: 'context_import',
      description:
        'Import previously exported session data. For security, imports are confined to the ' +
        "server's exports directory (where context_export writes); arbitrary filesystem paths are rejected.",
      inputSchema: {
        type: 'object',
        properties: {
          filePath: {
            type: 'string',
            description:
              'Path to an export file inside the exports directory. Relative paths resolve ' +
              'against that directory; absolute paths must point inside it.',
          },
          merge: {
            type: 'boolean',
            description: 'Merge with current session instead of creating new',
            default: false,
          },
        },
        required: ['filePath'],
      },
    },
    // Phase 4.1: Knowledge Graph
    {
      name: 'context_analyze',
      description: 'Analyze context to extract entities and relationships',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Session ID to analyze (defaults to current)',
          },
          categories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Categories to analyze',
          },
        },
      },
    },
    {
      name: 'context_find_related',
      description: 'Find entities related to a key or entity',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Context key or entity name' },
          relationTypes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Types of relations to include',
          },
          maxDepth: {
            type: 'number',
            description: 'Maximum graph traversal depth',
            default: 2,
          },
        },
        required: ['key'],
      },
    },
    {
      name: 'context_visualize',
      description: 'Generate visualization data for the knowledge graph',
      inputSchema: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['graph', 'timeline', 'heatmap'],
            description: 'Visualization type',
            default: 'graph',
          },
          entityTypes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Entity types to include',
          },
          sessionId: {
            type: 'string',
            description: 'Session to visualize (defaults to current)',
          },
        },
      },
    },
    // Phase 4.2: Semantic Search
    {
      name: 'context_semantic_search',
      description: 'Search context using natural language queries',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Natural language search query' },
          topK: {
            type: 'number',
            description: 'Number of results to return',
            default: 10,
          },
          minSimilarity: {
            type: 'number',
            description: 'Minimum similarity score (0-1)',
            default: 0.3,
          },
          sessionId: {
            type: 'string',
            description: 'Search within specific session (defaults to current)',
          },
        },
        required: ['query'],
      },
    },
    // Phase 4.3: Multi-Agent System
    {
      name: 'context_delegate',
      description: 'Delegate complex analysis tasks to specialized agents',
      inputSchema: {
        type: 'object',
        properties: {
          taskType: {
            type: 'string',
            enum: ['analyze', 'synthesize'],
            description: 'Type of task to delegate',
          },
          input: {
            type: 'object',
            properties: {
              analysisType: {
                type: 'string',
                enum: ['patterns', 'relationships', 'trends', 'comprehensive'],
                description: 'For analyze tasks: type of analysis',
              },
              synthesisType: {
                type: 'string',
                enum: ['summary', 'merge', 'recommendations'],
                description: 'For synthesize tasks: type of synthesis',
              },
              categories: {
                type: 'array',
                items: { type: 'string' },
                description: 'Categories to include in analysis',
              },
              timeframe: {
                type: 'string',
                description: 'Time period for analysis (e.g., "-7 days")',
              },
              maxLength: {
                type: 'number',
                description: 'Maximum length for summaries',
              },
              insights: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    patterns: { type: 'object', properties: {} },
                    relationships: { type: 'object', properties: {} },
                    trends: { type: 'object', properties: {} },
                    themes: { type: 'array', items: { type: 'string' } },
                  },
                },
                description: 'For merge synthesis: array of insights to merge',
              },
            },
          },
          chain: {
            type: 'boolean',
            description: 'Process multiple tasks in sequence',
            default: false,
          },
          sessionId: { type: 'string', description: 'Session to analyze (defaults to current)' },
        },
        required: ['taskType', 'input'],
      },
    },
    // Phase 4.4: Advanced Features
    {
      name: 'context_branch_session',
      description: 'Create a branch from current session for exploring alternatives',
      inputSchema: {
        type: 'object',
        properties: {
          branchName: {
            type: 'string',
            description: 'Name for the new branch',
          },
          copyDepth: {
            type: 'string',
            enum: ['shallow', 'deep'],
            description: 'How much to copy: shallow (high priority only) or deep (everything)',
            default: 'shallow',
          },
        },
        required: ['branchName'],
      },
    },
    {
      name: 'context_merge_sessions',
      description: 'Merge another session into the current one',
      inputSchema: {
        type: 'object',
        properties: {
          sourceSessionId: {
            type: 'string',
            description: 'ID of the session to merge from',
          },
          conflictResolution: {
            type: 'string',
            enum: ['keep_current', 'keep_source', 'keep_newest'],
            description: 'How to resolve conflicts',
            default: 'keep_current',
          },
        },
        required: ['sourceSessionId'],
      },
    },
    {
      name: 'context_journal_entry',
      description: 'Add a timestamped journal entry with optional tags and mood',
      inputSchema: {
        type: 'object',
        properties: {
          entry: {
            type: 'string',
            description: 'Journal entry text',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Tags for categorization',
          },
          mood: {
            type: 'string',
            description: 'Current mood/feeling',
          },
        },
        required: ['entry'],
      },
    },
    {
      name: 'context_timeline',
      description: 'Get timeline of activities with optional grouping',
      inputSchema: {
        type: 'object',
        properties: {
          startDate: {
            type: 'string',
            description: 'Start date (ISO format)',
          },
          endDate: {
            type: 'string',
            description: 'End date (ISO format)',
          },
          groupBy: {
            type: 'string',
            enum: ['hour', 'day', 'week'],
            description: 'How to group timeline data',
            default: 'day',
          },
          sessionId: {
            type: 'string',
            description: 'Session to analyze (defaults to current)',
          },
          includeItems: {
            type: 'boolean',
            description: 'Include item details in timeline',
          },
          categories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Filter by categories',
          },
          relativeTime: {
            type: 'string',
            description: 'Natural language time (e.g., "2 hours ago", "today")',
          },
          itemsPerPeriod: {
            type: 'number',
            description: 'Max items per time period',
          },
          minItemsPerPeriod: {
            type: 'number',
            description: 'Only include periods with at least N items',
          },
          showEmpty: {
            type: 'boolean',
            description: 'Include periods with 0 items (default: false)',
          },
        },
      },
    },
    {
      name: 'context_compress',
      description: 'Intelligently compress old context to save space',
      inputSchema: {
        type: 'object',
        properties: {
          olderThan: {
            type: 'string',
            description: 'Compress items older than this date (ISO format)',
          },
          preserveCategories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Categories to preserve (not compress)',
          },
          targetSize: {
            type: 'number',
            description: 'Target size in KB (optional)',
          },
          sessionId: {
            type: 'string',
            description: 'Session to compress (defaults to current)',
          },
        },
      },
    },
    {
      name: 'context_integrate_tool',
      description: 'Track events from other MCP tools',
      inputSchema: {
        type: 'object',
        properties: {
          toolName: {
            type: 'string',
            description: 'Name of the tool',
          },
          eventType: {
            type: 'string',
            description: 'Type of event',
          },
          data: {
            type: 'object',
            description: 'Event data',
            properties: {
              important: {
                type: 'boolean',
                description: 'Mark as important to save as context item',
              },
            },
          },
        },
        required: ['toolName', 'eventType', 'data'],
      },
    },
    {
      name: 'context_diff',
      description:
        'Get changes to context items since a specific point in time (timestamp, checkpoint, or relative time)',
      inputSchema: {
        type: 'object',
        properties: {
          since: {
            type: 'string',
            description:
              'Point in time to compare against (ISO timestamp, checkpoint name/ID, or relative time like "2 hours ago")',
          },
          sessionId: {
            type: 'string',
            description: 'Session ID to analyze (defaults to current)',
          },
          category: {
            type: 'string',
            description: 'Filter by category',
          },
          channel: {
            type: 'string',
            description: 'Filter by single channel',
          },
          channels: {
            type: 'array',
            items: { type: 'string' },
            description: 'Filter by multiple channels',
          },
          includeValues: {
            type: 'boolean',
            description: 'Include full item values in response',
            default: true,
          },
          limit: {
            type: 'number',
            description: 'Maximum items per category (added/modified)',
          },
          offset: {
            type: 'number',
            description: 'Pagination offset',
          },
        },
      },
    },
    {
      name: 'context_list_channels',
      description: 'List all channels with metadata (counts, activity, categories)',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Filter by specific session (shows accessible items)',
          },
          sessionIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Filter by multiple sessions',
          },
          sort: {
            type: 'string',
            enum: ['name', 'count', 'activity'],
            description: 'Sort order for results',
            default: 'name',
          },
          includeEmpty: {
            type: 'boolean',
            description: 'Include channels with no items',
            default: false,
          },
        },
      },
    },
    {
      name: 'context_channel_stats',
      description: 'Get detailed statistics for a specific channel or all channels',
      inputSchema: {
        type: 'object',
        properties: {
          channel: {
            type: 'string',
            description: 'Specific channel name (omit for all channels overview)',
          },
          sessionId: {
            type: 'string',
            description: 'Session context for privacy filtering',
          },
          includeTimeSeries: {
            type: 'boolean',
            description: 'Include hourly/daily activity data',
            default: false,
          },
          includeInsights: {
            type: 'boolean',
            description: 'Include AI-generated insights',
            default: false,
          },
        },
      },
    },
    // Context Watch - Real-time monitoring
    {
      name: 'context_watch',
      description: 'Create and manage watchers for real-time context change monitoring',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'poll', 'stop', 'list'],
            description: 'Action to perform',
          },
          watcherId: {
            type: 'string',
            description: 'Watcher ID (required for poll/stop actions)',
          },
          filters: {
            type: 'object',
            description: 'Filters for watching specific changes (for create action)',
            properties: {
              keys: {
                type: 'array',
                items: { type: 'string' },
                description: 'Key patterns to watch (supports wildcards: *, ?)',
              },
              categories: {
                type: 'array',
                items: {
                  type: 'string',
                  enum: ['task', 'decision', 'progress', 'note', 'error', 'warning'],
                },
                description: 'Categories to watch',
              },
              channels: {
                type: 'array',
                items: { type: 'string' },
                description: 'Channels to watch',
              },
              priorities: {
                type: 'array',
                items: {
                  type: 'string',
                  enum: ['high', 'normal', 'low'],
                },
                description: 'Priority levels to watch',
              },
            },
          },
          pollTimeout: {
            type: 'number',
            description: 'Polling timeout in seconds (default: 30)',
            default: 30,
          },
        },
        required: ['action'],
      },
    },
    // Context Reassign Channel
    {
      name: 'context_reassign_channel',
      description: 'Move context items between channels based on keys, patterns, or entire channel',
      inputSchema: {
        type: 'object',
        properties: {
          keys: {
            type: 'array',
            items: { type: 'string' },
            description: 'Specific keys to reassign',
          },
          keyPattern: {
            type: 'string',
            description: 'Pattern to match keys (supports wildcards: *, ?)',
          },
          fromChannel: {
            type: 'string',
            description: 'Source channel to move all items from',
          },
          toChannel: {
            type: 'string',
            description: 'Target channel to move items to',
          },
          sessionId: {
            type: 'string',
            description: 'Session ID (defaults to current)',
          },
          category: {
            type: 'string',
            enum: ['task', 'decision', 'progress', 'note', 'error', 'warning'],
            description: 'Filter by category',
          },
          priorities: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['high', 'normal', 'low'],
            },
            description: 'Filter by priority levels',
          },
          dryRun: {
            type: 'boolean',
            description: 'Preview changes without applying them',
            default: false,
          },
        },
        required: ['toChannel'],
      },
    },
    // Batch Operations
    {
      name: 'context_batch_save',
      description: 'Save multiple context items in a single atomic operation',
      inputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: 'Array of items to save',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string', description: 'Unique key for the context item' },
                value: { type: 'string', description: 'Context value to save' },
                category: {
                  type: 'string',
                  description: 'Category (e.g., task, decision, progress)',
                  enum: ['task', 'decision', 'progress', 'note', 'error', 'warning'],
                },
                priority: {
                  type: 'string',
                  description: 'Priority level',
                  enum: ['high', 'normal', 'low'],
                },
                channel: {
                  type: 'string',
                  description: 'Channel to organize this item',
                },
              },
              required: ['key', 'value'],
            },
          },
          updateExisting: {
            type: 'boolean',
            description: 'Update existing items with same key (default: true)',
            default: true,
          },
        },
        required: ['items'],
      },
    },
    {
      name: 'context_batch_delete',
      description: 'Delete multiple context items by keys or pattern in a single atomic operation',
      inputSchema: {
        type: 'object',
        properties: {
          keys: {
            type: 'array',
            items: { type: 'string' },
            description: 'Array of specific keys to delete',
          },
          keyPattern: {
            type: 'string',
            description: 'Pattern to match keys for deletion (supports wildcards: *, ?)',
          },
          sessionId: {
            type: 'string',
            description: 'Session ID (defaults to current)',
          },
          dryRun: {
            type: 'boolean',
            description: 'Preview items to be deleted without actually deleting',
            default: false,
          },
        },
      },
    },
    {
      name: 'context_batch_update',
      description:
        'Update multiple context items with partial updates in a single atomic operation',
      inputSchema: {
        type: 'object',
        properties: {
          updates: {
            type: 'array',
            description: 'Array of updates to apply',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string', description: 'Key of the item to update' },
                value: { type: 'string', description: 'New value (optional)' },
                category: {
                  type: 'string',
                  description: 'New category (optional)',
                  enum: ['task', 'decision', 'progress', 'note', 'error', 'warning'],
                },
                priority: {
                  type: 'string',
                  description: 'New priority (optional)',
                  enum: ['high', 'normal', 'low'],
                },
                channel: {
                  type: 'string',
                  description: 'New channel (optional)',
                },
              },
              required: ['key'],
            },
          },
          sessionId: {
            type: 'string',
            description: 'Session ID (defaults to current)',
          },
        },
        required: ['updates'],
      },
    },
    // Context Relationships
    {
      name: 'context_link',
      description: 'Create a relationship between two context items',
      inputSchema: {
        type: 'object',
        properties: {
          sourceKey: {
            type: 'string',
            description: 'Key of the source context item',
          },
          targetKey: {
            type: 'string',
            description: 'Key of the target context item',
          },
          relationship: {
            type: 'string',
            description: 'Type of relationship',
            enum: [
              'contains',
              'depends_on',
              'references',
              'implements',
              'extends',
              'related_to',
              'blocks',
              'blocked_by',
              'parent_of',
              'child_of',
              'has_task',
              'documented_in',
              'serves',
              'leads_to',
            ],
          },
          metadata: {
            type: 'object',
            properties: {},
            description: 'Optional metadata for the relationship',
          },
        },
        required: ['sourceKey', 'targetKey', 'relationship'],
      },
    },
    {
      name: 'context_get_related',
      description: 'Get items related to a given context item',
      inputSchema: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'Key of the context item to find relationships for',
          },
          relationship: {
            type: 'string',
            description: 'Filter by specific relationship type',
          },
          depth: {
            type: 'number',
            description: 'Traversal depth for multi-level relationships (default: 1)',
            default: 1,
          },
          direction: {
            type: 'string',
            description: 'Direction of relationships to retrieve',
            enum: ['outgoing', 'incoming', 'both'],
            default: 'both',
          },
        },
        required: ['key'],
      },
    },
  ];

  return {
    tools: allTools.filter(tool => enabledTools.has(tool.name)),
  };
});

// Export utilities for testing and verification
export { debugLog, validatePaginationParams, _featureFlagManager, dbManager };

// Start server
const transport = new StdioServerTransport();
server.connect(transport);
