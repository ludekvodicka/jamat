import { spawn } from 'node:child_process'

/**
 * A file held open by a second process, the way a scanner or an editor holds it: Windows then refuses
 * to replace, delete or move it. The real refusal is what the native tests prove the retry paths
 * against, instead of an error object a fake makes up.
 */
export class WindowsFileHolder {
  /** Opens `file` for reading with the given sharing until the returned release is awaited. */
  static async hold(file: string, share = 'Read'): Promise<() => Promise<void>> {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$f=[System.IO.File]::Open($env:JAMAT_V3_HELD_FILE,'Open','Read','${share}'); try { [Console]::WriteLine('HELD'); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }`],
    { windowsHide: true, env: { ...process.env, JAMAT_V3_HELD_FILE: file }, stdio: ['pipe', 'pipe', 'pipe'] })
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    const deadline = setTimeout(() => child.kill(), 60_000)
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', () => reject(new Error('File holder ended before becoming ready')))
      child.stdout.on('data', (data) => { if (String(data).includes('HELD')) resolve() })
    })
    return async () => { child.stdin.end('\n'); await closed; clearTimeout(deadline) }
  }
}
