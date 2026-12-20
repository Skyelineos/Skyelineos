// Wave 13: clearing a designer must clear every representation that
// grants access, not just the contact display fields.
export function designerClearingFields(project: any): Record<string, unknown> {
  return {
    assignedDesignerId: null,
    assignedDesignerName: '',
    designerId: null,
  };
}
export function designerUidsToRemove(project: any): string[] {
  return [...new Set([project?.assignedDesignerId, project?.designerId]
    .filter((u): u is string => typeof u === 'string' && !!u))];
}
export function shouldClearDesignerAuth(
  choice: string,
  previousChoice: string,
  previousContactId: string,
  nextContactId: string,
): boolean {
  // Only an actual change clears — a GC name edit on a project whose
  // designer was assigned elsewhere must not strip access.
  if (choice === previousChoice && previousContactId === nextContactId) return false;
  return choice !== 'select' || previousContactId !== nextContactId;
}
