package tech.mengfei.agentboard.protocol

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test

class BoardSettingsFormTest {
    @Test
    fun incompleteOrMistypedOverridesCannotBecomeAnEditableForm() {
        val payload = settingsPayload()
        val settings = payload.obj("settings")!!
        assertNull(readBoardSettingsForm(buildJsonObject { put("settings", JsonObject(settings - "proxyEnv")) }))
        val cli = settings.obj("cliPaths")!!
        val codex = cli.obj("codex")!!
        val invalidCli = JsonObject(cli + ("codex" to JsonObject(codex + ("override" to JsonPrimitive(12)))))
        assertNull(readBoardSettingsForm(buildJsonObject { put("settings", JsonObject(settings + ("cliPaths" to invalidCli))) }))
        assertNotNull(readBoardSettingsForm(payload))
    }

    @Test
    fun settingsWriteKeepsRedactedCredentialsAndUsesCursorBinaryKey() {
        val form = readBoardSettingsForm(settingsPayload())!!
        val changed =
            form.copy(
                codexSandbox = false,
                agents = form.agents + ("agent" to form.agents.getValue("agent").copy(cliPath = "/opt/cursor/agent")),
            )
        val envelope =
            settingsPutFormEnvelope(
                "save-1",
                1,
                "board-1",
                listOf(QuickPromptChip("q1", "Fix", "Fix this")),
                changed,
                "settings-key-1",
            )
        assertEquals("cmd.settings.put", envelope.type)
        assertEquals("/opt/cursor/agent", envelope.payload.obj("cliPaths")!!.text("agent"))
        assertFalse("cursor" in envelope.payload.obj("cliPaths")!!)
        assertEquals(
            "http://user:***@proxy:8899",
            envelope.payload
                .obj("proxyEnv")!!
                .obj("codex")!!
                .text("HTTP_PROXY"),
        )
        assertEquals(
            "",
            envelope.payload
                .obj("proxyEnv")!!
                .obj("pi")!!
                .text("HTTP_PROXY"),
        )
        assertEquals(false, envelope.payload.bool("codexSandbox"))
        assertFalse("grokBot" in envelope.payload)
        assertFalse("clear" in envelope.payload)
        assertFalse("default" in envelope.payload.obj("cliPaths")!!)
        assertEquals("Fix this", readQuickPrompts(buildJsonObject { put("settings", envelope.payload) })!!.single().content)
    }

    @Test
    fun agyProxySettingsRoundTripWhileOldBoardsStayEditable() {
        val payload = settingsPayload()
        val form = readBoardSettingsForm(payload)!!
        val proxy = "http://127.0.0.1:7900"
        val agy = form.agents.getValue("agy")
        val changed =
            form.copy(
                agents =
                    form.agents + (
                        "agy" to
                            agy.copy(
                                cliPath = "/opt/agy",
                                proxies = agy.proxies + ("HTTPS_PROXY" to proxy),
                            )
                    ),
            )
        val write = settingsPutFormEnvelope("save", 1, "board-1", emptyList(), changed, "settings-key-1")
        assertEquals("/opt/agy", write.payload.obj("cliPaths")!!.text("agy"))
        assertEquals(
            proxy,
            write.payload
                .obj("proxyEnv")!!
                .obj("agy")!!
                .text("HTTPS_PROXY"),
        )

        val settings = payload.obj("settings")!!
        val oldPayload =
            buildJsonObject {
                put(
                    "settings",
                    JsonObject(
                        settings +
                            listOf("cliPaths", "proxyEnv").associateWith { key ->
                                JsonObject(settings.obj(key)!! - "agy")
                            },
                    ),
                )
            }
        val oldForm = readBoardSettingsForm(oldPayload)!!
        val oldWrite = settingsPutFormEnvelope("save", 1, "board-1", emptyList(), oldForm, "settings-key-1")
        assertFalse("agy" in oldWrite.payload.obj("cliPaths")!!)
        assertFalse("agy" in oldWrite.payload.obj("proxyEnv")!!)
    }

