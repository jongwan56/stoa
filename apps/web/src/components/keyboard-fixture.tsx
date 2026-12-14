import { signal } from "@stoa/view";
import { Button } from "@/ui/button";
import { encodeTerminalKey } from "../terminal-keyboard";
import { TerminalKeyboard } from "./terminal-keyboard";

/** Development-only keyboard QA without a Server, account or terminal process. */
export default function KeyboardFixtureView() {
  const open = signal(true);
  const disabled = signal(false);
  const inputs = signal<string[]>([]);
  const native = signal(false);
  return (
    <main class="flex h-dvh flex-col bg-background text-foreground">
      <div class="min-h-0 flex-1 overflow-auto p-3">
        <h1>터미널 키보드</h1>
        <div class="my-2 flex gap-2">
          <Button variant="outline" onClick={() => disabled.update((value) => !value)}>
            {() => (disabled() ? "연결" : "연결 끊기")}
          </Button>
          <Button variant="outline" onClick={() => inputs.set([])}>
            기록 지우기
          </Button>
        </div>
        <p>{() => (native() ? "기본 키보드 요청됨" : "가상 키보드")}</p>
        <pre class="whitespace-pre-wrap break-all" data-testid="terminal-input">
          {() => JSON.stringify(inputs())}
        </pre>
      </div>
      <TerminalKeyboard
        open={open}
        disabled={disabled}
        onOpenChange={(next, system) => {
          open.set(next);
          native.set(system ?? false);
        }}
        onKey={(operation) =>
          inputs.update((previous) => [...previous, encodeTerminalKey(operation)])
        }
      />
    </main>
  );
}
