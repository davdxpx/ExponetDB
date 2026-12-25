/**
 * Words of the infrastructure pages that other pages can show too: the state of a node, the label
 * of an endpoint, and what `features/infrastructure/parts.tsx` says, because other pages load that
 * module. They stay in the shell's chunk; everything else of those pages loads with them
 * (`infrastructure.ts`, `../chunks.ts`).
 */
export const infrastructureSharedMessages = {
  'infra.expiry.expired': 'Expired {time}',
  'infra.expiry.soon': 'Expires soon: {time}',
  'infra.expiry.valid': 'Valid until {time}',
  'infra.expiry.not_yet': 'Not valid yet; valid until {time}',
  'infra.expiry.unknown': 'Validity not known',
  'infra.cluster.endpoints.label': 'Label',
  'infra.node.state.active': 'Active',
  'infra.node.state.degraded': 'Degraded',
  'infra.node.state.offline': 'Offline: no heartbeat within 60 s',
  'infra.node.state.revoked': 'Revoked',
  'infra.node.state.unknown': 'State not known',
  'infra.node.state.pending_enrollment': 'Enrolled, not bound yet',
  'infra.node.state.decommissioned': 'Decommissioned',
  'infra.node.state.binding_failed': 'Binding failed',
  'infra.node.skew.notReported': 'Not reported',
  'infra.node.skew.value': '{ms} ms',
  'infra.node.skew.beyond': '(beyond the 30 s jobs tolerate)',
} as const satisfies Readonly<Record<string, string>>
