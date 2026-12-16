# DSH compatibility

`package.json` declares the accepted DSH range in `engines.dsh`; `dsh-compat.json`
lists the DSH versions verified for that range.

`npm test` runs the compatibility test, which checks that the range is valid and
includes every tested version. The CI workflow runs the same tests.

When a new DSH release passes the plugin tests, add it to `dsh-compat.json` and
widen `engines.dsh` only when all versions you claim to support are covered.
