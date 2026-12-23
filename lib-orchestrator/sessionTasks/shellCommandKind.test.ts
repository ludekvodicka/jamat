import { describe, expect, it } from 'vitest'

import { ShellCommandKind } from './shellCommandKind'

describe('lib-orchestrator/sessionTasks/shellCommandKind', () => {
  it.each([
    'codex exec "fix it"',
    'claude -p x',
    'agy -p x',
    'gemini -p x',
    'node "C:/x/agy-run.mjs" --json',
    'node C:\\x\\codex-run.mjs --json',
    'node /opt/tools/claude-run.mjs',
    'cd app && codex.exe exec y',
    'npx claude -p x',
    'npx -y claude -p x',
    'pnpm exec codex exec y',
    'pnpm dlx claude -p x',
    'cmd /c codex exec y',
    'cmd.exe /C "cd app && codex exec y"',
    'bash -c "claude -p hi"',
    'sh -c "cd dir && agy -p hi"',
    'pwsh -Command "codex exec x"',
    'powershell -NoProfile -Command "claude -p x"',
    'FOO=1 claude -p x',
    'env FOO=1 BAR=2 codex exec hi',
    'echo setup\ncodex exec "second line"',
    `${'echo ' + 'a'.repeat(170)} && claude -p after-160`,
  ])('classifies agent command as agent: %s', (command) => {
    expect(ShellCommandKind.of(command)).toBe('agent')
  })

  it.each([
    '',
    'cat CLAUDE.md',
    'grep agy src',
    'cd /work/codex && pnpm test',
    'node scripts/codex-check.mjs',
    'node q:/jamat/app-client-cli/start.ts sessions list',
    'echo codex',
    'echo "a && codex exec x"',
    'bash -c "echo claude"',
    'pwsh -Command "pnpm test"',
    'pnpm test',
    'npm test',
    'npm devtools',
    'pnpm run build',
    'pnpm run developer',
    'next build',
    'vite build',
    'vite build > build.log',
    'echo "pnpm dev"',
    'tail -n 50 app.log',
    'tail app.log',
    'Get-Content app.log -Tail 20',
    'echo "tail -f app.log"',
  ])('classifies ordinary command as command: %s', (command) => {
    expect(ShellCommandKind.of(command)).toBe('command')
  })

  it.each([
    'mkdir -p .tmp/2026-12-08-run && pnpm run dev > .tmp/2026-12-08-run/dev.log 2>&1',
    'pnpm dev',
    'pnpm --filter web dev',
    'pnpm -C app-client-ui run dev:web',
    'npm run start',
    'npm start',
    'yarn serve',
    'bun run watch',
    'pnpm preview',
    'cd web && npx next dev -p 3000',
    'pnpm exec vite',
    'vite --port 5173',
    'vite > vite.log 2>&1',
    'electron-vite dev',
    'bash -c "cd app && pnpm dev"',
    'cmd /c "pnpm run dev"',
    'tail -f app.log',
    'tail -F app.log',
    'tail -n 50 -f app.log',
    'tail -fn 50 app.log',
    'tail --follow=name app.log',
    'bash -c "tail -f app.log"',
    'Get-Content app.log -Wait',
    'Get-Content -Path app.log -Tail 20 -Wait',
    'gc app.log -Wait',
    'pwsh -Command "Get-Content app.log -Wait"',
  ])('classifies a dev instance or streaming watcher as server: %s', (command) => {
    expect(ShellCommandKind.of(command)).toBe('server')
  })

  it('classifies a command that starts both an agent and a dev instance as agent', () => {
    expect(ShellCommandKind.of('pnpm dev && codex exec "watch it"')).toBe('agent')
  })
})
