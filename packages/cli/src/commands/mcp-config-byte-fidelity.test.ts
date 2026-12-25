import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALL_EDITOR_IDS,
  CHAIN_VERSION_SENTINEL,
  type EditorId,
  type EditorMcpTarget,
  userMcpTarget,
} from './editors.ts';
import { removeOwnMcpEntry } from './mcp-config-removal.ts';
import { writeEditorMcpConfig } from './mcp-config-write.ts';

const SETTINGS_FILES: Record<EditorId, string> = {
  claude: `{
  "firstStartVersion": "2.1.358",
  "seenNotifications": {},
  "migrationVersion": 15,
  "projects": {
    "/home/user/project": {
      "allowedTools": [
        "Bash(git status:*)"
      ],
      "hasTrustDialogAccepted": true,
      "lastCost": 1.2300000000000002
    }
  },
  "mcpServers": {
    "linear": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "mcp-linear"
      ],
      "env": {}
    }
  }
}
`,
  'claude-desktop': `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": [
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "/Users/username/Desktop"
      ]
    }
  }
}
`,
  cursor: `{
  "mcpServers": {
    "server-name": {
      "command": "npx",
      "args": ["-y", "mcp-server"],
      "env": {
        "API_KEY": "value"
      }
    }
  }
}
`,
  codex: `model = "gpt-5.5-codex"   # default

[mcp_servers.linear]
command = "npx"
args = ["-y", "mcp-linear"]

[mcp_servers.linear.env]
LINEAR_KEY = "example"

[projects."/home/user/project"]
trust_level = "trusted"
`,
  copilot: `{
  "mcpServers": {
    "linear": {
      "tools": [
        "*"
      ],
      "type": "local",
      "command": "npx",
      "args": [
        "-y",
        "mcp-linear"
      ]
    }
  }
}
`,
  opencode: `{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "filesystem": {
      "type": "local",
      "command": [
        "npx",
        "-y",
        "mcp-filesystem"
      ]
    },
    "linear": { "type": "remote", "url": "https://mcp.example.test/linear", "enabled": false }, // disabled
  },
}`,
  openclaw: `{
  "gateway": {
    "mode": "local"
  },
  "mcp": {
    "servers": {
      "linear": {
        "command": "npx",
        "args": [
          "-y",
          "mcp-linear"
        ]
      }
    }
  }
}
`,
  pi: `{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp@1.6.0"]
    }
  }
}
`,
  antigravity: `{
  "mcpServers": {
    "my-remote-server": {
      "serverUrl": "https://api.example.com/mcp/",
      "headers": {
        "Authorization": "Bearer YOUR_API_TOKEN"
      },
      "timeoutSeconds": 600
    }
  }
}
`,
  'lm-studio': `{
  "mcpServers": {
    "hf-mcp-server": {
      "url": "https://huggingface.co/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_HF_TOKEN>"
      }
    }
  }
}`,
  hermes: `# =============================================================================
# Model
# =============================================================================
model:
  default:   "anthropic/claude-sonnet-5"    # default
  provider: "auto"
terminal:
  env_passthrough: [PATH,   HOME, LANG]
# discord:
#   auto_thread: true
discord:
  free_response_channels:
    - 284102345871466496
  channel_prompts:
    876543210987654321: |
      Reply in one sentence.
mcp_servers:
    linear:
        command: npx
        args: ["-y", "mcp-linear"]
        env:
            LINEAR_KEY: "example-key"   # team key

# browser:
#   inactivity_timeout: 120
file_mode: 0755
`,
};

const withMixedLineEnds = (text: string) => {
  const lines = text.split('\n');
  return lines
    .map((line, index) => (index % 3 === 0 && index < lines.length - 1 ? `${line}\r` : line))
    .join('\n');
};

const FORMS: Record<string, (text: string) => string> = {
  'as written': (text) => text,
  'with Windows line ends': (text) => text.replaceAll('\n', '\r\n'),
  'with mixed line ends': withMixedLineEnds,
  'with a byte order mark': (text) => `\uFEFF${text}`,
  'without a newline at the end': (text) => text.trimEnd(),
};

function sharedEnds(before: string, after: string): number {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && before.at(-1 - end) === after.at(-1 - end)) end += 1;
  return start + end;
}

describe("a tool's own settings file", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const cases = ALL_EDITOR_IDS.flatMap((id) =>
    Object.keys(FORMS).map((form) => [id, form] as const),
  );

  it.each(cases)(
    '%s, %s: connecting and changing touch only our entry, and disconnecting restores the file',
    (id, form) => {
      dir = mkdtempSync(join(tmpdir(), 'ok-byte-fidelity-'));
      const configPath = join(dir, 'home', 'settings');
      mkdirSync(dirname(configPath));
      const target: EditorMcpTarget = {
        ...userMcpTarget(id),
        configPath: () => configPath,
        detectPath: () => dirname(configPath),
      };
      const connect = (replaceEntry: boolean) =>
        writeEditorMcpConfig(target, '', {
          mode: 'published',
          platformName: 'linux',
          skipAvailabilityCheck: true,
          replaceEntry,
        }).action;
      const read = () => readFileSync(configPath, 'utf-8');
      const original = FORMS[form]?.(SETTINGS_FILES[id]) ?? '';
      writeFileSync(configPath, original);

      expect(connect(true)).toBe('written');
      const connected = read();
      expect(connected.length).toBeGreaterThan(original.length);
      expect(sharedEnds(original, connected)).toBe(original.length);

      for (const replaceEntry of [false, true]) {
        const older = connected.replace(CHAIN_VERSION_SENTINEL, '# ok-mcp-v2');
        expect(older).not.toBe(connected);
        writeFileSync(configPath, older);
        expect(connect(replaceEntry)).toBe('overwritten');
        expect(read()).toBe(connected);
      }

      expect(removeOwnMcpEntry(target, '').kind).toBe('removed');
      expect(read()).toBe(original);
    },
  );
});
