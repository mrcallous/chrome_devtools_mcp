# Chrome DevTools MCP bridge for Codex on Windows

The bridge keeps one `chrome-devtools-mcp` process running across Codex sessions. Each session starts `shim.mjs` over stdio. The shims authenticate to the same local Windows named pipe, and `daemon.mjs` starts one backend with `--autoConnect --categoryExtensions --no-usage-statistics`. The daemon negotiates one upstream MCP session and handles each client's handshake, request IDs, cancellation, and progress tokens separately.

Chrome prompts for consent when the backend first connects to the running browser. A new Codex session can reuse that connection while it is alive. Restarting Chrome or the daemon, or losing the CDP connection, can require consent again. MCP initialization and `tools/list` do not attach to Chrome.

## Install

Use Node.js 24 and install the `chrome-devtools-mcp` npm package under `%USERPROFILE%\.codex\mcp\chrome-devtools`. Version 1.13.0 was used for verification. Place these files at `%USERPROFILE%\.codex\mcp-bridge\chrome-devtools-bridge` so the daemon can locate the package. Open Chrome 144 or later and enable remote debugging at `chrome://inspect/#remote-debugging`.

Run the following once from the bridge directory in PowerShell, using the same Node executable that Codex will launch. Keep the generated `pipe.key` private and leave it in place between sessions.

```powershell
node -e "require('node:fs').writeFileSync('pipe.key', require('node:crypto').randomBytes(32), {flag:'wx'})"
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls .\pipe.key /inheritance:r /grant:r "*${sid}:(F)" '*S-1-5-18:(F)' '*S-1-5-32-544:(F)'
```

Back up `%USERPROFILE%\.codex\config.toml` and set the following paths for your installation. Open a new Codex session after saving.

```toml
[mcp_servers.chrome-devtools]
command = 'C:\path\to\node.exe'
args = ['C:\Users\YOUR-NAME\.codex\mcp-bridge\chrome-devtools-bridge\shim.mjs']
```

Run `codex mcp get chrome-devtools --json` to check the config. `node shim.mjs --status` reports the daemon PID, backend PID, and initialized client count. `node shim.mjs --stop` disconnects the shims and stops the daemon and its backend. A new shim starts the daemon again when needed. To uninstall, stop the daemon and restore the previous Codex configuration before removing the bridge directory.

All sessions share browser state, including the selected page. Coordinate concurrent browser work and pass explicit page IDs where the tool supports them. The bridge advertises no upstream client roots, so the backend applies its usual no-roots filesystem restrictions. Only share the bridge with clients you trust to access the active Chrome profile.
