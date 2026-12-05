import type { User, UserRole } from '../../../shared/src/index.js'
import { HttpError } from './errors.js'

/** Tenant administrators can manage tenant roles. Platform owners manage owner identities. */
export function assertCanManageUser(
  actor: Pick<User, 'role'>,
  currentRole?: UserRole,
  requestedRole?: UserRole
): void {
  if (actor.role !== 'owner' && (currentRole === 'owner' || requestedRole === 'owner')) {
    throw new HttpError(403, 'Platform owner access required to manage an owner.')
  }
}
