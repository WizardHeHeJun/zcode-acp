# ZCode ACP Plugin for Cindy

A Cyndy execution engine (`harnesses`) plugin that bridges your locally installed **ZCode CLI** (`zcode.cjs app-server`) to standard **ACP v1** so ZCode can run directly in Cindy and Cindy Orca teams.

## Features

- Zero-dependency Node.js ACQ v1 bridge backed by ZCode's native `app-server` stdio protocol
- Supports streaming text & reasoning chunks, tool call lifecycle updates, permission confirmation bridging, session load/resume, mode switching, model & thinking-level switching, and MCP server forwarding
- Automatic discovery of local ZCode installation (`zcode.cjs`), built-in/personal provider config, and standalone Node.js runtime
- Light/Dark adaptive settings page with live status detection and CLI login guidance

## Requirements

- [ZCode](https://zcode.z.ai) installed locally + Node.js 18+
- Cindy `>= 0.1.148`
- One-time CLI login if ZCode Desktop credentials are isolated by OS safeStorage:
  ```sh
  node <path-to-zcode.cjs> login bigmodel   # or: login zai
  ```
