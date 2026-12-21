import type { Env } from "../env";
import { buildCaption } from "../../domain/note";
import type { Note } from "../../domain/published";
import { TELEGRAM_MAX_BYTES, TRANSCRIBE_MAX_BYTES, formatRecordedAt, recordedTs, stateKey } from "../../domain/recording";
import { runSetup } from "../setup";
import { openSteps } from "@voice-notes/core";
import { syncIssues } from "../issues";
import { syncTasks } from "../tasks";
import { readImage, summarize } from "../understand";
import { captionNotice, refreshNote } from "./show";
import type { Ports, State } from "./types";

export async function processNote(env: Env, ports: Ports, key: string, lastAttempt: boolean): Promise<void> {
	const { channel, tracker, notes, ledger, llm, recordings } = ports;
	const obj = await recordings.get(key);
	if (!obj) {
		// Аудіо видаляється лише після успішної відправки, тож це повторна доставка.
		console.log(`${key} not found, already processed`);
		return;
	}

	const run = await openSteps<State>(env, stateKey(key), lastAttempt);
	const { step } = run;
	const recordedAt = formatRecordedAt(key, env.TIMEZONE);
	const { contentType } = obj;
	const isText = contentType.startsWith("text/"); // написаний текст: він і є транскриптом
	const isPhoto = contentType.startsWith("image/"); // фото: «транскрипт» — підпис і текст із зображення
	console.log(`note ${key}: start ${isText ? "text" : isPhoto ? "photo" : "audio"} ${contentType}, ${(obj.size / 1000).toFixed(0)} КБ, attempt ${lastAttempt ? "last" : "regular"}`);
	const source = { blob: async () => new Blob([await obj.bytes()], { type: contentType }), metadata: obj.metadata };

	// Задовгий для транскрипції в межах 15 хв: не ретраїмо, шлемо оригінал без транскрипту.
	if (obj.size > TRANSCRIBE_MAX_BYTES) {
		await step("audioSent", async () => {
			const mb = (obj.size / 1_000_000).toFixed(1);
			if (obj.size > TELEGRAM_MAX_BYTES) {
				await channel.say(
					`🎙 Запис ${recordedAt} (${mb} МБ) завеликий і для транскрипції (ліміт 25 МБ), і для Telegram-бота (50 МБ).\n` +
						`Ключ: ${key}. Файл лишається в R2 до 7 днів.`,
				);
			} else {
				await channel.publishRecording(
					source,
					`Запис ${recordedAt}`,
					`Запис ${recordedAt}\n\nФайл ${mb} МБ більший за ліміт транскрипції (25 МБ), тому без транскрипту й summary.`,
				);
			}
			return true;
		});
		await recordings.remove(key);
		return;
	}

	const transcript = await step("transcript", async () =>
		isText
			? (await obj.text()).trim()
			: isPhoto
				? await readImage(llm, await obj.bytes(), contentType, await recordings.caption(key), lastAttempt)
				: await llm.transcribe(await obj.bytes(), contentType),
	);
	const meta = await step("meta", () => summarize(llm, transcript, recordedAt, lastAttempt));
	console.log(`note ${key}: transcript ${transcript.length} символів, ideas=${meta.ideas.length} tasks=${meta.tasks.length} discard=${meta.discard ?? "none"}`);

	// Тиша, шум або голосове «скасуй»: нічого не публікуємо, прибираємо все, включно з оригіналом у каналі.
	if (meta.discard) {
		console.log(`${key} discarded: ${meta.discard}`);
		await channel.removeOrigin(obj.metadata);
		await recordings.remove(key);
		return;
	}

	// Команди налаштування Todoist («створи проєкт…») — до тріажу, щоб задачі вже бачили новий проєкт.
	const setup = await runSetup(llm, tracker, transcript, run);

	// Тріаж задач для Todoist. Невдалий тріаж не блокує нотатку: вона прийде без кнопки.
	const triaged = await step("triage", async () => {
		const snap = meta.tasks.length ? await tracker.snapshot() : null;
		return snap ? await tracker.triage(transcript, meta.tasks, snap, new Date(recordedTs(key))) : null;
	});
	if (meta.tasks.length) console.log(`note ${key}: triage ${triaged ? `${triaged.length} задач` : "не вдався, нотатка без кнопки"}`);
	const noteId = await step("noteId", async () => crypto.randomUUID());
	const messageId = await step("messageId", async () => {
		const max = isText ? channel.limits.textNote : channel.limits.caption;
		const caption = buildCaption(meta, triaged, recordedTs(key), env.TIMEZONE, captionNotice(setup, false), max);
		return isText ? await channel.publishText(caption, transcript) : await channel.publishRecording(source, meta.title, caption);
	});
	// Голосова нотатка: повний транскрипт відповіддю під аудіо (у підпис він не влізе). Текст і фото його вже показують.
	const transcriptIds = isText || isPhoto ? [] : await step("transcriptIds", () => channel.publishTranscript(messageId, transcript));

	// Зберігаємо нотатку для редагування (повторний запис при ретраї нічого не ламає).
	const note: Note = {
		transcript,
		edits: [],
		meta,
		triage: triaged,
		messageId,
		recordedTs: recordedTs(key),
		...(transcriptIds.length && { transcriptIds }),
		...(isText && { text: true }),
		...(setup.length && { setup }),
	};
	await notes.save(noteId, note);
	console.log(`note ${noteId} published as message ${messageId}`);

	// Задачі одразу в Todoist (з посиланням на повідомлення в описі), потім назви задач у підписі стають посиланнями на них.
	const applied = await syncTasks(ports, run, {
		noteId,
		items: triaged,
		description: `🎙 ${meta.title} (${recordedAt})`,
		messageUrl: channel.linkTo(messageId),
	});
	// Задачі, що є роботою над проєктом, — ще й issues у GitHub.
	const issuesApplied = await syncIssues(ports, run, {
		noteId,
		items: triaged,
		description: `${meta.title} (${recordedAt})`,
		messageUrl: channel.linkTo(messageId),
	});
	if (applied !== undefined || issuesApplied !== undefined) {
		await step("tasksMarked", async () => {
			await refreshNote(env, ports, noteId, applied === false, issuesApplied === false);
			return true;
		});
	}
	if (applied !== undefined) {
		// Фото — коментарем-вкладенням до кожної створеної задачі. Збій на останній спробі не блокує нотатку.
		if (isPhoto && applied) {
			await step(
				"photoAttached",
				async () => {
					const ids = Object.values(await ledger.get(noteId)).map((t) => t.id);
					await tracker.attachFile(run.state.actionId!, ids, await source.blob(), `${meta.title.slice(0, 60) || "photo"}.jpg`);
					console.log(`photo attached to ${ids.length} tasks`);
					return true;
				},
				{ onFinalFailure: () => true },
			);
		}
	}

	// Голосове, надіслане в канал, видаляємо: нотатка вище містить те саме аудіо.
	await step("originalDeleted", async () => {
		await channel.removeOrigin(obj.metadata);
		return true;
	});

	await recordings.remove(key);
	console.log(`note ${key}: done`);
}
