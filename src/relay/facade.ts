import { nanoid } from "nanoid";
import { publish as publishBoardEvent, subscribe } from "../bus.js";
import { workspaceGitStatus, type GitWorkspaceStatus } from "../gitStatus.js";
import { getGitWorktreeEligibility } from "../gitWorktree.js";
import { HttpError } from "../httpError.js";
import { assertTextLimit, MAX_MODEL_CHARS, MAX_PROMPT_CHARS, MAX_TITLE_CHARS } from "../limits.js";
import {
  archiveTerminalTask,
  boardSnapshot,
  continueTask,
  createAndStart,
  steerTask,
  stopTask,
  workspaceSnapshot,
} from "../manager.js";
import { resolveAllowedDirectory } from "../paths.js";
import { readSettingsDocument, writeSettingsDocument, type SettingsDocument } from "../settingsDocument.js";
import { deleteWorkspace as removeWorkspace, getTask as readStoredTask, getWorkspace as readWorkspace, upsertWorkspace as saveWorkspace } from "../store.js";
import { ArchivedReadonlyError } from "../taskErrors.js";
import type { AgentKind, BoardEvent, CreateTaskInput, Task, TaskAttachment, Workspace } from "../types.js";
import { saveInlineAttachments, type InlineAttachmentInput } from "../uploads.js";
import { applyWorkspacePatch } from "../workspaceRecord.js";
import { forgetSshPassword, isSshPath } from "../sshWorkspace.js";
import { RelayCommandError, relayErrorFrom } from "./errors.js";
import { isAgentKind, WORKSPACE_ID } from "./map.js";
import { summarizeWorkspaceGit, wireWorkspaceCard, type PhoneWorkspaceCard } from "./workspaceCard.js";

export type FacadeCreateInput = {
  kind: AgentKind;
  title: string;
  prompt: string;
  cwd: string;
  model?: string;
  thinkingEffort?: string;
  attachments?: InlineAttachmentInput[];
  /** Only `true` is forwarded. `false` and omission leave the workspace path. */
  useGitWorktree?: boolean;
  /**
   * When set, the task is filed in this workspace and cwd comes from its path.
   * Same rule as `POST /api/tasks`.
   */
  workspaceId?: string;
};

export type FacadeWorkspaceInput = {
  name: string;
  path: string;
};

export type BoardFacade = {
  /** Synchronous task baseline. Already passed through `presentBoardTask`. */
  boardSnapshot(): Task[];
  workspaceSnapshot(): Workspace[];
  /** `ok: true` only when git worktree eligibility succeeds. Throws on probe failure. */
  gitEligibility(path: string): Promise<{ ok: boolean }>;
  create(input: FacadeCreateInput): Promise<Task>;
  stop(id: string): Promise<Task>;
  steer(id: string, prompt: string): Promise<Task>;
  /** Raw task for `cmd.detail`. Not the clipped list snapshot. */
  task(id: string): Task | undefined;
  continue(
    id: string,
    prompt?: string,
    model?: string,
    thinkingEffort?: string,
    attachments?: InlineAttachmentInput[],
  ): Promise<Task>;
  /** Same store path as `POST /api/workspaces` (`name` + `path` only). */
  createWorkspace(input: FacadeWorkspaceInput): Promise<Workspace>;
  /**
   * Same store path as `DELETE /api/workspaces/:id`.
   * Refuses the default workspace and any workspace that still has tasks.
   */
  deleteWorkspace(id: string): Promise<void>;
  /** Same document as `GET /api/workspaces/:id`, plus worktree bit and git summary. */
  getWorkspace(id: string): Promise<PhoneWorkspaceCard>;
  /**
   * Same write as `PATCH /api/workspaces/:id`. `settings` replaces the stored object.
   * Ack matches `getWorkspace`. A git failure does not fail the save.
   */
  updateWorkspace(input: FacadeWorkspaceUpdate): Promise<PhoneWorkspaceCard>;
  /** Same document as `GET /api/settings` (proxy userinfo redacted). */
  getSettings(): Promise<SettingsDocument>;
  /** Same write as `PUT /api/settings` except `clear: true` is rejected. */
  putSettings(body: Record<string, unknown>): Promise<SettingsDocument>;
  /**
   * Terminal-only archive under the task lock. Ack is `{ taskId }` with no hot-list task.
   */
  archive(id: string): Promise<{ taskId: string }>;
  subscribe(fn: (ev: BoardEvent) => void): () => void;
};

