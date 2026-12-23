/**
 * Give each user request one deadline across all model replies, tools and retries.
 * Load with `pi -e ./turn-timeout.ts`. Set `turnTimeoutMs` in settings.json or use
 * /turn-timeout [90s | 1500ms | off | reset]. The default is off.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TOOL = "time_remaining";
const ENTRY = "pi.turn-timeout";
// Node treats delays above this limit as 1 ms.
const MAX_MS = 2_147_483_647;

interface TimedRequest {
	limitMs: number;
	deadline: number;
	timer?: ReturnType<typeof setTimeout>;
	signal?: AbortSignal;
}

export default function turnTimeout(pi: ExtensionAPI) {
	let defaultMs: number | undefined;
	let overrideMs: number | undefined;
	let request: TimedRequest | undefined;
	let toolAllowed = true;
	let registered = false;
	let pendingToolChange = false;

	function clearRequest() {
		if (!request) return;
		clearTimeout(request.timer);
		request.signal?.removeEventListener("abort", clearRequest);
		request = undefined;
	}

	function expireIfDue(ctx: ExtensionContext): boolean {
		if (!request || performance.now() < request.deadline) return false;
		const { limitMs } = request;
		clearRequest();
		// A preceding agent_settled handler can still be running after Pi becomes idle.
		if (ctx.isIdle()) return true;
		ctx.abort();
		report(ctx, `Request timed out after ${format(limitMs)}.`, "error");
		return true;
	}

	function syncTool() {
		pendingToolChange = false;
		const enabled = toolAllowed && (overrideMs ?? defaultMs ?? 0) > 0;
		if (!registered) {
			if (!enabled) return;
			pi.registerTool({
				name: TOOL,
				label: "Time remaining",
				description: "Check seconds left for the entire user request, including all replies, tools and retries.",
				promptSnippet: "Check the current request's remaining time",
				promptGuidelines: [
					"Use time_remaining before long operations or when unsure what fits. The clock keeps running after each check. Leave time for your final answer.",
				],
				parameters: Type.Object({}, { additionalProperties: false }),
				async execute() {
					if (!request) throw new Error("No timed request is active.");
					const remainingSeconds = Math.max(0, Math.ceil(request.deadline - performance.now())) / 1000;
					const limitSeconds = request.limitMs / 1000;
					const text = `${remainingSeconds} of ${limitSeconds} seconds left for this request when checked.`;
					return {
						content: [{ type: "text", text }],
						details: { remainingSeconds, limitSeconds },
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

	function finishRequest() {
		clearRequest();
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
	pi.on("session_shutdown", clearRequest);
	pi.on("agent_settled", finishRequest);

	pi.registerCommand("turn-timeout", {
		description: "Show or set the time limit per user request: 90s, 1500ms, off or reset",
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
				// Keep the current request's tool selection through retries and continuations.
				if (!ctx.isIdle()) pendingToolChange = true;
				else syncTool();
			}
			const source = overrideMs !== undefined ? "session" : defaultMs !== undefined ? "settings" : "default";
			const label = ctx.isIdle() ? "Request timeout" : "Next request timeout";
			report(ctx, `${label}: ${format(overrideMs ?? defaultMs ?? 0)} (${source})`);
		},
	});

	// This is the first event for an accepted request. Input can be handled or rejected
	// without starting a run. Queued messages inside this run don't restart the clock.
	pi.on("before_agent_start", () => {
		finishRequest();
		const limitMs = overrideMs ?? defaultMs;
		if (limitMs) request = { limitMs, deadline: performance.now() + limitMs };
	});

	pi.on("agent_start", (_event, ctx) => {
		const current = request;
		if (!current) return;
		const signal = ctx.signal;
		if (signal?.aborted) {
			clearRequest();
			return;
		}
		// Each low-level run has a new signal. Keep one deadline even in retry backoff.
		current.signal = signal;
		signal?.addEventListener("abort", clearRequest, { once: true });
		if (expireIfDue(ctx) || current.timer !== undefined) return;

		// Count preparation time but only arm once Pi starts: failed preparation has
		// no agent_settled event. Recheck the deadline because timers may wake early.
		const check = () => {
			if (request !== current || expireIfDue(ctx)) return;
			current.timer = setTimeout(check, Math.ceil(current.deadline - performance.now()));
		};
		check();
	});
	pi.on("agent_end", (_event, ctx) => {
		request?.signal?.removeEventListener("abort", clearRequest);
		expireIfDue(ctx);
	});

	// Don't persist the request's limit as a permanent instruction in the session.
	pi.on("context_with_system", ({ messages }, ctx) => {
		const head = messages[0];
		if (expireIfDue(ctx) || !request || head?.role !== "system") return;
		const guidance = [
			`This entire user request has a ${format(request.limitMs)} time limit. All replies, tool calls and retries share one countdown. It does not reset between replies.`,
			"If you exceed this time limit, Pi will terminate the request. Pi asks running tools to stop, but they may finish late.",
			"Plan your work within the remaining time. Avoid starting operations unlikely to finish in time. If necessary, report partial progress and what remains.",
		].join("\n");
		head.sections = { ...head.sections, turn_timeout: `<turn_timeout>\n${guidance}\n</turn_timeout>` };
	});

	// Synchronous work can cross the deadline before the timer gets an event-loop tick.
	pi.on("tool_call", (_event, ctx) => {
		if (expireIfDue(ctx)) return { block: true, reason: "Request timed out", terminate: true };
	});
	pi.on("turn_end", (_event, ctx) => {
		expireIfDue(ctx);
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
