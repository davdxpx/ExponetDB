import type { AgentSetup } from '@exponetdb/contracts'
import type { AgentRelease } from './agent-package.ts'
import { newerVersion } from './agent-version.ts'
import type { OfferedAgentRelease } from './capability-plans.ts'

/**
 * The line a person pastes on a new database server (node-runbook.md §2.1).
 * It downloads the package of the release this image carries, compares it with
 * the digests of the manifest whose signature the image build checked, and only
 * then starts the setup from it. It holds no secret: the setup asks for the
 * enrollment token itself.
 */

const DOWNLOADS = 'https://github.com/davdxpx/ExponetDB/releases/download'
/** The last release whose root helper has no `setup`. */
const LAST_WITHOUT_SETUP = '0.9.0'

const VERSION = /^(?=.{5,64}$)[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/
const DIGEST = /^[0-9a-f]{64}$/

/**
 * One line, whatever the shell: everything is inside one pair of single
 * quotes, so nothing in it may contain one. Options behind it reach `setup`.
 */
export function setupCommand(release: AgentRelease): string {
  const { version, download } = release
  const { amd64, arm64, manifest, signature } = download
  if (
    !VERSION.test(version) ||
    ![amd64, arm64, manifest, signature].every((digest) => digest !== null && DIGEST.test(digest))
  ) {
    throw new Error('agent package: the release cannot be named in a command')
  }
  const name = `exponetdb-node-${version}`
  const script = [
    'set -eu',
    'case $(uname -m) in' +
      ` x86_64) a=amd64 h=${amd64};;` +
      ` aarch64) a=arm64 h=${arm64};;` +
      ' *) echo "Not installed: there is no node agent for $(uname -m)." >&2; exit 1;; esac',
    // Not /tmp: programs often may not run there.
    'd=$(mktemp -d /root/exponetdb-node.XXXXXX)',
    'trap "rm -rf $d" EXIT',
    'trap "exit 1" HUP INT QUIT TERM',
    'cd "$d"',
    `n=${name} m=${name}.manifest.json`,
    'for f in $n-linux-$a.tar.gz $m $m.sig; do' +
      ` u=${DOWNLOADS}/node-agent%40${version}/$f;` +
      // At most 100 to 200 MB (the unit differs between shells): whoever answers cannot fill the disk.
      ' (ulimit -f 200000; if command -v curl >/dev/null;' +
      ' then curl -fsSL --proto-redir =https --connect-timeout 20 --max-time 900 -o $f $u;' +
      ' else wget -q -T 60 -t 3 -O $f $u; fi)' +
      ' || { echo "Not installed: $u could not be downloaded." >&2; exit 1; }; done',
    // "*" and not a second space: a page or a chat may turn two spaces into one.
    `printf "%s *%s\\n" $h $n-linux-$a.tar.gz ${manifest} $m ${signature} $m.sig | sha256sum -c - >/dev/null` +
      ' || { echo "Not installed: this download is not the release that ExponetDB named." >&2; exit 1; }',
    'tar -xzf $n-linux-$a.tar.gz --no-same-owner',
    `$n-linux-$a/exponetdb-node-helper-${version}-linux-$a setup "$@"`,
  ].join('; ')
  return `sudo sh -c '${script}' setup`
}

/** What a person is told about the line: it, or why there is none. */
export async function agentSetup(offered: OfferedAgentRelease | undefined): Promise<AgentSetup> {
  try {
    const release = await offered?.()
    if (release === undefined) return { state: 'no_release', version: null, command: null }
    const { version, download } = release
    if (!VERSION.test(version)) return { state: 'unreadable', version: null, command: null }
    if (!newerVersion(version, LAST_WITHOUT_SETUP)) {
      return { state: 'too_old', version, command: null }
    }
    // The line serves both architectures; agents of the one that is there still update.
    if (download.amd64 === null || download.arm64 === null) {
      return { state: 'incomplete', version, command: null }
    }
    return { state: 'available', version, command: setupCommand(release) }
  } catch {
    // The rest of the answer does not depend on the image's release.
    return { state: 'unreadable', version: null, command: null }
  }
}
