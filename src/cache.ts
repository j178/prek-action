import * as crypto from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as cache from '@actions/cache'
import * as core from '@actions/core'
import * as glob from '@actions/glob'
import { getPrekCacheDir } from './prek'
import {
  CACHE_KEY_STATE,
  CACHE_MATCHED_KEY_STATE,
  CACHE_PATHS_STATE,
  PREK_CACHE_KEY_PREFIX,
} from './types'

export type RestorePrekCacheResult = {
  matchedKey?: string
  primaryKey: string
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function restorePrekCache(workingDirectory: string): Promise<RestorePrekCacheResult> {
  core.startGroup('Restore prek cache')

  const cacheDir = await getPrekCacheDir()
  const toolCaches = path.join(cacheDir, 'cache')
  // Archive the prek store except cache/prek, which contains the list of projects
  // discovered in a previous checkout. Select the children of cache individually
  // because tar would include the excluded directory if given its parent.
  const paths = [
    path.join(cacheDir, '*'),
    `!${toolCaches}`,
    path.join(toolCaches, '*'),
    `!${path.join(toolCaches, 'prek')}`,
  ]
  const { primaryKey, restoreKeys } = await buildCacheKeys(workingDirectory)
  core.saveState(CACHE_KEY_STATE, primaryKey)
  core.saveState(CACHE_PATHS_STATE, JSON.stringify(paths))

  let matchedKey: string | undefined
  try {
    const restoredKey = await cache.restoreCache(paths, primaryKey, restoreKeys)
    if (restoredKey) {
      core.info(`Restored prek cache with key ${restoredKey}`)
      core.saveState(CACHE_MATCHED_KEY_STATE, restoredKey)
      matchedKey = restoredKey
    } else {
      core.info(`No cache found for key ${primaryKey}`)
    }
  } catch (error) {
    core.warning(`Failed to restore cache: ${formatError(error)}`)
  } finally {
    core.endGroup()
  }

  return { matchedKey, primaryKey }
}

export async function savePrekCache(): Promise<void> {
  const primaryKey = core.getState(CACHE_KEY_STATE)
  const matchedKey = core.getState(CACHE_MATCHED_KEY_STATE)
  const rawPaths = core.getState(CACHE_PATHS_STATE)

  if (!primaryKey || !rawPaths) {
    // restorePrekCache() is the only place that records cache state. When
    // caching is disabled, the post step lands here and intentionally no-ops.
    core.info(
      'No cache state found, skipping cache save (cache disabled or restore step did not run)',
    )
    return
  }

  if (primaryKey === matchedKey) {
    core.info(`Cache hit occurred on the primary key ${primaryKey}, not saving cache.`)
    return
  }

  const paths = JSON.parse(rawPaths) as string[]
  core.startGroup('Save prek cache')
  try {
    const cacheId = await cache.saveCache(paths, primaryKey)
    if (cacheId !== -1) {
      core.info(`Saved prek cache with key ${primaryKey}`)
    }
  } catch (error) {
    // @actions/cache may already log non-fatal save failures and return -1.
    core.warning(`Failed to save cache: ${formatError(error)}`)
  } finally {
    core.endGroup()
  }
}

async function buildCacheKeys(workingDirectory: string) {
  const { ImageOS: imageOs, ImageVersion: imageVersion, pythonLocation } = process.env
  const environmentKey = [
    PREK_CACHE_KEY_PREFIX, // Keep prek caches separate from other actions' caches.
    process.env.RUNNER_OS || process.platform, // Hook executables depend on the OS.
    process.env.RUNNER_ARCH || process.arch, // Native binaries target a CPU architecture.
    imageOs, // Ubuntu 24.04 and 26.04 both report Linux but ship different libraries.
    pythonLocation, // setup-python can select a different interpreter on the same image.
  ].join('|')
  const configHash = await hashConfigFiles(path.resolve(workingDirectory))
  const configKey = `${environmentKey}|${configHash}` // Prefer hooks installed for this configuration.
  const primaryKey = `${configKey}|${imageVersion || 'unknown'}` // Each build can save repaired environments.

  // Try the same config from another image build, then any config in this environment.
  // Runners with incomplete image metadata use exact matches only.
  const restoreKeys = imageOs && imageVersion ? [`${configKey}|`, `${environmentKey}|`] : []
  return { primaryKey, restoreKeys }
}

async function hashConfigFiles(workingDirectory: string): Promise<string> {
  const matcher = await glob.create(getConfigPatterns(workingDirectory).join('\n'), {
    implicitDescendants: false,
    matchDirectories: false,
  })
  const files = await matcher.glob()
  const digest = crypto.createHash('sha256')
  let hasConfig = false
  for (const file of files.sort()) {
    const content = await fs.readFile(file)
    const filename = path.basename(file)
    if (
      (filename === 'Cargo.toml' || filename === 'pyproject.toml') &&
      !mayContainManifestPrekConfig(filename, content.toString('utf8'))
    ) {
      continue
    }

    hasConfig = true
    digest.update(path.relative(workingDirectory, file))
    digest.update('\0')
    digest.update(crypto.createHash('sha256').update(content).digest())
  }
  return hasConfig ? digest.digest('hex') : 'no-config'
}

function mayContainManifestPrekConfig(filename: string, content: string): boolean {
  // Check for the key segments separately to cover dotted keys, inline tables,
  // and arrays of tables. Hexadecimal escapes can hide segments in quoted keys.
  // Unrelated text with the same segments may also be included in the hash.
  if (/\\[uUx]/u.test(content)) {
    return true
  }
  if (!content.includes('prek')) {
    return false
  }
  return filename === 'pyproject.toml'
    ? content.includes('tool')
    : content.includes('metadata') && (content.includes('package') || content.includes('workspace'))
}

function getConfigPatterns(workingDirectory: string): string[] {
  return [
    path.join(workingDirectory, '**', 'Cargo.toml').replaceAll(path.sep, '/'),
    path.join(workingDirectory, '**', 'pyproject.toml').replaceAll(path.sep, '/'),
    path.join(workingDirectory, '**', 'prek.toml').replaceAll(path.sep, '/'),
    path.join(workingDirectory, '**', '.pre-commit-config.yaml').replaceAll(path.sep, '/'),
    path.join(workingDirectory, '**', '.pre-commit-config.yml').replaceAll(path.sep, '/'),
  ]
}
