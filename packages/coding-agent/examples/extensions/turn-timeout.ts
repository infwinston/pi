/**
 * Give each model reply and its tool calls one shared deadline.
 * Load with `pi -e ./turn-timeout.ts`. Set `turnTimeoutMs` in settings.json or use
 * /turn-timeout [90s | 1500ms | off | reset]. The default is off.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TOOL = "time_remaining";
const ENTRY = "pi.turn-timeout";
// Node treats delays above this limit as 1 ms.
const MAX_MS = 2_147_483_647;

interface TimedTurn {
	turnIndex: number;
	limitMs: number;
	deadline: number;
	timer: ReturnType<typeof setTimeout>;
	signal?: AbortSignal;
}

export default function turnTimeout(pi: ExtensionAPI) {
	let defaultMs: number | undefined;
	let overrideMs: number | undefined;
	let turn: TimedTurn | undefined;
	let toolAllowed = true;
	let registered = false;
	let pendingToolChange = false;

	function clearTurn() {
		if (!turn) return;
		clearTimeout(turn.timer);
		turn.signal?.removeEventListener("abort", clearTurn);
		turn = undefined;
	}

	function expire(ctx: ExtensionContext) {
		if (!turn) return;
		const { limitMs } = turn;
		clearTurn();
		ctx.abort();
		report(ctx, `Turn timed out after ${format(limitMs)}.`, "error");
	}

	function syncTool() {
		pendingToolChange = false;
		const enabled = toolAllowed && (overrideMs ?? defaultMs ?? 0) > 0;
		if (!registered) {
			if (!enabled) return;
			pi.registerTool({
				name: TOOL,
				label: "Time remaining",
				description: "Check seconds left in this turn. The next reply gets a fresh limit.",
				promptSnippet: "Check the current turn's remaining time",
				promptGuidelines: [
					"Use time_remaining to check how much time is left when the tool runs. The result describes the previous turn by the time you receive it. Your current turn has a fresh time limit.",
				],
				parameters: Type.Object({}, { additionalProperties: false }),
				async execute() {
					if (!turn) throw new Error("No timed turn is active.");
					const remainingSeconds = Math.max(0, Math.ceil(turn.deadline - performance.now())) / 1000;
					const limitSeconds = turn.limitMs / 1000;
					const text = `${remainingSeconds} of ${limitSeconds} seconds left when checked in turn ${turn.turnIndex + 1}.`;
					return {
						content: [{ type: "text", text }],
						details: { turnIndex: turn.turnIndex, remainingSeconds, limitSeconds },
					};
				},
			});
			registered = true;
		}
		const tools = pi.getActiveTools();
		if (tools.includes(TOOL) === enabled) return;
		if (enabled && !pi.getAllTools().some((tool) => tool.name === TOOL)) return;
		pi.setActiveTools(enabled ? [...tools, TOOL] : tools.filter((name) => name !== TOOL));
	}

	function finishTurn() {
		clearTurn();
		if (pendingToolChange) syncTool();
	}

	pi.on("session_start", (_event, ctx) => {
		const settings = pi.getSettings();
		// Extension settings come from JSON and aren't in Pi's built-in settings schema.
		const value = "turnTimeoutMs" in settings ? settings.turnTimeoutMs : undefined;
		if (value !== undefined && !validMs(value)) {
			report(ctx, `Invalid turnTimeoutMs: expected whole milliseconds from 0 to ${MAX_MS}.`, "error");
		} else {
			defaultMs = value;
		}
		toolAllowed = allowsClock(settings.defaultTools);
		overrideMs = restoreOverride(ctx);
		syncTool();
	});
	pi.on("session_tree", syncTool);
	pi.on("session_shutdown", clearTurn);
	pi.on("agent_end", finishTurn);

	pi.registerCommand("turn-timeout", {
		description: "Show or set the time limit per turn: 90s, 1500ms, off or reset",
		async handler(args, ctx) {
			const argument = args.trim();
			if (argument) {
				const value = parseTimeout(argument);
				if (value === undefined) {
					report(ctx, `Usage: /turn-timeout [90s | 1500ms | off | reset]. Maximum ${MAX_MS}ms.`, "error");
					return;
				}
				pi.appendEntry(ENTRY, { sessionId: ctx.sessionManager.getSessionId(), timeoutMs: value });
				overrideMs = value ?? undefined;
				// Keep the tool available to the current batch even when switching timing off.
				if (ctx.signal) pendingToolChange = true;
				else syncTool();
			}
			const source = overrideMs !== undefined ? "session" : defaultMs !== undefined ? "settings" : "default";
			const when = ctx.signal ? " next turn" : "";
			report(ctx, `Turn timeout${when}: ${format(overrideMs ?? defaultMs ?? 0)} (${source})`);
		},
	});

	pi.on("turn_start", ({ turnIndex }, ctx) => {
		clearTurn();
		const limitMs = overrideMs ?? defaultMs;
		const signal = ctx.signal;
		if (!limitMs || signal?.aborted) return;
		const current = {
			turnIndex,
			limitMs,
			deadline: performance.now() + limitMs,
			signal,
			timer: setTimeout(() => {
				if (turn === current) expire(ctx);
			}, limitMs),
		};
		turn = current;
		signal?.addEventListener("abort", clearTurn, { once: true });
	});

	// before_agent_start runs only once per prompt. A change during a tool batch must be
	// visible on the very next request, without writing a deadline into the transcript.
	pi.on("context_with_system", ({ messages }) => {
		const head = messages[0];
		if (!turn || head?.role !== "system") return;
		const guidance = [
			`Each turn has a ${format(turn.limitMs)} limit shared by your reply and all its tool calls. If you exceed this time limit, Pi will terminate your turn. Pi asks running tools to stop, but they may finish late. Each new reply gets a fresh limit.`,
			"Plan your work within this limit. Before starting an operation, check whether it is likely to finish in time. If not, split it into smaller steps across turns or defer it.",
		].join("\n");
		head.sections = { ...head.sections, turn_timeout: `<turn_timeout>\n${guidance}\n</turn_timeout>` };
	});

	// Synchronous work can cross the deadline before the timer gets an event-loop tick.
	pi.on("tool_call", (_event, ctx) => {
		if (turn && performance.now() >= turn.deadline) {
			expire(ctx);
			return { block: true, reason: "Turn timed out", terminate: true };
		}
	});
	pi.on("turn_end", (_event, ctx) => {
		if (turn && performance.now() >= turn.deadline) expire(ctx);
		finishTurn();
	});
}

function report(ctx: ExtensionContext, message: string, level: "info" | "error" = "info") {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else console.error(message);
}

function validMs(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_MS;
}

function format(ms: number): string {
	if (ms === 0) return "off";
	return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

/** A null entry resets the override; undefined means the command was invalid. */
function parseTimeout(argument: string): number | null | undefined {
	if (argument === "reset") return null;
	if (argument === "off") return 0;
	const match = /^(\d+)(ms|s)$/.exec(argument);
	if (!match) return undefined;
	const ms = Number(match[1]) * (match[2] === "s" ? 1000 : 1);
	return validMs(ms) ? ms : undefined;
}

// Pi passes the merged JSON through without validation. Plain names replace the defaults;
// a list of modifiers alone changes the default selection in order.
function allowsClock(tools: unknown): boolean {
	if (tools === undefined) return true;
	if (!Array.isArray(tools) || !tools.every((name) => typeof name === "string")) return false;
	let enabled =
		tools.includes(TOOL) || (tools.length > 0 && tools.every((name) => name.startsWith("+") || name.startsWith("-")));
	for (const name of tools) {
		if (name === `+${TOOL}`) enabled = true;
		if (name === `-${TOOL}`) enabled = false;
	}
	return enabled;
}

/** Scan all branches, but ignore entries copied from a parent session by a fork or clone. */
function restoreOverride(ctx: ExtensionContext): number | undefined {
	const entries = ctx.sessionManager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
		const data = entry.data;
		if (
			data &&
			typeof data === "object" &&
			"sessionId" in data &&
			data.sessionId === ctx.sessionManager.getSessionId() &&
			"timeoutMs" in data
		) {
			if (data.timeoutMs === null) return undefined;
			if (validMs(data.timeoutMs)) return data.timeoutMs;
		}
	}
	return undefined;
}
