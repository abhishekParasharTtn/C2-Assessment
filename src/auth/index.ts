export {
  DOCUMENT_TEAMS,
  TEAMS,
  AuthorizationError,
  allowedDocumentTeams,
  assertAccessible,
  canAccessDocument,
  createAuthContext,
  parseDocumentTeam,
  parseTeam,
  type AuthContext,
  type DocumentTeam,
  type Team,
} from './authorization.js';
export { API_KEY_PREFIX, generateApiKey, hashApiKey, isWellFormedApiKey } from './api-key.js';
export { authenticateApiKey } from './authenticate.js';
export {
  PgApiKeyStore,
  issueApiKey,
  revokeApiKey,
  type ApiKeyRecord,
  type ApiKeyStore,
  type IssuedApiKey,
} from './key-store.js';
export {
  API_KEY_HEADER,
  getAuthContext,
  requireApiKey,
  type CredentialSource,
} from './middleware.js';