export type FacadeWorkspaceUpdate = {
  workspaceId: string;
  name: string;
  path: string;
  settings: unknown;
};

export type BoardFacadeDeps = {
  boardSnapshot?: () => Task[];
  workspaceSnapshot?: () => Workspace[];
  gitEligibility?: (path: string) => Promise<{ ok: boolean }>;
  createAndStart?: (input: CreateTaskInput) => Promise<Task>;
  stopTask?: (id: string) => Promise<Task>;
  steerTask?: (id: string, prompt: string) => Promise<Task>;
  task?: (id: string) => Task | undefined;
  continueTask?: (
    id: string,
    prompt?: string,
    model?: string,
    thinkingEffort?: string,
    attachments?: TaskAttachment[],
  ) => Promise<Task>;
  saveAttachments?: (raw: unknown) => Promise<TaskAttachment[]>;
  subscribe?: (fn: (ev: BoardEvent) => void) => () => void;
  resolveAllowedDirectory?: (input: string, label?: string) => string;
  upsertWorkspace?: (ws: Workspace) => Promise<Workspace>;
  removeWorkspace?: (id: string) => Promise<boolean>;
  readWorkspace?: (id: string) => Workspace | undefined;
  applyWorkspacePatch?: (id: string, body: Record<string, unknown>) => Promise<Workspace>;
  readSettings?: () => Promise<SettingsDocument>;
  writeSettings?: (body: Record<string, unknown>) => Promise<SettingsDocument>;
  archiveTerminalTask?: (id: string) => Promise<{ taskId: string }>;
  workspaceGitStatus?: (path: string) => Promise<GitWorkspaceStatus>;
  publish?: (ev: BoardEvent) => void;
  allocateWorkspaceId?: () => string;
  now?: () => string;
};

/**
 * In-process board API used by the dialer. `create` applies the same gates as
 * `POST /api/tasks` before `createAndStart`.
 */
