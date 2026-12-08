# .pi

My config for [pi](https://pi.dev), a coding agent harness.  

Clone into your home directory:

```sh
git clone git@github.com:evanlesmez/.pi.git ~/.pi
```

## Requirements

- Node.js 22.18+ (runs `agent/skills/web/web.ts` natively via built-in TypeScript type stripping).  
- LibreWolf installed locally (on `PATH`, or `%ProgramFiles%\LibreWolf\librewolf.exe` on Windows).  
- `pnpm` for local type checking and linting.  

## Checks

```sh
cd ~/.pi
pnpm install
pnpm run check
```
