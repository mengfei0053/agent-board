package tech.mengfei.agentboard.protocol

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.UUID

data class OutgoingAttachment(
    val originalName: String,
    val mime: String = "application/octet-stream",
    val size: Long = 0L,
    val dataBase64: String,
)

private val visibleKey = Regex("^[\\x21-\\x7E]{8,80}$")
private val boardIdPattern = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

val AGENT_KINDS = listOf("pi", "claude", "cursor", "devin", "codex", "kimi", "agy", "grok")

fun agentEnabled(
    kind: String?,
    grokEnabled: Boolean,
): Boolean = kind != "grok" || grokEnabled

fun agentLabel(kind: String): String =
    when (kind) {
        "grok" -> "Grok Bot"
        "agy" -> "Antigravity CLI (agy)"
        else -> kind
    }

fun newMessageId(): String = "m" + UUID.randomUUID().toString().replace("-", "")

fun newIdempotencyKey(): String = "ph" + UUID.randomUUID().toString().replace("-", "")

fun helloEnvelope(
    id: String,
    ts: Long,
    token: String,
    name: String,
): Envelope =
    frame(
        id,
        ts,
        "client.hello",
        buildJsonObject {
            put("token", token)
            put("name", name)
        },
    )

fun boardListEnvelope(
    id: String,
    ts: Long,
): Envelope = frame(id, ts, "board.list", JsonObject(emptyMap()))

fun subTasksEnvelope(
    id: String,
    ts: Long,
    boardId: String,
): Envelope =
    frame(
        id,
        ts,
        "sub.tasks",
        buildJsonObject { put("boardId", boardId) },
    )

fun subLogsEnvelope(
    id: String,
    ts: Long,
    boardId: String,
    taskId: String,
): Envelope =
    frame(
        id,
        ts,
        "sub.logs",
        buildJsonObject {
            put("boardId", boardId)
            put("taskId", taskId)
        },
    )

fun lookupEnvelope(
    id: String,
    ts: Long,
    boardId: String,
    idempotencyKey: String,
    cmd: String,
): Envelope =
    frame(
        id,
        ts,
        "cmd.lookup",
        buildJsonObject {
            put("boardId", boardId)
            put("idempotencyKey", idempotencyKey)
            put("cmd", cmd)
        },
    )

sealed interface Validated<out T> {
    data class Ok<T>(
        val value: T,
    ) : Validated<T>

    data class Invalid(
        val message: String,
    ) : Validated<Nothing>
}

// Match Board createDraft's prompt preview while keeping cmd.create compatible with older relays.
private val promptImage = Regex("""!\[[^\]]*\]\([^)]+\)""")
private val promptWhitespace = Regex("""[\s\p{Z}\uFEFF]+""")

private fun defaultCreateTitle(prompt: String): String {
    val plain = prompt.replace(promptImage, " ").replace(promptWhitespace, " ").trim()
    val prefix = plain.ifEmpty { prompt }.take(48)
    return if (prefix.last().isHighSurrogate()) prefix.dropLast(1) else prefix
}

