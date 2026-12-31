/** "M 33", "m33" and "M-33" are the same object; "Sh2-155" keeps its dash. */
export function objectKey(name: string | null | undefined): string {
  return String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[\s_]+/g, '')
    .replace(/([A-Z])-(\d)/g, '$1$2');
}
