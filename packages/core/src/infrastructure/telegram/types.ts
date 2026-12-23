export type TgFile = { file_id: string; file_size?: number; mime_type?: string };

export type TgMessage = {
	message_id: number;
	date: number;
	chat: { id: number; type: string };
	from?: { id: number };
	// Тема (thread) чату: є в повідомленнях усередині теми, у «головному» чаті її немає.
	message_thread_id?: number;
	text?: string;
	caption?: string;
	voice?: TgFile;
	audio?: TgFile;
	photo?: TgFile[]; // розміри від меншого до більшого
	document?: TgFile; // файл без стиснення (зображення, надіслане «як файл», має mime_type image/*)
	// Telegram віддає повідомлення, на яке відповіли, разом із текстом: так бот агента знаходить сесію за посиланням у пості.
	// entities: у клікабельного слова адреса лежить у text_link.url, а не в тексті
	reply_to_message?: { message_id: number; text?: string; caption?: string; entities?: { type: string; url?: string }[]; caption_entities?: { type: string; url?: string }[] };
};

export type ReceivedMessage = {
	contentType: string;
	fileId?: string; // для тексту немає
	kind: string; // voice | audio | text | photo
	caption?: string; // підпис до фото: іде в модель разом із зображенням
	// Голосове з каналу видаляється після публікації нотатки: нотатка містить те саме аудіо.
	deleteChatId?: string;
	deleteMessageId?: string;
	// Відповідь голосовим на нотатку в каналі: інструкція редагування цієї нотатки.
	replyTo?: string;
};

// Куди передати прийняте повідомлення (кладе запис у R2 і чергу).
// Повертає false, якщо повідомлення вже прибране (правка): тоді ✍ не ставимо.
export type StoreMessage = (key: string, body: ArrayBuffer, message: ReceivedMessage) => Promise<boolean>;

// Сутності тексту: посилання на задачі й розгортувана цитата оригіналу.
export type TgTextLink = { type: "text_link"; offset: number; length: number; url: string };
export type TgEntity = TgTextLink | { type: "expandable_blockquote"; offset: number; length: number };

type ChatId = string | number;
type MessageRef = { message_id: number };
// Inline-кнопки під повідомленням: callback_data (до 64 байт) повертається боту в callback_query.
export type TgInlineKeyboard = { inline_keyboard: ({ text: string; callback_data: string } | { text: string; url: string })[][] };

// Методи Bot API, які використовує воркер: параметри й результат. Ключі — назви методів.
export type TgMethods = {
	sendMessage: {
		params: { chat_id: ChatId; message_thread_id?: number; text: string; parse_mode?: "HTML"; entities?: TgEntity[]; link_preview_options?: { is_disabled: boolean }; reply_markup?: TgInlineKeyboard; reply_parameters?: { message_id: number } };
		result: MessageRef;
	};
	createForumTopic: { params: { chat_id: ChatId; name: string }; result: { message_thread_id: number } };
	editForumTopic: { params: { chat_id: ChatId; message_thread_id: number; name?: string; icon_custom_emoji_id?: string }; result: boolean };
	getForumTopicIconStickers: { params: Record<string, never>; result: { emoji?: string; custom_emoji_id?: string }[] };
	deleteForumTopic: { params: { chat_id: ChatId; message_thread_id: number }; result: boolean };
	pinChatMessage: { params: { chat_id: ChatId; message_id: number; disable_notification?: boolean }; result: boolean };
	sendAudio: { params: { chat_id: ChatId; audio: string; title: string; caption: string }; result: MessageRef };
	sendVoice: { params: { chat_id: ChatId; voice: string; caption: string }; result: MessageRef };
	// photo — id файлу чи https-адреса (для завантаження файлу body — FormData)
	sendPhoto: { params: { chat_id: ChatId; photo: string; caption: string; message_thread_id?: number }; result: MessageRef };
	sendAnimation: { params: { chat_id: ChatId; animation: string; caption: string; message_thread_id?: number }; result: MessageRef };
	editMessageText: {
		params: { chat_id: ChatId; message_id: number; text: string; parse_mode?: "HTML"; entities?: TgEntity[]; link_preview_options?: { is_disabled: boolean }; reply_markup?: TgInlineKeyboard };
		result: MessageRef;
	};
	editMessageReplyMarkup: { params: { chat_id: ChatId; message_id: number; reply_markup: TgInlineKeyboard }; result: MessageRef };
	editMessageCaption: {
		params: { chat_id: ChatId; message_id: number; caption: string; caption_entities: TgEntity[] };
		result: MessageRef;
	};
	answerCallbackQuery: { params: { callback_query_id: string; text?: string }; result: boolean };
	deleteMessage: { params: { chat_id: ChatId; message_id: number }; result: boolean };
	setMyCommands: { params: { commands: { command: string; description: string }[]; scope?: { type: "all_private_chats" } }; result: boolean };
	setMessageReaction: {
		params: { chat_id: ChatId; message_id: number; reaction: { type: "emoji"; emoji: string }[] };
		result: boolean;
	};
	getFile: { params: { file_id: string }; result: { file_path: string } };
	getMe: { params: Record<string, never>; result: { id: number; username?: string; has_topics_enabled?: boolean; allows_users_to_create_topics?: boolean } };
	// Керовані боти (Bot API 9.6): токен бота, створеного власником через менеджера
	getManagedBotToken: { params: { user_id: number }; result: string };
	getWebhookInfo: { params: Record<string, never>; result: { url: string; allowed_updates?: string[] } };
	setWebhook: { params: { url: string; secret_token: string; allowed_updates: string[] }; result: boolean };
};

// Натискання inline-кнопки: хто натиснув, під яким повідомленням і що було в callback_data.
export type TgCallbackQuery = { id: string; from: { id: number }; message?: { message_id: number; chat: { id: number; type: string }; text?: string; message_thread_id?: number }; data?: string };

// Оновлення з вебхука: повідомлення (приват), дописи каналу й натискання кнопок.
// managed_bot: власник створив бота через менеджера (посилання t.me/newbot/...); токен забирають через getManagedBotToken.
export type TgManagedBot = { user: { id: number }; bot: { id: number; username?: string } };
export type TgUpdate = { message?: TgMessage; channel_post?: TgMessage; callback_query?: TgCallbackQuery; managed_bot?: TgManagedBot };