    @Test
    fun grokOptInNeedsADeployedSlugAndWritesOnlyRouting() {
        val raw = settingsPayload().obj("settings")!!
        val routing =
            buildJsonObject {
                put("enabled", true)
                put("slug", "review-1")
            }
        val payload = buildJsonObject { put("settings", JsonObject(raw + ("grokBot" to routing))) }
        val form = readBoardSettingsForm(payload)!!
        assertEquals(true, form.grokBot?.available)
        val write = settingsPutFormEnvelope("save", 1, "board-1", emptyList(), form, "settings-key-2")
        assertEquals(routing, write.payload.obj("grokBot"))
        assertFalse(agentEnabled("grok", false))
        assertTrue(agentEnabled("codex", false))
        assertTrue(agentEnabled("grok", true))
        assertFalse(GrokBotSettings(false, "review-1").available)
        assertTrue(GrokBotSettings(false, "").valid)
        for (slug in listOf("", "A", "-review", "a b", "a".repeat(64))) assertFalse(GrokBotSettings(true, slug).available)
        assertTrue(GrokBotSettings(true, "x".repeat(63)).available)
    }

    @Test
    fun readsAgentModelCatalogAndSelectsThinkingEfforts() {
        val payload =
            buildJsonObject {
                put(
                    "settings",
                    buildJsonObject {
                        put("quickPrompts", buildJsonArray {})
                        put(
                            "agentModels",
                            buildJsonObject {
                                put(
                                    "pi",
                                    buildJsonArray {
                                        add(
                                            buildJsonObject {
                                                put("model", "mgp/antigravity/gemini-4-argon")
                                                put(
                                                    "thinkingEfforts",
                                                    buildJsonArray {
                                                        add(JsonPrimitive("low"))
                                                        add(JsonPrimitive("high"))
                                                    },
                                                )
                                            },
                                        )
                                        add(
                                            buildJsonObject {
                                                put("model", "openai/gpt-5")
                                                put(
                                                    "thinkingEfforts",
                                                    buildJsonArray {
                                                        add(JsonPrimitive("medium"))
                                                        add(JsonPrimitive("max"))
                                                    },
                                                )
                                            },
                                        )
                                    },
                                )
                            },
                        )
                        put(
                            "thinkingEfforts",
                            buildJsonObject {
                                put(
                                    "pi",
                                    buildJsonArray {
                                        add(JsonPrimitive("low"))
                                        add(JsonPrimitive("medium"))
                                        add(JsonPrimitive("high"))
                                        add(JsonPrimitive("max"))
                                    },
                                )
                                put("kimi", buildJsonArray {})
                            },
                        )
                        put(
                            "modelHistory",
                            buildJsonObject {
                                put(
                                    "pi",
                                    buildJsonArray {
                                        add(JsonPrimitive("openai/gpt-5"))
                                    },
                                )
                            },
                        )
                    },
                )
            }
        val catalog = readAgentModelCatalog(payload)!!
        val options = modelOptionsForAgent(catalog, "pi")
        assertEquals(listOf("openai/gpt-5", "mgp/antigravity/gemini-4-argon"), options.map { it.model })
        assertEquals(listOf("low", "high"), supportedThinkingEfforts(catalog, "pi", "mgp/antigravity/gemini-4-argon"))
        assertEquals("high", pickDefaultThinkingEffort(supportedThinkingEfforts(catalog, "pi", "mgp/antigravity/gemini-4-argon")))
        assertEquals(listOf("low", "medium", "high", "max"), supportedThinkingEfforts(catalog, "pi", ""))
        assertEquals("medium", pickDefaultThinkingEffort(supportedThinkingEfforts(catalog, "pi", "")))
        assertTrue(supportedThinkingEfforts(catalog, "kimi", "").isEmpty())
        assertEquals("", pickDefaultThinkingEffort(supportedThinkingEfforts(catalog, "kimi", "")))
    }

