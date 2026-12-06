/**
 * requestContext — a per-request "actor" propagated via AsyncLocalStorage.
 *
 * The actor identifies who/what initiated an outbound MP/proxyAPI call:
 *   - `'user:<id>'`  set by the auth preHandler for a user-triggered request
 *   - `'task:<name>'` set by TaskRegistry when running a queued task
 *
 * `MpHttpClient` reads it via `currentActor()` and sends it as the
 * `X-Request-Actor` header alongside `X-Project-Id`, so external services can
 * attribute each call to the project + the user/process that made it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const actorContext = new AsyncLocalStorage<string>();

/** Run `fn` within an actor scope (use for task dispatch). */
export function runWithActor<T>(actor: string, fn: () => T): T {
  return actorContext.run(actor, fn);
}

/** Set the actor for the current async context (use in fastify preHandler —
 * the store propagates to the route handler's async continuations). */
export function setActor(actor: string): void {
  actorContext.enterWith(actor);
}

/** Current actor, or undefined when called outside any scoped context. */
export function currentActor(): string | undefined {
  return actorContext.getStore();
}
