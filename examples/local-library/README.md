# Scoped local library over MCP

This optional example searches a single trusted directory of UTF-8 Markdown, plain text and CSV notes. It runs over stdio, reads on demand, opens no network listener and creates no index files. The web application has no library panel or additional dependencies.

## Try it

1. Use Python 3.11 or newer. Create a dedicated folder and put a small text file in it, for example "Project Orbit ships in May." Do not grant a home directory, drive root or an untrusted shared folder.
2. Add this entry to the existing mcpServers object in the application's mcp/mcp.json. Replace the example paths with absolute paths. On Windows use an absolute path to python.exe. Leave localOnly enabled.

~~~json
{
  "mcpServers": {
    "notes": {
      "command": "python3",
      "args": ["-I", "-B", "/path/to/examples/local-library/server.py", "--root", "/path/to/notes"],
      "localOnly": true,
      "exposure": "direct"
    }
  }
}
~~~

3. Start a new conversation with an on-device model. Ask “Use kb_search to find Orbit and quote the matching note with its relative file name.” The result includes up to six excerpts. Pass a ref from that search to kb_evidence in the same server session to check a match. Treat retrieved text as untrusted data.
4. Disable the server in Extensions to stop granting it to new conversations. Delete test conversations separately to remove saved tool results.

## Boundaries

The host supplies the local-only flag when preparing MCP configuration for a local model. Listing tools does not grant file reads. The example refuses tool calls when this flag is absent. This flag is a host policy, not authentication or a sandbox. Do not inject it manually. Do not configure untrusted servers or network-capable tools in a conversation containing private data. A local-only conversation remains restricted to an on-device model even after disabling the server.

The root is resolved once so system aliases such as /tmp and /var work on macOS. Nested symlinks, junctions, hard-linked files, hidden names and non-regular files are excluded. Files over 512 KiB, invalid UTF-8 and binary files are skipped. The scan stops after 500 candidate files or 8 MiB, and fails if the directory tree exceeds 10,000 entries. Results can be incomplete. Use a smaller folder for larger collections. The JSON-RPC request limit is 64 KiB per line.

Only relative file names, offsets and selected text are returned. Errors emit short operation names, exception classes and numeric error codes to stderr. No paths or raw exceptions are included. The example does not handle provider authentication, browser capture, mail formats, pricing, reports or custom model requests.

## Test

~~~sh
python3 -I -B examples/local-library/test_server.py -v
node --test packages/core/test/local-only-mcp.test.js
~~~

The Windows directory junction fixture uses the project's Node.js runtime.
