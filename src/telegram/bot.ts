import TelegramBot from 'node-telegram-bot-api';

const telegramToken = process.env.TELEGRAM_BOT_TOKEN!;
const telegramChatId = process.env.TELEGRAM_CHAT_ID!;
const bot = new TelegramBot(telegramToken, { polling: false });

export async function sendTelegramMessage(message: string): Promise<void> {
    try {
        await bot.sendMessage(telegramChatId, message, {
            parse_mode: 'Markdown',
            disable_web_page_preview: true,
        });
    } catch (error: any) {
        console.error(`⚠️ [Telegram] Failed to send message: ${error.message}`);
        // Don't throw - we don't want to crash the bot if Telegram is unavailable
    }
}