fun validateCreate(
    id: String,
    ts: Long,
    boardId: String,
    title: String,
    prompt: String,
    agent: String,
    cwd: String,
    idempotencyKey: String,
    useGitWorktree: Boolean = false,
    workspaceId: String? = null,
    model: String? = null,
    thinkingEffort: String? = null,
    attachments: List<OutgoingAttachment> = emptyList(),
): Validated<Envelope> {
    if (!boardIdPattern.matches(boardId)) {
        return Validated.Invalid("boardId must be 1-64 letters, digits, '.', '_' or '-'")
    }
    val cleanTitle = title.trim()
    if (cleanTitle.length > 200) {
        return Validated.Invalid("title must be at most 200 characters")
    }
    val cleanPrompt = prompt.trim()
    if (cleanPrompt.isEmpty() || cleanPrompt.length > 20_000) {
        return Validated.Invalid("prompt is required, up to 20000 characters")
    }
    if (agent !in AGENT_KINDS) {
        return Validated.Invalid("agent must be one of ${AGENT_KINDS.joinToString(", ")}")
    }
    if (!isLocalPath(cwd)) {
        return Validated.Invalid("cwd is required and must be a local path")
    }
    if (!visibleKey.matches(idempotencyKey)) {
        return Validated.Invalid("idempotencyKey must be 8-80 visible ASCII characters")
    }
    if (!workspaceId.isNullOrBlank() && !isWorkspaceId(workspaceId)) {
        return Validated.Invalid("workspaceId is invalid")
    }
    val cleanModel = model?.trim().orEmpty()
    if (cleanModel.isNotEmpty() && (cleanModel.length > 200 || !isReadableText(cleanModel))) {
        return Validated.Invalid("model must be 1-200 characters")
    }
    val cleanEffort = thinkingEffort?.trim().orEmpty()
    if (cleanEffort.isNotEmpty() && (cleanEffort.length > 32 || !isReadableText(cleanEffort))) {
        return Validated.Invalid("thinkingEffort must be 1-32 characters")
    }
    val attachmentError = validateOutgoingAttachments(attachments)
    if (attachmentError != null) return Validated.Invalid(attachmentError)
    return Validated.Ok(
        frame(
            id,
            ts,
            "cmd.create",
            buildJsonObject {
                put("boardId", boardId)
                put("idempotencyKey", idempotencyKey)
                put("title", cleanTitle.ifEmpty { defaultCreateTitle(cleanPrompt) })
                put("prompt", cleanPrompt)
                put("agent", agent)
                put("cwd", cwd)
                if (cleanModel.isNotEmpty()) put("model", cleanModel)
                if (cleanEffort.isNotEmpty()) put("thinkingEffort", cleanEffort)
                if (attachments.isNotEmpty()) put("attachments", attachmentsJsonArray(attachments))
                if (useGitWorktree) put("useGitWorktree", true)
                if (!workspaceId.isNullOrBlank()) put("workspaceId", workspaceId)
            },
        ),
    )
}

fun validateWorkspaceCreate(
    id: String,
    ts: Long,
    boardId: String,
    name: String,
    path: String,
    idempotencyKey: String,
): Validated<Envelope> {
    if (!boardIdPattern.matches(boardId)) return Validated.Invalid("boardId is invalid")
    val cleanName = name.trim()
    if (cleanName.isEmpty() || cleanName.length > 200 || name.length > 200 || !isReadableText(cleanName)) {
        return Validated.Invalid("name is required, up to 200 characters")
    }
    val cleanPath = path.trim()
    if (!isLocalPath(cleanPath) || !cleanPath.startsWith("/")) {
        return Validated.Invalid("path is required and must be an absolute local path")
    }
    if (!visibleKey.matches(idempotencyKey)) {
        return Validated.Invalid("idempotencyKey must be 8-80 visible ASCII characters")
    }
    return Validated.Ok(
        frame(
            id,
            ts,
            "cmd.workspace.create",
            buildJsonObject {
                put("boardId", boardId)
                put("idempotencyKey", idempotencyKey)
                put("name", cleanName)
                put("path", cleanPath)
            },
        ),
    )
}

fun validateWorkspaceDelete(
    id: String,
    ts: Long,
    boardId: String,
    workspaceId: String,
    idempotencyKey: String,
): Validated<Envelope> {
    if (!boardIdPattern.matches(boardId)) return Validated.Invalid("boardId is invalid")
    if (!isWorkspaceId(workspaceId)) return Validated.Invalid("workspaceId is invalid")
    if (!visibleKey.matches(idempotencyKey)) {
        return Validated.Invalid("idempotencyKey must be 8-80 visible ASCII characters")
    }
    return Validated.Ok(
        frame(
            id,
            ts,
            "cmd.workspace.delete",
            buildJsonObject {
                put("boardId", boardId)
                put("idempotencyKey", idempotencyKey)
                put("workspaceId", workspaceId)
            },
        ),
    )
}

