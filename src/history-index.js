// History index over segment records.
//
// A display name is NOT a stable identity: when two string seats swap names,
// the same Chinese name is re-bound to the other seat after the swap beat.
// Every segment is therefore tagged with the exact name *binding* active at
// its start beat. Old-name lookups resolve to the binding that the rename
// terminated, so they always land on the original seat's pre-rename segment.
export class HistoryIndex {
  constructor() {
    this.segmentCount = 0;
    this.bindingById = new Map(); // bindingId -> BindingMeta
    this.segmentsByBinding = new Map(); // bindingId -> Segment[]
    this.nameToBindingIds = new Map(); // name -> bindingId[] (chronological)
    // name -> entries for bindings that were terminated by a rename
    this.oldNameEntries = new Map();
  }

  addBinding(binding) {
    this.bindingById.set(binding.id, binding);
    let ids = this.nameToBindingIds.get(binding.name);
    if (!ids) {
      ids = [];
      this.nameToBindingIds.set(binding.name, ids);
    }
    ids.push(binding.id);
    if (!this.segmentsByBinding.has(binding.id)) {
      this.segmentsByBinding.set(binding.id, []);
    }
  }

  closeBinding(bindingId, renameBeat, renameId) {
    const binding = this.bindingById.get(bindingId);
    if (!binding) return;
    binding.validTo = renameBeat;
    binding.closedByRenameId = renameId;
    const segments = this.segmentsByBinding.get(bindingId) ?? [];
    const entry = {
      name: binding.name,
      bindingId,
      trackNo: binding.trackNo,
      validFrom: binding.validFrom,
      renameBeat,
      renameId,
      segmentCount: segments.length,
      segment: segments[segments.length - 1] ?? null,
    };
    let entries = this.oldNameEntries.get(binding.name);
    if (!entries) {
      entries = [];
      this.oldNameEntries.set(binding.name, entries);
    }
    entries.push(entry);
  }

  addSegment(segment, bindingId) {
    const list = this.segmentsByBinding.get(bindingId);
    if (!list) throw new Error(`history index: unknown binding ${bindingId}`);
    list.push(segment);
    this.segmentCount++;
  }

  bindingsForName(name) {
    const ids = this.nameToBindingIds.get(name);
    if (!ids) return [];
    return ids.map((id) => this.bindingById.get(id));
  }

  // The pre-rename incarnation of an old part name: the binding terminated by
  // the rename (latest one if the name changed several times).
  oldNameEntry(name) {
    const entries = this.oldNameEntries.get(name);
    if (!entries || entries.length === 0) return null;
    return entries[entries.length - 1];
  }

  // O(1) hash-indexed lookup of the segment immediately before the rename
  // that retired this old name. Returns { entry, segment }.
  findPreRenameSegment(name) {
    const entry = this.oldNameEntry(name);
    if (!entry) return null;
    return { entry, segment: entry.segment };
  }

  segmentsOfOldName(name) {
    const entry = this.oldNameEntry(name);
    if (!entry) return [];
    return this.segmentsByBinding.get(entry.bindingId) ?? [];
  }

  // Resolve a name as it was bound at an absolute beat (used by the window's
  // name-at-time queries and pinned track views).
  resolveAt(name, beat) {
    const bindings = this.bindingsForName(name);
    for (let i = bindings.length - 1; i >= 0; i--) {
      const b = bindings[i];
      if (b.validFrom <= beat && (b.validTo == null || beat < b.validTo)) {
        return b;
      }
    }
    return null;
  }
}
