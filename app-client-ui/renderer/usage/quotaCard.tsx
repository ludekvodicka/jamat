import { useEffect, useMemo, useState } from "react"
import type { RateWindow } from "../../../lib-orchestrator/rateMonitor/rateMonitorApi.types"
import type { DaySpend, PoolBurnWindow, PoolSeries, UsageAccount, UsagePool } from "../../../lib-orchestrator/rateMonitor/usageApi.types"
import { AppControl } from "../ipc/appControl"
import { IpcSnapshotReader } from "../ipc/ipcSnapshotReader"
import { type PoolAccountLine, poolAccountLines, poolGraphSpec, poolReadout } from "./poolGraphSpec"
import { UsageChart, usageChartTheme } from "./usageChart"
import { type PoolRangePreset, UsageModel } from "./usageModel"
import { QuotaWindow, Segmented, Swatch, Tile } from "./usageParts"

/**
 * One agent's quota: the pool figures, one row per account (also a single one), and the recorded
 * and projected weekly pool. A figure that has no reading is left out rather than printed as `Unknown`.
 */
export function QuotaCard({ pool, accounts, now, visible = true }: { pool: UsagePool; accounts: readonly UsageAccount[]; now: number; visible?: boolean }): React.JSX.Element
{
  const agentId = pool.agentId
  const [burnWindow, setBurnWindow] = useState<PoolBurnWindow>("28d")
  const [preset, setPreset] = useState<PoolRangePreset>("forecast")
  const [custom, setCustom] = useState(() => ({ from: UsageModel.localInput(Date.now() - 86_400_000), to: UsageModel.localInput(Date.now() + 7 * 86_400_000) }))
  const cycleStart = UsageModel.cycleStart(accounts, now)
  const range = useMemo(() => preset === "custom"
    ? { from: new Date(custom.from).getTime(), to: new Date(custom.to).getTime() }
    : UsageModel.poolRange(preset, Date.now(), cycleStart), [preset, custom, cycleStart])
  const [series, setSeries] = useState<PoolSeries | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() =>
  {
    setSeries(null)
    setError(null)
  }, [agentId, range, burnWindow])
  useEffect(() =>
  {
    if (!Number.isFinite(range.from) || !Number.isFinite(range.to) || range.to <= range.from) { setError("Choose an end after the start."); return }
    if (!visible) return
    return new IpcSnapshotReader({ subject: "Pool history",
      read: () => AppControl.value("usage.history", { agentId, from: range.from, to: range.to, burnWindow }),
      subscribe: changed => window.appClient.onUsageChanged(changed), reportError: message => console.error(message),
    }, setSeries, setError).start()
  }, [agentId, range, burnWindow, visible])
  const theme = useMemo(usageChartTheme, [])
  const lines = useMemo(() => poolAccountLines(accounts.map(account => ({ accountId: account.key.accountId, label: account.label })), theme), [accounts, theme])
  const spec = useMemo(() => series ? poolGraphSpec(series, theme, UsageModel.poolView(preset, series), lines) : null, [series, preset, theme, lines])
  const historical = series !== null && (series.displayRange?.to ?? series.until) < series.now
  const label = (id: string): string => accounts.find(account => account.key.accountId === id)?.label ?? id
  const several = accounts.length > 1
  const weekly = pool.weeklyLeftPercent
  const session = UsageModel.remainingShare(pool.sessionRemaining, pool.sessionKnown)
  const accountCount = pool.accountCount
  const runsOutFirst = series?.poolEmptyAt != null && series.nextReset !== null && series.poolEmptyAt < series.nextReset.at
  const todaySpent = several ? pool.todaySpentPercent ?? null : null

  return <section className="jamat-usage__card" aria-label={`${UsageModel.agentLabels[agentId]} quota`}>
    <header className="jamat-usage__card-head">
      <h2>{UsageModel.agentLabels[agentId]}</h2>
      <span className="jamat-usage__muted">{accountCount === 1 ? "1 account" : `${accountCount} accounts`}</span>
    </header>

    <div className="jamat-usage__tiles">
      {weekly !== null && <Tile label="Weekly left" value={`${weekly.toFixed(0)}%`} tone={UsageModel.level(weekly)}
        detail={pool.weeklyKnown < accountCount ? `${pool.weeklyKnown} of ${accountCount} accounts read` : several ? "weighted by plan" : undefined} />}
      {session !== null && <Tile label="5-hour left" value={`${session.toFixed(0)}%`} tone={UsageModel.level(session)}
        detail={pool.sessionKnown < accountCount ? `${pool.sessionKnown} of ${accountCount} accounts read` : undefined} />}
      {todaySpent !== null && <Tile label="Used today" value={UsageModel.spent(todaySpent)}
        detail="weighted by plan · since midnight" title="Weekly quota the accounts spent since local midnight" />}
      {series && !historical && <>
        <Tile label="Burn rate" value={`${series.burnPerHour.toFixed(1)}%/h`} detail={UsageModel.burnDetail(burnWindow)} />
        {series.knownAccounts === series.totalAccounts && (series.poolEmptyAt === null
          ? <Tile label="Runs out" value="Not soon" detail={`not before ${UsageModel.when(series.until, now)}`} />
          : <Tile label="Runs out" value={UsageModel.when(series.poolEmptyAt, now)} detail={UsageModel.relative(series.poolEmptyAt, now)}
            tone={runsOutFirst ? "danger" : undefined}
            title={runsOutFirst
              ? `Runs out before the next reset (${new Date(series.poolEmptyAt).toLocaleString()})`
              : new Date(series.poolEmptyAt).toLocaleString()} />)}
        {several && series.firstEmpty && <Tile label="First account empty" value={UsageModel.when(series.firstEmpty.at, now)}
          detail={`${label(series.firstEmpty.accountId)} · ${UsageModel.relative(series.firstEmpty.at, now)}`}
          title={new Date(series.firstEmpty.at).toLocaleString()} />}
        {series.nextReset && <Tile label="Next reset" value={UsageModel.when(series.nextReset.at, now)}
          detail={`${several ? `${label(series.nextReset.accountId)} · ` : ""}${UsageModel.relative(series.nextReset.at, now)} · +${series.nextReset.gain.toFixed(0)}%`}
          title={new Date(series.nextReset.at).toLocaleString()} />}
      </>}
    </div>

    {accounts.length > 0 && <AccountRows accounts={accounts} pool={pool} lines={lines} poolColor={theme.accent} now={now} />}

    <div className="jamat-usage__toolbar">
      <h3>{several && <Swatch color={theme.accent} />}Weekly pool</h3>
      <Segmented label="Range" options={UsageModel.poolRangesConst} value={preset} onChange={setPreset} />
      {preset === "custom" && <>
        <input type="datetime-local" aria-label="From" value={custom.from} onChange={event => setCustom({ ...custom, from: event.target.value })} />
        <input type="datetime-local" aria-label="To" value={custom.to} onChange={event => setCustom({ ...custom, to: event.target.value })} />
      </>}
      <span className="jamat-usage__spacer" />
      <span className="jamat-usage__group"><span className="jamat-usage__muted">Burn</span>
        <Segmented label="Burn range" options={UsageModel.burnWindowsConst} value={burnWindow} onChange={setBurnWindow} /></span>
    </div>
    {error && <p role="alert" className="jamat-usage__alert">{error}</p>}
    {spec && series ? <UsageChart spec={spec} label={`${UsageModel.agentLabels[agentId]} ${historical ? "recorded weekly pool" : "recorded and projected weekly pool; projection begins at Now"}`}
      readout={at => poolReadout(series, Number(at), lines)} />
      : !error && <p role="status" className="jamat-usage__empty">{series ? "No recorded quota in this range" : "Reading pool history…"}</p>}
  </section>
}

