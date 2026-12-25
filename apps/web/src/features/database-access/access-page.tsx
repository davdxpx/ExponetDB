import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { DiagnosticsFrame } from '../connections/page-frame.tsx'
import { AllRoles } from './all-roles.tsx'
import { OneRelation } from './one-relation.tsx'
import { OneRole } from './one-role.tsx'
import type { AccessSearch } from './search.ts'

/**
 * `/t/<product>/<project>/<environment>/access`: who can read or change what in the database of
 * this target, by which way, and what is not known
 * ([database-access.md](../../../../../exponetdb-docs/03-database-model/database-access.md)).
 * What stands out comes first. The page only shows what the catalog says; it changes nothing.
 */
export function DatabaseAccessPage({ search }: { readonly search: AccessSearch }): ReactNode {
  return (
    <DiagnosticsFrame section="access" description={t('dbAccess.description')}>
      <div className="flex min-w-0 flex-col gap-8">
        {search.role !== undefined ? (
          <OneRole key={search.role} role={search.role} />
        ) : search.relation !== undefined ? (
          <OneRelation key={search.relation} name={search.relation} />
        ) : (
          <AllRoles />
        )}
      </div>
    </DiagnosticsFrame>
  )
}
