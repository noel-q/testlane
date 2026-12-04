/**
 * WI-209: `pnpm api:openapi` writes docs/product/openapi-v1.yaml from public-api-routes.json, the Zod schemas and
 * src/lib/api/openapi/responses.ts. With `--check` it writes nothing: exit 1 with one line when the file is missing or
 * differs, 0 when it matches. A thin wrapper: the logic is in src/lib/api/openapi/build-spec.ts, which `pnpm build`
 * typechecks.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSpecYaml } from '../src/lib/api/openapi/build-spec'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const target = resolve(repoRoot, 'docs/product/openapi-v1.yaml')
const shown = relative(repoRoot, target)

const yaml = buildSpecYaml()

if (process.argv.slice(2).includes('--check')) {
  if (!existsSync(target)) {
    console.error(`${shown} is missing: run pnpm api:openapi.`)
    process.exit(1)
  }
  if (readFileSync(target, 'utf8') !== yaml) {
    console.error(`${shown} is stale or was edited by hand: run pnpm api:openapi and commit the result.`)
    process.exit(1)
  }
  console.log(`${shown} is up to date.`)
} else {
  writeFileSync(target, yaml)
  console.log(`Wrote ${shown}.`)
}
