import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * What the shipped systemd units let the programs of the node agent do. A unit that asks for more
 * still starts and still passes `systemd-analyze verify`, so nothing else fails when a limit goes.
 * Here every line that is not mere timing has to be the expected one: a change of a limit is made
 * in two places and shows in the review. That the limits hold on a host is tested by
 * `apps/server/test/agent-capabilities.host.test.ts`.
 */
const UNITS = new URL('../../agent/node/packaging/systemd/', import.meta.url)

/** Lines that say when a program starts, stops or starts again, never what it may do. */
const TIMING = /^(Type|Restart|RestartSec|RestartPreventExitStatus|RemainAfterExit|Timeout\w+Sec)=/

/** Lines of the other sections that say what a unit waits for or belongs to. */
const ORDER =
  /^(Description|Documentation|After|Before|Wants|Requires|PartOf|WantedBy|Conflicts|DefaultDependencies|RequiresMountsFor|StartLimit\w+|Condition\w+)=/

/**
 * The lines that are neither timing nor order, sorted. Another section can loosen a limit too:
 * `JoinsNamespaceOf=` shares the network and `/tmp` of another unit.
 */
function limits(text: string): string[] {
  let section = ''
  const out: string[] = []
  for (const line of text.split('\n').map((l) => l.trim())) {
    if (line.startsWith('[')) {
      section = line
      continue
    }
    if (/^([#;]|$)/.test(line)) continue
    const harmless = /^\[(Service|Socket)\]$/.test(section) ? TIMING : ORDER
    // A line that goes on in the next one would hide what stands there.
    if (!harmless.test(line) || line.endsWith('\\')) out.push(line)
  }
  return out.sort()
}

/** Every unit but the settle step, which runs once before the others. */
const SANDBOX = [
  'LockPersonality=yes',
  'MemoryDenyWriteExecute=yes',
  'NoNewPrivileges=yes',
  'PrivateDevices=yes',
  'PrivateTmp=yes',
  'ProtectControlGroups=yes',
  'ProtectHome=yes',
  'ProtectKernelModules=yes',
  'ProtectKernelTunables=yes',
  'ProtectSystem=strict',
  'RestrictNamespaces=yes',
  'RestrictRealtime=yes',
  'RestrictSUIDSGID=yes',
  'SystemCallArchitectures=native',
  'SystemCallErrorNumber=EPERM',
  'SystemCallFilter=@system-service',
]

const EXPECTED: Record<string, readonly string[]> = {
  // Reaches the network, so it holds nothing: its own user, no capability, no path to write but its state.
  'exponetdb-node.service': [
    ...SANDBOX,
    'AmbientCapabilities=',
    'CapabilityBoundingSet=',
    'ExecStart=/usr/bin/exponetdb-node run --config /etc/exponetdb-node/config.json',
    'Group=exponetdb-node',
    'LimitCORE=0',
    'MemoryMax=512M',
    'ProtectHostname=yes',
    'ProtectKernelLogs=yes',
    'ProtectProc=invisible',
    'RemoveIPC=yes',
    'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
    'StateDirectory=exponetdb-node',
    'StateDirectoryMode=0700',
    'SystemCallFilter=adjtimex',
    'TasksMax=128',
    'UMask=0077',
    'User=exponetdb-node',
  ],
  // Root, so it has no network, four capabilities for files, and named paths to write.
  'exponetdb-node-helper.service': [
    ...SANDBOX,
    'CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH CAP_FOWNER',
    'ExecStart=/usr/sbin/exponetdb-node-helper serve --config /etc/exponetdb-node/config.json',
    'LimitCORE=0',
    'MemoryMax=1G',
    'PrivateNetwork=yes',
    'ProtectHostname=yes',
    'ProtectKernelLogs=yes',
    'ReadWritePaths=-/usr/lib/exponetdb-node -/var/lib/exponetdb-node-update',
    'ReadWritePaths=/etc/postgresql /etc/exponetdb-node -/var/lib/exponetdb-node-engine',
    'RestrictAddressFamilies=AF_UNIX',
    'StateDirectory=exponetdb-node-helper',
    'StateDirectoryMode=0700',
    'SystemCallFilter=adjtimex',
    'TasksMax=64',
  ],
  // Only root and the group of the agent reach the helper.
  'exponetdb-node-helper.socket': [
    'Accept=no',
    'DirectoryMode=0755',
    'ListenStream=/run/exponetdb-node/helper.sock',
    'RemoveOnStop=yes',
    'SocketGroup=exponetdb-node',
    'SocketMode=0660',
    'SocketUser=root',
  ],
  'exponetdb-node-update-guard.service': [
    ...SANDBOX,
    'ExecStart=/usr/lib/exponetdb-node/guard/exponetdb-node-helper update-guard',
    'LimitCORE=0',
    'MemoryMax=256M',
    'PrivateNetwork=yes',
    'ReadWritePaths=/usr/lib/exponetdb-node /var/lib/exponetdb-node-update',
    'RestrictAddressFamilies=AF_UNIX',
    'TasksMax=64',
  ],
  'exponetdb-node-update-settle.service': [
    'ExecStart=/usr/lib/exponetdb-node/guard/exponetdb-node-helper update-settle',
    'LimitCORE=0',
    'NoNewPrivileges=yes',
    'PrivateNetwork=yes',
    'ProtectHome=yes',
    'ProtectSystem=strict',
    'ReadWritePaths=/usr/lib/exponetdb-node /var/lib/exponetdb-node-update',
    'RestrictAddressFamilies=AF_UNIX',
  ],
}

describe('the systemd units of the node agent', () => {
  it('are the known ones, without a drop-in beside them', () => {
    expect(readdirSync(UNITS).sort()).toEqual(Object.keys(EXPECTED).sort())
  })

  it.each(Object.entries(EXPECTED))(
    '%s allows its program what is listed, no more',
    (name, lines) => {
      expect(limits(readFileSync(new URL(name, UNITS), 'utf8'))).toEqual([...lines].sort())
    },
  )

  it('notice a limit that is gone, weaker, reset by a later line or added by another word', () => {
    const unit =
      '[Unit]\nAfter=x\n[Service]\nType=simple\n# note\nNoNewPrivileges=yes\nTimeoutStopSec=30s\n'
    expect(limits(unit)).toEqual(['NoNewPrivileges=yes'])
    expect(limits(unit.replace('=yes', '=no'))).toEqual(['NoNewPrivileges=no'])
    expect(limits(`${unit}NoNewPrivileges=\nEnvironmentFile=/tmp/x\n`)).toEqual([
      'EnvironmentFile=/tmp/x',
      'NoNewPrivileges=',
      'NoNewPrivileges=yes',
    ])
    expect(limits(unit.replace('After=x', 'JoinsNamespaceOf=x.service'))).toContain(
      'JoinsNamespaceOf=x.service',
    )
    expect(limits(unit.replace('30s', '30s \\'))).toContain('TimeoutStopSec=30s \\')
  })
})