export function createBoardFacade(deps: BoardFacadeDeps = {}): BoardFacade {
  const snapshot = deps.boardSnapshot ?? boardSnapshot;
  const spaces = deps.workspaceSnapshot ?? workspaceSnapshot;
  const eligibility = deps.gitEligibility ?? (async (path: string) => {
    const result = await getGitWorktreeEligibility(path);
    return { ok: result.ok };
  });
  const start = deps.createAndStart ?? createAndStart;
  const stop = deps.stopTask ?? stopTask;
  const steer = deps.steerTask ?? steerTask;
  const cont = deps.continueTask ?? continueTask;
  const saveFiles = deps.saveAttachments ?? saveInlineAttachments;
  const listen = deps.subscribe ?? subscribe;
  const resolveDir = deps.resolveAllowedDirectory ?? resolveAllowedDirectory;
  const upsert = deps.upsertWorkspace ?? saveWorkspace;
  const remove = deps.removeWorkspace ?? removeWorkspace;
  const readSpace = deps.readWorkspace ?? readWorkspace;
  const patchSpace = deps.applyWorkspacePatch ?? applyWorkspacePatch;
  const readSettings = deps.readSettings ?? readSettingsDocument;
  const writeSettings = deps.writeSettings ?? ((body: Record<string, unknown>) => writeSettingsDocument(body, { allowClear: false }));
  const archiveTask = deps.archiveTerminalTask ?? archiveTerminalTask;
  const gitStatus = deps.workspaceGitStatus ?? ((path: string) => workspaceGitStatus(path));
  const emit = deps.publish ?? publishBoardEvent;
  const allocateId = deps.allocateWorkspaceId ?? (() => nanoid(10));
  const now = deps.now ?? (() => new Date().toISOString());

  return {
    boardSnapshot: () => snapshot(),
    workspaceSnapshot: () => spaces(),
    gitEligibility: (path) => eligibility(path),
    subscribe: (fn) => listen(fn),
    create: (input) => createWithHttpGates(input, start, resolveDir, saveFiles),
    createWorkspace: (input) => createWorkspaceWithGates(input, resolveDir, upsert, emit, allocateId, now),
    deleteWorkspace: (id) => deleteWorkspaceWithGates(id, remove, emit),
    getWorkspace: (id) => readWorkspaceCard(id, readSpace, eligibility, gitStatus),
    updateWorkspace: (input) => updateWorkspaceCard(input, patchSpace, readSpace, eligibility, gitStatus),
    getSettings: () => readSettings(),
    putSettings: async (body) => {
      try {
        return await writeSettings(body);
      } catch (err) {
        throw relayErrorFrom(err);
      }
    },
    archive: async (id) => {
      try {
        return await archiveTask(id);
      } catch (err) {
        throw mapArchiveError(err);
      }
    },
    stop: async (id) => {
      try {
        return await stop(id);
      } catch (err) {
        throw relayErrorFrom(err);
      }
    },
    steer: async (id, prompt) => {
      try {
        return await steer(id, prompt);
      } catch (err) {
        if (err instanceof HttpError && err.statusCode === 409) {
          throw new RelayCommandError("unsupported", "task cannot accept steer in its current state");
        }
        throw relayErrorFrom(err);
      }
    },
    task: (id) => (deps.task ? deps.task(id) : readStoredTask(id)),
    continue: async (id, prompt, model, thinkingEffort, attachments) => {
      try {
        const saved = attachments?.length ? await saveFiles(attachments) : undefined;
        return await cont(id, prompt, model, thinkingEffort, saved);
      } catch (err) {
        if (err instanceof Error && err.message === "task is still running; stop it before continue") {
          throw new RelayCommandError("bad_request", err.message);
        }
        if (err instanceof Error && err.message.startsWith("draft has no session")) {
          throw new RelayCommandError("bad_request", "draft has no session yet; start it first");
        }
        throw relayErrorFrom(err);
      }
    },
  };
}

async function createWithHttpGates(
  input: FacadeCreateInput,
  start: (input: CreateTaskInput) => Promise<Task>,
  resolveDir: (input: string, label?: string) => string,
  saveFiles: (raw: unknown) => Promise<TaskAttachment[]>,
): Promise<Task> {
  if (!isAgentKind(input.kind)) {
    throw new RelayCommandError("unknown_agent", "unknown agent");
  }
  try {
    assertTextLimit(input.title, MAX_TITLE_CHARS, "title");
    assertTextLimit(input.prompt, MAX_PROMPT_CHARS, "prompt");
    if (input.model != null) assertTextLimit(input.model, MAX_MODEL_CHARS, "model");
    if (input.thinkingEffort != null) assertTextLimit(input.thinkingEffort, 32, "thinkingEffort");
  } catch (err) {
    throw relayErrorFrom(err);
  }
  if (!input.title.trim()) throw new RelayCommandError("bad_request", "title is required");
  if (!input.prompt.trim()) throw new RelayCommandError("bad_request", "prompt is required");
  if (input.model != null && (typeof input.model !== "string" || /[\u0000-\u001f\u007f]/.test(input.model))) {
    throw new RelayCommandError("bad_request", "model is invalid");
  }
  if (input.thinkingEffort != null && (typeof input.thinkingEffort !== "string" || /[\u0000-\u001f\u007f]/.test(input.thinkingEffort))) {
    throw new RelayCommandError("bad_request", "thinkingEffort is invalid");
  }
  if (input.useGitWorktree != null && typeof input.useGitWorktree !== "boolean") {
    throw new RelayCommandError("bad_request", "useGitWorktree must be a boolean");
  }
  if (input.workspaceId != null && input.workspaceId !== "" && !WORKSPACE_ID.test(input.workspaceId)) {
    throw new RelayCommandError("bad_request", "workspaceId is invalid");
  }
  if (!input.cwd || !input.cwd.trim()) {
    throw new RelayCommandError("cwd_required", "cwd is required");
  }
  let cwd: string;
  try {
    cwd = resolveDir(input.cwd, "cwd");
  } catch (err) {
    throw relayErrorFrom(err);
  }
  let attachments: TaskAttachment[] | undefined;
  if (input.attachments?.length) {
    try {
      attachments = await saveFiles(input.attachments);
    } catch (err) {
      throw relayErrorFrom(err);
    }
  }
  const model = input.model?.trim() || undefined;
  const thinkingEffort = input.thinkingEffort?.trim() || undefined;
  const body: CreateTaskInput = {
    kind: input.kind,
    title: input.title.trim(),
    prompt: input.prompt,
    cwd,
    ...(model ? { model } : {}),
    ...(thinkingEffort ? { thinkingEffort } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.useGitWorktree === true ? { useGitWorktree: true } : {}),
  };
  try {
    return await start(body);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("workspace not found:")) {
      throw new RelayCommandError("bad_request", "workspace not found");
    }
    if (err instanceof HttpError || err instanceof RelayCommandError || (err instanceof Error && err.message === "not found")) {
      throw relayErrorFrom(err);
    }
    throw relayErrorFrom(err);
  }
}

