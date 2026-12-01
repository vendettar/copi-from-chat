import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { stopBrowserHost } from './browser-client.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_UPGRADE_REPO = 'vendettar/copi-from-chat';
const PACKAGE_JSON = new URL('../package.json', import.meta.url);
const DEFAULT_ASSET_PREFIX = 'copi-from-chat-';

export function parseSemver(version) {
  const clean = String(version ?? '').trim().replace(/^v/i, '').split('-')[0];
  const parts = clean.split('.').map(n => Number(n));
  if (parts.length !== 3 || parts.some(n => !Number.isInteger(n) || n < 0)) return null;
  return parts;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function describeFetchError(error) {
  if (!error) return 'unknown network error';
  const cause = error.cause;
  const parts = [error.message || String(error)];
  if (cause?.code) parts.push(`code=${cause.code}`);
  if (cause?.message && cause.message !== error.message) parts.push(cause.message);
  return parts.join(' — ');
}

function normalizeReleaseData(data) {
  const tag = String(data?.tag_name ?? '').trim();
  const version = tag.replace(/^v/i, '');
  const assets = Array.isArray(data?.assets) ? data.assets : [];
  const tgz = assets.find(a => typeof a?.name === 'string' && a.name.endsWith('.tgz') && typeof a.browser_download_url === 'string');
  return {
    tag,
    version,
    title: String(data?.name ?? tag),
    htmlUrl: String(data?.html_url ?? ''),
    assetName: tgz?.name ?? null,
    downloadUrl: tgz?.browser_download_url ?? null,
    notes: String(data?.body ?? '').trim()
  };
}

export function parseRedirectReleaseUrl(finalUrl, repo = DEFAULT_UPGRADE_REPO) {
  const match = String(finalUrl ?? '').trim().match(/\/releases\/tag\/(v?\d+\.\d+\.\d+[^/?#\s]*)/i);
  if (!match) return null;
  const tag = match[1];
  const version = tag.replace(/^v/i, '');
  if (!parseSemver(version)) return null;
  const assetName = `${DEFAULT_ASSET_PREFIX}${version}.tgz`;
  return {
    tag,
    version,
    title: tag,
    htmlUrl: `https://github.com/${repo}/releases/tag/${tag}`,
    assetName,
    downloadUrl: `https://github.com/${repo}/releases/download/${tag}/${assetName}`,
    notes: ''
  };
}

function curlCandidates() {
  return process.platform === 'win32' ? ['curl.exe', 'curl'] : ['curl'];
}

async function runCurl(args, { timeoutMs = 20000 } = {}) {
  let lastError = null;
  for (const bin of curlCandidates()) {
    try {
      const { stdout } = await execFileAsync(bin, args, {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      });
      return stdout;
    } catch (error) {
      if (error?.code === 'ENOENT') {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error('curl is not available');
}

async function defaultCurlApi(repo, timeoutMs) {
  const raw = await runCurl([
    '-fsSL',
    '--retry', '2',
    '--retry-delay', '1',
    '--connect-timeout', '10',
    '--max-time', String(Math.max(10, Math.ceil(timeoutMs / 1000))),
    '-H', 'Accept: application/vnd.github+json',
    '-H', 'User-Agent: copi-from-chat-cli',
    `https://api.github.com/repos/${repo}/releases/latest`
  ], { timeoutMs: timeoutMs + 5000 });
  return JSON.parse(raw);
}

async function defaultCurlRedirect(repo, timeoutMs) {
  const nullSink = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const finalUrl = await runCurl([
    '-fsSL',
    '--retry', '2',
    '--retry-delay', '1',
    '--connect-timeout', '10',
    '--max-time', String(Math.max(10, Math.ceil(timeoutMs / 1000))),
    '-o', nullSink,
    '-w', '%{url_effective}',
    `https://github.com/${repo}/releases/latest`
  ], { timeoutMs: timeoutMs + 5000 });
  return finalUrl.trim();
}

export async function fetchLatestRelease({
  repo = DEFAULT_UPGRADE_REPO,
  fetchImpl = globalThis.fetch,
  curlApiImpl,
  curlRedirectImpl,
  timeoutMs = 15000
} = {}) {
  const isDefaultFetch = fetchImpl === globalThis.fetch;
  const effectiveCurlApi = curlApiImpl ?? (isDefaultFetch ? defaultCurlApi : null);
  const effectiveCurlRedirect = curlRedirectImpl ?? (isDefaultFetch ? defaultCurlRedirect : null);

  let primaryError = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'copi-from-chat-cli'
      },
      signal: controller.signal
    });
    if (res.ok) {
      return normalizeReleaseData(await res.json());
    }
    primaryError = new Error(`GitHub Releases API returned HTTP ${res.status} (${res.statusText}).`);
  } catch (error) {
    primaryError = new Error(`fetch failed (${describeFetchError(error)})`, { cause: error });
  } finally {
    clearTimeout(timer);
  }

  // Fallback 1: curl against GitHub Releases API (respects Windows/Git Bash HTTP(S)_PROXY & corporate root CAs).
  if (effectiveCurlApi) {
    try {
      const data = await effectiveCurlApi(repo, timeoutMs);
      const parsed = normalizeReleaseData(data);
      if (parsed.version) return parsed;
    } catch { /* fall through to redirect fallback */ }
  }

  // Fallback 2: curl redirect on https://github.com/<repo>/releases/latest (zero GitHub API rate limit!).
  if (effectiveCurlRedirect) {
    try {
      const finalUrl = await effectiveCurlRedirect(repo, timeoutMs);
      const parsed = parseRedirectReleaseUrl(finalUrl, repo);
      if (parsed?.version) return parsed;
    } catch { /* throw primary error with actionable hint below */ }
  }

  throw new Error(
    `${primaryError.message} (If behind a corporate proxy/CA, check HTTPS_PROXY or download the .tgz from https://github.com/${repo}/releases/latest)`
  );
}

function runNpmGlobalInstall(target) {
  return new Promise((resolveInstall, rejectInstall) => {
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'npm.cmd' : 'npm';
    const child = spawn(cmd, ['install', '-g', target], {
      stdio: 'inherit',
      shell: isWin,
      windowsHide: false
    });
    child.on('error', rejectInstall);
    child.on('close', code => {
      if (code === 0) resolveInstall();
      else rejectInstall(new Error(`npm install -g exited with code ${code}`));
    });
  });
}

async function defaultInstallTgz(downloadUrl) {
  // Download via curl first so corporate proxy & Windows system root CAs are honored automatically,
  // then install the local .tgz file with npm. Fall back to direct npm URL install if curl fails.
  const tempTgz = join(tmpdir(), `copi-upgrade-${randomUUID()}.tgz`);
  let downloaded = false;
  try {
    await runCurl([
      '-fsSL',
      '--retry', '2',
      '--retry-delay', '1',
      '--connect-timeout', '15',
      '--max-time', '120',
      '-o', tempTgz,
      downloadUrl
    ], { timeoutMs: 125000 });
    downloaded = true;
  } catch {
    downloaded = false;
  }

  try {
    await runNpmGlobalInstall(downloaded ? tempTgz : downloadUrl);
  } finally {
    if (downloaded) await rm(tempTgz, { force: true }).catch(() => {});
  }
}

export async function runUpgrade({
  paths,
  currentVersion,
  checkOnly = false,
  repo = DEFAULT_UPGRADE_REPO,
  fetchImpl = globalThis.fetch,
  curlApiImpl,
  curlRedirectImpl,
  stopHost = stopBrowserHost,
  installPackage = defaultInstallTgz,
  log = console.log
} = {}) {
  const current = currentVersion ?? JSON.parse(await readFile(PACKAGE_JSON, 'utf8')).version;
  const latest = await fetchLatestRelease({ repo, fetchImpl, curlApiImpl, curlRedirectImpl });
  if (!latest.version) {
    throw new Error('Could not determine the latest version from GitHub Releases.');
  }

  const cmp = compareSemver(latest.version, current);
  if (cmp <= 0) {
    log(`copi is already up to date (v${current}).`);
    return { updated: false, alreadyLatest: true, current, latest: latest.version };
  }

  log(`Update available: v${current} -> v${latest.version} (${latest.title})`);
  if (checkOnly) {
    if (latest.htmlUrl) log(`Release: ${latest.htmlUrl}`);
    log('Run "copi upgrade" to install automatically.');
    return { updated: false, updateAvailable: true, current, latest: latest.version, downloadUrl: latest.downloadUrl };
  }

  if (!latest.downloadUrl) {
    throw new Error(`Release ${latest.tag} has no .tgz asset attached. Check ${latest.htmlUrl || repo}.`);
  }

  if (paths) {
    const stopped = await stopHost(paths).catch(() => ({ stopped: false }));
    if (stopped?.stopped) {
      log(`Stopped running Browser Host (PID ${stopped.pid}) before upgrade.`);
    }
  }

  log(`Installing ${latest.assetName ?? latest.downloadUrl}...`);
  await installPackage(latest.downloadUrl);
  log(`Upgraded copi to v${latest.version}.`);
  return { updated: true, from: current, to: latest.version, downloadUrl: latest.downloadUrl };
}
