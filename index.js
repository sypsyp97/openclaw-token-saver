import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { countTokens } from "gpt-tokenizer";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

const NOISY_TOOLS = new Set(["exec", "read", "web_fetch"]);
const DEFAULTS = {
  enabled: true,
  autoLimitReadByDefault: false,
  defaultReadLimit: 400,
  defaultReadOffset: 1,
  defaultWebFetchChars: 12000,
  artifactDir: "artifacts",
  maxInlineChars: 12000,
  previewHeadChars: 1600,
  previewTailChars: 600,
  readOnlyExecRewrite: false,
  execRewriteBackend: "rtk-then-head",
  execRewriteScope: "readOnly",
  execRewriteRtkBinary: "rtk",
  execRewriteRtkTimeoutMs: 2000,
  readOnlyExecMaxLines: 200,
  enablePromptRecall: true,
  recallLimit: 3,
  recallMinScore: 4,
  maxStoredArtifacts: 200,
  summaryLineBudget: 8,
  maxRecallChars: 5000
};

const READ_ONLY_EXEC_PATTERN = /^\s*(cat|head|tail|sed|awk|cut|sort|uniq|wc|rg|find|ls|pwd|stat|file|git\s+(status|diff|show|log|grep)|which|whereis)\b/i;
const SHELL_META_PATTERN = /[\n;&><`$]/;
const ISSUE_LINE_PATTERN = /(error|errors|exception|traceback|failed|failure|fatal|warn|warning|denied|forbidden|timeout|timed out|enoent|eacces|sig[a-z]+|stack trace|not found|503|502|500|429|403|401|错误|失败|异常|超时|拒绝|未找到)/i;
const RECALL_REQUEST_PATTERN = /(报错|错误|日志|输出|结果|细节|展开|原文|全文|traceback|stack(?: trace)?|stderr|stdout|error|warning|log|logs|output|result|artifact|文件|文档|内容|那段|那一段|那一行|line|lines|paragraph|段落)/i;
const EXEC_RECALL_REQUEST_PATTERN = /(报错|错误|日志|输出|traceback|stack(?: trace)?|stderr|stdout|error|warning|log|logs|command|命令|exec|shell|终端)/i;
const RECALL_ALREADY_PRESENT_PATTERN = /^\[token-saver recall\]/mi;
const RECALL_NOISY_PROMPT_PATTERN = /```|<read-files>|<modified-files>|<EXTERNAL_UNTRUSTED_CONTENT|Conversation info \(untrusted metadata\):|Sender \(untrusted metadata\):|Replied message \(untrusted, for context\):/i;
const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "then", "than", "have", "will", "just", "about", "there", "their", "they", "them", "were", "your", "you", "our", "out", "all", "not", "are", "but", "was", "has", "had", "use", "using", "used", "into", "only", "when", "what", "where", "which", "while", "able", "also", "then", "too", "can", "could", "should", "would", "shall", "getting", "make", "made", "does", "did", "done", "继续", "然后", "这个", "那个", "这些", "已经", "还是", "因为", "所以", "就是", "一下", "没有", "一个", "我们", "你们", "他们"
]);
const PREVIEW_KEY_LINE_CHARS = 220;
const STATIC_SYSTEM_CONTEXT = [
  "token-saver is active.",
  "It may persist oversized tool results into local artifact files and replace transcript copies with compact previews.",
  "When recalled artifact summaries are present, prefer those summaries and artifact paths over blindly re-reading huge tool output.",
  "When token-saver auto-applies a read or web_fetch cap, absence beyond the captured range is unknown until you continue with an explicit offset, limit, or maxChars."
].join(" ");
const OBSERVED_CALLS_BY_ID = new Map();
const OBSERVED_CALL_QUEUES = new Map();
const RTK_AVAILABILITY_CACHE = new Map();

