import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import type { BotState } from "./state.js";

interface TelegramUpdate {
  update_id: number;
  message?: {
    chat: { id: number | string };
    text?: string;
    from?: { id?: number | string; username?: string };
  };
}

export interface TelegramCommandHandlers {
  stop: () => Promise<string> | string;
  status: () => Promise<string> | string;
  report: () => Promise<string> | string;
  balance: () => Promise<string> | string;
}

export class TelegramBot {
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private readonly baseUrl: string | null;

  constructor(
    private readonly config: Config,
    private readonly state: BotState,
    private readonly logger: Logger,
  ) {
    this.baseUrl = config.telegramBotToken ? `https://api.telegram.org/bot${config.telegramBotToken}` : null;
  }

  get enabled(): boolean {
    return Boolean(this.baseUrl);
  }

  start(handlers: TelegramCommandHandlers): void {
    if (!this.baseUrl) {
      this.logger.warn("Telegram disabled: TELEGRAM_BOT_TOKEN missing");
      return;
    }
    if (this.timer) return;

    this.timer = setInterval(() => {
      void this.pollSafely(handlers);
    }, this.config.telegramPollMs);
    this.timer.unref();
    void this.pollSafely(handlers);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async send(text: string): Promise<void> {
    if (!this.baseUrl) return;
    await fetch(`${this.baseUrl}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: this.config.telegramAllowedChatId,
        text: text.slice(0, 3900),
        disable_web_page_preview: true,
      }),
    });
  }

  private async poll(handlers: TelegramCommandHandlers): Promise<void> {
    if (!this.baseUrl) return;
    const offset = this.state.snapshot().lastTelegramUpdateId + 1;
    const response = await fetch(`${this.baseUrl}/getUpdates?timeout=0&offset=${offset}`);
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      const description = telegramErrorDescription(detail);
      throw new Error(`Telegram getUpdates ${response.status}${description ? `: ${description}` : ""}`);
    }
    const body = (await response.json()) as { ok: boolean; result: TelegramUpdate[] };
    if (!body.ok) throw new Error("Telegram getUpdates returned ok=false");

    for (const update of body.result) {
      this.state.setTelegramUpdateId(update.update_id);
      await this.handleUpdate(update, handlers);
    }
  }

  private async pollSafely(handlers: TelegramCommandHandlers): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.poll(handlers);
    } catch (error) {
      this.logger.warn("Telegram poll failed", { error: (error as Error).message });
    } finally {
      this.polling = false;
    }
  }

  private async handleUpdate(update: TelegramUpdate, handlers: TelegramCommandHandlers): Promise<void> {
    const message = update.message;
    if (!message?.text) return;
    const chatId = String(message.chat.id);
    const fromId = message.from?.id === undefined ? "" : String(message.from.id);
    if (chatId !== this.config.telegramAllowedChatId || !this.config.telegramAllowedUserIds.includes(fromId)) {
      this.logger.warn("Ignored unauthorized Telegram command", { chatId, fromId });
      return;
    }

    const command = message.text.trim().split(/\s+/)[0]?.split("@")[0]?.toLowerCase();
    if (command === "/stop") {
      await this.send(await handlers.stop());
    } else if (command === "/status") {
      await this.send(await handlers.status());
    } else if (command === "/report") {
      await this.send(await handlers.report());
    } else if (command === "/balance") {
      await this.send(await handlers.balance());
    } else {
      await this.send("Commandes: /status, /balance, /report, /stop");
    }
  }
}

function telegramErrorDescription(body: string): string {
  if (!body) return "";
  try {
    const parsed = JSON.parse(body) as { description?: unknown };
    return typeof parsed.description === "string" ? parsed.description : body.slice(0, 200);
  } catch {
    return body.slice(0, 200);
  }
}
