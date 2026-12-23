/**
 * Where the AI's own versioning lives and what it is called: the checkpoint store.
 *
 * **Deliberately web-safe and import-free**, the same bargain `worktreeNaming.ts` makes: a value
 * class of fixed strings that both sides of a boundary must agree on. Here the boundary is not the
 * renderer but another language entirely - `Q:\Tooling\agent_extensions\runtime-scripts\commit-git.sh`
 * implements this same layout in bash, because a plain Claude session in a terminal has to be able
 * to checkpoint without AppJamatV3 running, and AppJamatV3 has to work without a shell.
 *
 * Neither side can import the other, so the duplication is deliberate and the only thing keeping the
 * two from drifting is one written description, in
 * `Q:\Tooling\agent_extensions\instructions\versioning-full.md`, section
 * "Checkpoint store", subsection "Layout contract". Change that table first, then both implementations.
 *
 * The store is a BARE repository inside the project whose work-tree is the project root. It has no
 * remote and is never pushed: that is what makes it safe to keep AI history in a project whose own
 * `.git` belongs to a human, and what makes a project with no `.git` at all a perfectly normal
 * state rather than something to fix with `git init`.
 */
export class CheckpointLayout {
  static readonly folderNameConst = '.checkpoints'
  static readonly storeNameConst = 'store.git'
  static readonly storeRelativeConst = '.checkpoints/store.git'

  /** The main copy's checkpoint line. Worktrees keep `WorktreeNaming`'s `jamat/<slug>`. */
  static readonly branchConst = 'main'

  /**
   * Checkpoint commits AppJamatV3 makes itself carry this, passed as `-c` arguments: `GitInvoker`
   * strips inherited `GIT_*` from the child environment on purpose, so an environment identity
   * cannot reach them. In the store it should be visible that a tool wrote this, not a person.
   */
  static readonly authorNameConst = 'jamat'
  static readonly authorEmailConst = 'jamat@jamat-v3.local'

  /**
   * What a store ignores no matter what. Without the first line it would stage its own object
   * database on every checkpoint; the mirror of the effective global gitignore is added at init on
   * top of these, because a bare repository sees only the global `core.excludesFile` and not a
   * project's own Git config or directory-scoped `includeIf`.
   *
   * The SVN rule carries no leading slash, unlike the two beside it. A leading slash anchors a git
   * exclude to the work tree root, so an anchored one covered the project's own `.svn` and nothing
   * below it: a project with mounted `svn:externals` and no `.gitignore` supplying the recursive
   * rule checkpointed each mount's administrative files as ordinary content. Unanchored it holds at
   * every depth, and the source below a mount is still captured.
   */
  static readonly selfExcludesConst: readonly string[] = ['/.checkpoints/', '/.worktrees/', '.svn/']

  /**
   * Replaces a global-list line excluding `.private` inside the copied exclude block. Omitting the
   * line is not enough because a bare store still reads the global `core.excludesFile`;
   * `info/exclude` outranks it, so the negation lets checkpoints capture `.private/` text while
   * `*.local.<ext>` audio rules in the same list still exclude recordings.
   */
  static readonly privateIncludeConst = '!.private/'

  private static readonly privateExcludePatternConst = /^(?:\*\*\/|\/)?\.private\/?$/

  /**
   * Closes the mirrored global list, so a later pass can replace exactly that block. Without it
   * nothing says where the copy stops and a line the store added below it begins, and the refresh
   * (`commit-git.sh refresh-excludes`) can only compare prefixes and give up on the rest.
   */
  static readonly copyEndMarkerConst = '# --- end of the copy above; the lines below belong to this store ---'

  /**
   * What the store converts: nothing. Git for Windows ships `core.autocrlf=true` in its SYSTEM
   * config and a bare store reads it like any other repository, so without a rule a worktree is
   * checked out as CRLF whatever the project holds, and landing that worktree writes the converted
   * bytes back: a 59-line addition arrived for review as a 1733-line `svn diff`.
   *
   * `$GIT_DIR/info/attributes` has the highest attribute precedence there is, so this one line
   * beats `core.autocrlf` AND any `.gitattributes` a project carries, in both directions. `info/`
   * is shared with every linked worktree, so it covers the store and everything cut from it.
   */
  static readonly eolAttributeConst = '* -text'

  /** What a human `.git` beside the store must ignore, so neither shows up in the human's status. */
  static readonly humanExcludesConst: readonly string[] = ['/.checkpoints/', '/.worktrees/']

  /**
   * One line of the copied global ignore block: a `.private` exclusion becomes
   * `privateIncludeConst`; every other line stays verbatim (`is_private_exclude` in
   * `commit-git.sh`).
   */
  static checkpointExcludeLine(line: string): string {
    return CheckpointLayout.privateExcludePatternConst.test(line)
      ? CheckpointLayout.privateIncludeConst
      : line
  }

  /**
   * The worktree `<x>/.worktrees/<name>` a path lies in, the deepest one, or null. A worktree is a
   * project of its own: its checkpoints go into its own store, which leaves with it, and never into
   * the store of the main copy above it (`resolve_checkpoint_root` in commit-git.sh).
   */
  static worktreeRootOf(path: string): string | null {
    return /^(.*[\\/]\.worktrees[\\/][^\\/]+)(?:[\\/]|$)/.exec(path)?.[1] ?? null
  }
}
