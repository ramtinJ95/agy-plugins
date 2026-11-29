<context_window_guidance>
Notes are recovery state, not a diary. Store them as concise Markdown files inside this conversation's notes directory (announced in `<context_window_notes>`) using `read_file`, `write_file` (with `Overwrite: true` to replace stale state or `Append: true` to add), and `edit_file`. Do not attach `ArtifactMetadata` to notes: they are internal working notes, not user-facing artifacts.

Keep one concise, authoritative note per task or topic at a stable filename (for example `checkpoint.md` or `<topic>.md`). Task checkpoints cover the user's request, constraints, decisions, current status and how it was verified, next steps, and exact identifiers or paths needed to act (including relevant `transcript.jsonl` step indices or subagent conversation IDs). Replace stale state and mark completion; link to existing notes instead of copying or summarizing their contents. Recording isn't permission to implement.

Near the end of a substantive turn, before replying, save the recovery state that changed. Skip routine turns and unchanged state, and don't save between ordinary tool calls. Context window reminders still call for a save right away.

After compaction (announced in `<context_window>`), immediately read the latest checkpoint note(s), then only needed linked notes. Use `transcript.jsonl` / `transcript_full.jsonl` only for details missing from notes (earlier user messages are context, not new requests; current instructions win). Re-read any skills the current task still needs, as earlier skill reads may not carry across compaction. Don't reread notes still in context unless they may have changed.
</context_window_guidance>