private fun isReadableText(value: String): Boolean = value.none { it.code in 0..31 || it.code == 127 }

private fun isPromptText(value: String): Boolean =
    value.none {
        val code = it.code
        code == 0 || code == 127 || (code < 32 && code != 9 && code != 10 && code != 13)
    }

/** Phone continue carries a non-blank prompt or at least one attachment. */
const val CAP_TASK_STEER = "task.steer"

fun validateSteer(
    id: String,
    ts: Long,
    boardId: String,
    taskId: String,
    idempotencyKey: String,
    prompt: String,
): Validated<Envelope> {
    val text = prompt.trim()
    if (text.isEmpty() || text.length > 20_000 || !isPromptText(text)) {
        return Validated.Invalid("prompt is required, up to 20000 characters")
    }
    return validateTaskCommand("cmd.steer", id, ts, boardId, taskId, idempotencyKey, null, text)
}

fun validatePhoneContinue(
    id: String,
    ts: Long,
    boardId: String,
    taskId: String,
    idempotencyKey: String,
    prompt: String,
    model: String? = null,
    thinkingEffort: String? = null,
    attachments: List<OutgoingAttachment> = emptyList(),
): Validated<Envelope> {
    if (prompt.trim().isEmpty() && attachments.isEmpty()) {
        return Validated.Invalid("prompt is required, up to 20000 characters")
    }
    return validateContinue(id, ts, boardId, taskId, idempotencyKey, prompt, model, thinkingEffort, attachments)
}

fun validateContinue(
    id: String,
    ts: Long,
    boardId: String,
    taskId: String,
    idempotencyKey: String,
    prompt: String = "",
    model: String? = null,
    thinkingEffort: String? = null,
    attachments: List<OutgoingAttachment> = emptyList(),
): Validated<Envelope> {
    val clean = prompt.trim()
    if (clean.length > 20_000 || (clean.isNotEmpty() && !isPromptText(clean))) {
        return Validated.Invalid("prompt is required, up to 20000 characters")
    }
    val cleanModel = model?.trim().orEmpty()
    if (cleanModel.isNotEmpty() && (cleanModel.length > 200 || !isReadableText(cleanModel))) {
        return Validated.Invalid("model must be 1-200 characters")
    }
    val cleanEffort = thinkingEffort?.trim().orEmpty()
    if (cleanEffort.isNotEmpty() && (cleanEffort.length > 32 || !isReadableText(cleanEffort))) {
        return Validated.Invalid("thinkingEffort must be 1-32 characters")
    }
    val attachmentError = validateOutgoingAttachments(attachments)
    if (attachmentError != null) return Validated.Invalid(attachmentError)
    return validateTaskCommand(
        "cmd.continue",
        id,
        ts,
        boardId,
        taskId,
        idempotencyKey,
        null,
        clean,
        cleanModel.takeIf { it.isNotEmpty() },
        cleanEffort.takeIf { it.isNotEmpty() },
        attachments,
    )
}

private val archiveCursorPattern = Regex("^([0-9]{1,16}):([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?::[a-f0-9]{8})?$")

fun validateArchiveList(
    id: String,
    ts: Long,
    boardId: String,
    idempotencyKey: String,
    cursor: String?,
    limit: Int = 20,
    workspaceId: String? = null,
): Validated<Envelope> {
    if (!boardIdPattern.matches(boardId)) return Validated.Invalid("boardId is invalid")
    if (!visibleKey.matches(idempotencyKey)) {
        return Validated.Invalid("idempotencyKey must be 8-80 visible ASCII characters")
    }
    if (limit !in 1..50) return Validated.Invalid("limit is invalid")
    if (cursor != null && !archiveCursorPattern.matches(cursor)) return Validated.Invalid("cursor is invalid")
    if (!workspaceId.isNullOrEmpty() && !isWorkspaceId(workspaceId)) return Validated.Invalid("workspaceId is invalid")
    return Validated.Ok(
        frame(
            id,
            ts,
            "cmd.archive.list",
            buildJsonObject {
                put("boardId", boardId)
                put("idempotencyKey", idempotencyKey)
                put("limit", limit)
                if (!cursor.isNullOrBlank()) put("cursor", cursor)
                if (!workspaceId.isNullOrEmpty()) put("workspaceId", workspaceId)
            },
        ),
    )
}

