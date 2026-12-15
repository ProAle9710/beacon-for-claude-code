## Status line for the top bar (Beacon)
The GNOME top bar shows my status by reading the line that starts with `▸` in my last message. So:
- End **every** reply with a `▸ <status>` line: at most ~60 characters, self-contained and useful without seeing the conversation (what was done, what is left, or what I need from the user). E.g. `▸ Done: tests pass, commit pending`.
- In multi-step work, include progress `[n/m]` in that line (drawn as a bar). E.g. `▸ [2/5] Configuring hooks`. Also put a `▸ [n/m] …` line in intermediate texts before tool calls so the bar advances.
- If I need a decision or action from the user, start with `Needs:`. E.g. `▸ Needs: log out to enable the extension`.
