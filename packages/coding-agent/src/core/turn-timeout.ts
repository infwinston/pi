import type { SessionManager } from "./session-manager.ts";

// Larger delays overflow Node's setTimeout and turn into a 1 ms timeout.
export const MAX_TURN_TIMEOUT_MS = 2_147_483_647;
export const TURN_TIMEOUT_ENTRY = "pi.turn-timeout";

export function isTurnTimeoutMs(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_TURN_TIMEOUT_MS;
}

export function validateTurnTimeoutMs(value: number): void {
	if (!isTurnTimeoutMs(value)) {
		throw new RangeError(`turnTimeoutMs must be a whole number from 0 to ${MAX_TURN_TIMEOUT_MS}.`);
	}
}

export function parseTurnTimeout(argument: string): number | undefined {
	if (argument === "reset") return undefined;
	if (argument === "off") return 0;
	const match = /^(\d+)(ms|s)$/.exec(argument);
	if (!match) throw new Error("Usage: /turn-timeout [90s | 1500ms | off | reset]");
	const timeoutMs = Number(match[1]) * (match[2] === "s" ? 1000 : 1);
	validateTurnTimeoutMs(timeoutMs);
	return timeoutMs;
}

export function formatTurnTimeout(timeoutMs: number): string {
	if (timeoutMs === 0) return "off";
	return timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}s` : `${timeoutMs}ms`;
}

/** Overrides belong to the session, not the current branch or a fork that copied its entries. */
export function restoreTurnTimeout(manager: SessionManager): number | undefined {
	const entries = manager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== TURN_TIMEOUT_ENTRY) continue;
		const data = entry.data;
		if (
			data &&
			typeof data === "object" &&
			"sessionId" in data &&
			data.sessionId === manager.getSessionId() &&
			"timeoutMs" in data
		) {
			if (data.timeoutMs === null) return undefined;
			if (isTurnTimeoutMs(data.timeoutMs)) return data.timeoutMs;
		}
	}
	return undefined;
}
