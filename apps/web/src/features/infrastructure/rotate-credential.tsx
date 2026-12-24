import type { AccessRole, Cluster } from '@exponetdb/sdk/operations'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { CreatePlanButton } from '../plans/create-plan-button.tsx'

/**
 * "Rotate" beside one of ExponetDB's own roles on a cluster a node agent
 * manages: a plan (`planCredentialRotation`, `registry.manage`) in which the
 * worker generates the new password, sets its verifier through the node and
 * logs in with it. Nobody sees the password and the page sends none, so
 * creating the plan changes nothing and asks nothing first (approval-ux P5):
 * the plan's review page names the role and the tier, and its Apply dialog is
 * the confirmation. Offered for an active agent-managed cluster only (an
 * external cluster's password is submitted by a person on the credentials
 * page).
 */
export function RotateCredential(props: {
  readonly cluster: Cluster
  readonly role: AccessRole
  readonly tier: 'prod' | 'nonprod'
}): ReactNode {
  const allowed = holdsForAll(useMe(), 'registry.manage')
  const { client } = useApi()
  if (!allowed || props.cluster.managementMode !== 'agent' || props.cluster.state !== 'active') {
    return null
  }
  return (
    <CreatePlanButton
      variant="text"
      label={t('infra.credential.rotate')}
      aria-label={t('infra.credential.rotate.label', { role: props.role })}
      data-tier={props.tier}
      create={() =>
        client.operation('planCredentialRotation', {
          params: { clusterId: props.cluster.id, role: props.role },
          body: {},
        })
      }
    />
  )
}
