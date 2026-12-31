import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Exercise the released entry point, including the actual NDJSON transport.
// The only network peer is a loopback OpenAI-compatible streaming fixture.
test("native ACP v2 stdio: negotiate, stream, cancel and resume after a process restart", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "alwith-stdio-"))
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { messages: unknown[] }
      if (JSON.stringify(body.messages.at(-1)).includes("hold-this-turn")) await Bun.sleep(500)
      const frames = ["native ", "response", ""].map((text) => {
        const delta = text ? { role: "assistant", content: text } : {}
        const choices = [{ index: 0, delta, finish_reason: text ? null : "stop" }]
        return (
          "data: " +
          JSON.stringify({ id: "fixture", model: "test", object: "chat.completion.chunk", created: 1, choices }) +
          "\n\n"
        )
      })
      return new Response(frames.join("") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } })
    }
  })
  const route = {
    apiKeyEnv: "LOCAL_TEST_KEY",
    api: "openai-completions",
    baseURL: server.url.origin + "/v1",
    retryPolicy: { mode: "normal", maxRetries: 0 },
    models: [{ id: "test", name: "test", contextWindow: 65536, maxTokens: 4096 }]
  }
  type Frame = {
    id?: number
    result?: { sessionId?: string; protocolVersion?: number; messageId?: string }
    error?: { code: number }
    params?: { update?: { state?: string; stopReason?: string; content?: { text?: string } } }
  }
  async function boot() {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts")], {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        LOCAL_TEST_KEY: "fixture",
        ALWITH_DSH_PRESET: "minimal",
        ALWITH_DSH_PROVIDER: "local",
        ALWITH_DSH_MODEL: "test",
        ALWITH_DSH_PI_PROVIDERS: JSON.stringify({ local: route })
      }
    })
    const frames: Frame[] = []
    const read = async () => {
      let rest = ""
      for await (const data of proc.stdout.pipeThrough(new TextDecoderStream())) {
        const lines = (rest + data).split("\n")
        rest = lines.pop() ?? ""
        for (const line of lines) frames.push(JSON.parse(line) as Frame)
      }
    }
    const reader = read()
    const send = (method: string, params: object, id?: number) => {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      proc.stdin.flush()
    }
    const wait = async (matches: (f: Frame) => boolean) => {
      for (let i = 0; i < 800; i++) {
        const found = frames.find(matches)
        if (found) return found
        if (proc.exitCode !== null) break
        await Bun.sleep(10)
      }
      throw new Error("Missing frame: " + JSON.stringify(frames).slice(-800))
    }
    const close = async () => {
      proc.stdin.end()
      proc.kill()
      await proc.exited
      await reader
    }
    return { send, frames, wait, close }
  }
  try {
    const init = { protocolVersion: 2, info: { name: "test", version: "1" }, capabilities: {} }
    const invalid = await boot()
    try {
      invalid.send("initialize", { ...init, protocolVersion: 1 }, 1)
      expect((await invalid.wait((f) => f.id === 1)).error).toBeDefined()
    } finally {
      await invalid.close()
    }
    let sessionId: string | undefined
    for (const mode of ["new", "resume"]) {
      const { send, frames, wait, close } = await boot()
      try {
        send("initialize", init, 1)
        expect((await wait((f) => f.id === 1)).result?.protocolVersion).toBe(2)
        send("session/" + mode, { cwd, sessionId, ...(sessionId ? { replayFrom: { type: "start" } } : {}) }, 2)
        const open = await wait((f) => f.id === 2)
        expect(open.error).toBeUndefined()
        sessionId ??= open.result?.sessionId
        expect(sessionId).toBeTruthy()
        if (mode === "resume") {
          expect(frames.map((f) => f.params?.update?.content?.text).join("")).toContain("native response")
          frames.length = 0
        }
        send(
          "session/prompt",
          { sessionId, prompt: [{ type: "text", text: mode === "new" ? "say hello" : "hold-this-turn" }] },
          3
        )
        expect((await wait((f) => f.id === 3)).result?.messageId).toBeTruthy()
        if (mode === "resume") send("session/cancel", { sessionId })
        const idle = await wait((f) => f.params?.update?.state === "idle")
        expect(idle.params?.update?.stopReason).toBe(mode === "new" ? "end_turn" : "cancelled")
        if (mode === "new") expect(frames.map((f) => f.params?.update?.content?.text).join("")).toBe("native response")
      } finally {
        await close()
      }
    }
  } finally {
    await server.stop(true)
    await rm(cwd, { recursive: true, force: true })
  }
}, 30000)
