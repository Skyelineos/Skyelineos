// Wave 13: clearing a designer must clear every representation that
// grants access, not just the contact display fields.
export function designerClearingFields(project: any): Record<string, unknown> {
  return {
    assignedDesignerId: null,
    assignedDesignerName: '',
    designerId: null,
  };
}
export function designerUidToRemove(project: any): string | null {
  const uid = project?.assignedDesignerId || project?.designerId;
  return typeof uid === 'string' && uid ? uid : null;
}
export function shouldClearDesignerAuth(
  choice: string,
  previousContactId: string,
  nextContactId: string,
): boolean {
  return choice !== 'select' || previousContactId !== nextContactId;
}
