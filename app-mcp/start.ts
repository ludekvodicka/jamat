import { JamatMcpApp } from './app/app'

void JamatMcpApp.run(process.argv.slice(2), JamatMcpApp.nodeDeps()).then((code) => { process.exitCode = code }, (error: unknown) => {
  process.stderr.write(`jamat-mcp: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
