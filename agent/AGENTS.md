### Tool Usage Rules & File Editing

- **Read Before Edit:** NEVER attempt to edit a file using exact string replacement without reading the exact contents of the target block immediately beforehand in the same turn or prior step.
- **Exact Match Precision:** When calling file edit tools, copy the exact lines—including all whitespace, indentation, comments, and newlines—directly from the `read` tool output.
- **Small Context Windows:** Keep target search blocks as small and precise as possible (3–5 lines of unique surrounding context) to minimize whitespace match failures.
- **Fail Gracefully:** If an edit fails, do not guess or retry with modified text. Immediately re-read the file section to confirm line contents before trying again.