/**
 * Mirrors `POST /api/workspaces`: trim the name, resolve the path, then upsert.
 * Settings are not accepted on this phone command.
 */
async function createWorkspaceWithGates(
  input: FacadeWorkspaceInput,
  resolveDir: (input: string, label?: string) => string,
  upsert: (ws: Workspace) => Promise<Workspace>,
  emit: (ev: BoardEvent) => void,
  allocateId: () => string,
  now: () => string,
): Promise<Workspace> {
  if (typeof input.name !== "string") throw new RelayCommandError("bad_request", "name is required");
  try {
    assertTextLimit(input.name, MAX_TITLE_CHARS, "name");
  } catch (err) {
    throw relayErrorFrom(err);
  }
  const name = input.name.trim();
  if (!name) throw new RelayCommandError("bad_request", "name is required");
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new RelayCommandError("bad_request", "name is invalid");
  let path: string;
  try {
    path = resolveDir(input.path, "path");
  } catch (err) {
    throw pathCommandError(err);
  }
  const stamp = now();
  const ws: Workspace = { id: allocateId(), name, path, createdAt: stamp, updatedAt: stamp };
  try {
    await upsert(ws);
  } catch (err) {
    throw relayErrorFrom(err);
  }
  emit({ type: "workspace_upsert", workspace: ws });
  return ws;
}

/** Mirrors `DELETE /api/workspaces/:id`, including the store's refusal messages. */
async function deleteWorkspaceWithGates(
  id: string,
  remove: (id: string) => Promise<boolean>,
  emit: (ev: BoardEvent) => void,
): Promise<void> {
  if (!WORKSPACE_ID.test(id)) throw new RelayCommandError("bad_request", "workspaceId is invalid");
  try {
    const ok = await remove(id);
    if (!ok) throw new RelayCommandError("not_found", "workspace not found");
  } catch (err) {
    if (err instanceof RelayCommandError) throw err;
    if (err instanceof Error && err.message === "cannot delete the default workspace") {
      throw new RelayCommandError("bad_request", err.message);
    }
    if (err instanceof Error && err.message.startsWith("workspace still has tasks")) {
      throw new RelayCommandError("bad_request", "workspace still has tasks; move or delete them first");
    }
    throw relayErrorFrom(err);
  }
  forgetSshPassword(id);
  emit({ type: "workspace_delete", workspaceIds: [id] });
}

async function readWorkspaceCard(
  id: string,
  readSpace: (id: string) => Workspace | undefined,
  eligibility: (path: string) => Promise<{ ok: boolean }>,
  gitStatus: (path: string) => Promise<GitWorkspaceStatus>,
): Promise<PhoneWorkspaceCard> {
  if (!WORKSPACE_ID.test(id)) throw new RelayCommandError("bad_request", "workspaceId is invalid");
  const ws = readSpace(id);
  if (!ws) throw new RelayCommandError("not_found", "workspace not found");
  if (isSshPath(ws.path)) throw new RelayCommandError("unsupported", "view SSH workspaces on the board");
  return presentWorkspace(ws, eligibility, gitStatus);
}