/** What one row spent of its weekly windows since local midnight: the plain window, then each model window. */
function DaySpendCell({ label, today, title }: { label: string; today: readonly DaySpend[] | undefined; title: string }): React.JSX.Element
{
  const plain = today?.find(day => day.model === null) ?? null
  const models = UsageModel.modelSpends(today)
  if (plain === null && models === null)
    return <span role="cell" className="jamat-usage__window jamat-usage__muted" title="No recorded reading">Today</span>
  return <span role="cell" className="jamat-usage__window" title={title}>
    <span className="jamat-usage__window-name">Today</span>
    {plain !== null && <span className="jamat-usage__window-value" aria-label={`${label} used today`}>{UsageModel.spent(plain.spentPercent)}</span>}
    {models !== null && <span className="jamat-usage__muted">{models}</span>}
  </span>
}

/**
 * The pool as one more row under several accounts: the weekly and today figures in percent of the
 * weighted capacity of the accounts read (the Weekly left and Used today tiles), the 5-hour figure as
 * their plain average. A pool has no single reset, so the row names none.
 */
function PoolRow({ pool, color, withSession, withToday, now }: { pool: UsagePool; color: string; withSession: boolean; withToday: boolean; now: number }): React.JSX.Element
{
  const label = "All together"
  const session = UsageModel.remainingShare(pool.sessionRemaining, pool.sessionKnown)
  const window = (durationMinutes: number, remaining: number | null): RateWindow | null =>
    remaining === null ? null : { durationMinutes, usedPercent: 100 - remaining, resetsAt: null }
  const today = pool.todaySpentPercent == null ? [] : [{ model: null, spentPercent: pool.todaySpentPercent }]
  const read = pool.weeklyKnown < pool.accountCount ? `${pool.weeklyKnown} of ${pool.accountCount} accounts read` : null
  return <div role="row" className="jamat-usage__account jamat-usage__account--total">
    <span role="cell" className="jamat-usage__account-name" title="Every enabled account together, weighted by plan">
      <Swatch color={color} />{label}{read && <span className="jamat-usage__chip">{read}</span>}</span>
    {withSession && <QuotaWindow role="cell" label={`${label} 5-hour used`} name="5h" window={window(UsageModel.sessionMinutesConst, session)} now={now} />}
    <QuotaWindow role="cell" label={`${label} weekly used`} name="Week" window={window(UsageModel.weeklyMinutesConst, pool.weeklyLeftPercent)} now={now} />
    {withToday && <DaySpendCell label={label} today={today} title="Weekly quota of all accounts together spent since local midnight, weighted by plan" />}
  </div>
}

