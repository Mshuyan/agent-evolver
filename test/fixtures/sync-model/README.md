# Sync model mixed-core fixture

Run from the repository root with Git, tar, Node 24 and the lockfile's installed development dependencies.

```sh
node test/fixtures/sync-model/old-core.mjs
npm run build
node --test test/fixtures/sync-model/mixed-core.test.mjs
```

The old core is built from the annotated `v0.10.3` tag with `git archive`, in an isolated directory, using the versions and integrity entries in that tag's npm lockfile. The generated local `old-core/` fixture is ignored by Git. The committed provenance pins the tag object, peeled commit and SHA-256 values for the CLI entry, complete distribution, assets, package metadata and lockfile. Directory digests hash sorted `<file SHA-256>  <relative forward-slash path>\n` entries. Rebuilds and runs verify the pins.

Set `EVOLVER_CANDIDATE_ROOT` to an independently built checkout or exported source tree to compare a different candidate. In phase 1, an independently built unmodified `main` is the before-change candidate. The fixture uses two isolated homes and the same local bare remote for both host roles, with only the file transport allowed. It runs the compiled production publish/sync/repair/rollback code. Only the AI response is stubbed, and candidate YAML is probed separately as private state.

Current shared schema and synthetic future fields have separate cases. The pinned old core still records the original three loss observations. The candidate must preserve metadata in AI repair and private YAML writeback, in single-release `--revert`, and in global and project generation. The rollback cases exercise the CLI with two hosts publishing in turn. `--revert` must retain the independent later release, while `--to --preview` must list both releases before a full restoration marks both as reverted.

This separate gate is outside the package's `test/*.test.ts` glob so an ordinary core test run does not require old Git history or generated fixture artifacts.
