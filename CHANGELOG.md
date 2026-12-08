# Changelog

## [Unreleased]

### Added

- Add opt-in Streamable HTTP for the standalone MCP server. Set `MALTEGO_MCP_TRANSPORT=http` and provide a secret of at least 32 characters through `MALTEGO_MCP_HTTP_TOKEN`. Send it in the `Authorization: Bearer <token>` header to `http://127.0.0.1:3000/mcp`. `MALTEGO_MCP_HTTP_PORT` changes the port. Graph handles are scoped to one MCP session and the graph inspection tools remain stdio-only.
- Add `maltego_list_graphs` to list graph handles in the active stdio connection and `maltego_get_graph` to read entities and links with independent pagination and an optional entity type filter. The stdio server offers 16 tools and the OpenClaw plugin offers 14.
- Add `maltego_rdap` for normalized domain and IP registration data, and use RDAP with WHOIS fallback in domain expansion. RDAP requests go only to public HTTPS hosts on the default port, follow at most three revalidated redirects, share one deadline per lookup, and accept bounded JSON responses. Registration dates, nameservers and registrar names are validated before they reach a graph.
- Include MX, DNS nameserver, IPv6, and capped TXT records in expanded domain graphs using their standard Maltego entity types.
- Maintainer-health docs: `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, GitHub issue forms (`bug`, `feature`, `config`), and a pull-request template with a no-PII / content-guard checkbox.

### Changed

- Return DNS and `crt.sh` results in the bounded `external_data` wrapper with `trust="untrusted"` and a truncation flag, as WHOIS and RDAP already do. The whole serialized result is capped at 16 KiB for DNS and 64 KiB for `crt.sh`, wrapper included.
- Cap in-memory graph handles at 64 per registry, evicting the least recently used handle, and cap each graph at 10,000 entities and 20,000 links, the same limits the `.mtgx` reader enforces. Entity, link and graph-name inputs now have length and property-count limits.
- `maltego_expand_domain`, `maltego_expand_ip` and `maltego_expand_hash` no longer keep their graph in memory after writing the file, so their results no longer include a `graphId`. Use `maltego_load_graph` to reopen the written file.
- Harden WHOIS lookups. The client now uses its own bounded socket code: it accepts only domain names and IP addresses, follows at most one referral, connects only to public addresses on port 43, caps replies at 256 KiB, and destroys the socket when the lookup deadline passes.
- Declare annotations on every MCP tool. Tools that can overwrite files are marked destructive, and tools that make public network lookups are marked open-world. Standalone MCP results that exceed 90,000 serialized UTF-8 bytes carry a truncation marker. Stdio is the default transport.
- README overhaul: differentiator on the first screen, a Website link, a keyword-rich "What it does" section, a copy-paste MCP quickstart, a verified 13-tool reference, "Why not" comparisons, and a "What maltego-mcp is not" section.

### Fixed

- Make `maltego_crtsh` tolerate malformed upstream JSON, deduplicate certificates, and cap returned results with a configurable limit.
- Validate ASN lookup IPs, support IPv6 through Team Cymru's `origin6` zone, reject missing ASN records, and include AAAA records in domain expansion.
- Bound MTGX archive reads, streamed extraction, XML structure, graph growth, and concurrent imports.
- Publish graph files atomically through pinned parent directories on Linux. Enforce the save tool's no-overwrite flag at publication and fail closed on platforms without the required filesystem support.
- Label public WHOIS output as untrusted data, escape marker delimiters, and bound response text.
- Update compatible dependencies to clear npm advisories and pin executable CI actions to commit SHAs.

- Start exactly one stdio server from the bundled `maltego-mcp` and `maltegoctl mcp` entrypoints, preserving graph handles across requests; report the package version in the MCP handshake and ready message.
- Emit Maltego-compatible `.mtgx` GraphML with native entity/link keys and renderers, standard entity value properties, and manual-link metadata; keep the reader compatible with graphs written by earlier releases.

## 0.4.0 - 2026-05-31

### Added

- Added `maltego_build_ioc_graph` for building a single `.mtgx` investigation graph from one IOC plus enrichment summaries gathered from MISP, TheHive, Cortex, MITRE ATT&CK, or other MCPs.
- Added a Basic-friendly no-network demo workflow: `npm run demo:basic`.
- Added GitHub Actions CI for TypeScript typecheck, full Vitest suite, build, demo graph generation, transform pytest suite, and `.mtz` package generation.
- Added cross-platform transform helper commands for setup, tests, and `.mtz` builds.

### Fixed

- Kept `undici` on a Node 20 compatible version so the documented `Node.js 20+` runtime remains valid.
- Fixed POSIX transform config-dir test expectations.

## 0.3.0 - 2026-05-02

- Published the dual MCP server and OpenClaw plugin entry build.