function AccountRows({ accounts, pool, lines, poolColor, now }: { accounts: readonly UsageAccount[]; pool: UsagePool; lines: readonly PoolAccountLine[]; poolColor: string; now: number }): React.JSX.Element
{
  const several = accounts.length > 1
  const withSession = accounts.some(account => UsageModel.window(account, UsageModel.sessionMinutesConst) !== null)
  const withToday = accounts.some(account => (account.today?.length ?? 0) > 0)
  return <div className="jamat-usage__accounts" role="table" aria-label="Accounts"
    style={{ gridTemplateColumns: `minmax(80px, 1fr) repeat(${(withSession ? 2 : 1) + (withToday ? 1 : 0)}, max-content)` }}>
    {accounts.map(account =>
    {
      const notes = [UsageModel.accountNote(account), UsageModel.readingNote(account)].filter((note): note is string => note !== null)
      const weekly = UsageModel.window(account, UsageModel.weeklyMinutesConst)
      const session = UsageModel.window(account, UsageModel.sessionMinutesConst)
      const line = lines.find(value => value.accountId === account.key.accountId)
      return <div key={account.key.accountId} role="row" className={`jamat-usage__account${account.enabled ? "" : " jamat-usage__account--off"}`}>
        <span role="cell" className="jamat-usage__account-name">{line && <Swatch color={line.color} />}{account.label}
          <span className="jamat-usage__muted" title={UsageModel.planTitle(account.capacity)}>×{account.capacity.weight}</span>{notes.map(note => <span key={note} className="jamat-usage__chip">{note}</span>)}</span>
        {withSession && <QuotaWindow role="cell" label={`${account.label} 5-hour used`} name="5h" window={session} now={now} />}
        <QuotaWindow role="cell" label={`${account.label} weekly used`} name="Week" window={weekly} now={now} />
        {withToday && <DaySpendCell label={account.label} today={account.today} title={`${account.label}: weekly quota spent since local midnight`} />}
      </div>
    })}
    {several && <PoolRow pool={pool} color={poolColor} withSession={withSession} withToday={withToday} now={now} />}
  </div>
}
