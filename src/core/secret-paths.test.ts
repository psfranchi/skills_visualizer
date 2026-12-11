import { describe, expect, it } from 'vitest';
import { isMcpConfigPath, isSecretBearingPath } from './secret-paths';

describe('isSecretBearingPath', () => {
  it.each([
    ['.env', true],
    ['config/.env.local', true],
    ['deploy/prod.env', true],
    ['keys/id_ed25519', true],
    ['certs/server.pem', true],
    ['.claude/settings.local.json', true],
    ['nested/.codex/config.toml', true],
    ['.claude/.credentials.json', true],
    ['pkg/.claude/.credentials.json', true],
    ['.codex/auth.json', true],
    ['.gemini/oauth_creds.json', true],
    ['docs/auth.json', false],
    ['.claude/skills/x/SKILL.md', false],
    ['AGENTS.md', false],
    ['environment.md', false],
  ])('%s -> %s', (path, expected) => {
    expect(isSecretBearingPath(path)).toBe(expected);
  });
});

describe('isMcpConfigPath', () => {
  it.each([
    ['.mcp.json', true],
    ['.cursor/mcp.json', true],
    ['MCP.JSON', true],
    ['mcp.jsonc', false],
    ['docs/mcp.md', false],
  ])('%s -> %s', (path, expected) => {
    expect(isMcpConfigPath(path)).toBe(expected);
  });
});
