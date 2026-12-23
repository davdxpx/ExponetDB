package journal

// Fill returns the size of the journal's file and its limit; at the limit the
// journal accepts no new job until compaction frees space.
func (j *Journal) Fill() (used, limit int64) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.chain.mu.Lock()
	defer j.chain.mu.Unlock()
	return j.chain.size, maxFileBytes.Load()
}
