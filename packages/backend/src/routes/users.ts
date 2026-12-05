import { Router } from 'express'
import {
  CreateUserRequestSchema,
  ResetPasswordRequestSchema,
  UpdateUserRequestSchema,
  User,
} from '../../../shared/src/index.js'
import { assertCanManageUser } from '../lib/userGuards.js'
import { HttpError } from '../lib/errors.js'
import { db } from '../db/client.js'
import { asyncHandler, parseBody } from '../lib/http.js'
import { hashPassword } from '../lib/password.js'
import { apiKeyRepository } from '../repositories/apiKeyRepository.js'
import { auditRepository } from '../repositories/auditRepository.js'
import { userRepository } from '../repositories/userRepository.js'
import { toApiUser } from '../services/authService.js'

function requireParam(value: string | string[] | undefined, label: string) {
  const id = Array.isArray(value) ? value[0] : value
  if (!id) throw new HttpError(400, `${label} is required.`)
  return id
}

export function createUsersRouter() {
  const router = Router()

  // A user in another tenant must look like it doesn't exist (404, not 403).
  function requireUserInTenant(id: string, tenantId: string) {
    const existing = userRepository.getById(id)
    if (!existing || existing.tenantId !== tenantId) {
      throw new HttpError(404, 'User not found.')
    }
    return existing
  }

  router.get('/', (_request, response) => {
    const current = response.locals.user as User
    response.json({
      items: userRepository.list(current.tenantId).map(toApiUser),
    })
  })

  router.post(
    '/',
    asyncHandler((request, response) => {
      const current = response.locals.user as User
      const input = parseBody(CreateUserRequestSchema, request.body)
      assertCanManageUser(current, undefined, input.role)
      if (userRepository.getByEmail(input.email)) {
        throw new HttpError(409, 'A user with that email already exists.')
      }
      const user = userRepository.create({
        email: input.email,
        displayName: input.displayName ?? null,
        passwordHash: hashPassword(input.password),
        role: input.role,
        tenantId: current.tenantId,
      })
      response.status(201).json({ user: toApiUser(user) })
    })
  )

  router.patch(
    '/:id',
    asyncHandler((request, response) => {
      const current = response.locals.user as User
      const id = requireParam(request.params.id, 'User id')
      const existing = requireUserInTenant(id, current.tenantId)

      const input = parseBody(UpdateUserRequestSchema, request.body)
      assertCanManageUser(current, existing.role, input.role)
      // Don't let the tenant's last admin be demoted out of existence.
      if (
        input.role === 'member' &&
        existing.role === 'admin' &&
        userRepository.countAdmins(current.tenantId) <= 1
      ) {
        throw new HttpError(400, 'Cannot demote the last administrator.')
      }
      const user = userRepository.update(id, input)
      response.json({ user: toApiUser(user!) })
    })
  )

  router.post(
    '/:id/password',
    asyncHandler((request, response) => {
      const current = response.locals.user as User
      const id = requireParam(request.params.id, 'User id')
      const existing = requireUserInTenant(id, current.tenantId)
      assertCanManageUser(current, existing.role)
      const input = parseBody(ResetPasswordRequestSchema, request.body)
      db.transaction(() => {
        userRepository.replacePassword(id, hashPassword(input.password))
        const apiKeysRevoked = apiKeyRepository.removeAllForUser(id)
        auditRepository.record({
          actor: current.id,
          action: 'user.password_reset_by_admin',
          tenantId: existing.tenantId,
          detail: { userId: id, apiKeysRevoked },
        })
      })()
      response.status(204).end()
    })
  )

  router.delete(
    '/:id',
    asyncHandler((request, response) => {
      const current = response.locals.user as User
      const id = requireParam(request.params.id, 'User id')
      const existing = requireUserInTenant(id, current.tenantId)

      assertCanManageUser(current, existing.role)
      if (current.id === id) {
        throw new HttpError(400, 'You cannot delete your own account.')
      }
      if (
        existing.role === 'admin' &&
        userRepository.countAdmins(current.tenantId) <= 1
      ) {
        throw new HttpError(400, 'Cannot delete the last administrator.')
      }
      userRepository.remove(id)
      response.status(204).end()
    })
  )

  return router
}
