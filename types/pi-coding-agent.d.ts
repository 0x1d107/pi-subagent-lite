declare module "@mariozechner/pi-coding-agent" {
	export interface AgentToolResult<TDetails = unknown> {
		content: Array<{ type: "text"; text: string }>;
		isError?: boolean;
		details?: TDetails;
	}

	export type AgentToolUpdateCallback<TDetails = unknown> = (result: AgentToolResult<TDetails>) => void;

	export interface ToolRenderResultOptions {
		expanded: boolean;
		isPartial: boolean;
	}

	export interface ToolRenderContext {
		args: any;
		toolCallId: string;
		invalidate: () => void;
		lastComponent: import("@mariozechner/pi-tui").Component | undefined;
		state: any;
		cwd: string;
		executionStarted: boolean;
		argsComplete: boolean;
		isPartial: boolean;
		expanded: boolean;
		showImages: boolean;
		isError: boolean;
	}

	export interface ToolContext {
		cwd: string;
		hasUI: boolean;
	}

	export interface SessionManagerLike {
		getSessionId?(): string;
		getSessionFile?(): string | null;
	}

	export interface ExtensionToolContext extends ToolContext {
		sessionManager?: SessionManagerLike;
	}

	export interface ExtensionUIDialogOptions {
		signal?: AbortSignal;
		timeout?: number;
	}

	export interface ExtensionUIContext {
		select(title: string, options: string[], opts?: ExtensionUIDialogOptions): Promise<string | undefined>;
		confirm(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean>;
		input(title: string, placeholder?: string, opts?: ExtensionUIDialogOptions): Promise<string | undefined>;
		editor(title: string, prefill?: string): Promise<string | undefined>;
		notify(message: string, type?: "info" | "warning" | "error"): void;
	}

	export interface ExtensionCommandContext {
		cwd: string;
		hasUI: boolean;
		mode?: "tui" | "rpc" | "json" | "print";
		ui: ExtensionUIContext;
		sessionManager?: SessionManagerLike;
	}

	export interface ExtensionAPI {
		registerCommand(
			name: string,
			options: {
				description?: string;
				getArgumentCompletions?: (
					argumentPrefix: string,
				) => Array<{ value: string; label: string }> | null | Promise<Array<{ value: string; label: string }> | null>;
				handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
			},
		): void;

		registerTool(tool: {
			name: string;
			label: string;
			description: string;
			promptSnippet?: string;
			promptGuidelines?: string[];
			parameters: unknown;
			execute(
				toolCallId: string,
				params: any,
				signal: AbortSignal | undefined,
				onUpdate: AgentToolUpdateCallback | undefined,
				ctx: ExtensionToolContext,
			): Promise<AgentToolResult>;
			renderCall?: (args: any, theme: any, context: ToolRenderContext) => import("@mariozechner/pi-tui").Component;
			renderResult?: (result: AgentToolResult, options: ToolRenderResultOptions, theme: any, context: ToolRenderContext) => import("@mariozechner/pi-tui").Component;
		}): void;
	}

	/** Markdown element styles for the active pi theme. */
	export function getMarkdownTheme(): import("@mariozechner/pi-tui").MarkdownTheme;
}
