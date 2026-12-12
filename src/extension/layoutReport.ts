/*
 * The read-only report document for shared-memory layouts.
 *
 * Kept in an editor tab rather than written to disk: like the compiled mlog
 * preview, it describes one build and is not project content. A fresh query per
 * report avoids leaving a stale tab that looks current.
 */

import * as vscode from 'vscode';

export const LAYOUT_SCHEME = 'mindc-layout';
const LAYOUT_LANGUAGE_ID = 'markdown';

export class SharedLayoutReport implements vscode.TextDocumentContentProvider, vscode.Disposable {
	private readonly contents = new Map<string, string>();
	private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
	private revision = 0;

	readonly onDidChange = this.emitter.event;

	constructor(context: vscode.ExtensionContext) {
		context.subscriptions.push(this);
		context.subscriptions.push(
			vscode.workspace.registerTextDocumentContentProvider(LAYOUT_SCHEME, this)
		);
	}

	provideTextDocumentContent(uri: vscode.Uri): string {
		return this.contents.get(uri.toString()) ?? '';
	}

	/** Record and open a report. */
	async show(markdown: string, name = 'shared-layout'): Promise<vscode.Uri> {
		this.revision++;
		const uri = vscode.Uri.from({
			scheme: LAYOUT_SCHEME,
			path: `/${name}.md`,
			query: `v${this.revision}`,
		});
		this.contents.set(uri.toString(), markdown);
		this.emitter.fire(uri);

		const document = await vscode.workspace.openTextDocument(uri);
		if (document.languageId !== LAYOUT_LANGUAGE_ID) {
			await vscode.languages.setTextDocumentLanguage(document, LAYOUT_LANGUAGE_ID);
		}
		await vscode.window.showTextDocument(document, {
			viewColumn: vscode.ViewColumn.Beside,
			preview: true,
			preserveFocus: false,
		});
		return uri;
	}

	dispose(): void {
		this.emitter.dispose();
		this.contents.clear();
	}
}
