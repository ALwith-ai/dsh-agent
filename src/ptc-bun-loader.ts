import { readFileSync } from "node:fs"
import { basename } from "node:path"

/** Bun adaptations for the official PTC process runtime, without a second runtime implementation. */
import { plugin } from "bun"

function replaceOnce(source: string, before: string, after: string): string {
  if (source.split(before).length !== 2) {
    throw new Error("The official PTC runtime changed; review its Bun adaptation before upgrading")
  }
  return source.replace(before, () => after)
}

plugin({
  name: "dsh-ptc-runtime-bun",
  setup(build) {
    build.onLoad({ filter: /[/\\]@deepseek-ai[/\\]dsh-ptc-runtime-node[/\\]lib[/\\](index|process)\.js$/ }, (args) => {
      let source = readFileSync(args.path, "utf8")
      if (basename(args.path) === "index.js") {
        source = replaceOnce(
          source,
          'import { stripTypeScriptTypes } from "node:module";\n',
          // amaro throws a plain record; Node's stripTypeScriptTypes throws a SyntaxError carrying its message.
          'import { transformSync } from "amaro";\nfunction stripTypeScriptTypes(source) { try { return transformSync(source).code; } catch (error) { throw Object.assign(new SyntaxError(error.message), { code: error.code === "UnsupportedSyntax" ? "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" : "ERR_INVALID_TYPESCRIPT_SYNTAX" }); } }\n'
        )
      } else {
        // Bun has no `node:module.registerHooks`. Upstream calls it only for a
        // runner-supplied import handler, which the built child entry never
        // passes; the static import alone would stop the child from loading.
        source = replaceOnce(
          source,
          'import { registerHooks, syncBuiltinESMExports } from "node:module";',
          'import { syncBuiltinESMExports } from "node:module";\nfunction registerHooks() { throw new Error("PTC import handlers need node:module.registerHooks, which Bun does not provide"); }'
        )
        source = replaceOnce(
          source,
          'import { Socket } from "node:net";',
          'import { createReadStream, createWriteStream, closeSync } from "node:fs";\nimport { Duplex } from "node:stream";'
        )
        source = replaceOnce(
          source,
          "\treturn new Socket({\n\t\tfd: 7,\n\t\treadable: true,\n\t\twritable: true,\n\t\tallowHalfOpen: true\n\t});",
          '\tconst channel = Duplex.from({\n\t\treadable: createReadStream(null, { fd: 7, autoClose: false }),\n\t\twritable: createWriteStream(null, { fd: 7, autoClose: false })\n\t});\n\tchannel.once("close", () => closeSync(7));\n\treturn channel;'
        )
      }
      return { contents: source, loader: "js" }
    })
  }
})
