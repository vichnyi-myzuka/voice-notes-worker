import type { Env } from "../env";
import type { Note } from "../../domain/published";
import { formatRecordedAt, stateKey } from "../../domain/recording";
import { runSetup } from "../setup";
import { openSteps } from "@voice-notes/core";
import { closeIssues, syncIssues } from "../issues";
import { syncTasks } from "../tasks";
import { editNote } from "../understand";
import { captionNotice, showNote } from "./show";
import type { Ports, State } from "./types";

export async function processEdit(env: Env, ports: Ports, key: string, noteId: string, lastAttempt: boolean): Promise<void> {
	const { channel, tracker, notes, ledger, llm, recordings } = ports;
	const obj = await recordings.get(key);
	if (!obj) return; // уже оброблено
	const cleanup = async (messageId?: number) => {
		if (messageId) await channel.setBusy(messageId, false);
		await channel.removeOrigin(obj.metadata); // інструкцію з каналу прибираємо
		await recordings.remove(key);
	};
	const run = await openSteps<State>(env, stateKey(key), lastAttempt);
	const { state, step } = run;

	const note = await notes.load(noteId);
	if (!note) {
		await channel.say("⚠️ Не вдалося відредагувати: нотатку не знайдено (редагувати можна протягом 7 днів).");
		await cleanup();
		return;
	}

	console.log(`edit ${key}: start for note ${noteId}, ${obj.contentType}, ${(obj.size / 1000).toFixed(0)} КБ`);
	const instruction = await step("transcript", async () => {
		await channel.setBusy(note.messageId, true);
		// Текстова відповідь на нотатку — без Whisper.
		return obj.contentType.startsWith("text/") ? (await obj.text()).trim() : await llm.transcribe(await obj.bytes(), obj.contentType);
	});
	console.log(`edit ${key}: instruction ${instruction.length} символів`);
	// Команди налаштування Todoist — до правки, щоб модель уже бачила нові назви проєктів і міток.
	const setup = await runSetup(llm, tracker, instruction, run);
	// Крок зберігає meta і triage разом: triage пишемо в стан до збереження кроку.
	const meta = await step("meta", async () => {
		const snap = await tracker.snapshot();
		const edited = instruction ? await editNote(env, llm, tracker, note, instruction, snap) : null;
		if (instruction && !edited && !lastAttempt) throw new Error("All edit models failed");
		// Інструкція була лише командою налаштування: нотатку лишаємо, але підпис оновимо (звіт про зміни).
		const keepNote = setup.length > 0 && (!edited || (edited.meta.discard && edited.meta.discard !== "delete"));
		// Порожня інструкція або (на останній спробі) збій моделей: нотатку лишаємо як є.
		state.triage = keepNote ? note.triage : (edited?.triage ?? null);
		return keepNote ? note.meta : (edited?.meta ?? { title: "", summary: "", ideas: [], tasks: [], discard: "empty" });
	});
	const triaged = state.triage ?? null;
	if (meta.discard === "delete") {
		// «Видали нотатку»: відкриті задачі в Todoist, саму нотатку в каналі й записи в R2.
		const ids = Object.values(await ledger.get(noteId)).map((t) => t.id);
		const deleted = await tracker.deleteOpenTasks(ids);
		const closed = await closeIssues(ports, noteId); // GitHub не видаляє issues через API: закриваємо
		for (const id of [note.messageId, ...(note.transcriptIds ?? [])]) await channel.remove(id);
		await notes.remove(noteId, note);
		await ledger.remove(noteId);
		console.log(`note ${noteId} deleted by request: ${deleted} open tasks deleted in Todoist, ${closed} issues closed in GitHub`);
		await cleanup();
		return;
	}
	if (meta.discard) {
		console.log(`edit ${noteId} discarded: ${meta.discard}`);
		await cleanup(note.messageId);
		return;
	}

	// Порівнюємо з тим, що вже є в Todoist: змінені задачі оновлюємо, нові створюємо, прибрані видаляємо.
	const applied = await syncTasks(ports, run, {
		noteId,
		items: triaged,
		description: `🎙 ${meta.title} (${formatRecordedAt(String(note.recordedTs), env.TIMEZONE)})`,
		messageUrl: channel.linkTo(note.messageId),
	});

	// Так само з issues: нові задачі проєкту створюємо, змінені оновлюємо, прибрані закриваємо.
	const issuesApplied = await syncIssues(ports, run, {
		noteId,
		items: triaged,
		description: `${meta.title} (${formatRecordedAt(String(note.recordedTs), env.TIMEZONE)})`,
		messageUrl: channel.linkTo(note.messageId),
	});

	const allSetup = [...(note.setup ?? []), ...setup];
	await step("captionEdited", async () => {
		const notice = captionNotice(allSetup, applied === false, issuesApplied === false);
		await showNote(env, ports, noteId, note, { meta, triage: triaged, notice });
		return true;
	});

	const updated: Note = {
		...note,
		edits: [...note.edits, instruction],
		meta,
		triage: triaged,
		...(allSetup.length && { setup: allSetup }),
	};
	await notes.save(noteId, updated);
	console.log(`note ${noteId} edited`);
	await cleanup(note.messageId);
}