    @Test
    fun createAndContinueFramesIncludeOptionalModelAndThinkingEffort() {
        val created =
            validateCreate(
                id = "m1",
                ts = 1L,
                boardId = "board-1",
                title = "Build feature",
                prompt = "Implement it",
                agent = "pi",
                cwd = "/tmp/repo",
                idempotencyKey = "idem-create-01",
                model = "  mgp/antigravity/gemini-4-argon  ",
                thinkingEffort = "  high  ",
            ) as Validated.Ok
        assertEquals("mgp/antigravity/gemini-4-argon", created.value.payload.text("model"))
        assertEquals("high", created.value.payload.text("thinkingEffort"))

        val defaultCreate =
            validateCreate(
                id = "m2",
                ts = 1L,
                boardId = "board-1",
                title = "Build feature",
                prompt = "Implement it",
                agent = "grok",
                cwd = "/tmp/repo",
                idempotencyKey = "idem-create-02",
            ) as Validated.Ok
        assertEquals("grok", defaultCreate.value.payload.text("agent"))
        assertNull(defaultCreate.value.payload.text("model"))
        assertNull(defaultCreate.value.payload.text("thinkingEffort"))

        val continued =
            validatePhoneContinue(
                id = "m3",
                ts = 2L,
                boardId = "board-1",
                taskId = "task_01",
                idempotencyKey = "idem-cont-01",
                prompt = "Next round",
                model = "claude-opus-4-6",
                thinkingEffort = "max",
                attachments = listOf(OutgoingAttachment("note.txt", "text/plain", 5L, "aGVsbG8=")),
            ) as Validated.Ok
        assertFalse("agent" in continued.value.payload || "sessionId" in continued.value.payload)
        assertEquals("claude-opus-4-6", continued.value.payload.text("model"))
        assertEquals("max", continued.value.payload.text("thinkingEffort"))
        assertEquals(
            "note.txt",
            (
                continued.value.payload
                    .array("attachments")!!
                    .single() as JsonObject
            ).text("originalName"),
        )
    }

    @Test
    fun detailRoundsOrdersLatestRoundFirstAndMergeKeepsThinkingEffort() {
        val task =
            RelayTask(
                id = "t1",
                title = "Multi-round",
                status = "succeeded",
                updatedAt = 100L,
                iteration = 3,
                thinkingEffort = "high",
                turns =
                    listOf(
                        RelayTurn(1, "p1", "o1"),
                        RelayTurn(2, "p2", "o2"),
                        RelayTurn(3, "p3", "o3"),
                    ),
                attachments = listOf(RelayAttachment("a1.txt", "spec.txt", "text/plain", 42L)),
            )
        val rounds = detailRounds(task)
        assertEquals(listOf(3, 2, 1), rounds.map { it.iteration })
        assertEquals("初始", rounds.last().kindLabel)
        assertEquals("继续", rounds.first().kindLabel)

        val snapshotUpdate =
            RelayTask(
                id = "t1",
                title = "Multi-round",
                status = "succeeded",
                updatedAt = 101L,
            )
        val merged = mergeRelayTask(task, snapshotUpdate)
        assertEquals("high", merged.thinkingEffort)
        assertEquals("spec.txt", merged.attachments?.single()?.originalName)
    }

    private fun settingsPayload(): JsonObject =
        buildJsonObject {
            put(
                "settings",
                buildJsonObject {
                    put("codexSandbox", true)
                    put(
                        "cliPaths",
                        buildJsonObject {
                            BOARD_AGENT_KEYS.forEach { key ->
                                put(
                                    key,
                                    buildJsonObject {
                                        put("default", key)
                                        put("override", "")
                                        put("resolved", "/usr/local/bin/$key")
                                    },
                                )
                            }
                        },
                    )
                    put(
                        "proxyEnv",
                        buildJsonObject {
                            BOARD_AGENT_KEYS.forEach { key ->
                                put(
                                    key,
                                    buildJsonObject {
                                        BOARD_PROXY_KEYS.forEach { proxy ->
                                            put(
                                                proxy,
                                                buildJsonObject {
                                                    put(
                                                        "override",
                                                        if (key == "codex" &&
                                                            proxy == "HTTP_PROXY"
                                                        ) {
                                                            "http://user:***@proxy:8899"
                                                        } else {
                                                            ""
                                                        },
                                                    )
                                                },
                                            )
                                        }
                                    },
                                )
                            }
                        },
                    )
                },
            )
        }
}
