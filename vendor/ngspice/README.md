# NGspice 46 WASM

PowerEDA uses the solver built for the [EasyEDA / 嘉立创 EDA NGspice extension](https://github.com/easyeda/eext-simulation-with-ngspice/tree/98802fafdd257a37061a84c67bb4fb80cb71c2ee). The following files are unmodified copies from commit `98802fafdd257a37061a84c67bb4fb80cb71c2ee`.

| Local files | Upstream location |
| --- | --- |
| `ngspice.js`, `ngspice.wasm`, `NGSPICE-COPYING.txt`, `NGSPICE-AUTHORS.txt` | [iframe/wasm](https://github.com/easyeda/eext-simulation-with-ngspice/tree/98802fafdd257a37061a84c67bb4fb80cb71c2ee/iframe/wasm) |
| `LICENSE`, `THIRD_PARTY_NOTICES.md` | [repository root](https://github.com/easyeda/eext-simulation-with-ngspice/tree/98802fafdd257a37061a84c67bb4fb80cb71c2ee) |

The extension's [license](LICENSE) and [notices](THIRD_PARTY_NOTICES.md) are retained. See the ngspice [copyright and license terms](NGSPICE-COPYING.txt), including component exceptions, and [authors](NGSPICE-AUTHORS.txt). The notices cover the upstream extension as a whole. PowerEDA ships only the two runtime files listed above. It omits the extension UI, charts, optional XSPICE code model libraries and alternate loader bundles.

See the [upstream build files](https://github.com/easyeda/eext-simulation-with-ngspice/tree/98802fafdd257a37061a84c67bb4fb80cb71c2ee/wasm-build) and [ngspice 46 source distribution](https://sourceforge.net/projects/ngspice/files/ng-spice-rework/46/).

PowerEDA records the revision and SHA-256 digests in [manifest.json](manifest.json). Each offline worker checks both runtime files before loading them. Keep their original bytes and line endings. Missing or corrupt files block the simulation. No assets are fetched at runtime. When updating, verify upstream provenance and licenses, update the digests and rerun the real WASM tests.
