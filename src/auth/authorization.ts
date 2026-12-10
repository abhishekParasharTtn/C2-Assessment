/**
 * Authorization service: the single place that decides which documents a team may see.
 *
 * Rules (from the assessment):
 *   hr      -> documents tagged hr and all
 *   finance -> documents tagged finance and all
 *   general -> documents tagged all only
 *
 * Everything here is plain server-side code. Nothing is derived from a question, a prompt,
 * an LLM response or a client-supplied field: callers pass an AuthContext produced by
 * API-key authentication, and any unknown value fails closed (no access).
 */

export const TEAMS = ['hr', 'finance', 'general'] as const;
export type Team = (typeof TEAMS)[number];

export const DOCUMENT_TEAMS = ['hr', 'finance', 'all'] as const;
export type DocumentTeam = (typeof DOCUMENT_TEAMS)[number];

declare const authContextBrand: unique symbol;

/**
 * The authenticated caller. The brand makes it impossible to pass a plain object or a bare
 * team string where a context is required, so the only way to obtain one is
 * `createAuthContext`, which only the authentication code calls.
 */
export interface AuthContext {
  readonly [authContextBrand]: true;
  readonly team: Team;
  readonly keyId: string;
  readonly clientId: string;
}

export function createAuthContext(params: {
  team: Team;
  keyId: string;
  clientId: string;
}): AuthContext {
  return Object.freeze({ ...params }) as AuthContext;
}

const ACCESS_MATRIX: Readonly<Record<Team, readonly DocumentTeam[]>> = Object.freeze({
  hr: Object.freeze(['hr', 'all'] as const),
  finance: Object.freeze(['finance', 'all'] as const),
  general: Object.freeze(['all'] as const),
});

/** Parses an untrusted string into a Team, or null if it is not exactly a known team. */
export function parseTeam(value: unknown): Team | null {
  return typeof value === 'string' && (TEAMS as readonly string[]).includes(value)
    ? (value as Team)
    : null;
}

export function parseDocumentTeam(value: unknown): DocumentTeam | null {
  return typeof value === 'string' && (DOCUMENT_TEAMS as readonly string[]).includes(value)
    ? (value as DocumentTeam)
    : null;
}

/** Document tags the caller may see. Used to build the SQL filter (`team = ANY($n)`). */
export function allowedDocumentTeams(auth: AuthContext): readonly DocumentTeam[] {
  return Object.hasOwn(ACCESS_MATRIX, auth.team) ? ACCESS_MATRIX[auth.team] : [];
}

/** True only for a known document tag that the caller's team is allowed to read. */
export function canAccessDocument(auth: AuthContext, documentTeam: unknown): boolean {
  const tag = parseDocumentTeam(documentTeam);
  return tag !== null && allowedDocumentTeams(auth).includes(tag);
}

export class AuthorizationError extends Error {
  constructor() {
    // Deliberately carries no document identifiers or content.
    super('authorization invariant violated');
    this.name = 'AuthorizationError';
  }
}

/**
 * Defence in depth after every database read: the SQL already filters by team, and this
 * fails closed (throws) if a row for a forbidden document ever reaches application code.
 */
export function assertAccessible<T extends { team: unknown }>(
  auth: AuthContext,
  rows: readonly T[],
): void {
  for (const row of rows) {
    if (!canAccessDocument(auth, row.team)) throw new AuthorizationError();
  }
}
