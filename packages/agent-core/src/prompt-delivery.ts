export type PromptDeliveryResult = "noop" | "queued" | "submitted" | "failed";

type Prompt<Attachment> = {
  text: string;
  attachments: Attachment[];
};

type Delivery<Attachment> = {
  prompt: Prompt<Attachment>;
  intent: "send" | "queue";
  enabled: boolean;
  enqueue(prompt: Prompt<Attachment>): void;
  publish(prompt: Prompt<Attachment>): Promise<void>;
  clearEditor(): void;
  restoreEditor(prompt: Prompt<Attachment>): void;
  markBusy(busy: boolean): void;
  reportError(error: unknown): void;
  markSent(): void;
};

export function createPromptDelivery() {
  let busy = false;

  return async function deliver<Attachment>(
    request: Delivery<Attachment>,
  ): Promise<PromptDeliveryResult> {
    const prompt = { text: request.prompt.text.trim(), attachments: request.prompt.attachments };
    if (busy || !request.enabled || (!prompt.text && !prompt.attachments.length)) return "noop";
    if (request.intent === "queue") {
      request.enqueue(prompt);
      return "queued";
    }

    busy = true;
    try {
      request.markBusy(true);
      request.clearEditor();
      await request.publish(prompt);
      request.markSent();
      return "submitted";
    } catch (error) {
      request.restoreEditor(prompt);
      request.reportError(error);
      return "failed";
    } finally {
      busy = false;
      request.markBusy(false);
    }
  };
}
