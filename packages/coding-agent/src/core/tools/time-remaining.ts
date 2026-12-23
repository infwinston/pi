import { Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";

export const TIME_REMAINING = "time_remaining";

export interface TurnDeadline {
	turnIndex: number;
	timeoutMs: number;
	deadline: number;
}

export function createTimeRemainingToolDefinition(current: () => TurnDeadline | undefined): ToolDefinition {
	return {
		name: TIME_REMAINING,
		label: "Time remaining",
		description: "Check the seconds left in this model reply and its tool calls. The next reply gets a fresh limit.",
		promptSnippet: "Check the current turn's remaining time",
		parameters: Type.Object({}, { additionalProperties: false }),
		async execute() {
			const turn = current();
			if (!turn) throw new Error("No timed turn is active.");
			const remainingSeconds = Math.max(0, Math.ceil(turn.deadline - performance.now())) / 1000;
			const limitSeconds = turn.timeoutMs / 1000;
			const text = `${remainingSeconds} of ${limitSeconds} seconds left when checked in turn ${turn.turnIndex + 1}.`;
			return {
				content: [{ type: "text", text }],
				details: { turnIndex: turn.turnIndex, remainingSeconds, limitSeconds },
			};
		},
	};
}
