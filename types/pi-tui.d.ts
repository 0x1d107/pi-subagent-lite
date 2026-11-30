declare module "@mariozechner/pi-tui" {
	export interface Component {
		render(width: number): string[];
		invalidate(): void;
		handleInput?(data: string): void;
		wantsKeyRelease?: boolean;
	}

	export class Text implements Component {
		constructor(text?: string, paddingX?: number, paddingY?: number, customBgFn?: (text: string) => string);
		setText(text: string): void;
		setCustomBgFn(customBgFn?: (text: string) => string): void;
		invalidate(): void;
		render(width: number): string[];
	}

	export class Container implements Component {
		children: Component[];
		addChild(component: Component): void;
		removeChild(component: Component): void;
		clear(): void;
		invalidate(): void;
		render(width: number): string[];
	}

	export class Spacer implements Component {
		constructor(lines?: number);
		setLines(lines: number): void;
		invalidate(): void;
		render(width: number): string[];
	}

	export interface MarkdownTheme {
		heading: (text: string) => string;
		link: (text: string) => string;
		linkUrl: (text: string) => string;
		code: (text: string) => string;
		codeBlock: (text: string) => string;
		codeBlockBorder: (text: string) => string;
		quote: (text: string) => string;
		quoteBorder: (text: string) => string;
		hr: (text: string) => string;
		listBullet: (text: string) => string;
		bold: (text: string) => string;
		italic: (text: string) => string;
		strikethrough: (text: string) => string;
		underline: (text: string) => string;
		highlightCode?: (code: string, lang?: string) => string[];
		codeBlockIndent?: string;
	}

	export class Markdown implements Component {
		constructor(text: string, paddingX: number, paddingY: number, theme: MarkdownTheme);
		setText(text: string): void;
		invalidate(): void;
		render(width: number): string[];
	}
}
