import { SessionTreeHierarchy as Hierarchy } from '../../lib-orchestrator/sessionManager/sessionTreeHierarchy';
import { SessionGroups } from '../../lib-orchestrator/sessionManager/sessionGroups';
import { AutomationStates } from '../../lib-orchestrator/sessionManager/automationStates';
import type { AutomationState } from '../../lib-orchestrator/sessionManager/sessionManagerApi.types';
import type { RemoteControlOperationMap } from '../../lib-orchestrator/remoteControl/remoteControlApi.types';
import type { AgentTaskAction, AgentTaskEvent, AgentTaskInfo, AgentTaskOutcome, AgentTaskState } from '../../lib-orchestrator/agentTasks/agentTasksApi.types';

export type ComputerSnapshot = RemoteControlOperationMap['sessions.list']['response'];
export type ComputerSession = ComputerSnapshot['sessions'][number];
export type ComputerFilter = 'live' | 'all';
/** What `/api/agent-tasks` answers: the PC's tasks and the operations it grants this relay (D17). */
export type ComputerAgentTasks = { tasks: AgentTaskInfo[]; operations: string[] };
/** The bot state chip of a row: read only here, and drawn only for a state this build knows. */
export type ComputerAutomation = { state: AutomationState; text: string; title: string };
export type ComputerNode =
  | { kind: 'group' | 'category' | 'project'; key: string; collapseKey: string; label: string; count: number; children: ComputerNode[] }
  | { kind: 'session'; key: string; session: ComputerSession; automation: ComputerAutomation | null; tasks: AgentTaskInfo[]; count: number; children: ComputerNode[] };

export class ComputerTree {
  static build(snapshot: ComputerSnapshot, search: string, filter: ComputerFilter, agentTasks: ComputerAgentTasks | null = null): ComputerNode[] {
    if (filter !== 'live' && filter !== 'all') throw new Error(`Unknown filter: ${filter}`);
    const tasks = ComputerTree.tasksByParent(snapshot, agentTasks, filter);
    const groups = snapshot.sessionGroups;
    if (groups !== undefined && !SessionGroups.isList(groups))
      throw new Error('Počítač vrátil neplatný seznam skupin.');
    const entries = snapshot.sessions.map(info => ({ info, group: info.group ?? 'none' }));
    const links = Hierarchy.linksOf(entries, {
      ...Hierarchy.nestedConst,
      separateTickets: groups?.some(group => group.id === SessionGroups.ticketsConst) === true,
    });
    const query = search.trim().toLocaleLowerCase();
    const matches = ({ info }: typeof entries[number]) =>
      (filter === 'all' || info.life === 'live' || info.life === 'starting')
      && `${info.title} ${info.tabTitle} ${Hierarchy.projectTextOf(info.project)}`.toLocaleLowerCase().includes(query);
    const matching = entries.filter(entry => {
      const link = links.get(entry.info.sessionId);
      return matches(entry) || (link?.via === 'script' && matches(link.parent));
    });
    const children = Hierarchy.childrenByParent(matching, links);
    const nested = new Set([...children.values()].flat().map(entry => entry.info.sessionId));
    const roots = matching.filter(entry => !nested.has(entry.info.sessionId));
    const rows = (list: readonly typeof entries[number][]): ComputerNode[] => Hierarchy.sorted(list).map(entry => {
      const descendants = rows(children.get(entry.info.sessionId) ?? []);
      return { kind: 'session', key: `session:${entry.info.sessionId}`, session: entry.info,
        automation: ComputerTree.automationOf(entry.info), tasks: tasks.get(entry.info.sessionId) ?? [],
        count: 1 + ComputerTree.count(descendants), children: descendants };
    });
    const categories = (list: readonly typeof entries[number][], prefix: string): ComputerNode[] =>
      Hierarchy.categories(list, snapshot.categories).map(category => ComputerTree.branch('category',
        `${prefix}/${category.id}`, category.id, category.label, [
          ...category.projects.map(project => ComputerTree.branch('project', `${prefix}/${project.id}`,
            project.id, project.label, rows(project.entries))),
          ...rows(category.sessions),
        ]));
    if (groups === undefined)
      return categories(roots, 'ungrouped');
    const byGroup = new Map(groups.map(group => [group.id, [] as typeof entries]));
    for (const entry of roots) {
      const group = Hierarchy.sectionOf(entry, links).group;
      const list = byGroup.get(group);
      if (list === undefined)
        throw new Error(`Počítač neposkytl definici skupiny ${group}. Obnovte seznam.`);
      list.push(entry);
    }
    return groups.flatMap(group => {
      const list = byGroup.get(group.id)!;
      return list.length === 0 ? [] : [ComputerTree.branch('group', `group:${group.id}`, `group:${group.id}`,
        group.title, categories(list, group.id))];
    });
  }

  /**
   * A state a newer computer knows and this page does not reads as none, so it draws no chip rather
   * than breaking the page. The state never projects a section: the row stays where its group puts it.
   */
  static automationOf(session: ComputerSession): ComputerAutomation | null {
    const state = AutomationStates.readOf(session.automationState);
    if (state === undefined) return null;
    const text = ComputerTree.automationTextOf(state);
    return { state, text, title: session.note ?? text };
  }

