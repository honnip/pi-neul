# Neul

A long-running personal agent harness. The design is in [docs](docs/README.md), and [the roadmap](docs/roadmap.md) records what is built.

## Development

Requires Node.js 22.19 or later. TypeScript runs directly through Node's type stripping; `tsc` only checks types.

```sh
npm ci            # install exactly what package-lock.json records
npm run check     # dependency pins, types and tests
```

`npm test` runs the stage 1 recovery fixture: a real host process on a disposable repository with a scripted model, killed at three fixed points.