fun validateDetail(
    id: String,
    ts: Long,
    boardId: String,
    taskId: String,
    idempotencyKey: String,
): Validated<Envelope> = validateTaskCommand("cmd.detail", id, ts, boardId, taskId, idempotencyKey, null, "")

fun validateStop(
    id: String,
    ts: Long,
    boardId: String,
    taskId: String,
    idempotencyKey: String,
    reason: String = "user tapped stop",
): Validated<Envelope> = validateTaskCommand("cmd.stop", id, ts, boardId, taskId, idempotencyKey, reason)

private fun validateTaskCommand(
    type: String,
    id: String,
    ts: Long,
    boardId: String,
    taskId: String,
    idempotencyKey: String,
    reason: String?,
    prompt: String = "",
    model: String? = null,
    thinkingEffort: String? = null,
    attachments: List<OutgoingAttachment> = emptyList(),
): Validated<Envelope> {
    if (!boardIdPattern.matches(boardId)) return Validated.Invalid("boardId is invalid")
    if (!boardIdPattern.matches(taskId)) return Validated.Invalid("taskId is invalid")
    if (!visibleKey.matches(idempotencyKey)) {
        return Validated.Invalid("idempotencyKey must be 8-80 visible ASCII characters")
    }
    return Validated.Ok(
        frame(
            id,
            ts,
            type,
            buildJsonObject {
                put("boardId", boardId)
                put("taskId", taskId)
                put("idempotencyKey", idempotencyKey)
                if (!reason.isNullOrBlank()) put("reason", reason.take(500))
                if (prompt.isNotBlank()) put("prompt", prompt)
                if (!model.isNullOrBlank()) put("model", model)
                if (!thinkingEffort.isNullOrBlank()) put("thinkingEffort", thinkingEffort)
                if (attachments.isNotEmpty()) put("attachments", attachmentsJsonArray(attachments))
            },
        ),
    )
}

private fun validateOutgoingAttachments(attachments: List<OutgoingAttachment>): String? {
    if (attachments.isEmpty()) return null
    if (attachments.size > 10) return "attachments exceeds 10 items"
    for (att in attachments) {
        val name = att.originalName.trim()
        if (name.isEmpty() || name.length > 200 || !isReadableText(name)) {
            return "attachment originalName is invalid"
        }
        val data = att.dataBase64.trim()
        if (data.isEmpty() || data.length > 12_000_000) {
            return "attachment data is invalid"
        }
    }
    return null
}

private fun attachmentsJsonArray(attachments: List<OutgoingAttachment>) =
    buildJsonArray {
        attachments.forEach { att ->
            add(
                buildJsonObject {
                    put("originalName", att.originalName.trim())
                    if (att.mime.isNotBlank()) put("mime", att.mime.trim())
                    if (att.size > 0L) put("size", att.size)
                    put("data", att.dataBase64.trim())
                },
            )
        }
    }

fun isLocalPath(value: String): Boolean {
    if (value.isBlank() || value.length > 1024) return false
    if (value.any { it.code in 0..31 || it.code == 127 }) return false
    if ("://" in value) return false
    return true
}

private fun frame(
    id: String,
    ts: Long,
    type: String,
    payload: JsonObject,
): Envelope = Envelope(v = 1, id = id, type = type, ts = ts, payload = payload)
