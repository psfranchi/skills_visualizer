// Shared denylist of paths that may hold credentials. Pure: used by the server and by analysis.

/** Basenames that may hold credentials; never served even when the graph references them. */
export const SECRET_BEARING_FILE =
  /^(?:\.env(?:\..*)?|.*\.env|\.envrc|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.pgpass|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials.*|secrets\..*|.*\.(?:pem|key|p12|pfx|keystore|jks|ppk|tfvars|tfstate(?:\.backup)?))$/i;
/**
 * Agent / tool configs and client credential stores that may hold tokens, identified by their
 * parent folder (repo-local copies of `~/.claude/.credentials.json`, `~/.codex/auth.json`, …).
 */
export const SECRET_BEARING_CONFIG =
  /(?:^|\/)(?:\.claude\/settings(?:\.local)?\.json|\.claude\/\.credentials\.json|\.codex\/config\.toml|\.codex\/auth\.json|\.gemini\/settings\.json|\.gemini\/oauth_creds\.json|\.docker\/config\.json|\.kube\/config)$/i;
/** MCP configs (`mcp.json` / `.mcp.json`); only ever exposed re-serialized without secrets. */
export const MCP_CONFIG_FILE = /^\.?mcp\.json$/i;

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** True when the file may hold credentials and must never be served or packed. */
export function isSecretBearingPath(path: string): boolean {
  return SECRET_BEARING_FILE.test(basenameOf(path)) || SECRET_BEARING_CONFIG.test(path);
}

/** True for MCP config files, which are redacted rather than served raw. */
export function isMcpConfigPath(path: string): boolean {
  return MCP_CONFIG_FILE.test(basenameOf(path));
}
