/*
 * The build worker.
 *
 * A full compile runs the optimiser, whose fixed-point loop costs about 36 s on
 * a 100 KB file. That is far too slow to do on the extension host's thread, and
 * far too slow to leave running once the user has moved on, so builds get their
 * own thread and are cancellable.
 *
 * Protocol (parent -> worker): BuildRequest | KnownDocumentsMessage
 *                            (worker -> parent): BuildResponse
 *
 * Cancellation is the parent's business: it terminates the thread, because the
 * optimiser is synchronous and could not read a cancel message anyway.
 */

import { parentPort, workerData } from 'node:worker_threads';

import { compareLayouts, compile } from './bridge';
import { silenceCompilerLogs } from './bridge';
import { attributeDiagnostics } from './analysis';
import { createDocumentAccess, type KnownDocuments } from './documentAccess';
import type {
	BuildCompareResult,
	BuildRequest,
	BuildResponse,
	CompilerDiagnostic,
	EffectiveConfig,
	KnownDocumentsMessage,
} from '../common/types';
import type { CompilerTarget, RunResult } from './bridge';

interface WorkerBootstrap {
	knownPaths: KnownDocuments;
}

const port = parentPort;
if (!port) throw new Error('buildWorker must be run as a worker thread');

silenceCompilerLogs();

const bootstrap = (workerData ?? { knownPaths: {} }) as WorkerBootstrap;

// Which file is which, and why the answer is never the buffer's text, is
// documentAccess.ts.
let access = createDocumentAccess(bootstrap.knownPaths);

port.on('message', (message: BuildRequest | KnownDocumentsMessage) => {
	if ('type' in message) {
		access = createDocumentAccess(message.documents);
		return;
	}
	void run(message);
});

interface CompiledProgram {
	result: RunResult;
	errors: CompilerDiagnostic[];
	warnings: CompilerDiagnostic[];
}

async function compileProgram(uri: string, text: string, config: EffectiveConfig): Promise<CompiledProgram> {
	const target: CompilerTarget = {
		targetVersion: config.targetVersion,
		memoryBlocks: config.memoryBlocks,
		// User paths first, then the headers that ship with the extension: a
		// project header of the same name wins.
		includePaths: [...config.includePaths, ...(config.builtinIncludePaths ?? [])],
	};
	const result = await compile({
		source: text,
		target,
		filePath: access.pathOf(uri),
		readFile: access.readFile,
	});
	const { errors, warnings } = attributeDiagnostics(
		result.errors,
		result.warnings,
		result.tokens,
		access.pathOf(uri),
		result.sources
	);
	return { result, errors, warnings };
}

async function run(request: BuildRequest): Promise<void> {
	try {
		const main = await compileProgram(request.uri, request.text, request.config);

		let compare: BuildCompareResult | undefined;
		if (request.compareWith) {
			const peer = await compileProgram(
				request.compareWith.uri,
				request.compareWith.text,
				request.config
			);
			const mainLayout = main.result.layout;
			const peerLayout = peer.result.layout;
			compare = {
				peerUri: request.compareWith.uri,
				peerSuccess: peer.result.success,
				peerLayout,
				peerErrors: peer.errors,
				peerWarnings: peer.warnings,
				comparison:
					mainLayout && peerLayout ? compareLayouts(mainLayout, peerLayout) : null,
				...(peer.result.fatalError ? { peerFatalError: peer.result.fatalError } : {}),
			};
		}

		const response: BuildResponse = {
			id: request.id,
			ok: true,
			success: main.result.success,
			code: main.result.code,
			instructionCount: main.result.code ? main.result.code.split('\n').length : 0,
			errors: main.errors,
			warnings: main.warnings,
			layout: main.result.layout,
			...(compare ? { compare } : {}),
			...(main.result.fatalError ? { fatalError: main.result.fatalError } : {}),
			elapsedMs: main.result.elapsedMs,
		};
		port!.postMessage(response);
	} catch (error) {
		port!.postMessage({
			id: request.id,
			ok: false,
			success: false,
			code: '',
			instructionCount: 0,
			errors: [
				{
					severity: 'error',
					message: error instanceof Error ? error.message : String(error),
				},
			],
			warnings: [],
			layout: null,
			fatalError: error instanceof Error ? (error.stack ?? error.message) : String(error),
			elapsedMs: 0,
		} satisfies BuildResponse);
	}
}
