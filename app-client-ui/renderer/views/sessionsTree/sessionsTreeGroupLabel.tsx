import type { TreeNode } from "./sessionsTreeModel"

/** A root's or a project's name. */
export function SessionsTreeGroupLabel(props: {
  node: Extract<TreeNode, { kind: "category" | "project" }>
}): React.JSX.Element
{
  return <span className="jamat-sessions__label">{props.node.label}</span>
}
