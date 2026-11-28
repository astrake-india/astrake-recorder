import type { WorkflowFilterOptions, WorkflowSpec } from "./types.js";

function matchesFilterToken(
  workflow: WorkflowSpec,
  token: string,
  groupAliases: Record<string, string[]>,
): boolean {
  const normalized = token.trim().toLowerCase();
  if (!normalized) return false;

  const aliases = groupAliases[normalized];
  const lowerId = workflow.id.toLowerCase();
  if (
    aliases?.some(
      (prefix) => lowerId.startsWith(prefix.toLowerCase()) || lowerId === prefix.toLowerCase(),
    )
  ) {
    return true;
  }

  if (lowerId.includes(normalized)) return true;
  if (workflow.name?.toLowerCase().includes(normalized)) return true;
  if (workflow.group?.toLowerCase().includes(normalized)) return true;
  if (workflow.targetKind?.toLowerCase().includes(normalized)) return true;
  if (workflow.tags?.some((tag) => tag.toLowerCase().includes(normalized))) return true;

  return false;
}

/**
 * Selects workflows matching optional filter tokens, group aliases, and custom predicate.
 */
export function selectWorkflows(
  workflows: WorkflowSpec[],
  options: WorkflowFilterOptions = {},
): WorkflowSpec[] {
  const rawFilters = (options.filters ?? []).map((item) => item.trim()).filter(Boolean);
  const groupAliases: Record<string, string[]> = {};
  if (options.groupAliases) {
    for (const [key, prefixes] of Object.entries(options.groupAliases)) {
      groupAliases[key.toLowerCase()] = prefixes;
    }
  }

  let selected = workflows;
  if (rawFilters.length > 0) {
    selected = selected.filter((wf) =>
      rawFilters.some((token) => matchesFilterToken(wf, token, groupAliases)),
    );
  }

  if (options.predicate) {
    selected = selected.filter(options.predicate);
  }

  if (selected.length === 0 && !options.allowEmptySelection) {
    const label = rawFilters.length > 0 ? rawFilters.join(", ") : "<predicate>";
    throw new Error(`No workflows matched selection filter: ${label}`);
  }

  return selected;
}
