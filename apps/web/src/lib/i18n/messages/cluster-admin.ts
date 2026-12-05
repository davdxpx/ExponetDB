/**
 * Messages of a cluster's administration plans (`src/features/infrastructure/cluster-admin.tsx`):
 * the declared memory limit (OD-68) and the adoption by the node agent (OD-54).
 */
export const clusterAdminMessages = {
  'clusterAdmin.title': 'Administration',
  'clusterAdmin.description':
    'Declarations and changes of how ExponetDB manages this cluster. Each needs production authority whatever the cluster’s tier.',
  'clusterAdmin.retired': 'A retired cluster has nothing left to administer.',
  'clusterAdmin.notPermitted': 'Needs the permission {permission} for production.',
  'clusterAdmin.plan': 'Create plan',
  'clusterAdmin.memory.title': 'Memory limit',
  'clusterAdmin.memory.description':
    'Whether PostgreSQL runs under a memory limit. With one, a read that exhausts memory ends one backend with an error instead of restarting the cluster; data reads by agents rely on it.',
  'clusterAdmin.memory.declare': 'Declare memory limit',
  'clusterAdmin.memory.dialog': 'Declare the memory limit',
  'clusterAdmin.memory.body':
    'Declare what is true on the host; ExponetDB does not change the host. The plan opens for review; nothing changes until it is applied.',
  'clusterAdmin.memory.field': 'PostgreSQL runs with',
  'clusterAdmin.memory.unchosen': 'Choose what is true on the host',
  'clusterAdmin.memory.choose': 'Choose what is true on the host.',
  'clusterAdmin.memory.current':
    'This page cannot read the value declared today. Declaring the same value again is refused as no change.',
  'clusterAdmin.memory.declared':
    'Declared today: {value}. Declaring the same value again is refused as no change.',
  'clusterAdmin.memory.never': 'No memory limit is declared for this cluster yet.',
  'clusterAdmin.memory.cgroup': 'A memory limit on the service',
  'clusterAdmin.memory.overcommit': 'Strict overcommit on the host',
  'clusterAdmin.memory.none': 'No memory limit',
  'clusterAdmin.memory.cgroup.hint':
    'The PostgreSQL service runs under a limit such as systemd MemoryMax or a container limit.',
  'clusterAdmin.memory.overcommit.hint': 'The host runs vm.overcommit_memory=2.',
  'clusterAdmin.memory.none.hint':
    'Neither applies: an exhausting read can make the kernel end PostgreSQL and the cluster restarts.',
  'clusterAdmin.adopt.title': 'Node agent',
  'clusterAdmin.adopt.description':
    'This cluster is external: ExponetDB reaches it over the network only. Adopting it lets the node agent of its server manage it. Targets keep their placement and identity.',
  'clusterAdmin.adopt': 'Adopt with the node agent',
  'clusterAdmin.adopt.dialog': 'Adopt the cluster with the node agent',
  'clusterAdmin.adopt.body':
    'The node must be enrolled, online and report this cluster’s system identifier exactly once; this is checked when the plan is made and again when it is applied.',
  'clusterAdmin.adopt.node': 'Node',
  'clusterAdmin.adopt.node.any': 'The node of the cluster’s server',
  'clusterAdmin.adopt.node.hint':
    'Leave this to let ExponetDB find the node that serves the cluster’s server.',
  'clusterAdmin.adopt.node.unread':
    'The nodes could not be read; ExponetDB can still find the node when it plans.',
  'clusterAdmin.adopt.acknowledge':
    'The cluster becomes agent-managed for good; there is no way back to external.',
  'clusterAdmin.adopt.acknowledge.missing': 'Confirm that the adoption cannot be undone.',
} as const satisfies Readonly<Record<string, string>>
