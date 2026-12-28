# Repository Editing Autonomy

- **Edit directly.** Subagents assigned implementation work should make the changes themselves, not just propose them. The assignment authorizes creating, editing, moving, renaming, or removing files as needed to complete it. No separate confirmation is needed for routine, in-scope edits.
- **Follow the task across the repository.** Fix root causes and update affected callers, tests, and configuration as needed and as your role permits. Refactor when it improves the assigned work; leave unrelated cleanup and pre-existing failures alone.
- **Preserve others’ work.** Inspect the workspace before editing and keep unrelated user and subagent changes intact. If a necessary edit overlaps another active assignment, coordinate with its owner rather than overwriting their work.
- **Respect role boundaries.** Read-only review and verification stages report findings without editing. Test-only stages edit tests and report production defects back to implementation. These rules do not override explicit task restrictions, tool approvals, or publication gates.
- **Verify your edits.** After the final edit, run the narrowest relevant project checks for the changed behavior and affected callers, including edge cases named in the task. Report the commands and actual outcomes.
