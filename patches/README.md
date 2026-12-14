# Dependency patches

## `@xterm/xterm@6.0.0`

`@xterm%2Fxterm@6.0.0.patch` backports the runtime changes from
[xterm.js PR #5704](https://github.com/xtermjs/xterm.js/pull/5704), head
`16c7a837be902403383142016936059c90b6706e`, onto the published 6.0.0 package
(source commit `f447274f430fd22513f6adbf9862d19524471c04`). It preserves the PR's
behavior without additional WebKit detection or modifier-key changes.

Bun applies this patch during install via the root `patchedDependencies` entry.
The patch contains three source files and regenerated `lib/xterm.js`, `lib/xterm.mjs`
and their source maps. The large generated diff is necessary because consumers load
the bundles, not `src/`. Both bundles' embedded source lists match the published
package; only the three patched source files differ.

To regenerate, use a disposable checkout of the 6.0.0 source commit, apply the PR's
four-file diff (including its test mock), and install its build dependencies without
lifecycle scripts. Pin the original build tool versions: TypeScript 5.5.3,
webpack 5.94.0, webpack-cli 4.10.0, source-map-loader 3.0.2 and esbuild 0.25.2.
Then run in that checkout:

```sh
node node_modules/typescript/bin/tsc -b src/browser
node node_modules/webpack-cli/bin/cli.js --config webpack.config.js
node bin/esbuild.mjs --prod
```

In Stoa, run `bun patch @xterm/xterm@6.0.0`, copy the three changed runtime
sources and four generated bundle/map files into the package directory printed by
Bun, then run `bun patch --commit` on that directory. Exclude any `.bun-tag-*` cache
marker from the resulting patch. Verify a clean `bun install --frozen-lockfile`,
the Web build, and `apps/web/src/xterm-ime.test.ts` before committing.

The bundle tests exercise synthetic input events and do not replace native macOS
IME testing. Upstream's remaining limitations and the removal condition are recorded
in [terminal](../docs/architecture/terminal.md#wkwebview-korean-ime-patch).