function asPositiveInt(value, fallback) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function asOptionalPositiveInt(value, fallback) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function asNonNegativeInt(value, fallback) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function asBoolean(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function asNonEmptyString(value, fallback) {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function asOneOf(value, allowed, fallback) {
  return typeof value === "string" && allowed.includes(value) ? value : fallback;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function uniq(items) {
  return Array.from(new Set(items.filter(Boolean)));
}

function clipText(text, maxChars) {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

function sanitizeArtifactDir(value) {
  const parts = value.split(/[\\/]+/).filter((part) => part && part !== "." && part !== "..");
  return parts.length > 0 ? parts.join(path.sep) : DEFAULTS.artifactDir;
}

function resolvePluginConfigSnapshot(api) {
  if (isPlainObject(api?.pluginConfig) && Object.keys(api.pluginConfig).length > 0) {
    return api.pluginConfig;
  }
  const config = api?.config;
  const entryConfig = config?.plugins?.entries?.[api?.id]?.config;
  if (isPlainObject(entryConfig) && Object.keys(entryConfig).length > 0) return entryConfig;
  return {};
}

function buildConfig(pluginConfig) {
  const cfg = isPlainObject(pluginConfig) ? pluginConfig : {};
  const compatReadOnlyExecRewrite = asBoolean(cfg.readOnlyExecRewrite, DEFAULTS.readOnlyExecRewrite);
  const execRewriteBackend = asOneOf(
    cfg.execRewriteBackend,
    ["off", "head", "rtk", "rtk-then-head"],
    compatReadOnlyExecRewrite ? "head" : DEFAULTS.execRewriteBackend
  );
  return {
    enabled: asBoolean(cfg.enabled, DEFAULTS.enabled),
    autoLimitReadByDefault: asBoolean(cfg.autoLimitReadByDefault, DEFAULTS.autoLimitReadByDefault),
    defaultReadLimit: asOptionalPositiveInt(cfg.defaultReadLimit, DEFAULTS.defaultReadLimit),
    defaultReadOffset: DEFAULTS.defaultReadOffset,
    defaultWebFetchChars: asPositiveInt(cfg.defaultWebFetchChars, DEFAULTS.defaultWebFetchChars),
    artifactDir: sanitizeArtifactDir(asNonEmptyString(cfg.artifactDir, DEFAULTS.artifactDir)),
    maxInlineChars: asPositiveInt(cfg.maxInlineChars, DEFAULTS.maxInlineChars),
    previewHeadChars: asNonNegativeInt(cfg.previewHeadChars, DEFAULTS.previewHeadChars),
    previewTailChars: asNonNegativeInt(cfg.previewTailChars, DEFAULTS.previewTailChars),
    readOnlyExecRewrite: compatReadOnlyExecRewrite,
    execRewriteBackend,
    execRewriteScope: asOneOf(cfg.execRewriteScope, ["readOnly", "all"], DEFAULTS.execRewriteScope),
    execRewriteRtkBinary: asNonEmptyString(cfg.execRewriteRtkBinary, DEFAULTS.execRewriteRtkBinary),
    execRewriteRtkTimeoutMs: asPositiveInt(cfg.execRewriteRtkTimeoutMs, DEFAULTS.execRewriteRtkTimeoutMs),
    readOnlyExecMaxLines: asPositiveInt(cfg.readOnlyExecMaxLines, DEFAULTS.readOnlyExecMaxLines),
    enablePromptRecall: asBoolean(cfg.enablePromptRecall, DEFAULTS.enablePromptRecall),
    recallLimit: asPositiveInt(cfg.recallLimit, DEFAULTS.recallLimit),
    recallMinScore: asPositiveInt(cfg.recallMinScore, DEFAULTS.recallMinScore),
    maxStoredArtifacts: asPositiveInt(cfg.maxStoredArtifacts, DEFAULTS.maxStoredArtifacts),
    summaryLineBudget: asPositiveInt(cfg.summaryLineBudget, DEFAULTS.summaryLineBudget),
    maxRecallChars: asPositiveInt(cfg.maxRecallChars, DEFAULTS.maxRecallChars)
  };
}

function ensureArtifactRoot(api, cfg) {
  const rootBase = typeof api.rootDir === "string" && api.rootDir.trim()
    ? api.rootDir
    : api.resolvePath(".");
  const artifactRoot = path.isAbsolute(cfg.artifactDir)
    ? cfg.artifactDir
    : path.resolve(rootBase, cfg.artifactDir);
  fs.mkdirSync(artifactRoot, { recursive: true });
  return artifactRoot;
}

function indexFilePath(api, cfg) {
  return path.join(ensureArtifactRoot(api, cfg), "index.jsonl");
}

function statsFilePath(api, cfg) {
  return path.join(ensureArtifactRoot(api, cfg), "stats.json");
}

function safeReadText(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const { size } = fs.fstatSync(fd);
    if (!Number.isFinite(size) || size <= 0) return "";
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    if (typeof fd === "number") {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function safeReadJson(filePath, fallback) {
  try {
    return JSON.parse(safeReadText(filePath));
  } catch {
    return fallback;
  }
}

function safeReadJsonLines(filePath) {
  try {
    const raw = safeReadText(filePath);
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeJsonLines(filePath, rows) {
  const content = rows.map((row) => JSON.stringify(row)).join("\n");
  fs.writeFileSync(filePath, content ? `${content}\n` : "", "utf8");
}

function hashText(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function buildObservedQueueKey(sessionKey, toolName) {
  return `${sessionKey || "(no-session)"}:${toolName || "(no-tool)"}`;
}

function cleanupObservedCalls() {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const [key, value] of OBSERVED_CALLS_BY_ID.entries()) {
    if (!value || value.observedAt < cutoff) OBSERVED_CALLS_BY_ID.delete(key);
  }
  for (const [key, queue] of OBSERVED_CALL_QUEUES.entries()) {
    const nextQueue = Array.isArray(queue) ? queue.filter((item) => item && item.observedAt >= cutoff) : [];
    if (nextQueue.length > 0) OBSERVED_CALL_QUEUES.set(key, nextQueue);
    else OBSERVED_CALL_QUEUES.delete(key);
  }
}

function rememberObservedCall(event, ctx, params, hints = {}) {
  const observed = {
    toolName: event.toolName,
    toolCallId: event.toolCallId || ctx.toolCallId,
    runId: event.runId || ctx.runId,
    sessionKey: ctx.sessionKey,
    agentId: ctx.agentId,
    params,
    hints,
    observedAt: Date.now()
  };

  if (observed.toolCallId) {
    OBSERVED_CALLS_BY_ID.set(observed.toolCallId, observed);
  }

  const queueKey = buildObservedQueueKey(ctx.sessionKey, event.toolName);
  const queue = OBSERVED_CALL_QUEUES.get(queueKey) || [];
  queue.push(observed);
  OBSERVED_CALL_QUEUES.set(queueKey, queue.slice(-20));
}

function consumeObservedCall(toolCallId, sessionKey, toolName) {
  if (toolCallId && OBSERVED_CALLS_BY_ID.has(toolCallId)) {
    const observed = OBSERVED_CALLS_BY_ID.get(toolCallId);
    OBSERVED_CALLS_BY_ID.delete(toolCallId);
    return observed;
  }

  const queueKey = buildObservedQueueKey(sessionKey, toolName);
  const queue = OBSERVED_CALL_QUEUES.get(queueKey) || [];
  const observed = queue.shift();
  if (queue.length > 0) OBSERVED_CALL_QUEUES.set(queueKey, queue);
  else OBSERVED_CALL_QUEUES.delete(queueKey);
  return observed;
}

function withReadDefaults(params, cfg) {
  if (!isPlainObject(params)) return undefined;
  let nextParams = params;
  const hints = {};
  if (!Object.prototype.hasOwnProperty.call(params, "limit") && cfg.autoLimitReadByDefault && typeof cfg.defaultReadLimit === "number") {
    nextParams = { ...nextParams, limit: cfg.defaultReadLimit };
    hints.autoLimitedRead = true;
    hints.appliedReadLimit = cfg.defaultReadLimit;
    hints.appliedReadOffset = Object.prototype.hasOwnProperty.call(params, "offset") ? params.offset : cfg.defaultReadOffset;
  }
  return nextParams === params ? undefined : { params: nextParams, hints };
}

function withWebFetchDefaults(params, cfg) {
  if (!isPlainObject(params) || Object.prototype.hasOwnProperty.call(params, "maxChars")) return undefined;
  return {
    params: { ...params, maxChars: cfg.defaultWebFetchChars },
    hints: {
      autoLimitedWebFetch: true,
      appliedWebFetchChars: cfg.defaultWebFetchChars
    }
  };
}

function isReadOnlyExecCommand(command) {
  return READ_ONLY_EXEC_PATTERN.test(command) && !SHELL_META_PATTERN.test(command);
}

function buildHeadFallbackExecParams(params, cfg) {
  if (!isPlainObject(params)) return undefined;
  const command = typeof params.command === "string" ? params.command.trim() : "";
  if (!command || !isReadOnlyExecCommand(command)) return undefined;

  return {
    ...params,
    command: `set -o pipefail; (${command}) 2>&1 | head -n ${cfg.readOnlyExecMaxLines} | head -c ${cfg.maxInlineChars}`
  };
}

function checkRtkAvailable(binary) {
  if (RTK_AVAILABILITY_CACHE.has(binary)) return RTK_AVAILABILITY_CACHE.get(binary);
  let available = false;
  try {
    const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 2000 });
    available = result.status === 0;
  } catch {
    available = false;
  }
  RTK_AVAILABILITY_CACHE.set(binary, available);
  return available;
}

function tryRtkRewriteCommand(command, cfg) {
  if (!command || !checkRtkAvailable(cfg.execRewriteRtkBinary)) return null;
  try {
    const result = spawnSync(cfg.execRewriteRtkBinary, ["rewrite", command], {
      encoding: "utf8",
      timeout: cfg.execRewriteRtkTimeoutMs
    });
    if (result.status !== 0) return null;
    const rewritten = typeof result.stdout === "string" ? result.stdout.trim() : "";
    return rewritten && rewritten !== command ? rewritten : null;
  } catch {
    return null;
  }
}

function maybeRewriteExecParams(params, cfg) {
  if (!isPlainObject(params)) return undefined;
  const command = typeof params.command === "string" ? params.command.trim() : "";
  if (!command) return undefined;

  const backend = cfg.execRewriteBackend;
  if (backend === "off") return undefined;

  const readOnly = isReadOnlyExecCommand(command);
  if (cfg.execRewriteScope === "readOnly" && !readOnly) return undefined;

  const hints = {};

  if (backend === "rtk" || backend === "rtk-then-head") {
    const rewritten = tryRtkRewriteCommand(command, cfg);
    if (rewritten) {
      hints.execRewriteBackend = "rtk";
      hints.originalCommand = command;
      hints.rewrittenCommand = rewritten;
      return { params: { ...params, command: rewritten }, hints };
    }
    hints.execRewriteAttempted = true;
    hints.execRewriteBackend = "rtk";
  }

  if ((backend === "head" || backend === "rtk-then-head") && readOnly) {
    const fallbackParams = buildHeadFallbackExecParams(params, cfg);
    if (fallbackParams && fallbackParams.command !== command) {
      hints.execRewriteBackend = backend === "head" ? "head" : "rtk-then-head";
      hints.originalCommand = command;
      hints.rewrittenCommand = fallbackParams.command;
      return { params: fallbackParams, hints };
    }
  }

  return undefined;
}

function normalizeToolResultMessage(message) {
  return isPlainObject(message) && message.role === "toolResult" && Array.isArray(message.content) ? message : undefined;
}

function extractTextContent(message) {
  const textParts = [];
  for (const item of message.content) {
    if (isPlainObject(item) && item.type === "text" && typeof item.text === "string") {
      textParts.push(item.text);
    }
  }
  return textParts.join("\n\n");
}

function splitNonEmptyLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function collectRepresentativeLines(lines, cfg) {
  const issueLines = [];
  const startLines = [];
  const endLines = [];

  for (const line of lines) {
    if (ISSUE_LINE_PATTERN.test(line)) {
      issueLines.push(line);
      if (issueLines.length >= cfg.summaryLineBudget) break;
    }
  }

  for (const line of lines) {
    if (!issueLines.includes(line)) startLines.push(line);
    if (startLines.length >= Math.max(2, Math.floor(cfg.summaryLineBudget / 2))) break;
  }

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!issueLines.includes(line) && !startLines.includes(line)) {
      endLines.unshift(line);
    }
    if (endLines.length >= 2) break;
  }

  return uniq([...issueLines, ...startLines, ...endLines]).slice(0, cfg.summaryLineBudget);
}

function buildSourceHint(toolName, params) {
  if (!isPlainObject(params)) return undefined;
  if (toolName === "read" && typeof params.path === "string") return `path:${params.path}`;
  if (toolName === "web_fetch" && typeof params.url === "string") return `url:${params.url}`;
  if (toolName === "exec" && typeof params.command === "string") return `command:${params.command.trim()}`;
  return undefined;
}

function summarizeToolResultText(toolName, sourceHint, fullText, cfg) {
  const lines = splitNonEmptyLines(fullText);
  const representativeLines = collectRepresentativeLines(lines, cfg);
  const lineCount = fullText.length === 0 ? 0 : fullText.split(/\r?\n/).length;
  const previewHead = cfg.previewHeadChars > 0 ? fullText.slice(0, cfg.previewHeadChars) : "";
  const previewTail = cfg.previewTailChars > 0 ? fullText.slice(-cfg.previewTailChars) : "";
  const issueCount = lines.filter((line) => ISSUE_LINE_PATTERN.test(line)).length;

  const summaryBits = [
    `${toolName} produced ${fullText.length} chars across ${lineCount} lines`,
    sourceHint ? `source ${sourceHint}` : null,
    issueCount > 0 ? `${issueCount} issue-like lines detected` : "no issue-like lines detected"
  ].filter(Boolean);

  return {
    lineCount,
    issueCount,
    representativeLines,
    previewHead,
    previewTail,
    summaryText: summaryBits.join("; "),
    searchText: [toolName, sourceHint, ...representativeLines, previewHead, previewTail].filter(Boolean).join("\n")
  };
}

function clipPreviewLine(line) {
  return clipText(String(line || ""), PREVIEW_KEY_LINE_CHARS);
}

function selectPreviewKeyLines(summary, mode) {
  const source = Array.isArray(summary?.representativeLines) ? summary.representativeLines : [];
  if (source.length === 0) return [];
  const limit = mode === "ultra" ? (summary?.issueCount > 0 ? 2 : 0) : (summary?.issueCount > 0 ? 4 : 2);
  return source.slice(0, limit).map((line) => clipPreviewLine(line));
}

function buildStructuredPreview(summary, artifactPath, noteText) {
  const lines = [];
  const artifactLabel = path.basename(artifactPath);

  if (noteText) {
    lines.push(noteText);
    lines.push("");
  }

  lines.push(
    `[token-saver] Oversized tool result stored externally.`,
    `[token-saver] Artifact: ${artifactLabel}`,
    `[token-saver] Summary: ${summary.summaryText}`
  );

  const keyLines = selectPreviewKeyLines(summary, "structured");
  if (keyLines.length > 0) {
    lines.push("[token-saver] Key lines:");
    for (const line of keyLines) {
      lines.push(`- ${line}`);
    }
  }

  return lines.join("\n");
}

function buildUltraSlimPreview(summary, artifactPath, noteText) {
  const lines = [];
  const artifactLabel = path.basename(artifactPath);

  if (noteText) {
    lines.push(noteText);
    lines.push("");
  }

  lines.push(
    `[token-saver] Oversized tool result stored externally.`,
    `[token-saver] Artifact: ${artifactLabel}`,
    `[token-saver] Summary: ${summary.summaryText}`
  );

  const keyLines = selectPreviewKeyLines(summary, "ultra");
  for (const line of keyLines) {
    lines.push(`- ${line}`);
  }

  return lines.join("\n");
}

function buildPreviewText(summary, artifactPath, noteText, previewMode) {
  return previewMode === "ultra"
    ? buildUltraSlimPreview(summary, artifactPath, noteText)
    : buildStructuredPreview(summary, artifactPath, noteText);
}

function choosePreviewMode(summary, artifactPath, noteText, fullText) {
  const structuredPreview = buildPreviewText(summary, artifactPath, noteText, "structured");
  if (structuredPreview.length >= fullText.length) return { previewMode: "ultra", previewText: buildPreviewText(summary, artifactPath, noteText, "ultra") };

  const fullTokens = countTextTokens(fullText);
  const structuredTokens = countTextTokens(structuredPreview);
  if (typeof fullTokens === "number" && typeof structuredTokens === "number" && structuredTokens >= Math.ceil(fullTokens * 0.7)) {
    return { previewMode: "ultra", previewText: buildPreviewText(summary, artifactPath, noteText, "ultra") };
  }

  return { previewMode: "structured", previewText: structuredPreview };
}

function buildArtifactPayload(message, meta, summary, fullText) {
  return {
    note: "Oversized tool result preserved by token-saver before transcript persistence.",
    savedAt: new Date().toISOString(),
    toolName: meta.toolName,
    toolCallId: meta.toolCallId,
    sessionKey: meta.sessionKey,
    agentId: meta.agentId,
    sourceHint: meta.sourceHint,
    originalTextChars: meta.originalChars,
    contentHash: meta.contentHash,
    summary,
    fullText,
    message
  };
}

function countTextTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  try {
    return countTokens(text);
  } catch {
    return undefined;
  }
}

function buildAutoCapNote(toolName, observed) {
  const hints = observed?.hints;
  if (!isPlainObject(hints)) return undefined;

  if (toolName === "read" && hints.autoLimitedRead && typeof hints.appliedReadLimit === "number") {
    const offset = typeof hints.appliedReadOffset === "number" ? hints.appliedReadOffset : 1;
    const nextOffset = offset + hints.appliedReadLimit;
    return `[token-saver] This read used an automatic default limit of ${hints.appliedReadLimit} lines starting at offset ${offset}. Treat content beyond that range as unknown, and continue with offset=${nextOffset} or an explicit larger limit before concluding a file section is absent.`;
  }

  if (toolName === "web_fetch" && hints.autoLimitedWebFetch && typeof hints.appliedWebFetchChars === "number") {
    return `[token-saver] This web_fetch used an automatic default maxChars cap of ${hints.appliedWebFetchChars}. Treat content beyond that range as unknown, and re-fetch with an explicit larger maxChars before concluding a page section is absent.`;
  }

  return undefined;
}

function createArtifactPath(api, cfg, toolName, contentHash) {
  const artifactRoot = ensureArtifactRoot(api, cfg);
  const safeToolName = String(toolName || "tool").replace(/[^a-z0-9._-]+/gi, "-");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const shortHash = contentHash.slice(0, 12);
  return path.join(artifactRoot, `${timestamp}-${safeToolName}-${shortHash}.json`);
}

function loadArtifactIndex(api, cfg) {
  return safeReadJsonLines(indexFilePath(api, cfg))
    .filter((entry) => isPlainObject(entry) && typeof entry.artifactPath === "string")
    .sort((a, b) => Date.parse(b.savedAt || 0) - Date.parse(a.savedAt || 0));
}

function saveArtifactIndex(api, cfg, entries) {
  writeJsonLines(indexFilePath(api, cfg), entries);
}

function hydrateTokenCountsForEntry(entry) {
  if (!isPlainObject(entry) || typeof entry.artifactPath !== "string") return entry;
  if (typeof entry.originalTextTokens === "number" && typeof entry.inlineTextTokens === "number") {
    return {
      ...entry,
      savedTextTokens: Math.max(entry.originalTextTokens - entry.inlineTextTokens, 0)
    };
  }

  const summary = {
    summaryText: typeof entry.summaryText === "string" ? entry.summaryText : "",
    representativeLines: Array.isArray(entry.representativeLines) ? entry.representativeLines : [],
    issueCount: typeof entry.issueCount === "number" ? entry.issueCount : 0
  };
  const previewText = buildPreviewText(summary, entry.artifactPath, entry.autoCapNote, entry.previewMode || "structured");
  const payload = safeReadJson(entry.artifactPath, {});
  const fullText = typeof payload?.fullText === "string" ? payload.fullText : "";
  const originalTextTokens = countTextTokens(fullText);
  const inlineTextTokens = countTextTokens(previewText);

  return {
    ...entry,
    originalTextTokens,
    inlineTextTokens,
    savedTextTokens: typeof originalTextTokens === "number" && typeof inlineTextTokens === "number"
      ? Math.max(originalTextTokens - inlineTextTokens, 0)
      : undefined
  };
}

function rebuildStats(api, cfg, entries) {
  const statsPath = statsFilePath(api, cfg);
  const stats = {
    totalSpills: 0,
    totalOriginalChars: 0,
    totalInlineChars: 0,
    totalCharsSaved: 0,
    totalOriginalTokens: 0,
    totalInlineTokens: 0,
    totalTokensSaved: 0,
    tokenizer: "gpt-tokenizer",
    perTool: {}
  };

  for (const rawEntry of entries) {
    const entry = hydrateTokenCountsForEntry(rawEntry);
    if (!entry || !entry.toolName) continue;

    stats.totalSpills += 1;
    stats.totalOriginalChars += entry.originalTextChars || 0;
    stats.totalInlineChars += entry.inlineChars || 0;
    stats.totalCharsSaved += Math.max((entry.originalTextChars || 0) - (entry.inlineChars || 0), 0);

    if (typeof entry.originalTextTokens === "number") stats.totalOriginalTokens += entry.originalTextTokens;
    if (typeof entry.inlineTextTokens === "number") stats.totalInlineTokens += entry.inlineTextTokens;
    if (typeof entry.savedTextTokens === "number") stats.totalTokensSaved += entry.savedTextTokens;

    stats.perTool[entry.toolName] = stats.perTool[entry.toolName] || {
      spills: 0,
      originalChars: 0,
      inlineChars: 0,
      charsSaved: 0,
      originalTokens: 0,
      inlineTokens: 0,
      tokensSaved: 0
    };

    stats.perTool[entry.toolName].spills += 1;
    stats.perTool[entry.toolName].originalChars += entry.originalTextChars || 0;
    stats.perTool[entry.toolName].inlineChars += entry.inlineChars || 0;
    stats.perTool[entry.toolName].charsSaved += Math.max((entry.originalTextChars || 0) - (entry.inlineChars || 0), 0);
    if (typeof entry.originalTextTokens === "number") stats.perTool[entry.toolName].originalTokens += entry.originalTextTokens;
    if (typeof entry.inlineTextTokens === "number") stats.perTool[entry.toolName].inlineTokens += entry.inlineTextTokens;
    if (typeof entry.savedTextTokens === "number") stats.perTool[entry.toolName].tokensSaved += entry.savedTextTokens;
  }

  writeJson(statsPath, stats);
}

function pruneArtifacts(api, cfg, entries) {
  const keptEntries = entries.slice(0, cfg.maxStoredArtifacts);
  const keptPaths = new Set(keptEntries.map((entry) => entry.artifactPath));

  for (const entry of entries.slice(cfg.maxStoredArtifacts)) {
    try {
      if (entry.artifactPath && fs.existsSync(entry.artifactPath) && !keptPaths.has(entry.artifactPath)) {
        fs.unlinkSync(entry.artifactPath);
      }
    } catch {
      // best effort cleanup
    }
  }

  saveArtifactIndex(api, cfg, keptEntries);
  return keptEntries;
}

function findReusableArtifact(entries, contentHash) {
  return entries.find((entry) => entry.contentHash === contentHash && typeof entry.artifactPath === "string" && fs.existsSync(entry.artifactPath));
}

function indexArtifact(api, cfg, indexEntry) {
  const existing = loadArtifactIndex(api, cfg)
    .filter((entry) => entry.id !== indexEntry.id)
    .map((entry) => hydrateTokenCountsForEntry(entry));
  const nextEntries = [hydrateTokenCountsForEntry(indexEntry), ...existing];
  return pruneArtifacts(api, cfg, nextEntries);
}

function tokenize(text) {
  return uniq(
    (text.match(/[A-Za-z0-9_./:-]+|[\u4e00-\u9fff]{2,}/g) || [])
      .map((token) => token.trim().toLowerCase())
      .filter((token) => token.length >= 2 && !STOP_WORDS.has(token))
  ).slice(0, 40);
}

function shouldAttemptPromptRecall(prompt, ctx, cfg) {
  if (!cfg.enablePromptRecall || ctx.trigger !== "user" || !ctx.sessionKey) return false;
  const trimmedPrompt = typeof prompt === "string" ? prompt.trim() : "";
  if (!trimmedPrompt) return false;
  if (RECALL_ALREADY_PRESENT_PATTERN.test(trimmedPrompt)) return false;
  if (RECALL_NOISY_PROMPT_PATTERN.test(trimmedPrompt)) return false;

  const promptLines = splitNonEmptyLines(trimmedPrompt);
  if (trimmedPrompt.length > 600 || promptLines.length > 8) return false;

  return RECALL_REQUEST_PATTERN.test(trimmedPrompt);
}

function canRecallEntryForPrompt(entry, prompt) {
  if (!entry) return false;
  if (entry.toolName === "exec") return EXEC_RECALL_REQUEST_PATTERN.test(prompt);
  return true;
}

function scoreArtifactRecall(entry, prompt, promptTokens, sessionKey) {
  if (!entry || entry.sessionKey !== sessionKey || !canRecallEntryForPrompt(entry, prompt)) return 0;
  const searchText = String(entry.searchText || "").toLowerCase();
  const promptLower = prompt.toLowerCase();
  const isRecallRequest = RECALL_REQUEST_PATTERN.test(prompt);
  let score = 0;
  let overlap = 0;

  for (const token of promptTokens) {
    if (searchText.includes(token)) overlap += 1;
  }

  score += overlap * 2;
  if (isRecallRequest) score += 2;
  if (entry.toolName && promptLower.includes(String(entry.toolName).toLowerCase())) score += 1;
  if (entry.sourceHint && promptLower.includes(path.basename(String(entry.sourceHint)).toLowerCase())) score += 1;
  if ((/error|warning|报错|错误|日志|输出|结果/i.test(prompt) || isRecallRequest) && entry.issueCount > 0) score += 2;

  return score;
}

function buildRecallContext(matches, cfg) {
  const lines = ["[token-saver recall] Relevant oversized tool results from this session:"];

  for (const match of matches) {
    lines.push(`- Tool: ${match.toolName}`);
    if (match.sourceHint) lines.push(`  Source: ${match.sourceHint}`);
    lines.push(`  Summary: ${match.summaryText}`);
    if (Array.isArray(match.representativeLines) && match.representativeLines.length > 0) {
      for (const line of match.representativeLines.slice(0, cfg.summaryLineBudget)) {
        lines.push(`  Key line: ${line}`);
      }
    }
    lines.push(`  Artifact path: ${match.artifactPath}`);
  }

  return clipText(lines.join("\n"), cfg.maxRecallChars);
}

function findRecallMatches(api, cfg, prompt, sessionKey) {
  if (!sessionKey) return [];
  const promptTokens = tokenize(prompt);
  const entries = loadArtifactIndex(api, cfg);
  const scored = [];

  for (const entry of entries) {
    const score = scoreArtifactRecall(entry, prompt, promptTokens, sessionKey);
    if (score >= cfg.recallMinScore) scored.push({ ...entry, score });
  }

  return scored.sort((a, b) => b.score - a.score || Date.parse(b.savedAt || 0) - Date.parse(a.savedAt || 0)).slice(0, cfg.recallLimit);
}

function slimToolResultMessage(api, message, observed, meta, cfg) {
  const toolMessage = normalizeToolResultMessage(message);
  if (!toolMessage) return undefined;

  const fullText = extractTextContent(toolMessage);
  const autoCapNote = buildAutoCapNote(meta.toolName, observed);
  if (!fullText) return undefined;

  const sourceHint = buildSourceHint(meta.toolName, observed?.params);
  const contentHash = hashText(fullText);
  const existingEntries = loadArtifactIndex(api, cfg);
  const reusable = findReusableArtifact(existingEntries, contentHash);
  const artifactPath = reusable?.artifactPath || createArtifactPath(api, cfg, meta.toolName, contentHash);
  const summary = summarizeToolResultText(meta.toolName, sourceHint, fullText, cfg);

  if (!reusable) {
    const payload = buildArtifactPayload(toolMessage, {
      toolName: meta.toolName,
      toolCallId: meta.toolCallId,
      sessionKey: meta.sessionKey,
      agentId: meta.agentId,
      sourceHint,
      originalChars: fullText.length,
      contentHash
    }, summary, fullText);
    writeJson(artifactPath, payload);
  }

  const { previewMode, previewText } = choosePreviewMode(summary, artifactPath, autoCapNote, fullText);
  const previewTokens = countTextTokens(previewText);
  const fullTokens = countTextTokens(fullText);
  const previewNotCheaper = previewText.length >= fullText.length
    || (typeof previewTokens === "number" && typeof fullTokens === "number" && previewTokens >= fullTokens);

  if (previewNotCheaper && !autoCapNote) {
    return undefined;
  }

  const nonTextContent = toolMessage.content.filter((item) => !(isPlainObject(item) && item.type === "text"));
  const indexEntry = {
    id: `${meta.toolCallId || contentHash}:${Date.now()}`,
    savedAt: new Date().toISOString(),
    artifactPath,
    toolName: meta.toolName,
    toolCallId: meta.toolCallId,
    sessionKey: meta.sessionKey,
    agentId: meta.agentId,
    sourceHint,
    contentHash,
    originalTextChars: fullText.length,
    inlineChars: previewText.length,
    originalTextTokens: countTextTokens(fullText),
    inlineTextTokens: countTextTokens(previewText),
    lineCount: summary.lineCount,
    issueCount: summary.issueCount,
    summaryText: summary.summaryText,
    representativeLines: summary.representativeLines,
    autoCapNote,
    searchText: clipText(summary.searchText, 4000),
    previewMode
  };

  indexEntry.savedTextTokens = typeof indexEntry.originalTextTokens === "number" && typeof indexEntry.inlineTextTokens === "number"
    ? Math.max(indexEntry.originalTextTokens - indexEntry.inlineTextTokens, 0)
    : undefined;

  if (fullText.length <= cfg.maxInlineChars) {
    if (!autoCapNote) return undefined;
    return {
      ...toolMessage,
      content: [{ type: "text", text: `${autoCapNote}\n\n${fullText}` }, ...toolMessage.content.filter((item) => !(isPlainObject(item) && item.type === "text"))],
      tokenSaverMeta: {
        sourceHint,
        autoCapNote,
        note: "The visible tool result is partial because token-saver auto-applied a conservative read/web_fetch default."
      }
    };
  }

  const keptEntries = indexArtifact(api, cfg, indexEntry);
  rebuildStats(api, cfg, keptEntries);

  return {
    ...toolMessage,
    content: [{ type: "text", text: previewText }, ...nonTextContent],
    tokenSaverMeta: {
      artifactPath,
      originalChars: fullText.length,
      originalTokens: indexEntry.originalTextTokens,
      inlineTokens: indexEntry.inlineTextTokens,
      savedTokens: indexEntry.savedTextTokens,
      contentHash,
      sourceHint,
      summary: summary.summaryText,
      autoCapNote,
      note: "Full tool result moved to an artifact file; inline transcript content was reduced to a structured preview."
    }
  };
}

export default definePluginEntry({
  id: "token-saver",
  name: "Token Saver",
  description: "Applies conservative tool defaults, spills oversized noisy tool results into local artifacts, indexes them, and recalls relevant summaries on follow-up turns.",
  register(api) {
    const getCfg = () => buildConfig(resolvePluginConfigSnapshot(api));
    if (!getCfg().enabled) return;

    api.on("before_prompt_build", (event, ctx) => {
      const cfg = getCfg();
      if (!cfg.enabled) return;
      const shouldRecall = shouldAttemptPromptRecall(event.prompt, ctx, cfg);
      const matches = shouldRecall ? findRecallMatches(api, cfg, event.prompt, ctx.sessionKey) : [];
      const prependContext = matches.length > 0 ? buildRecallContext(matches, cfg) : undefined;
      return {
        appendSystemContext: STATIC_SYSTEM_CONTEXT,
        ...(prependContext ? { prependContext } : {})
      };
    });

    api.on("before_tool_call", (event, ctx) => {
      const cfg = getCfg();
      if (!cfg.enabled) return;
      cleanupObservedCalls();

      let nextParams = event.params;
      let observedHints = {};

      const readDefaults = event.toolName === "read" ? withReadDefaults(nextParams, cfg) : undefined;
      if (readDefaults) {
        nextParams = readDefaults.params;
        observedHints = { ...observedHints, ...readDefaults.hints };
      }

      const webDefaults = event.toolName === "web_fetch" ? withWebFetchDefaults(nextParams, cfg) : undefined;
      if (webDefaults) {
        nextParams = webDefaults.params;
        observedHints = { ...observedHints, ...webDefaults.hints };
      }

      const execRewrite = event.toolName === "exec" ? maybeRewriteExecParams(nextParams, cfg) : undefined;
      if (execRewrite) {
        nextParams = execRewrite.params;
        observedHints = { ...observedHints, ...execRewrite.hints };
      }

      rememberObservedCall(event, ctx, nextParams, observedHints);
      return nextParams === event.params ? undefined : { params: nextParams };
    });

    api.on("tool_result_persist", (event, ctx) => {
      const cfg = getCfg();
      if (!cfg.enabled) return;
      const toolName = event.toolName || ctx.toolName;
      if (!toolName || !NOISY_TOOLS.has(toolName)) return;

      try {
        const observed = consumeObservedCall(event.toolCallId || ctx.toolCallId, ctx.sessionKey, toolName);
        const nextMessage = slimToolResultMessage(api, event.message, observed, {
          toolName,
          toolCallId: event.toolCallId || ctx.toolCallId,
          sessionKey: ctx.sessionKey,
          agentId: ctx.agentId
        }, cfg);
        if (nextMessage) return { message: nextMessage };
      } catch (error) {
        api.logger.warn(`token-saver persist rewrite failed for ${toolName}: ${String(error)}`);
      }
    });
  }
});

export const __tokenSaverTest = {
  buildConfig,
  resolvePluginConfigSnapshot,
  isReadOnlyExecCommand,
  buildHeadFallbackExecParams,
  checkRtkAvailable,
  tryRtkRewriteCommand,
  maybeRewriteExecParams,
  slimToolResultMessage
};
