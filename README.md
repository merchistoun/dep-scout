# dep-scout

Scans npm (package-lock.json), pnpm (pnpm-lock.yaml), or yarn (yarn.lock)

- to find all installed versions of a given package (including sub-deps).
- Also fetches the latest npm version and flags affected ranges.

---

## Project pre-requisites

```bash
yarn add -D ts-node typescript @yarnpkg/lockfile @types/yarnpkg__lockfile @types/node
```

## Init

```bash
yarn install
```

## Usage

```bash
npx ts-node dep-scout.ts lodash@<4.17.21
# or
npx ts-node dep-scout.ts lodash --range "<4.17.21"
# or
npx ts-node dep-scout.ts lodash --contains/-c
```
