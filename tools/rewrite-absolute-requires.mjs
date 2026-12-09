// Rewrites the absolute imports the TypeScript build leaves in dist.
//
// The backend is written with `baseUrl: "./"`, so `import { x } from 'src/utils'`
// compiles to `require("src/utils")` — fine for Node when the working directory
// is the package, but not for a bundler that walks the import graph: it would
// resolve `src/utils` back to the TypeScript sources, where type-only exports
// have no runtime value. Turning each one into a relative path keeps the whole
// graph inside dist.
//
// Usage: node tools/rewrite-absolute-requires.mjs <dist-dir>
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join, relative, dirname, sep } from "node:path"

const dist = process.argv[2]

if (!dist) {
  console.error("usage: node tools/rewrite-absolute-requires.mjs <dist-dir>")
  process.exit(2)
}

const pattern = /require\((["'])src\/([^"']+)\1\)/g

let files = 0
let rewrites = 0

async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await walk(full)
    } else if (entry.name.endsWith(".js")) {
      const source = await readFile(full, "utf8")
      let count = 0

      const next = source.replace(pattern, (_match, _quote, target) => {
        const absolute = join(dist, "src", target)
        let rel = relative(dirname(full), absolute).split(sep).join("/")
        if (!rel.startsWith(".")) rel = `./${rel}`
        count += 1
        return `require("${rel}")`
      })

      if (count > 0) {
        await writeFile(full, next)
        files += 1
        rewrites += count
      }
    }
  }
}

await walk(dist)
console.log(`rewrote ${rewrites} absolute requires in ${files} files`)