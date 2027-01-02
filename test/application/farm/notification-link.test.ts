import { linkFor, NtfySender, TelegramSender, WebhookSender } from "@/services/notifications/notification-senders";

const message = { event: "print.paused", title: "P1 is waiting", body: "Paused", printerId: 3 };
const link = { label: "Resume", url: "http://192.168.0.5:4000/live/printer/3" };
const calls = () => vi.mocked(fetch).mock.calls.map(([url, init]) => ({ url, init: init as any }));
const json = (i = 0) => JSON.parse(calls()[i].init.body);

describe("the button in a message", () => {
  beforeEach(
    () =>
      void vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}")),
      ),
  );
  afterEach(() => vi.unstubAllGlobals());

  it("opens the printer's page, or Live, and is there only when the channel knows the address", () => {
    const app = "http://192.168.0.5:4000/";
    expect(linkFor(app, { ...message, offer: "resume" })).toEqual(link);
    expect(linkFor(app, { ...message, offer: "bed" })?.label).toBe("Bed is clear");
    expect(linkFor(app, message)?.label).toBe("Open printer");
    expect(linkFor(app, { ...message, printerId: undefined })?.url).toBe("http://192.168.0.5:4000/live");
    expect(linkFor(undefined, message)).toBeUndefined();
  });

  it("goes with ntfy, with and without a picture", async () => {
    await new NtfySender().send({ topic: "t" }, { ...message, link, quiet: true });
    expect(json()).toMatchObject({
      priority: 2,
      click: link.url,
      actions: [{ action: "view", label: "Resume", url: link.url }],
    });
    await new NtfySender().send({ topic: "t" }, { ...message, link, image: Buffer.from("x") });
    expect(calls()[1].init.headers).toMatchObject({ Click: link.url, Actions: `view, Resume, "${link.url}"` });
    await new NtfySender().send({ topic: "t" }, message);
    expect(json(2)).not.toHaveProperty("actions");
  });

  it("goes with Telegram, and as text when Telegram does not take the address", async () => {
    const config = { botToken: "b", chatId: "1" };
    await new TelegramSender().send(config, { ...message, link, quiet: true });
    expect(json()).toMatchObject({
      disable_notification: true,
      reply_markup: { inline_keyboard: [[{ text: "Resume", url: link.url }]] },
    });
    vi.mocked(fetch).mockResolvedValueOnce(new Response("BUTTON_URL_INVALID", { status: 400 }));
    await new TelegramSender().send(config, { ...message, link, image: Buffer.from("x") });
    const form: FormData = calls()[2].init.body;
    expect(form.get("caption")).toBe(`P1 is waiting\nPaused\n${link.url}`);
    expect(form.get("reply_markup")).toBeNull();

    vi.mocked(fetch).mockImplementation(async () => new Response("no", { status: 401 }));
    await expect(new TelegramSender().send(config, { ...message, link })).rejects.toThrow("401");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("goes with a webhook", async () => {
    await new WebhookSender().send({ url: "http://x.test" }, { ...message, link });
    expect(json().link).toEqual(link);
  });
});
