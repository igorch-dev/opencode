import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { chmod, mkdtemp, rename, rm, stat } from "node:fs/promises"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { pipeline } from "node:stream/promises"
import { OPENCODE_VERSION } from "../version"

const repo = "igorch-dev/opencode"
const pattern = /^\d+\.\d+\.\d+-question\.\d+$/

export function isForkVersion(version: string) {
  return pattern.test(version)
}

export const forkUpdates = isForkVersion(OPENCODE_VERSION)
const execute = promisify(execFile)

async function release(version?: string) {
  if (version && !pattern.test(version)) throw new Error("Expected a Question History release version")
  const endpoint = version ? "tags/v" + version : "latest"
  const response = await fetch(`https://api.github.com/repos/${repo}/releases/${endpoint}`, {
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error(`GitHub release lookup failed: HTTP ${response.status}`)
  const info: { tag_name: string; assets: { name: string; digest?: string; browser_download_url: string }[] } =
    await response.json()
  const actual = info.tag_name.replace(/^v/, "")
  if (!pattern.test(actual) || (version && version !== actual)) throw new Error("Unexpected fork release tag")
  return { version: actual, assets: info.assets }
}

export async function latestForkVersion() {
  return (await release()).version
}

export async function installForkVersion(executable: string, version: string) {
  const win = process.platform === "win32"
  if (process.arch !== "x64" || (!win && process.platform !== "linux")) throw new Error("Unsupported fork platform")
  const name = win ? "opencode-windows-x64.zip" : "opencode-linux-x64.tar.gz"
  const asset = (await release(version)).assets.find((item) => item.name === name)
  if (!asset?.digest?.match(/^sha256:[0-9a-f]{64}$/)) throw new Error("Release has no verified " + name)
  const dir = await mkdtemp(path.join(path.dirname(executable), ".opencode-update-"))
  try {
    const archive = path.join(dir, name)
    const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(300000) })
    if (!response.ok || !response.body) throw new Error(`Download failed: HTTP ${response.status}`)
    await pipeline(response.body, createWriteStream(archive, { flags: "wx" }))
    const hash = createHash("sha256")
    for await (const chunk of createReadStream(archive)) hash.update(chunk)
    if ("sha256:" + hash.digest("hex") !== asset.digest) throw new Error("Release checksum mismatch")
    const member = win ? "opencode.exe" : "opencode"
    const candidate = path.join(dir, member)
    await execute(win ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar", [
      "-xf",
      archive,
      "-C",
      dir,
      member,
    ])
    await chmod(candidate, (await stat(executable)).mode & 0o777)
    const probe = await execute(candidate, ["--version"], { timeout: 20000 })
    if (probe.stdout.trim() !== "opencode v" + version) throw new Error("Unexpected executable version")
    await rename(candidate, executable)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
