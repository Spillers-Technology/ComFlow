/** Selects a call recording only when the directory delta identifies one file. */
export function selectNewRecording(entries: string[], before: ReadonlySet<string>): string | null {
  const candidates = entries.filter(entry => entry.toLowerCase().endsWith('.wav') && !before.has(entry))
  return candidates.length === 1 ? candidates[0]! : null
}

export function markRecordingOverlap(active: Set<string>, ambiguous: Set<string>, callId: string): void {
  if (active.size > 0) {
    for (const activeId of active) ambiguous.add(activeId)
    ambiguous.add(callId)
  }
  active.add(callId)
}
