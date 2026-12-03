/**
 * Етап 8 (S8-2B): 🔌 підготовлені інтерфейси (docs/stage8-design.md §9) — НЕ підключені й без мережі:
 *  - SpeechToText: NullSpeechToText завжди «not_configured» (голос не розпізнається, нікуди не надсилається);
 *  - CommandInterpreter: RuleBasedInterpreter = parseCommand; LlmCommandInterpreter без провайдера відмовляє, НЕ
 *    викликаючи нічого; з вигаданим провайдером (тест) — модель лише пропонує інтент з переліку, маршрут будує той самий
 *    buildIntent і перевіряє INTERPRETER_ROUTES (спроба «натиснути» підтвердження / невідомий інтент → invalid_response),
 *    текст користувача маскується перед надсиланням.
 * Ядро бота голос не розпізнає: відповідає «голосові команди ще не підключені» (перевірено тут через справжнє ядро).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LlmProvider, LlmRequest, LlmResponse } from "~/integrations/llm/types";
import { INTENT_NAMES, buildIntent, parseCommand } from "~/modules/messenger/interpreter";
import { LLM_PROPOSE_TOOL, LlmCommandInterpreter, RuleBasedInterpreter, llmProposalTool } from "~/modules/messenger/interpreter/llm";
import { NullSpeechToText, SPEECH_MAX_SECONDS } from "~/modules/messenger/interpreter/speech";
import { createTestEnv, type TestEnv } from "../../helpers";
import { createBotHarness, ev, joined, type BotHarness } from "../warehouse/helpers";

class FakeProvider implements LlmProvider {
  readonly id = "fake";
  readonly model = "fake-model";
  requests: LlmRequest[] = [];
  constructor(private readonly reply: (req: LlmRequest) => LlmResponse | Promise<LlmResponse>) {}
  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(req);
    return this.reply(req);
  }
}

const toolReply = (input: unknown): LlmResponse => ({ text: "", toolCalls: [{ name: LLM_PROPOSE_TOOL, input }], usage: { inputTokens: 1, outputTokens: 1 }, costUsd: null });

describe("SpeechToText (prepared, not connected)", () => {
  it("NullSpeechToText never recognises anything", async () => {
    const stt = new NullSpeechToText();
    const input = { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/ogg", durationSec: 3, languageHint: "uk" as const };
    expect(await stt.transcribe(input)).toEqual({ ok: false, reason: "not_configured" });
    expect(await stt.transcribe({ ...input, durationSec: SPEECH_MAX_SECONDS + 1 })).toEqual({ ok: false, reason: "too_long" });
  });
});

describe("CommandInterpreter", () => {
  it("RuleBasedInterpreter returns exactly parseCommand", async () => {
    const rules = new RuleBasedInterpreter();
    expect(await rules.interpret("Створи всі накладні", "uk")).toEqual({ status: "intent", intent: parseCommand("Створи всі накладні", "uk"), source: "rules" });
    expect(await rules.interpret("розкажи анекдот", "uk")).toEqual({ status: "none", source: "rules" });
  });

  it("LlmCommandInterpreter without a provider refuses and calls nothing", async () => {
    expect(await new LlmCommandInterpreter(null).interpret("створи всі накладні", "uk")).toEqual({ status: "refused", reason: "not_configured" });
  });

  it("with a (fake) provider: a proposal from the list → the same route as the rules; phone numbers are masked", async () => {
    const provider = new FakeProvider(() => toolReply({ intent: "orders.byCountry", country: "de" }));
    const r = await new LlmCommandInterpreter(provider).interpret("замовлення до Німеччини, клієнт +380 67 123 45 67", "uk");
    expect(r).toEqual({ status: "intent", intent: buildIntent("orders.byCountry", { country: "DE" }), source: "llm" });
    expect(provider.requests).toHaveLength(1);
    const sent = provider.requests[0]!;
    expect(sent.messages[0]!.content).not.toContain("123 45 67");
    expect(sent.tools?.map((t) => t.name)).toEqual([LLM_PROPOSE_TOOL]);
    expect(llmProposalTool().inputSchema).toMatchObject({ properties: { intent: { enum: [...INTENT_NAMES] } } });
  });

  it("a model cannot press a confirmation or invent routes: anything outside the intent list → invalid_response", async () => {
    for (const bad of [
      { intent: "confirm.yes", id: "00000000-0000-4000-8000-000000000000" },
      { ns: "cf", verb: "y", args: ["00000000-0000-4000-8000-000000000000"] },
      { intent: "waybills.createAll", extra: true },
      { intent: "orders.byNumber", orderNumber: "12" },
      { intent: "orders.byCountry", country: "ZZ" },
    ]) {
      const r = await new LlmCommandInterpreter(new FakeProvider(() => toolReply(bad))).interpret("створи всі накладні", "uk");
      expect(r, JSON.stringify(bad)).toEqual({ status: "refused", reason: "invalid_response" });
    }
    const none = await new LlmCommandInterpreter(new FakeProvider(() => ({ text: "hi", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, costUsd: null }))).interpret("привіт", "uk");
    expect(none).toEqual({ status: "none", source: "llm" });
    const failing = await new LlmCommandInterpreter(
      new FakeProvider(() => {
        throw new Error("network down (test)");
      }),
    ).interpret("привіт", "uk");
    expect(failing).toEqual({ status: "refused", reason: "provider_error" });
    expect(await new LlmCommandInterpreter(new FakeProvider(() => toolReply({ intent: "help" }))).interpret("x".repeat(600), "uk")).toEqual({ status: "refused", reason: "too_long" });
  });
});

describe("voice through the real core", () => {
  let env: TestEnv;
  let bot: BotHarness;
  beforeAll(async () => {
    env = await createTestEnv();
    bot = await createBotHarness(env, { chatPrefix: "7005" });
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });

  it("a voice message gets «not connected — please type»; /help lists the text-command examples", async () => {
    const voice = await bot.send(bot.ownerChat, ev.voice());
    expect(joined(voice.actions)).toContain("Голосові команди ще не підключені");
    const help = await bot.send(bot.ownerChat, ev.command("help"));
    expect(joined(help.actions)).toContain("Приклади текстових команд");
    expect(joined(help.actions)).toContain("Створи всі накладні");
    expect(joined(help.actions)).toContain("НЕ підключено");
  });
});
