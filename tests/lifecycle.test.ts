/** Failure and concurrency boundaries for bridge-owned agents. */
import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createUserMessage } from "@deepseek-ai/dsh-llm"

import { makeHarness, rejection, textResponse } from "./harness.ts"

test("a failed model catalog during session/new releases its agent", async () => {
  const h = await makeHarness([])
  h.adapter.listModels = () => {
    throw new Error("catalog unavailable")
  }
  try {
    await h.initialize()
    expect(await rejection(h.agent.request("session/new", { cwd: "/tmp" }))).toMatchObject({ code: -32603 })
    expect(h.ctx.agents.list()).toHaveLength(0)
  } finally {
    await h.dispose()
  }
})

test("a fresh session can switch models before its first prompt", async () => {
  const h = await makeHarness([textResponse("ready")], {
    sessionsRoot: mkdtempSync(join(tmpdir(), "dsh-agent-fresh-switch-"))
  })
  try {
    await h.initialize()
    const { sessionId } = await h.agent.request("session/new", { cwd: "/tmp" })
    await h.agent.request("session/set_config_option", { sessionId, configId: "model", type: "id", value: "mock-pro" })
    await h.promptAndWait({ sessionId, prompt: [{ type: "text", text: "hello" }] })
    expect(h.adapter.requests.at(-1)?.model).toBe("mock-pro")
  } finally {
    await h.dispose()
  }
})

test("a model switch keeps unconsumed injected input", async () => {
  const h = await makeHarness([textResponse("ready")], {
    sessionsRoot: mkdtempSync(join(tmpdir(), "dsh-agent-seeded-switch-"))
  })
  try {
    await h.initialize()
    const { sessionId } = await h.agent.request("session/new", { cwd: "/tmp" })
    // Unconsumed input in the agent inbox (what a plugin or the host injects between turns).
    h.ctx.agents
      .get(sessionId as never)!
      .inject(createUserMessage({ content: [{ type: "text", text: "keep this history" }], source: { kind: "user" } }))
    // The selection changes in place: the live agent and its inbox stay.
    await h.agent.request("session/set_config_option", { sessionId, configId: "model", type: "id", value: "mock-pro" })
    await h.promptAndWait({ sessionId, prompt: [{ type: "text", text: "continue" }] })
    expect(h.adapter.requests.at(-1)?.model).toBe("mock-pro")
    expect(JSON.stringify(h.adapter.requests.at(-1))).toContain("keep this history")
  } finally {
    await h.dispose()
  }
})

test("a model outside the provider catalog is rejected and the selection is unchanged", async () => {
  const h = await makeHarness([textResponse("ready")], {
    sessionsRoot: mkdtempSync(join(tmpdir(), "dsh-agent-unknown-switch-"))
  })
  try {
    await h.initialize()
    const { sessionId } = await h.agent.request("session/new", { cwd: "/tmp" })
    expect(
      await rejection(
        h.agent.request("session/set_config_option", {
          sessionId,
          configId: "model",
          type: "id",
          value: "no-such-model"
        })
      )
    ).toMatchObject({ code: -32602 })
    await h.promptAndWait({ sessionId, prompt: [{ type: "text", text: "hello" }] })
    expect(h.adapter.requests.at(-1)?.model).toBe("mock")
  } finally {
    await h.dispose()
  }
})

test("a resumed session keeps the model it recorded", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-agent-resume-model-"))
  const first = await makeHarness([textResponse("saved")], { sessionsRoot: root })
  let sessionId: string
  try {
    await first.initialize()
    sessionId = (await first.agent.request("session/new", { cwd: "/tmp" })).sessionId
    await first.agent.request("session/set_config_option", {
      sessionId,
      configId: "model",
      type: "id",
      value: "mock-pro"
    })
    await first.promptAndWait({ sessionId, prompt: [{ type: "text", text: "remember me" }] })
  } finally {
    await first.dispose()
  }
  const second = await makeHarness([textResponse("recovered")], { sessionsRoot: root })
  try {
    await second.initialize()
    await second.agent.request("session/resume", { sessionId, cwd: "/tmp" })
    await second.promptAndWait({ sessionId, prompt: [{ type: "text", text: "continue" }] })
    expect(second.adapter.requests.at(-1)?.model).toBe("mock-pro")
    expect(JSON.stringify(second.adapter.requests.at(-1))).toContain("remember me")
  } finally {
    await second.dispose()
  }
})
