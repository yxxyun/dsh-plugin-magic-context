/**
 * A detached Session fixture for DSH 0.3.0.
 *
 * DSH 0.3.0 removed the `Session.create()` / `SessionStore.create()` factories
 * (`upgrade-guide/v0.2.3-alpha.3/session-construction-data`): a Session is now built
 * from Session DATA, which `ctx.sessionData` creates and `ctx.sessions.prepare()` wraps.
 * These unit-level specs only need "a Session I can append to and read the surface of",
 * with no store, no persistence backend and no Agent — so they build the data directly:
 *
 *   - `buildSessionHeader` + `checkSessionLog` produce the validated log the data layer
 *     takes (the same pair `PersistedSessionDataService.createData` calls);
 *   - `ArraySessionData` is the in-memory data implementation;
 *   - `Session.fromData(data, { mode: 'create' })` is the supported constructor.
 *
 * The data layer delegates Session STATE reads to its service, and these specs never
 * register state, so the service is a two-method stub rather than a mounted plugin.
 * Anything that needs real state must mount `PersistedSessionDataService` instead.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { buildSessionHeader, checkSessionLog, SessionId } from '@deepseek-ai/dsh-session'

/** The only two members the data layer calls on its service for an unregistered state. */
const NO_STATE = {
  getState: () => undefined,
  getStates: () => ({}),
} as unknown as SessionDataService

/** Build a detached, writable Session with no store, persistence or Agent behind it. */
export function newSession(id: string): Session {
  const sessionId = SessionId(id)
  const header = buildSessionHeader(sessionId, {})
  const log = checkSessionLog(sessionId, header, [], 0, 'snapshot')
  return Session.fromData(new ArraySessionData(log, NO_STATE), { mode: 'create' })
}

/**
 * Create and PUBLISH a Session through the running services.
 *
 * `SessionStore.create()` is gone (`upgrade-guide/v0.2.3-alpha.3/session-construction-data`):
 * a Session is built from data that `ctx.sessionData` creates, wrapped by
 * `ctx.sessions.prepare()`, and — because `Session.append()` refuses to write before
 * `session/created` completes — entered and announced. The services are read inside
 * `ctx.inject`, since DSH 0.3.0 no longer resolves them from an un-injected context.
 */
export function announceSession(ctx: Context, id: string): Promise<Session> {
  return new Promise((resolve, reject) => {
    ctx.inject(['sessionData', 'sessions'], service => {
      void (async () => {
        try {
          const data = await service.sessionData.create(SessionId(id), {})
          const session = service.sessions.prepare(data, { mode: 'create' })
          service.sessions.enter(session)
          service.sessions.announce(session)
          resolve(session)
        } catch (error) {
          reject(error as Error)
        }
      })()
    })
  })
}
