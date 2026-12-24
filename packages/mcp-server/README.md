# React Native Performance MCP

Run the server with `npx -y @react-native-perf-mcp/mcp-server@alpha` in your MCP client. Use Node.js 22 or later with Android platform-tools. Open the target screen in a debuggable Hermes app connected to Metro.

Ask your agent to check performance. The `profile_scroll` tool measures Android frames and Hermes samples during the same swipes. Missing data is reported explicitly.

CLI example: `npx -y @react-native-perf-mcp/mcp-server@alpha profile scroll --package com.example.app --phase before --baseline feed`. After making a change, restore the same screen and repeat with `--phase after`.

[Setup, tools and measurement details](https://github.com/ismkerem/react-native-perf-mcp#readme)