  static status(session: ComputerSession): string {
    switch (session.life) {
      case 'starting': return 'Spouští se';
      case 'ended': return 'Ukončená';
      case 'lost': return 'Přerušená';
      case 'live': {
        if (session.kind === 'shell') return 'Terminál běží';
        else if (session.kind !== 'agent') throw new Error(`Unknown session kind: ${session.kind}`);
        switch (session.activity) {
          case 'working': return session.compacting ? 'Zkracuje kontext' : session.activityDetail === 'background' ? 'Pracuje na pozadí' : 'Pracuje';
          case 'waiting': return 'Čeká na odpověď';
          case 'idle': return session.shellsRunning ? 'Nečinná, běží služba' : 'Nečinná';
          case 'unknown':
          case null: return 'Neznámá aktivita';
          default: throw new Error(`Unknown session activity: ${session.activity}`);
        }
      }
      default: throw new Error(`Unknown session life: ${session.life}`);
    }
  }

  /**
   * The agent tasks under each session, newest first as the PC lists them. A task the PC handed to a
   * terminal is that session from then on, so the session's own row stands for it. The live filter
   * shows only running tasks.
   */
  private static tasksByParent(snapshot: ComputerSnapshot, agentTasks: ComputerAgentTasks | null, filter: ComputerFilter): Map<string, AgentTaskInfo[]> {
    const sessions = new Set(snapshot.sessions.map(session => session.sessionId));
    const byParent = new Map<string, AgentTaskInfo[]>();
    for (const task of agentTasks?.tasks ?? []) {
      if (task.parentSessionId === null || sessions.has(task.taskId) || (filter === 'live' && task.endedAt !== null)) continue;
      byParent.set(task.parentSessionId, [...byParent.get(task.parentSessionId) ?? [], task]);
    }
    return byParent;
  }

  /** What the task page offers: the task's actions this PC grants; Continue and Override stay on the desktop. */
  static taskActions(task: AgentTaskInfo, operations: readonly string[]): AgentTaskAction[] {
    return task.actions.filter(action => {
      switch (action) {
        case 'answer': return operations.includes('agentTasks.answer');
        case 'permission': return operations.includes('agentTasks.permission');
        case 'cancel': return operations.includes('agentTasks.cancel');
        case 'open-in-terminal': return operations.includes('agentTasks.openInTerminal');
        case 'continue':
        case 'override': return false;
        default: throw new Error(`Unknown agent task action: ${action satisfies never}`);
      }
    });
  }

  static taskStatus(state: AgentTaskState): string {
    switch (state) {
      case 'starting': return 'Spouští se';
      case 'running': return 'Pracuje';
      case 'waiting-person': return 'Čeká na vás';
      case 'cancelling': return 'Ruší se';
      case 'handing-off': return 'Přechází do terminálu';
      case 'completed': return 'Hotovo';
      case 'result-invalid': return 'Neplatný výsledek';
      case 'failed': return 'Selhala';
      case 'cancelled': return 'Zrušena';
      case 'handed-off': return 'V terminálu';
      case 'interrupted': return 'Přerušená';
      default: throw new Error(`Unknown agent task state: ${state satisfies never}`);
    }
  }

  /** One event of the task page as text; thinking stays out of the phone's page. */
  static taskEventText(event: AgentTaskEvent): string | null {
    const kind = event.kind;
    switch (kind) {
      case 'text': return event.text;
      case 'thinking': return null;
      case 'tool': return `${event.tool}: ${event.summary} (${event.status})`;
      case 'permission': return event.answer === undefined ? `Chce spustit ${event.tool}: ${event.summary}`
        : `${event.tool}: ${event.answer.allow ? 'povoleno' : 'zamítnuto'} (${event.answer.by})`;
      case 'question': return event.answer === undefined ? `Ptá se: ${event.text}` : `Odpověď (${event.answer.by}): ${event.answer.text}`;
      case 'usage': return `Tokeny: ${event.inputTokens} vstup, ${event.outputTokens} výstup`;
      case 'decision': return `${event.decision.subject}: ${event.decision.choice} (${event.decision.reason})`;
      case 'write-refused': return `Zápis mimo povolenou cestu zamítnut: ${event.path}`;
      case 'state': return `Stav: ${ComputerTree.taskStatus(event.state)}${event.detail === undefined ? '' : ` (${event.detail})`}`;
      case 'truncated': return `${event.dropped} starších událostí vynecháno`;
      default: throw new Error(`Unknown agent task event: ${kind satisfies never}`);
    }
  }

  static taskOutcomeText(outcome: AgentTaskOutcome): string {
    const kind = outcome.kind;
    switch (kind) {
      case 'completed': return 'Hotovo';
      case 'result-invalid': return `Neplatný výsledek: ${outcome.detail}`;
      case 'failed': return `Selhala (${outcome.error}): ${outcome.detail}`;
      case 'cancelled': return `Zrušena (${outcome.by})`;
      case 'handed-off': return 'Pokračuje v terminálu';
      case 'interrupted': return 'Přerušená';
      default: throw new Error(`Unknown agent task outcome: ${kind satisfies never}`);
    }
  }

  private static automationTextOf(state: AutomationState): string {
    switch (state) {
      case 'working': return 'auto';
      case 'waiting': return 'wait';
      case 'blocked': return 'block';
      case 'completed': return 'done';
      default: throw new Error(`Unknown automation state: ${state satisfies never}`);
    }
  }

  private static branch(kind: 'group' | 'category' | 'project', key: string, collapseKey: string,
    label: string, children: ComputerNode[]): ComputerNode {
    return { kind, key, collapseKey, label, children, count: ComputerTree.count(children) };
  }

  private static count(nodes: ComputerNode[]): number {
    return nodes.reduce((total, node) => total + node.count, 0);
  }
}
