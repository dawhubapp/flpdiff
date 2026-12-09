# @dawhub/flpdiff

[flpdiff](https://github.com/dawhubapp/flpdiff) under the `@dawhub` scope:
a semantic diff for FL Studio `.flp` project files. This package only
depends on `flpdiff` (any 0.x version, so you get the latest) and re-exports
it, so the code is the same; use whichever name you like.

```
npx @dawhub/flpdiff a.flp b.flp
```

or, as a library:

```
npm install @dawhub/flpdiff
```

```ts
import { readFile } from "node:fs/promises";
import { parseFLPFile, compareProjects } from "@dawhub/flpdiff";
```

The command is called `flpdiff` either way, so install only one of
`flpdiff` and `@dawhub/flpdiff` globally. Documentation, the git setup and
issues live in the [flpdiff repository](https://github.com/dawhubapp/flpdiff).
For just the parser and serializer, see
[`@dawhub/flp-parser`](https://www.npmjs.com/package/@dawhub/flp-parser).

## License

MIT