async function updateWorkspaceCard(
  input: FacadeWorkspaceUpdate,
  patchSpace: (id: string, body: Record<string, unknown>) => Promise<Workspace>,
  readSpace: (id: string) => Workspace | undefined,
  eligibility: (path: string) => Promise<{ ok: boolean }>,
  gitStatus: (path: string) => Promise<GitWorkspaceStatus>,
): Promise<PhoneWorkspaceCard> {
  if (!WORKSPACE_ID.test(input.workspaceId)) {
    throw new RelayCommandError("bad_request", "workspaceId is invalid");
  }
  if (typeof input.name !== "string") throw new RelayCommandError("bad_request", "name is required");
  try {
    assertTextLimit(input.name, MAX_TITLE_CHARS, "name");
  } catch (err) {
    throw relayErrorFrom(err);
  }
  const name = input.name.trim();
  if (!name) throw new RelayCommandError("bad_request", "name is required");
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new RelayCommandError("bad_request", "name is invalid");
  if (typeof input.path !== "string" || !input.path.trim()) {
    throw new RelayCommandError("bad_request", "path is required");
  }
  const current = readSpace(input.workspaceId);
  if (!current) throw new RelayCommandError("not_found", "workspace not found");
  if (isSshPath(current.path) || isSshPath(input.path.trim())) {
    throw new RelayCommandError("unsupported", "edit SSH workspaces on the board");
  }
  let ws: Workspace;
  try {
    ws = await patchSpace(input.workspaceId, {
      name,
      path: input.path,
      settings: input.settings,
    });
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) {
      throw new RelayCommandError("not_found", "workspace not found");
    }
    throw pathCommandError(err);
  }
  return presentWorkspace(ws, eligibility, gitStatus);
}

async function presentWorkspace(
  ws: Workspace,
  eligibility: (path: string) => Promise<{ ok: boolean }>,
  gitStatus: (path: string) => Promise<GitWorkspaceStatus>,
): Promise<PhoneWorkspaceCard> {
  let isGit = false;
  try {
    isGit = (await eligibility(ws.path)).ok === true;
  } catch {
    isGit = false;
  }
  let git = summarizeWorkspaceGit(null, "git status failed");
  try {
    git = summarizeWorkspaceGit(await gitStatus(ws.path), null);
  } catch {
    git = summarizeWorkspaceGit(null, "git status failed");
  }
  return wireWorkspaceCard(ws, isGit, git);
}

function mapArchiveError(err: unknown): RelayCommandError {
  if (err instanceof ArchivedReadonlyError) return new RelayCommandError(err.code, err.message);
  if (err instanceof HttpError) {
    if (err.message === "task is still running" || err.message === "draft cannot be archived") {
      return new RelayCommandError("bad_request", err.message);
    }
  }
  if (err instanceof Error && err.message === "not found") {
    return new RelayCommandError("task_not_found", "task not found");
  }
  return relayErrorFrom(err);
}

/** Path failures stay generic. The phone must not see the rejected path. */
function pathCommandError(err: unknown): RelayCommandError {
  if (err instanceof RelayCommandError) return err;
  if (err instanceof HttpError) {
    const msg = err.message;
    if (/^path required/i.test(msg)) return new RelayCommandError("bad_request", "path is required");
    if (/must be an absolute path/i.test(msg)) return new RelayCommandError("bad_request", "path must be an absolute path");
    if (/not a directory/i.test(msg)) return new RelayCommandError("bad_request", "path is not a directory");
    if (/outside allowed roots/i.test(msg)) return new RelayCommandError("bad_request", "path is outside allowed roots");
    if (/not found/i.test(msg)) return new RelayCommandError("bad_request", "path not found");
    if (err.statusCode >= 500) return new RelayCommandError("board_http", "board request failed");
    return new RelayCommandError("bad_request", "bad request");
  }
  return relayErrorFrom(err);
}
